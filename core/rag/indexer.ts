import fs from "node:fs";
import path from "node:path";
import { getMemoryDb, normalizeWorkspacePath } from "../../session/db.ts";
import { chunkFile } from "./chunker.ts";
import { createEmbedder, serializeEmbedding } from "./embedder.ts";
import { scanWorkspace } from "./scanner.ts";
import type {
  Embedder,
  ExistingIndexedFileMeta,
  FileChunk,
  IndexWorkspaceStats,
  RagConfig,
  ScannedFile,
  WorkspaceIndexStatus,
} from "./types.ts";

const EMBED_BATCH_SIZE = 32;

function deleteChunksAndFtsForFile(db: ReturnType<typeof getMemoryDb>, fileId: number): void {
  // Delete FTS rows explicitly first because SQLite ON DELETE CASCADE does not fire for virtual FTS5 tables
  db.query(
    `DELETE FROM file_chunks_fts WHERE chunk_id IN (SELECT CAST(id AS TEXT) FROM file_chunks WHERE file_id = ?)`,
  ).run(fileId);
  db.query(`DELETE FROM file_chunks WHERE file_id = ?`).run(fileId);
}

export function clearWorkspaceIndex(workspacePath: string): void {
  const db = getMemoryDb();
  const wsKey = normalizeWorkspacePath(workspacePath);
  const tx = db.transaction(() => {
    db.query(`DELETE FROM file_chunks_fts WHERE workspace_key = ?`).run(wsKey);
    db.query(`DELETE FROM indexed_files WHERE workspace_key = ?`).run(wsKey);
  });
  tx();
}

export function getWorkspaceIndexStatus(workspacePath: string): WorkspaceIndexStatus {
  const db = getMemoryDb();
  const wsKey = normalizeWorkspacePath(workspacePath);

  const fileRow = db
    .query<{ cnt: number; latest: string | null }, [string]>(
      `SELECT COUNT(*) AS cnt, MAX(indexed_at) AS latest FROM indexed_files WHERE workspace_key = ?`,
    )
    .get(wsKey);

  const chunkRow = db
    .query<{ total: number; embedded: number }, [string]>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END) AS embedded
       FROM file_chunks WHERE workspace_key = ?`,
    )
    .get(wsKey);

  const modelRow = db
    .query<{ embedding_model: string | null }, [string]>(
      `SELECT embedding_model FROM file_chunks WHERE workspace_key = ? AND embedding_model IS NOT NULL LIMIT 1`,
    )
    .get(wsKey);

  return {
    workspacePath: path.resolve(workspacePath),
    indexedFiles: fileRow?.cnt ?? 0,
    totalChunks: chunkRow?.total ?? 0,
    embeddedChunks: chunkRow?.embedded ?? 0,
    embeddingModel: modelRow?.embedding_model ?? null,
    lastIndexedAt: fileRow?.latest ?? null,
  };
}

export async function indexWorkspace(
  workspacePath: string,
  options?: {
    config?: RagConfig;
    forceRebuild?: boolean;
    embedder?: Embedder;
  },
): Promise<IndexWorkspaceStats> {
  const startMs = Date.now();
  const resolvedWs = path.resolve(workspacePath);
  const wsKey = normalizeWorkspacePath(resolvedWs);
  const db = getMemoryDb();
  const config = options?.config;

  if (options?.forceRebuild) {
    clearWorkspaceIndex(resolvedWs);
  }

  const existingRows = db
    .query<
      { id: number; rel_path: string; content_hash: string; mtime_ms: number; size_bytes: number },
      [string]
    >(`SELECT id, rel_path, content_hash, mtime_ms, size_bytes FROM indexed_files WHERE workspace_key = ?`)
    .all(wsKey);

  const existingMap = new Map<string, ExistingIndexedFileMeta>();
  for (const r of existingRows) {
    existingMap.set(r.rel_path, {
      id: r.id,
      relPath: r.rel_path,
      contentHash: r.content_hash,
      mtimeMs: r.mtime_ms,
      sizeBytes: r.size_bytes,
    });
  }

  const scan = await scanWorkspace(resolvedWs, config, existingMap);
  const seenRelPaths = new Set<string>(scan.unchangedRelPaths);
  for (const f of scan.files) {
    seenRelPaths.add(f.relPath);
  }

  const removedIds: number[] = [];
  for (const [rel, meta] of existingMap) {
    if (!seenRelPaths.has(rel)) {
      removedIds.push(meta.id);
    }
  }

  const mtimeOnlyUpdates: Array<{ id: number; mtimeMs: number }> = [];
  const toIndex: Array<{
    file: ScannedFile;
    prevId: number | null;
    chunks: FileChunk[];
    embeddings: (Float32Array | null)[];
  }> = [];

  for (const scanned of scan.files) {
    const prev = existingMap.get(scanned.relPath);
    if (prev && prev.contentHash === scanned.contentHash) {
      mtimeOnlyUpdates.push({ id: prev.id, mtimeMs: scanned.mtimeMs });
      continue;
    }

    const chunks = chunkFile({
      relPath: scanned.relPath,
      content: scanned.content,
      fileType: scanned.fileType,
    });

    toIndex.push({
      file: scanned,
      prevId: prev?.id ?? null,
      chunks,
      embeddings: chunks.map(() => null),
    });
  }

  const embedder = options?.embedder ?? createEmbedder(config?.embedding);
  let activeModelId: string | null = embedder.isAvailable ? embedder.modelId : null;

  // Compute optional embeddings OUTSIDE SQLite transaction so HTTP never holds a write lock
  if (embedder.isAvailable && embedder.modelId && toIndex.length > 0) {
    const flatRefs: Array<{ fileIdx: number; chunkIdx: number; text: string }> = [];
    for (let fi = 0; fi < toIndex.length; fi++) {
      const item = toIndex[fi]!;
      for (let ci = 0; ci < item.chunks.length; ci++) {
        const chunk = item.chunks[ci]!;
        const header = chunk.symbolHint
          ? `${item.file.relPath} [${chunk.symbolHint}]\n`
          : `${item.file.relPath}\n`;
        flatRefs.push({ fileIdx: fi, chunkIdx: ci, text: header + chunk.content });
      }
    }

    for (let offset = 0; offset < flatRefs.length; offset += EMBED_BATCH_SIZE) {
      if (!embedder.isAvailable) break;
      const slice = flatRefs.slice(offset, offset + EMBED_BATCH_SIZE);
      const vectors = await embedder.embedBatch(slice.map((s) => s.text));
      for (let k = 0; k < slice.length; k++) {
        const ref = slice[k]!;
        toIndex[ref.fileIdx]!.embeddings[ref.chunkIdx] = vectors[k] ?? null;
      }
    }
    if (!embedder.isAvailable) {
      activeModelId = null;
    }
  }

  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    for (const deadId of removedIds) {
      deleteChunksAndFtsForFile(db, deadId);
      db.query(`DELETE FROM indexed_files WHERE id = ?`).run(deadId);
    }

    const updateMtimeStmt = db.query(`UPDATE indexed_files SET mtime_ms = ? WHERE id = ?`);
    for (const u of mtimeOnlyUpdates) {
      updateMtimeStmt.run(u.mtimeMs, u.id);
    }

    const insertFileStmt = db.query(
      `INSERT INTO indexed_files (
        workspace_key, rel_path, abs_path, content_hash, mtime_ms, size_bytes, file_type, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateFileStmt = db.query(
      `UPDATE indexed_files
       SET abs_path = ?, content_hash = ?, mtime_ms = ?, size_bytes = ?, file_type = ?, indexed_at = ?
       WHERE id = ?`,
    );
    const insertChunkStmt = db.query(
      `INSERT INTO file_chunks (
        file_id, workspace_key, rel_path, chunk_index, start_line, end_line,
        symbol_hint, content, token_estimate, embedding, embedding_model, embedding_dim
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFtsStmt = db.query(
      `INSERT INTO file_chunks_fts (chunk_id, workspace_key, rel_path, symbol_hint, content)
       VALUES (?, ?, ?, ?, ?)`,
    );

    for (const item of toIndex) {
      const f = item.file;
      let fileId: number;

      if (item.prevId !== null) {
        deleteChunksAndFtsForFile(db, item.prevId);
        updateFileStmt.run(f.absPath, f.contentHash, f.mtimeMs, f.sizeBytes, f.fileType, nowIso, item.prevId);
        fileId = item.prevId;
      } else {
        const res = insertFileStmt.run(
          wsKey,
          f.relPath,
          f.absPath,
          f.contentHash,
          f.mtimeMs,
          f.sizeBytes,
          f.fileType,
          nowIso,
        );
        fileId = Number(res.lastInsertRowid);
      }

      for (let i = 0; i < item.chunks.length; i++) {
        const c = item.chunks[i]!;
        const vec = item.embeddings[i] ?? null;
        const blob = vec ? serializeEmbedding(vec) : null;
        const embModel = vec && activeModelId ? activeModelId : null;
        const embDim = vec ? vec.length : null;

        const chunkRes = insertChunkStmt.run(
          fileId,
          wsKey,
          f.relPath,
          c.chunkIndex,
          c.startLine,
          c.endLine,
          c.symbolHint,
          c.content,
          c.tokenEstimate,
          blob,
          embModel,
          embDim,
        );
        const chunkId = String(Number(chunkRes.lastInsertRowid));
        insertFtsStmt.run(chunkId, wsKey, f.relPath, c.symbolHint ?? "", c.content);
      }
    }
  });

  tx();

  const status = getWorkspaceIndexStatus(resolvedWs);
  return {
    workspacePath: resolvedWs,
    totalScanned:
      scan.unchangedRelPaths.length + scan.files.length + (fs.existsSync(resolvedWs) ? 0 : 0),
    indexed: toIndex.length,
    skippedUnchanged: scan.unchangedRelPaths.length + mtimeOnlyUpdates.length,
    removed: removedIds.length,
    totalChunks: status.totalChunks,
    embeddedChunks: status.embeddedChunks,
    embeddingModel: status.embeddingModel,
    durationMs: Date.now() - startMs,
    errors: scan.errors,
  };
}

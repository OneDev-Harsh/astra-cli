import path from "node:path";
import { buildSafeFtsMatchQuery, getMemoryDb, normalizeWorkspacePath } from "../../session/db.ts";
import {
  cosineSimilarityNormalized,
  createEmbedder,
  deserializeEmbedding,
} from "./embedder.ts";
import { getWorkspaceIndexStatus, indexWorkspace } from "./indexer.ts";
import type { Embedder, RagConfig, RagSearchHit, RagSearchResult } from "./types.ts";

const RRF_K = 60;
const DEFAULT_MAX_CHARS = 4800;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;

interface ChunkJoinRow {
  id: number;
  rel_path: string;
  abs_path: string;
  start_line: number;
  end_line: number;
  symbol_hint: string | null;
  content: string;
  token_estimate: number;
}

interface EmbeddedChunkRow extends ChunkJoinRow {
  embedding: Uint8Array;
}

function normalizePathPrefix(prefix?: string): string | null {
  if (!prefix) return null;
  const trimmed = prefix.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function overlapsRange(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

export function formatRagResults(
  query: string,
  hits: RagSearchHit[],
  mode: "hybrid" | "fts-only",
  maxChars = DEFAULT_MAX_CHARS,
): string {
  if (hits.length === 0) {
    return `No workspace matches found for "${query}".`;
  }

  const lines: string[] = [
    `Workspace search for "${query}" (${mode}, ${hits.length} match${hits.length === 1 ? "" : "es"}):`,
  ];
  let usedChars = lines[0]!.length;

  for (const hit of hits) {
    const symbolPart = hit.symbolHint ? ` [${hit.symbolHint}]` : "";
    const header = `\n--- ${hit.relPath}:${hit.startLine}-${hit.endLine}${symbolPart} ---`;
    const body = hit.content.trimEnd();
    const block = `${header}\n${body}`;

    if (usedChars + block.length <= maxChars) {
      lines.push(block);
      usedChars += block.length + 1;
    } else {
      const remaining = maxChars - usedChars - header.length - 32;
      if (remaining > 80) {
        lines.push(`${header}\n${body.slice(0, remaining).trimEnd()}\n...(truncated)`);
      } else {
        lines.push("\n...(remaining matches omitted to fit context budget)");
      }
      break;
    }
  }

  return lines.join("\n");
}

export async function searchWorkspace(
  workspacePath: string,
  query: string,
  options?: {
    limit?: number;
    pathPrefix?: string;
    maxChars?: number;
    autoIndex?: boolean;
    config?: RagConfig;
    embedder?: Embedder;
  },
): Promise<RagSearchResult> {
  const resolvedWs = path.resolve(workspacePath);
  const wsKey = normalizeWorkspacePath(resolvedWs);
  const limit = Math.min(Math.max(1, options?.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  const maxChars = Math.max(500, options?.maxChars ?? DEFAULT_MAX_CHARS);
  const cleanPrefix = normalizePathPrefix(options?.pathPrefix);
  const embedder = options?.embedder ?? createEmbedder(options?.config?.embedding);

  let status = getWorkspaceIndexStatus(resolvedWs);
  if (status.indexedFiles === 0 && (options?.autoIndex ?? true)) {
    await indexWorkspace(resolvedWs, { config: options?.config, embedder });
    status = getWorkspaceIndexStatus(resolvedWs);
  }

  const trimmedQuery = query.trim();
  if (!trimmedQuery || status.totalChunks === 0) {
    return {
      query,
      hits: [],
      formatted: `No workspace matches found for "${query}".`,
      mode: "fts-only",
      totalChunksInWorkspace: status.totalChunks,
      indexedFilesInWorkspace: status.indexedFiles,
    };
  }

  const db = getMemoryDb();
  const candidateLimit = Math.max(limit * 4, 24);
  const prefixLike = cleanPrefix ? `${escapeSqlLike(cleanPrefix)}%` : null;

  // ── Leg A: FTS5 BM25 keyword search (AND -> OR -> LIKE fallback) ────────
  const ftsOrder: number[] = [];
  const chunkCache = new Map<number, ChunkJoinRow>();

  const runFtsQuery = (matchExpr: string) => {
    const sql = prefixLike
      ? `SELECT fc.id, fc.rel_path, inf.abs_path, fc.start_line, fc.end_line,
                fc.symbol_hint, fc.content, fc.token_estimate
         FROM file_chunks_fts
         JOIN file_chunks fc ON fc.id = CAST(file_chunks_fts.chunk_id AS INTEGER)
         JOIN indexed_files inf ON inf.id = fc.file_id
         WHERE file_chunks_fts.workspace_key = ?
           AND file_chunks_fts MATCH ?
           AND fc.rel_path LIKE ? ESCAPE '\\'
         ORDER BY bm25(file_chunks_fts) ASC
         LIMIT ?`
      : `SELECT fc.id, fc.rel_path, inf.abs_path, fc.start_line, fc.end_line,
                fc.symbol_hint, fc.content, fc.token_estimate
         FROM file_chunks_fts
         JOIN file_chunks fc ON fc.id = CAST(file_chunks_fts.chunk_id AS INTEGER)
         JOIN indexed_files inf ON inf.id = fc.file_id
         WHERE file_chunks_fts.workspace_key = ?
           AND file_chunks_fts MATCH ?
         ORDER BY bm25(file_chunks_fts) ASC
         LIMIT ?`;

    const rows = prefixLike
      ? db
          .query<ChunkJoinRow, [string, string, string, number]>(sql)
          .all(wsKey, matchExpr, prefixLike, candidateLimit)
      : db
          .query<ChunkJoinRow, [string, string, number]>(sql)
          .all(wsKey, matchExpr, candidateLimit);

    for (const r of rows) {
      chunkCache.set(r.id, r);
      if (!ftsOrder.includes(r.id)) {
        ftsOrder.push(r.id);
      }
    }
  };

  const andExpr = buildSafeFtsMatchQuery(trimmedQuery, "AND");
  if (andExpr) {
    try {
      runFtsQuery(andExpr);
    } catch {
      // ignore and fall back
    }
    if (ftsOrder.length === 0) {
      const orExpr = buildSafeFtsMatchQuery(trimmedQuery, "OR");
      if (orExpr && orExpr !== andExpr) {
        try {
          runFtsQuery(orExpr);
        } catch {
          // ignore
        }
      }
    }
  }

  // Fallback LIKE substring match for very short symbols or punctuation expressions
  if (ftsOrder.length === 0) {
    const likePat = `%${escapeSqlLike(trimmedQuery.toLowerCase())}%`;
    const likeSql = prefixLike
      ? `SELECT fc.id, fc.rel_path, inf.abs_path, fc.start_line, fc.end_line,
                fc.symbol_hint, fc.content, fc.token_estimate
         FROM file_chunks fc
         JOIN indexed_files inf ON inf.id = fc.file_id
         WHERE fc.workspace_key = ?
           AND fc.rel_path LIKE ? ESCAPE '\\'
           AND (LOWER(fc.content) LIKE ? ESCAPE '\\' OR LOWER(fc.rel_path) LIKE ? ESCAPE '\\')
         LIMIT ?`
      : `SELECT fc.id, fc.rel_path, inf.abs_path, fc.start_line, fc.end_line,
                fc.symbol_hint, fc.content, fc.token_estimate
         FROM file_chunks fc
         JOIN indexed_files inf ON inf.id = fc.file_id
         WHERE fc.workspace_key = ?
           AND (LOWER(fc.content) LIKE ? ESCAPE '\\' OR LOWER(fc.rel_path) LIKE ? ESCAPE '\\')
         LIMIT ?`;

    const likeRows = prefixLike
      ? db
          .query<ChunkJoinRow, [string, string, string, string, number]>(likeSql)
          .all(wsKey, prefixLike, likePat, likePat, candidateLimit)
      : db
          .query<ChunkJoinRow, [string, string, string, number]>(likeSql)
          .all(wsKey, likePat, likePat, candidateLimit);

    for (const r of likeRows) {
      chunkCache.set(r.id, r);
      if (!ftsOrder.includes(r.id)) {
        ftsOrder.push(r.id);
      }
    }
  }

  // ── Leg B: Vector cosine search (only when embedder active & matching model) ─
  let usedHybrid = false;
  const vecRanked: Array<{ id: number; sim: number }> = [];

  if (embedder.isAvailable && embedder.modelId) {
    const queryVec = await embedder.embedQuery(trimmedQuery);
    if (queryVec && queryVec.length > 0) {
      const vecSql = prefixLike
        ? `SELECT fc.id, fc.rel_path, inf.abs_path, fc.start_line, fc.end_line,
                  fc.symbol_hint, fc.content, fc.token_estimate, fc.embedding
           FROM file_chunks fc
           JOIN indexed_files inf ON inf.id = fc.file_id
           WHERE fc.workspace_key = ?
             AND fc.embedding IS NOT NULL
             AND fc.embedding_model = ?
             AND fc.embedding_dim = ?
             AND fc.rel_path LIKE ? ESCAPE '\\'`
        : `SELECT fc.id, fc.rel_path, inf.abs_path, fc.start_line, fc.end_line,
                  fc.symbol_hint, fc.content, fc.token_estimate, fc.embedding
           FROM file_chunks fc
           JOIN indexed_files inf ON inf.id = fc.file_id
           WHERE fc.workspace_key = ?
             AND fc.embedding IS NOT NULL
             AND fc.embedding_model = ?
             AND fc.embedding_dim = ?`;

      const embRows = prefixLike
        ? db
            .query<EmbeddedChunkRow, [string, string, number, string]>(vecSql)
            .all(wsKey, embedder.modelId, queryVec.length, prefixLike)
        : db
            .query<EmbeddedChunkRow, [string, string, number]>(vecSql)
            .all(wsKey, embedder.modelId, queryVec.length);

      if (embRows.length > 0) {
        usedHybrid = true;
        for (const r of embRows) {
          chunkCache.set(r.id, r);
          const chunkVec = deserializeEmbedding(r.embedding);
          const sim = cosineSimilarityNormalized(queryVec, chunkVec);
          if (sim > 0.1) {
            vecRanked.push({ id: r.id, sim });
          }
        }
        vecRanked.sort((a, b) => b.sim - a.sim);
      }
    }
  }

  // ── Reciprocal Rank Fusion (RRF) ─────────────────────────────────────────
  const ftsRankMap = new Map<number, number>();
  for (let i = 0; i < ftsOrder.length; i++) {
    ftsRankMap.set(ftsOrder[i]!, i + 1);
  }

  const vecRankMap = new Map<number, { rank: number; sim: number }>();
  const topVec = vecRanked.slice(0, candidateLimit);
  for (let i = 0; i < topVec.length; i++) {
    const item = topVec[i]!;
    vecRankMap.set(item.id, { rank: i + 1, sim: item.sim });
  }

  const allCandidateIds = new Set<number>([...ftsRankMap.keys(), ...vecRankMap.keys()]);
  const lowerQueryTokens = trimmedQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const scoredHits: RagSearchHit[] = [];
  for (const id of allCandidateIds) {
    const row = chunkCache.get(id);
    if (!row) continue;

    const ftsRank = ftsRankMap.get(id) ?? null;
    const vecEntry = vecRankMap.get(id) ?? null;
    let rrf = (ftsRank !== null ? 1 / (RRF_K + ftsRank) : 0) + (vecEntry !== null ? 1 / (RRF_K + vecEntry.rank) : 0);

    const lowRel = row.rel_path.toLowerCase();
    const lowSym = (row.symbol_hint ?? "").toLowerCase();
    for (const tok of lowerQueryTokens) {
      if (lowRel.includes(tok)) rrf += 0.004;
      if (lowSym.includes(tok)) rrf += 0.004;
    }

    const matchSource: RagSearchHit["matchSource"] =
      ftsRank !== null && vecEntry !== null ? "hybrid" : ftsRank !== null ? "fts" : "vector";

    scoredHits.push({
      chunkId: row.id,
      relPath: row.rel_path,
      absPath: row.abs_path,
      startLine: row.start_line,
      endLine: row.end_line,
      symbolHint: row.symbol_hint,
      content: row.content,
      tokenEstimate: row.token_estimate,
      score: rrf,
      matchSource,
      ftsRank,
      vectorScore: vecEntry?.sim ?? null,
    });
  }

  scoredHits.sort((a, b) => b.score - a.score);

  // Deduplicate overlapping line ranges within the same file
  const finalHits: RagSearchHit[] = [];
  for (const hit of scoredHits) {
    const overlapsExisting = finalHits.some(
      (kept) =>
        kept.relPath === hit.relPath &&
        overlapsRange(kept.startLine, kept.endLine, hit.startLine, hit.endLine),
    );
    if (overlapsExisting) continue;
    finalHits.push(hit);
    if (finalHits.length >= limit) break;
  }

  const mode: "hybrid" | "fts-only" = usedHybrid ? "hybrid" : "fts-only";
  return {
    query,
    hits: finalHits,
    formatted: formatRagResults(query, finalHits, mode, maxChars),
    mode,
    totalChunksInWorkspace: status.totalChunks,
    indexedFilesInWorkspace: status.indexedFiles,
  };
}

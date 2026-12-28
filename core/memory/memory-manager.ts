import path from "node:path";
import { buildSafeFtsMatchQuery, getMemoryDb, normalizeWorkspacePath } from "../../session/db.ts";
import { searchSessions, type SessionEntry } from "../../session/store.ts";
import { cosineSimilarityNormalized, deserializeEmbedding, serializeEmbedding } from "../rag/embedder.ts";
import type { Embedder } from "../rag/types.ts";
import { detectSecret } from "./secret-filter.ts";

export type MemoryScope = "global" | "workspace";
export type MemoryCategory =
  | "preference"
  | "workflow"
  | "architecture"
  | "tech_stack"
  | "constraint"
  | "fact";
export type MemoryStatus = "active" | "superseded" | "deleted";

export const VALID_MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  "preference",
  "workflow",
  "architecture",
  "tech_stack",
  "constraint",
  "fact",
];

export const VALID_MEMORY_SCOPES: readonly MemoryScope[] = ["global", "workspace"];

const PINNED_CATEGORY_PRIORITY: Record<MemoryCategory, number> = {
  architecture: 6,
  constraint: 5,
  tech_stack: 4,
  preference: 3,
  workflow: 2,
  fact: 1,
};

const MAX_MEMORY_CONTENT_CHARS = 800;

export class MemorySecretError extends Error {
  readonly rule?: string;

  constructor(message: string, rule?: string) {
    super(message);
    this.name = "MemorySecretError";
    this.rule = rule;
  }
}

export interface UserMemoryRecord {
  id: string;
  scope: MemoryScope;
  workspaceKey: string;
  category: MemoryCategory;
  canonicalKey: string;
  content: string;
  confidence: number;
  sourceSessionId?: string;
  status: MemoryStatus;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt?: string;
  accessCount: number;
}

export interface SaveMemoryInput {
  key: string;
  content: string;
  category: MemoryCategory;
  scope?: MemoryScope;
  workspacePath?: string;
  confidence?: number;
  sourceSessionId?: string;
  embedder?: Embedder;
}

export interface SaveMemoryResult {
  record: UserMemoryRecord;
  deduplicated: boolean;
  supersededCount: number;
}

export interface RecalledMemoryHit {
  record: UserMemoryRecord;
  score: number;
}

export interface RecallMemoriesResult {
  memories: RecalledMemoryHit[];
  relatedSessions: Array<{ entry: SessionEntry; score: number }>;
  formatted: string;
}

interface UserMemoryRow {
  id: string;
  scope: MemoryScope;
  workspace_key: string;
  category: MemoryCategory;
  canonical_key: string;
  content: string;
  confidence: number;
  source_session_id: string | null;
  embedding: Uint8Array | null;
  embedding_model: string | null;
  embedding_dim: number | null;
  status: MemoryStatus;
  created_at: string;
  updated_at: string;
  last_accessed_at: string | null;
  access_count: number;
}

function rowToMemoryRecord(row: UserMemoryRow): UserMemoryRecord {
  return {
    id: row.id,
    scope: row.scope,
    workspaceKey: row.workspace_key,
    category: row.category,
    canonicalKey: row.canonical_key,
    content: row.content,
    confidence: row.confidence,
    sourceSessionId: row.source_session_id ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at ?? undefined,
    accessCount: row.access_count,
  };
}

export function canonicalizeMemoryKey(rawKey: string): string {
  const slug = rawKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!slug) {
    throw new Error("Memory key must contain at least one alphanumeric character.");
  }
  return slug;
}

function generateMemoryId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `mem_${ts}_${rand}`;
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export async function saveMemory(input: SaveMemoryInput): Promise<SaveMemoryResult> {
  const scope: MemoryScope = input.scope ?? "workspace";
  if (!VALID_MEMORY_SCOPES.includes(scope)) {
    throw new Error(`Invalid memory scope "${String(scope)}". Expected global | workspace.`);
  }
  if (!VALID_MEMORY_CATEGORIES.includes(input.category)) {
    throw new Error(`Invalid memory category "${String(input.category)}".`);
  }

  const trimmedContent = input.content.trim().slice(0, MAX_MEMORY_CONTENT_CHARS);
  if (!trimmedContent) {
    throw new Error("Memory content cannot be empty.");
  }

  const canonicalKey = canonicalizeMemoryKey(input.key);

  // Fail-closed secret check BEFORE touching SQLite
  const keySecret = detectSecret(input.key);
  if (keySecret.hasSecret) {
    throw new MemorySecretError(
      `Refused to persist memory key: ${keySecret.reason ?? "contains sensitive credentials"}.`,
      keySecret.rule,
    );
  }
  const contentSecret = detectSecret(trimmedContent);
  if (contentSecret.hasSecret) {
    throw new MemorySecretError(
      `Refused to persist secret in durable memory: ${contentSecret.reason ?? "contains sensitive credentials"}. Store secrets in ~/.astra/.env instead.`,
      contentSecret.rule,
    );
  }

  const wsKey =
    scope === "workspace"
      ? normalizeWorkspacePath(path.resolve(input.workspacePath ?? process.cwd()))
      : "";

  const confidence = Math.max(0.05, Math.min(1, input.confidence ?? 0.9));
  const nowIso = new Date().toISOString();

  let vec: Float32Array | null = null;
  if (input.embedder && input.embedder.isAvailable && input.embedder.modelId) {
    vec = await input.embedder.embedQuery(`${canonicalKey} (${input.category}): ${trimmedContent}`);
  }

  const db = getMemoryDb();
  let resultRecord: UserMemoryRecord | null = null;
  let deduplicated = false;
  let supersededCount = 0;

  const tx = db.transaction(() => {
    const existingRows = db
      .query<UserMemoryRow, [MemoryScope, string, string]>(
        `SELECT * FROM user_memories
         WHERE status = 'active' AND scope = ? AND workspace_key = ? AND canonical_key = ?
         ORDER BY updated_at DESC`,
      )
      .all(scope, wsKey, canonicalKey);

    const exactSame = existingRows.find(
      (r) =>
        r.content.trim().toLowerCase() === trimmedContent.toLowerCase() &&
        r.category === input.category,
    );

    if (exactSame) {
      db.query(
        `UPDATE user_memories
         SET confidence = ?, updated_at = ?, source_session_id = COALESCE(?, source_session_id)
         WHERE id = ?`,
      ).run(Math.max(exactSame.confidence, confidence), nowIso, input.sourceSessionId ?? null, exactSame.id);

      const refreshed = db
        .query<UserMemoryRow, [string]>(`SELECT * FROM user_memories WHERE id = ?`)
        .get(exactSame.id)!;
      resultRecord = rowToMemoryRecord(refreshed);
      deduplicated = true;
      return;
    }

    for (const old of existingRows) {
      db.query(`UPDATE user_memories SET status = 'superseded', updated_at = ? WHERE id = ?`).run(
        nowIso,
        old.id,
      );
      db.query(`DELETE FROM user_memories_fts WHERE memory_id = ?`).run(old.id);
      supersededCount++;
    }

    const newId = generateMemoryId();
    const embBlob = vec ? serializeEmbedding(vec) : null;
    const embModel = vec && input.embedder?.modelId ? input.embedder.modelId : null;
    const embDim = vec ? vec.length : null;

    db.query(
      `INSERT INTO user_memories (
        id, scope, workspace_key, category, canonical_key, content, confidence,
        source_session_id, embedding, embedding_model, embedding_dim,
        status, created_at, updated_at, last_accessed_at, access_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, 0)`,
    ).run(
      newId,
      scope,
      wsKey,
      input.category,
      canonicalKey,
      trimmedContent,
      confidence,
      input.sourceSessionId ?? null,
      embBlob,
      embModel,
      embDim,
      nowIso,
      nowIso,
    );

    db.query(
      `INSERT INTO user_memories_fts (memory_id, scope, workspace_key, category, canonical_key, content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(newId, scope, wsKey, input.category, canonicalKey, trimmedContent);

    const inserted = db
      .query<UserMemoryRow, [string]>(`SELECT * FROM user_memories WHERE id = ?`)
      .get(newId)!;
    resultRecord = rowToMemoryRecord(inserted);
  });

  tx();

  return {
    record: resultRecord!,
    deduplicated,
    supersededCount,
  };
}

export function getPinnedMemories(workspacePath: string, limit = 12): UserMemoryRecord[] {
  const db = getMemoryDb();
  const wsKey = normalizeWorkspacePath(path.resolve(workspacePath));

  const rows = db
    .query<UserMemoryRow, [string]>(
      `SELECT * FROM user_memories
       WHERE status = 'active'
         AND ((scope = 'workspace' AND workspace_key = ?) OR (scope = 'global' AND workspace_key = ''))`,
    )
    .all(wsKey);

  const records = rows.map(rowToMemoryRecord);
  records.sort((a, b) => {
    const scopeScoreA = a.scope === "workspace" ? 1 : 0;
    const scopeScoreB = b.scope === "workspace" ? 1 : 0;
    const prioA = (PINNED_CATEGORY_PRIORITY[a.category] ?? 0) + scopeScoreA * 0.5;
    const prioB = (PINNED_CATEGORY_PRIORITY[b.category] ?? 0) + scopeScoreB * 0.5;
    if (prioB !== prioA) return prioB - prioA;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.accessCount !== a.accessCount) return b.accessCount - a.accessCount;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return records.slice(0, limit);
}

export async function recallMemories(input: {
  query?: string;
  workspacePath?: string;
  limit?: number;
  includeGlobal?: boolean;
  includeSessions?: boolean;
  embedder?: Embedder;
  touchAccess?: boolean;
}): Promise<RecallMemoriesResult> {
  const db = getMemoryDb();
  const resolvedWs = path.resolve(input.workspacePath ?? process.cwd());
  const wsKey = normalizeWorkspacePath(resolvedWs);
  const includeGlobal = input.includeGlobal ?? true;
  const limit = Math.min(Math.max(1, input.limit ?? 8), 25);
  const rawQuery = (input.query ?? "").trim();

  const scopeClause = includeGlobal
    ? `((m.scope = 'workspace' AND m.workspace_key = ?) OR (m.scope = 'global' AND m.workspace_key = ''))`
    : `(m.scope = 'workspace' AND m.workspace_key = ?)`;

  const candidateRows = new Map<string, { row: UserMemoryRow; ftsRank: number | null; vecSim: number | null }>();

  if (!rawQuery) {
    const recentRows = db
      .query<UserMemoryRow, [string, number]>(
        `SELECT m.* FROM user_memories m
         WHERE m.status = 'active' AND ${scopeClause}
         ORDER BY m.confidence DESC, m.updated_at DESC
         LIMIT ?`,
      )
      .all(wsKey, limit);
    for (const r of recentRows) {
      candidateRows.set(r.id, { row: r, ftsRank: null, vecSim: null });
    }
  } else {
    let ftsPos = 0;
    const runFts = (expr: string) => {
      const ftsSql = `
        SELECT m.*, bm25(user_memories_fts) AS rank
        FROM user_memories_fts
        JOIN user_memories m ON m.id = user_memories_fts.memory_id
        WHERE m.status = 'active' AND ${scopeClause} AND user_memories_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      `;
      const rows = db
        .query<UserMemoryRow & { rank: number }, [string, string, number]>(ftsSql)
        .all(wsKey, expr, limit * 3);
      for (const r of rows) {
        if (!candidateRows.has(r.id)) {
          ftsPos++;
          candidateRows.set(r.id, { row: r, ftsRank: ftsPos, vecSim: null });
        }
      }
    };

    const andExpr = buildSafeFtsMatchQuery(rawQuery, "AND");
    if (andExpr) {
      try {
        runFts(andExpr);
      } catch {
        // fallback below
      }
      if (candidateRows.size === 0) {
        const orExpr = buildSafeFtsMatchQuery(rawQuery, "OR");
        if (orExpr && orExpr !== andExpr) {
          try {
            runFts(orExpr);
          } catch {
            // fallback below
          }
        }
      }
    }

    if (candidateRows.size === 0) {
      const likePat = `%${escapeSqlLike(rawQuery.toLowerCase())}%`;
      const likeRows = db
        .query<UserMemoryRow, [string, string, string, number]>(
          `SELECT m.* FROM user_memories m
           WHERE m.status = 'active' AND ${scopeClause}
             AND (LOWER(m.canonical_key) LIKE ? ESCAPE '\\' OR LOWER(m.content) LIKE ? ESCAPE '\\')
           LIMIT ?`,
        )
        .all(wsKey, likePat, likePat, limit * 2);
      for (const r of likeRows) {
        if (!candidateRows.has(r.id)) {
          candidateRows.set(r.id, { row: r, ftsRank: null, vecSim: null });
        }
      }
    }

    // Optional semantic vector boost
    if (input.embedder && input.embedder.isAvailable && input.embedder.modelId) {
      const qVec = await input.embedder.embedQuery(rawQuery);
      if (qVec && qVec.length > 0) {
        const vecRows = db
          .query<UserMemoryRow, [string, string, number]>(
            `SELECT m.* FROM user_memories m
             WHERE m.status = 'active'
               AND ${scopeClause}
               AND m.embedding IS NOT NULL
               AND m.embedding_model = ?
               AND m.embedding_dim = ?`,
          )
          .all(wsKey, input.embedder.modelId, qVec.length);
        for (const r of vecRows) {
          if (!r.embedding) continue;
          const sim = cosineSimilarityNormalized(qVec, deserializeEmbedding(r.embedding));
          if (sim > 0.25) {
            const existing = candidateRows.get(r.id);
            if (existing) {
              existing.vecSim = sim;
            } else {
              candidateRows.set(r.id, { row: r, ftsRank: null, vecSim: sim });
            }
          }
        }
      }
    }
  }

  const hits: RecalledMemoryHit[] = [];
  for (const cand of candidateRows.values()) {
    const rec = rowToMemoryRecord(cand.row);
    let score = rec.confidence;
    if (cand.ftsRank !== null) score += 1 / (60 + cand.ftsRank) * 40;
    if (cand.vecSim !== null) score += cand.vecSim * 1.5;
    if (rec.scope === "workspace") score += 0.25;
    if (rawQuery && rec.canonicalKey.includes(rawQuery.toLowerCase())) score += 0.4;
    hits.push({ record: rec, score });
  }

  hits.sort((a, b) => b.score - a.score);
  const topHits = hits.slice(0, limit);

  if ((input.touchAccess ?? true) && topHits.length > 0) {
    const nowIso = new Date().toISOString();
    const updStmt = db.query(
      `UPDATE user_memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`,
    );
    const tx = db.transaction(() => {
      for (const h of topHits) {
        updStmt.run(nowIso, h.record.id);
        h.record.accessCount += 1;
        h.record.lastAccessedAt = nowIso;
      }
    });
    tx();
  }

  const relatedSessions =
    (input.includeSessions ?? true) && rawQuery
      ? searchSessions(rawQuery, { workspacePath: resolvedWs, limit: 3 })
      : [];

  const parts: string[] = [];
  if (topHits.length > 0) {
    parts.push("Saved user memories:");
    for (const h of topHits) {
      parts.push(
        `- [${h.record.scope}/${h.record.category}] (${h.record.canonicalKey}): ${h.record.content}`,
      );
    }
  }
  if (relatedSessions.length > 0) {
    if (parts.length > 0) parts.push("");
    parts.push("Related past sessions:");
    for (const s of relatedSessions) {
      const summary = s.entry.summary || s.entry.lastGoal;
      parts.push(`- ${s.entry.id} (${s.entry.mode}, ${s.entry.status}): ${summary}`);
    }
  }

  const formatted =
    parts.length > 0
      ? parts.join("\n")
      : rawQuery
        ? `No saved memories or matching sessions found for "${rawQuery}".`
        : "No saved memories found for this workspace.";

  return { memories: topHits, relatedSessions, formatted };
}

export function listMemories(opts?: {
  workspacePath?: string;
  scope?: MemoryScope;
  category?: MemoryCategory;
  status?: MemoryStatus;
  limit?: number;
}): UserMemoryRecord[] {
  const db = getMemoryDb();
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  const status = opts?.status ?? "active";
  clauses.push("status = ?");
  params.push(status);

  if (opts?.scope) {
    clauses.push("scope = ?");
    params.push(opts.scope);
    if (opts.scope === "workspace" && opts.workspacePath) {
      clauses.push("workspace_key = ?");
      params.push(normalizeWorkspacePath(path.resolve(opts.workspacePath)));
    }
  } else if (opts?.workspacePath) {
    clauses.push(`((scope = 'workspace' AND workspace_key = ?) OR (scope = 'global' AND workspace_key = ''))`);
    params.push(normalizeWorkspacePath(path.resolve(opts.workspacePath)));
  }

  if (opts?.category) {
    clauses.push("category = ?");
    params.push(opts.category);
  }

  const limit = Math.min(Math.max(1, opts?.limit ?? 100), 500);
  const rows = db
    .query<UserMemoryRow, Array<string | number>>(
      `SELECT * FROM user_memories WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(...params, limit);

  return rows.map(rowToMemoryRecord);
}

export function forgetMemory(idOrKey: string, workspacePath?: string): number {
  const target = idOrKey.trim();
  if (!target) return 0;

  const db = getMemoryDb();
  const nowIso = new Date().toISOString();
  const wsKey = workspacePath ? normalizeWorkspacePath(path.resolve(workspacePath)) : null;

  let removed = 0;
  const tx = db.transaction(() => {
    let matches = db
      .query<{ id: string }, [string]>(
        `SELECT id FROM user_memories WHERE status = 'active' AND id = ?`,
      )
      .all(target);

    if (matches.length === 0) {
      let normalizedKey = target.toLowerCase();
      try {
        normalizedKey = canonicalizeMemoryKey(target);
      } catch {
        // leave raw lowercase
      }

      matches = wsKey
        ? db
            .query<{ id: string }, [string, string]>(
              `SELECT id FROM user_memories
               WHERE status = 'active' AND canonical_key = ?
                 AND ((scope = 'workspace' AND workspace_key = ?) OR (scope = 'global' AND workspace_key = ''))`,
            )
            .all(normalizedKey, wsKey)
        : db
            .query<{ id: string }, [string]>(
              `SELECT id FROM user_memories WHERE status = 'active' AND canonical_key = ?`,
            )
            .all(normalizedKey);
    }

    for (const m of matches) {
      db.query(`UPDATE user_memories SET status = 'deleted', updated_at = ? WHERE id = ?`).run(
        nowIso,
        m.id,
      );
      db.query(`DELETE FROM user_memories_fts WHERE memory_id = ?`).run(m.id);
      removed++;
    }
  });

  tx();
  return removed;
}

export function clearMemories(opts?: { scope?: MemoryScope; workspacePath?: string }): number {
  const db = getMemoryDb();
  let removed = 0;

  const tx = db.transaction(() => {
    if (opts?.scope === "workspace" && opts.workspacePath) {
      const wsKey = normalizeWorkspacePath(path.resolve(opts.workspacePath));
      const ids = db
        .query<{ id: string }, [string]>(
          `SELECT id FROM user_memories WHERE scope = 'workspace' AND workspace_key = ?`,
        )
        .all(wsKey);
      for (const row of ids) {
        db.query(`DELETE FROM user_memories_fts WHERE memory_id = ?`).run(row.id);
      }
      const res = db
        .query(`DELETE FROM user_memories WHERE scope = 'workspace' AND workspace_key = ?`)
        .run(wsKey);
      removed = res.changes;
      return;
    }

    if (opts?.scope === "global") {
      const ids = db
        .query<{ id: string }, []>(`SELECT id FROM user_memories WHERE scope = 'global'`)
        .all();
      for (const row of ids) {
        db.query(`DELETE FROM user_memories_fts WHERE memory_id = ?`).run(row.id);
      }
      const res = db.query(`DELETE FROM user_memories WHERE scope = 'global'`).run();
      removed = res.changes;
      return;
    }

    if (opts?.workspacePath) {
      const wsKey = normalizeWorkspacePath(path.resolve(opts.workspacePath));
      const ids = db
        .query<{ id: string }, [string]>(
          `SELECT id FROM user_memories
           WHERE (scope = 'workspace' AND workspace_key = ?) OR (scope = 'global' AND workspace_key = '')`,
        )
        .all(wsKey);
      for (const row of ids) {
        db.query(`DELETE FROM user_memories_fts WHERE memory_id = ?`).run(row.id);
      }
      const res = db
        .query(
          `DELETE FROM user_memories
           WHERE (scope = 'workspace' AND workspace_key = ?) OR (scope = 'global' AND workspace_key = '')`,
        )
        .run(wsKey);
      removed = res.changes;
      return;
    }

    const res = db.query(`DELETE FROM user_memories`).run();
    db.query(`DELETE FROM user_memories_fts`).run();
    removed = res.changes;
  });

  tx();
  return removed;
}

export class MemoryManager {
  readonly workspacePath: string;
  private readonly embedder?: Embedder;

  constructor(workspacePath: string, options?: { embedder?: Embedder }) {
    this.workspacePath = path.resolve(workspacePath);
    this.embedder = options?.embedder;
  }

  save(input: Omit<SaveMemoryInput, "workspacePath" | "embedder">): Promise<SaveMemoryResult> {
    return saveMemory({
      ...input,
      workspacePath: this.workspacePath,
      embedder: this.embedder,
    });
  }

  recall(opts?: {
    query?: string;
    limit?: number;
    includeGlobal?: boolean;
    includeSessions?: boolean;
    touchAccess?: boolean;
  }): Promise<RecallMemoriesResult> {
    return recallMemories({
      ...opts,
      workspacePath: this.workspacePath,
      embedder: this.embedder,
    });
  }

  getPinned(limit = 12): UserMemoryRecord[] {
    return getPinnedMemories(this.workspacePath, limit);
  }

  list(opts?: {
    scope?: MemoryScope;
    category?: MemoryCategory;
    status?: MemoryStatus;
    limit?: number;
  }): UserMemoryRecord[] {
    return listMemories({
      ...opts,
      workspacePath: this.workspacePath,
    });
  }

  forget(idOrKey: string): number {
    return forgetMemory(idOrKey, this.workspacePath);
  }

  clear(scope?: MemoryScope): number {
    return clearMemories({
      scope,
      workspacePath: this.workspacePath,
    });
  }
}

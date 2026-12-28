import fs from "fs";
import path from "path";
import { getConfigDir } from "../ai/config-loader";
import type { ActionLog } from "../modes/agent/types";
import {
  buildSafeFtsMatchQuery,
  checkpointAllMemoryDbs,
  closeAllMemoryDbs,
  getMemoryDb,
  normalizeWorkspacePath,
  upsertSessionRowAndFts,
} from "./db";
import { disposeAllGoalSettleTimers } from "./goal-coordinator";
import { resetSessionStoreCache } from "./session-cache";

// ── Types ──────────────────────────────────────────────────────────────────

export type SessionMode = "agent" | "ask" | "plan" | "multi" | "auto";
export type SessionStatus = "active" | "completed" | "interrupted";

export interface TranscriptMessage {
  role: "user" | "agent" | "system";
  content: string;
  timestamp: string;
}

export interface SessionEntry {
  id: string;
  workspacePath: string;
  mode: SessionMode;
  status: SessionStatus;
  /** Natural-language summary of what happened in this session. */
  summary: string;
  /** The last user prompt / goal that was provided */
  lastGoal: string;
  /** All user goals across the session (for multi-turn awareness) */
  allGoals: string[];
  /** Key files that were touched (created, modified, read) */
  touchedFiles: string[];
  /** Number of actions that were approved and applied */
  appliedActions: number;
  /** Number of actions that were rejected or discarded */
  rejectedActions: number;
  /**
   * The full conversation transcript for this session.
   * Stored inline so context reconstruction doesn't need a separate file read.
   * Capped at TRANSCRIPT_CAP messages (oldest trimmed first).
   */
  transcript: TranscriptMessage[];
  /**
   * Tasks/sub-goals the agent identified but didn't complete.
   * Enables "pick up where we left off" without re-analysing the transcript.
   */
  pendingTasks: string[];
  /**
   * The agent's final message verbatim (truncated to 2 000 chars).
   * Useful for one-shot context injection without loading the full transcript.
   */
  lastAgentResponse: string;
  /** ISO-8601 timestamps */
  createdAt: string;
  updatedAt: string;
  /** Previous session ID for chaining */
  previousSessionId?: string;

  // ── Backward-compatible fields ────────────────────────────────────────

  /** User-defined tags e.g. ["auth", "refactor"] */
  tags?: string[];
  /** Arbitrary key-value metadata e.g. {"branch": "feature/auth"} */
  labels?: Record<string, string>;
  /** Root session ID of this branch */
  branchRootId?: string;
  /** Parent session ID this was branched from */
  branchedFrom?: string;
  /** IDs of child sessions branched from this one */
  childSessionIds?: string[];
  /** Times this session has been compacted */
  compactionCount?: number;
  /** Approximate total tokens consumed */
  totalTokens?: number;
}

export interface SessionStoreIndex {
  version: number;
  sessions: SessionEntry[];
  maxSessions: number;
}

// ── SessionStats (aggregated analytics) ─────────────────────────────────────

export interface SessionStats {
  totalSessions: number;
  byMode: Record<SessionMode, number>;
  byStatus: Record<SessionStatus, number>;
  totalFilesTouched: number;
  totalActionsApplied: number;
  totalActionsRejected: number;
  totalPendingTasks: number;
  averageSessionAgeMs: number;
  mostActiveWorkspace?: string;
  tagCounts: Record<string, number>;
}

// ── Constants ──────────────────────────────────────────────────────────────

const TRANSCRIPT_CAP = 60;

// ── SQLite Row Mapping ─────────────────────────────────────────────────────

interface SessionRow {
  id: string;
  workspace_path: string;
  workspace_key: string;
  mode: string;
  status: string;
  summary: string;
  last_goal: string;
  all_goals_json: string;
  touched_files_json: string;
  applied_actions: number;
  rejected_actions: number;
  transcript_json: string;
  pending_tasks_json: string;
  last_agent_response: string;
  created_at: string;
  updated_at: string;
  previous_session_id: string | null;
  tags_json: string;
  labels_json: string;
  branch_root_id: string | null;
  branched_from: string | null;
  child_session_ids_json: string;
  compaction_count: number;
  total_tokens: number;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSessionEntry(row: SessionRow): SessionEntry {
  return {
    id: row.id,
    workspacePath: row.workspace_path,
    mode: row.mode as SessionMode,
    status: row.status as SessionStatus,
    summary: row.summary ?? "",
    lastGoal: row.last_goal ?? "",
    allGoals: safeJsonParse<string[]>(row.all_goals_json, []),
    touchedFiles: safeJsonParse<string[]>(row.touched_files_json, []),
    appliedActions: row.applied_actions ?? 0,
    rejectedActions: row.rejected_actions ?? 0,
    transcript: safeJsonParse<TranscriptMessage[]>(row.transcript_json, []),
    pendingTasks: safeJsonParse<string[]>(row.pending_tasks_json, []),
    lastAgentResponse: row.last_agent_response ?? "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    previousSessionId: row.previous_session_id ?? undefined,
    tags: safeJsonParse<string[]>(row.tags_json, []),
    labels: safeJsonParse<Record<string, string>>(row.labels_json, {}),
    branchRootId: row.branch_root_id ?? undefined,
    branchedFrom: row.branched_from ?? undefined,
    childSessionIds: safeJsonParse<string[]>(row.child_session_ids_json, []),
    compactionCount: row.compaction_count ?? 0,
    totalTokens: row.total_tokens ?? 0,
  };
}

function generateSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `sess_${ts}_${rand}`;
}

function now(): string {
  return new Date().toISOString();
}

function getLegacyStoreDir(): string {
  return path.join(getConfigDir(), "sessions");
}

// ── Public API ─────────────────────────────────────────────────────────────

export function listSessions(
  workspacePath?: string,
  limit = 20,
): SessionEntry[] {
  const db = getMemoryDb();
  if (workspacePath) {
    const wsKey = normalizeWorkspacePath(workspacePath);
    const rows = db
      .query<SessionRow, [string, number]>(
        `SELECT * FROM sessions WHERE workspace_key = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(wsKey, limit);
    return rows.map(rowToSessionEntry);
  }
  const rows = db
    .query<SessionRow, [number]>(
      `SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
    )
    .all(limit);
  return rows.map(rowToSessionEntry);
}

export function getSession(id: string): SessionEntry | undefined {
  const db = getMemoryDb();
  const row = db
    .query<SessionRow, [string]>(`SELECT * FROM sessions WHERE id = ?`)
    .get(id);
  return row ? rowToSessionEntry(row) : undefined;
}

export function getMostRecentSession(
  workspacePath?: string,
): SessionEntry | undefined {
  return listSessions(workspacePath, 1)[0];
}

export function createSession(input: {
  workspacePath: string;
  mode: SessionMode;
  goal: string;
  previousSessionId?: string;
}): SessionEntry {
  const ts = now();
  const entry: SessionEntry = {
    id: generateSessionId(),
    workspacePath: path.resolve(input.workspacePath),
    mode: input.mode,
    status: "active",
    summary: "",
    lastGoal: input.goal,
    allGoals: [input.goal],
    touchedFiles: [],
    appliedActions: 0,
    rejectedActions: 0,
    transcript: [],
    pendingTasks: [],
    lastAgentResponse: "",
    createdAt: ts,
    updatedAt: ts,
    previousSessionId: input.previousSessionId,
    tags: [],
    labels: {},
    childSessionIds: [],
    compactionCount: 0,
    totalTokens: 0,
  };

  const db = getMemoryDb();
  const tx = db.transaction(() => {
    upsertSessionRowAndFts(db, entry);
  });
  tx();

  return entry;
}

export function updateSession(
  id: string,
  patch: Partial<Omit<SessionEntry, "id" | "createdAt">>,
  actions?: readonly ActionLog[],
): SessionEntry | undefined {
  const db = getMemoryDb();
  let updated: SessionEntry | undefined;

  const tx = db.transaction(() => {
    const existingRow = db
      .query<SessionRow, [string]>(`SELECT * FROM sessions WHERE id = ?`)
      .get(id);
    if (!existingRow) return;

    const entry = rowToSessionEntry(existingRow);

    let nextTranscript = entry.transcript;
    if (patch.transcript) {
      nextTranscript = [...entry.transcript, ...patch.transcript].slice(-TRANSCRIPT_CAP);
    }

    let nextAllGoals = patch.allGoals ? [...patch.allGoals] : [...entry.allGoals];
    if (patch.lastGoal && !nextAllGoals.includes(patch.lastGoal)) {
      nextAllGoals.push(patch.lastGoal);
    }

    const updatedAt = now();
    updated = {
      ...entry,
      ...patch,
      transcript: nextTranscript,
      allGoals: nextAllGoals,
      updatedAt,
    };

    upsertSessionRowAndFts(db, updated);

    if (actions) {
      db.query(
        `INSERT OR REPLACE INTO session_actions (session_id, actions_json, updated_at) VALUES (?, ?, ?)`,
      ).run(id, JSON.stringify(actions), updatedAt);
    }
  });

  tx();
  return updated;
}

export function appendTranscript(
  id: string,
  messages: TranscriptMessage[],
): void {
  if (messages.length === 0) return;
  const db = getMemoryDb();
  const tx = db.transaction(() => {
    const row = db
      .query<{ transcript_json: string }, [string]>(
        `SELECT transcript_json FROM sessions WHERE id = ?`,
      )
      .get(id);
    if (!row) return;
    const current = safeJsonParse<TranscriptMessage[]>(row.transcript_json, []);
    const merged = [...current, ...messages].slice(-TRANSCRIPT_CAP);
    db.query(`UPDATE sessions SET transcript_json = ?, updated_at = ? WHERE id = ?`).run(
      JSON.stringify(merged),
      now(),
      id,
    );
  });
  tx();
}

function scoreEntryTextMatch(entry: SessionEntry, rawQuery: string): number {
  const q = rawQuery.toLowerCase().trim();
  if (!q) return 10;

  let score = 0;
  const tokens = q.split(/\W+/).filter((w) => w.length > 2);
  const goal = entry.lastGoal.toLowerCase();
  const summary = (entry.summary ?? "").toLowerCase();

  if (goal.includes(q)) score += 50;
  if (summary.includes(q)) score += 30;
  for (const t of tokens) {
    if (goal.includes(t)) score += 20;
    if (summary.includes(t)) score += 10;
    if (entry.tags?.some((tag) => tag.toLowerCase().includes(t) || t.includes(tag.toLowerCase()))) {
      score += 25;
    }
    if (entry.touchedFiles.some((f) => f.toLowerCase().includes(t) || t.includes(f.toLowerCase()))) {
      score += 8;
    }
    for (const g of entry.allGoals ?? []) {
      if (g.toLowerCase().includes(t)) score += 5;
    }
  }

  const ageDays = (Date.now() - new Date(entry.updatedAt).getTime()) / 86_400_000;
  if (ageDays < 1) score += 10;
  else if (ageDays < 7) score += 5;
  else if (ageDays < 30) score += 2;

  return score;
}

export function searchSessions(
  query: string,
  opts?: {
    workspacePath?: string;
    limit?: number;
    mode?: string;
    status?: string;
    tags?: string[];
    since?: string;
    until?: string;
  },
): { entry: SessionEntry; score: number }[] {
  const { workspacePath, limit = 10, mode, status, tags, since, until } = opts ?? {};
  const db = getMemoryDb();

  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (workspacePath) {
    whereClauses.push("s.workspace_key = ?");
    params.push(normalizeWorkspacePath(workspacePath));
  }
  if (mode) {
    whereClauses.push("s.mode = ?");
    params.push(mode);
  }
  if (status) {
    whereClauses.push("s.status = ?");
    params.push(status);
  }
  if (since) {
    whereClauses.push("s.updated_at >= ?");
    params.push(new Date(since).toISOString());
  }
  if (until) {
    whereClauses.push("s.updated_at <= ?");
    params.push(new Date(until).toISOString());
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const candidateMap = new Map<string, { entry: SessionEntry; ftsBonus: number }>();

  const runFts = (matchExpr: string) => {
    const ftsSql = `
      SELECT s.*, bm25(sessions_fts) AS rank
      FROM sessions_fts
      JOIN sessions s ON s.id = sessions_fts.session_id
      ${whereSql ? `${whereSql} AND` : "WHERE"} sessions_fts MATCH ?
      ORDER BY rank ASC, s.updated_at DESC
      LIMIT ?
    `;
    const rows = db
      .query<SessionRow & { rank: number }, Array<string | number>>(ftsSql)
      .all(...params, matchExpr, Math.max(limit * 4, 40));
    for (const r of rows) {
      if (!candidateMap.has(r.id)) {
        const entry = rowToSessionEntry(r);
        const ftsBonus = Math.max(5, Math.round(25 / (1 + Math.abs(r.rank ?? 0))));
        candidateMap.set(r.id, { entry, ftsBonus });
      }
    }
  };

  const trimmed = query.trim();
  if (trimmed) {
    const andExpr = buildSafeFtsMatchQuery(trimmed, "AND");
    if (andExpr) {
      try {
        runFts(andExpr);
      } catch {
        // fallback below
      }
      if (candidateMap.size < limit) {
        const orExpr = buildSafeFtsMatchQuery(trimmed, "OR");
        if (orExpr && orExpr !== andExpr) {
          try {
            runFts(orExpr);
          } catch {
            // fallback below
          }
        }
      }
    }

    // Fallback substring LIKE match for short tokens or special symbols
    if (candidateMap.size < limit) {
      const likePat = `%${trimmed.toLowerCase()}%`;
      const likeSql = `
        SELECT s.*
        FROM sessions s
        ${whereSql ? `${whereSql} AND` : "WHERE"} (
          LOWER(s.last_goal) LIKE ?
          OR LOWER(s.summary) LIKE ?
          OR LOWER(s.all_goals_json) LIKE ?
          OR LOWER(s.touched_files_json) LIKE ?
          OR LOWER(s.tags_json) LIKE ?
        )
        ORDER BY s.updated_at DESC
        LIMIT ?
      `;
      const rows = db
        .query<SessionRow, Array<string | number>>(likeSql)
        .all(...params, likePat, likePat, likePat, likePat, likePat, Math.max(limit * 4, 40));
      for (const r of rows) {
        if (!candidateMap.has(r.id)) {
          candidateMap.set(r.id, { entry: rowToSessionEntry(r), ftsBonus: 0 });
        }
      }
    }
  } else {
    const allSql = `SELECT s.* FROM sessions s ${whereSql} ORDER BY s.updated_at DESC LIMIT ?`;
    const rows = db
      .query<SessionRow, Array<string | number>>(allSql)
      .all(...params, Math.max(limit * 4, 40));
    for (const r of rows) {
      candidateMap.set(r.id, { entry: rowToSessionEntry(r), ftsBonus: 0 });
    }
  }

  const scored: { entry: SessionEntry; score: number }[] = [];
  for (const { entry, ftsBonus } of candidateMap.values()) {
    if (tags && tags.length > 0) {
      const entryTags = (entry.tags ?? []).map((t) => t.toLowerCase());
      if (!tags.some((t) => entryTags.includes(t.toLowerCase()))) continue;
    }

    const baseScore = scoreEntryTextMatch(entry, trimmed);
    const totalScore = trimmed ? baseScore + ftsBonus : baseScore;
    if (totalScore > 0) {
      scored.push({ entry, score: totalScore });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return new Date(b.entry.updatedAt).getTime() - new Date(a.entry.updatedAt).getTime();
  });

  return scored.slice(0, limit);
}

export function deleteSession(id: string): boolean {
  const db = getMemoryDb();
  let removed = false;
  const tx = db.transaction(() => {
    db.query(`DELETE FROM sessions_fts WHERE session_id = ?`).run(id);
    const res = db.query(`DELETE FROM sessions WHERE id = ?`).run(id);
    removed = res.changes > 0;
  });
  tx();

  try {
    const legacyPath = path.join(getLegacyStoreDir(), `${id}.json`);
    if (fs.existsSync(legacyPath)) {
      fs.unlinkSync(legacyPath);
    }
  } catch {
    // ignore legacy cleanup errors
  }

  return removed;
}

export function clearAllSessions(): number {
  const db = getMemoryDb();
  const countRow = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM sessions`).get();
  const count = countRow?.cnt ?? 0;

  const tx = db.transaction(() => {
    db.exec(`DELETE FROM session_actions; DELETE FROM sessions_fts; DELETE FROM sessions;`);
  });
  tx();

  const legacyDir = getLegacyStoreDir();
  if (fs.existsSync(legacyDir)) {
    try {
      for (const file of fs.readdirSync(legacyDir)) {
        if (file.endsWith(".json") && file !== "index.json") {
          try {
            fs.unlinkSync(path.join(legacyDir, file));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return count;
}

export function readSessionActions(id: string): ActionLog[] {
  const db = getMemoryDb();
  const row = db
    .query<{ actions_json: string }, [string]>(
      `SELECT actions_json FROM session_actions WHERE session_id = ?`,
    )
    .get(id);

  const reviveActions = (raw: string): ActionLog[] => {
    const parsed = JSON.parse(raw) as Array<Omit<ActionLog, "timestamp"> & { timestamp: string | Date }>;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((a) => ({
      ...a,
      timestamp: a.timestamp instanceof Date ? a.timestamp : new Date(a.timestamp),
    }));
  };

  if (row) {
    try {
      return reviveActions(row.actions_json);
    } catch {
      return [];
    }
  }

  const legacyFile = path.join(getLegacyStoreDir(), `${id}.json`);
  if (!fs.existsSync(legacyFile)) return [];
  try {
    return reviveActions(fs.readFileSync(legacyFile, "utf8"));
  } catch {
    return [];
  }
}

export function getSessionStats(workspacePath?: string): SessionStats {
  const sessions = listSessions(workspacePath, 100_000);
  const byMode: Record<SessionMode, number> = { agent: 0, ask: 0, plan: 0, multi: 0, auto: 0 };
  const byStatus: Record<SessionStatus, number> = { active: 0, completed: 0, interrupted: 0 };
  const tagCounts: Record<string, number> = {};
  const workspaceCounts: Record<string, { count: number; displayPath: string }> = {};
  let totalFiles = 0;
  let totalApplied = 0;
  let totalRejected = 0;
  let totalPending = 0;
  let totalAge = 0;
  const currentMs = Date.now();

  for (const s of sessions) {
    byMode[s.mode] = (byMode[s.mode] ?? 0) + 1;
    byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    totalFiles += s.touchedFiles.length;
    totalApplied += s.appliedActions;
    totalRejected += s.rejectedActions;
    totalPending += s.pendingTasks?.length ?? 0;
    totalAge += currentMs - new Date(s.updatedAt).getTime();

    const wsKey = normalizeWorkspacePath(s.workspacePath);
    const existingWs = workspaceCounts[wsKey];
    if (existingWs) {
      existingWs.count += 1;
    } else {
      workspaceCounts[wsKey] = { count: 1, displayPath: path.resolve(s.workspacePath) };
    }

    for (const tag of s.tags ?? []) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
  }

  let mostActive: string | undefined;
  let mostActiveCount = 0;
  for (const info of Object.values(workspaceCounts)) {
    if (info.count > mostActiveCount) {
      mostActiveCount = info.count;
      mostActive = info.displayPath;
    }
  }

  return {
    totalSessions: sessions.length,
    byMode,
    byStatus,
    totalFilesTouched: totalFiles,
    totalActionsApplied: totalApplied,
    totalActionsRejected: totalRejected,
    totalPendingTasks: totalPending,
    averageSessionAgeMs: sessions.length > 0 ? Math.round(totalAge / sessions.length) : 0,
    mostActiveWorkspace: mostActive,
    tagCounts,
  };
}

export function flushSessionStore(): void {
  checkpointAllMemoryDbs();
}

export function _resetSessionStoreCache(): void {
  disposeAllGoalSettleTimers();
  closeAllMemoryDbs();
  resetSessionStoreCache();
}

import { Database } from "bun:sqlite";
import fs from "fs";
import path from "path";
import { getConfigDir } from "../ai/config-loader";
import { logAndContinue } from "../core/logger";
import type { SessionEntry } from "./store";

const _dbs = new Map<string, Database>();
let _exitHookRegistered = false;

export function normalizeWorkspacePath(inputPath: string): string {
  let resolved = path.resolve(inputPath);
  const parsedRoot = path.parse(resolved).root;
  if (resolved.length > parsedRoot.length) {
    resolved = resolved.replace(/[\\/]+$/, "");
  }
  if (process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(resolved)) {
    if (/^[A-Za-z]:/.test(resolved)) {
      resolved = resolved[0]!.toLowerCase() + resolved.slice(1);
    }
    resolved = resolved.replace(/\\/g, "/");
  }
  return resolved;
}

export function getMemoryDbPath(): string {
  return path.join(getConfigDir(), "memory.db");
}

function registerExitHook(): void {
  if (_exitHookRegistered) return;
  _exitHookRegistered = true;
  process.once("exit", () => {
    closeAllMemoryDbs();
  });
}

function runMigrationV1(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      workspace_path TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      last_goal TEXT NOT NULL DEFAULT '',
      all_goals_json TEXT NOT NULL DEFAULT '[]',
      touched_files_json TEXT NOT NULL DEFAULT '[]',
      applied_actions INTEGER NOT NULL DEFAULT 0,
      rejected_actions INTEGER NOT NULL DEFAULT 0,
      transcript_json TEXT NOT NULL DEFAULT '[]',
      pending_tasks_json TEXT NOT NULL DEFAULT '[]',
      last_agent_response TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      previous_session_id TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      labels_json TEXT NOT NULL DEFAULT '{}',
      branch_root_id TEXT,
      branched_from TEXT,
      child_session_ids_json TEXT NOT NULL DEFAULT '[]',
      compaction_count INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_workspace_updated
      ON sessions (workspace_key, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_status_workspace_updated
      ON sessions (status, workspace_key, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated
      ON sessions (updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
      session_id UNINDEXED,
      workspace_key UNINDEXED,
      summary,
      last_goal,
      all_goals,
      touched_files,
      tags,
      tokenize='porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS session_actions (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      actions_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS action_index (
      action_id TEXT PRIMARY KEY,
      session_id TEXT,
      workspace_key TEXT,
      type TEXT NOT NULL,
      target_path TEXT,
      status TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      summary TEXT,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_action_index_ts
      ON action_index (timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_action_index_path_ts
      ON action_index (target_path, timestamp DESC);

    CREATE TABLE IF NOT EXISTS indexed_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_key TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      abs_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      file_type TEXT NOT NULL,
      indexed_at TEXT NOT NULL,
      UNIQUE(workspace_key, rel_path)
    );

    CREATE INDEX IF NOT EXISTS idx_indexed_files_workspace
      ON indexed_files (workspace_key, rel_path);

    CREATE TABLE IF NOT EXISTS file_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES indexed_files(id) ON DELETE CASCADE,
      workspace_key TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      symbol_hint TEXT,
      content TEXT NOT NULL,
      token_estimate INTEGER NOT NULL,
      embedding BLOB,
      embedding_model TEXT,
      embedding_dim INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_file_chunks_workspace
      ON file_chunks (workspace_key, rel_path);
    CREATE INDEX IF NOT EXISTS idx_file_chunks_file_id
      ON file_chunks (file_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS file_chunks_fts USING fts5(
      chunk_id UNINDEXED,
      workspace_key UNINDEXED,
      rel_path,
      symbol_hint,
      content,
      tokenize='porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS user_memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('global', 'workspace')),
      workspace_key TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL CHECK(category IN ('preference', 'workflow', 'architecture', 'tech_stack', 'constraint', 'fact')),
      canonical_key TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.85,
      source_session_id TEXT,
      embedding BLOB,
      embedding_model TEXT,
      embedding_dim INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'deleted')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_accessed_at TEXT,
      access_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_user_memories_lookup
      ON user_memories (status, scope, workspace_key, canonical_key);
    CREATE INDEX IF NOT EXISTS idx_user_memories_updated
      ON user_memories (status, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS user_memories_fts USING fts5(
      memory_id UNINDEXED,
      scope UNINDEXED,
      workspace_key UNINDEXED,
      category,
      canonical_key,
      content,
      tokenize='porter unicode61'
    );
  `);
}

function runMigrationV2(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_goals (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      title TEXT NOT NULL,
      details TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'active', 'completed', 'blocked', 'cancelled')),
      order_index INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS session_goal_steps (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES session_goals(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'active', 'completed', 'blocked', 'cancelled')),
      order_index INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_session_goals_session
      ON session_goals(session_id, order_index ASC, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_session_goals_workspace
      ON session_goals(workspace_root, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_goal_steps_goal
      ON session_goal_steps(goal_id, order_index ASC);
  `);
}

function addColumnIfMissing(
  db: Database,
  table: string,
  column: string,
  definitionSql: string,
): void {
  const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql}`);
  }
}

function runMigrationV3(db: Database): void {
  addColumnIfMissing(db, "sessions", "working_state_json", "TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing(db, "session_goals", "source", "TEXT NOT NULL DEFAULT 'user'");

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_number INTEGER NOT NULL,
      mode TEXT NOT NULL,
      user_prompt TEXT NOT NULL,
      artifact_trace TEXT NOT NULL DEFAULT '',
      assistant_response TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_turns_session
      ON session_turns(session_id, turn_number ASC);
  `);
}

function runMigrationV4(db: Database): void {
  addColumnIfMissing(db, "session_goals", "source", "TEXT NOT NULL DEFAULT 'auto'");
  addColumnIfMissing(db, "session_goals", "batch_id", "TEXT");
  addColumnIfMissing(db, "session_goals", "archived_at", "TEXT");
  addColumnIfMissing(db, "session_goals", "is_paused", "INTEGER NOT NULL DEFAULT 0");

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_goals_active
      ON session_goals(session_id, archived_at, order_index ASC, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_session_goals_batch
      ON session_goals(session_id, batch_id, archived_at);
  `);
}

function ensureSchema(db: Database): void {
  const row = db
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    )
    .get();

  let currentVersion = 0;
  if (row) {
    const vRow = db
      .query<{ v: number | null }, []>(`SELECT MAX(version) AS v FROM schema_migrations`)
      .get();
    currentVersion = vRow?.v ?? 0;
  }

  if (currentVersion < 1) {
    const tx = db.transaction(() => {
      runMigrationV1(db);
      db.query(`INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)`).run(
        new Date().toISOString(),
      );
    });
    tx();
  }

  if (currentVersion < 2) {
    const tx = db.transaction(() => {
      runMigrationV2(db);
      db.query(`INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)`).run(
        new Date().toISOString(),
      );
    });
    tx();
  }

  if (currentVersion < 3) {
    const tx = db.transaction(() => {
      runMigrationV3(db);
      db.query(`INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (3, ?)`).run(
        new Date().toISOString(),
      );
    });
    tx();
  }

  if (currentVersion < 4) {
    const tx = db.transaction(() => {
      runMigrationV4(db);
      db.query(`INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?)`).run(
        new Date().toISOString(),
      );
    });
    tx();
  }
}

export function getMetaFlag(db: Database, key: string): string | undefined {
  const row = db.query<{ value: string }, [string]>(`SELECT value FROM meta WHERE key = ?`).get(key);
  return row?.value;
}

export function setMetaFlag(db: Database, key: string, value: string): void {
  db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(key, value);
}

export function upsertSessionRowAndFts(db: Database, entry: SessionEntry): void {
  const workspaceKey = normalizeWorkspacePath(entry.workspacePath);
  db.query(
    `INSERT INTO sessions (
      id, workspace_path, workspace_key, mode, status, summary, last_goal,
      all_goals_json, touched_files_json, applied_actions, rejected_actions,
      transcript_json, pending_tasks_json, last_agent_response, created_at,
      updated_at, previous_session_id, tags_json, labels_json, branch_root_id,
      branched_from, child_session_ids_json, compaction_count, total_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_path = excluded.workspace_path,
      workspace_key = excluded.workspace_key,
      mode = excluded.mode,
      status = excluded.status,
      summary = excluded.summary,
      last_goal = excluded.last_goal,
      all_goals_json = excluded.all_goals_json,
      touched_files_json = excluded.touched_files_json,
      applied_actions = excluded.applied_actions,
      rejected_actions = excluded.rejected_actions,
      transcript_json = excluded.transcript_json,
      pending_tasks_json = excluded.pending_tasks_json,
      last_agent_response = excluded.last_agent_response,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      previous_session_id = excluded.previous_session_id,
      tags_json = excluded.tags_json,
      labels_json = excluded.labels_json,
      branch_root_id = excluded.branch_root_id,
      branched_from = excluded.branched_from,
      child_session_ids_json = excluded.child_session_ids_json,
      compaction_count = excluded.compaction_count,
      total_tokens = excluded.total_tokens`,
  ).run(
    entry.id,
    path.resolve(entry.workspacePath),
    workspaceKey,
    entry.mode,
    entry.status,
    entry.summary ?? "",
    entry.lastGoal ?? "",
    JSON.stringify(entry.allGoals ?? [entry.lastGoal ?? ""]),
    JSON.stringify(entry.touchedFiles ?? []),
    entry.appliedActions ?? 0,
    entry.rejectedActions ?? 0,
    JSON.stringify(entry.transcript ?? []),
    JSON.stringify(entry.pendingTasks ?? []),
    entry.lastAgentResponse ?? "",
    entry.createdAt,
    entry.updatedAt,
    entry.previousSessionId ?? null,
    JSON.stringify(entry.tags ?? []),
    JSON.stringify(entry.labels ?? {}),
    entry.branchRootId ?? null,
    entry.branchedFrom ?? null,
    JSON.stringify(entry.childSessionIds ?? []),
    entry.compactionCount ?? 0,
    entry.totalTokens ?? 0,
  );

  db.query(`DELETE FROM sessions_fts WHERE session_id = ?`).run(entry.id);
  db.query(
    `INSERT INTO sessions_fts (session_id, workspace_key, summary, last_goal, all_goals, touched_files, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.id,
    workspaceKey,
    entry.summary ?? "",
    entry.lastGoal ?? "",
    (entry.allGoals ?? []).join(" "),
    (entry.touchedFiles ?? []).join(" "),
    (entry.tags ?? []).join(" "),
  );
}

function migrateLegacySessionsIfNeeded(db: Database, configDir: string): void {
  if (getMetaFlag(db, "legacy_json_migrated") === "1") return;

  const sessionsDir = path.join(configDir, "sessions");
  const indexPath = path.join(sessionsDir, "index.json");

  if (!fs.existsSync(indexPath)) {
    setMetaFlag(db, "legacy_json_migrated", "1");
    return;
  }

  try {
    const raw = fs.readFileSync(indexPath, "utf8");
    const parsed = JSON.parse(raw) as { sessions?: SessionEntry[] };
    const entries = Array.isArray(parsed?.sessions) ? parsed.sessions : [];

    const tx = db.transaction(() => {
      for (const s of entries) {
        if (!s || typeof s.id !== "string" || !s.workspacePath) continue;
        const normalized: SessionEntry = {
          ...s,
          summary: s.summary ?? "",
          lastGoal: s.lastGoal ?? "",
          allGoals: Array.isArray(s.allGoals) ? s.allGoals : [s.lastGoal ?? ""],
          touchedFiles: Array.isArray(s.touchedFiles) ? s.touchedFiles : [],
          appliedActions: typeof s.appliedActions === "number" ? s.appliedActions : 0,
          rejectedActions: typeof s.rejectedActions === "number" ? s.rejectedActions : 0,
          transcript: Array.isArray(s.transcript) ? s.transcript.slice(-60) : [],
          pendingTasks: Array.isArray(s.pendingTasks) ? s.pendingTasks : [],
          lastAgentResponse: s.lastAgentResponse ?? "",
          createdAt: s.createdAt ?? new Date().toISOString(),
          updatedAt: s.updatedAt ?? new Date().toISOString(),
          tags: Array.isArray(s.tags) ? s.tags : [],
          labels: s.labels && typeof s.labels === "object" ? s.labels : {},
          childSessionIds: Array.isArray(s.childSessionIds) ? s.childSessionIds : [],
          compactionCount: typeof s.compactionCount === "number" ? s.compactionCount : 0,
          totalTokens: typeof s.totalTokens === "number" ? s.totalTokens : 0,
        };

        const existing = db.query<{ id: string }, [string]>(`SELECT id FROM sessions WHERE id = ?`).get(normalized.id);
        if (!existing) {
          upsertSessionRowAndFts(db, normalized);
        }

        const legacyActionsFile = path.join(sessionsDir, `${normalized.id}.json`);
        if (fs.existsSync(legacyActionsFile)) {
          try {
            const actRaw = fs.readFileSync(legacyActionsFile, "utf8");
            const actParsed = JSON.parse(actRaw);
            if (Array.isArray(actParsed)) {
              db.query(
                `INSERT OR IGNORE INTO session_actions (session_id, actions_json, updated_at) VALUES (?, ?, ?)`,
              ).run(normalized.id, JSON.stringify(actParsed), normalized.updatedAt);
            }
          } catch (actErr) {
            logAndContinue("session-db", actErr, {
              phase: "legacy-session-actions-migration",
              sessionId: normalized.id,
            });
          }
        }
      }
      setMetaFlag(db, "legacy_json_migrated", "1");
    });

    tx();
  } catch (err) {
    logAndContinue("session-db", err, {
      phase: "legacy-index-migration",
      indexPath,
    });
    setMetaFlag(db, "legacy_json_migrated", "1");
  }
}

export function getMemoryDb(explicitConfigDir?: string): Database {
  const configDir = explicitConfigDir ? path.resolve(explicitConfigDir) : getConfigDir();
  const dbPath = path.join(configDir, "memory.db");
  const existing = _dbs.get(dbPath);
  if (existing) {
    return existing;
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
  `);

  ensureSchema(db);
  migrateLegacySessionsIfNeeded(db, configDir);

  _dbs.set(dbPath, db);
  registerExitHook();
  return db;
}

export function checkpointAllMemoryDbs(): void {
  for (const db of _dbs.values()) {
    try {
      db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // ignore if busy or already closed
    }
  }
}

function closeSingleDb(db: Database): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // ignore checkpoint errors
  }
  try {
    db.close(true);
    return;
  } catch {
    // Retry after forcing synchronous GC of lingering statement wrappers
  }
  try {
    if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
      Bun.gc(true);
    }
    db.close(false);
  } catch {
    // ignore close error
  }
}

export function closeMemoryDb(dbPath?: string): void {
  const target = dbPath ? path.resolve(dbPath) : getMemoryDbPath();
  const db = _dbs.get(target);
  if (!db) return;
  _dbs.delete(target);
  closeSingleDb(db);
}

export function closeAllMemoryDbs(): void {
  for (const [, db] of _dbs) {
    closeSingleDb(db);
  }
  _dbs.clear();
}

/**
 * Sanitize an arbitrary developer query into safe FTS5 terms (AND or OR joined),
 * stripping operators (`"`, `*`, `:`, `-`, `(`, `)`, `^`, `/`, `.`) so queries
 * like `session/store.ts:142` or `SQLITE_BUSY` never throw `fts5: syntax error`.
 */
export function buildSafeFtsMatchQuery(rawQuery: string, operator: "AND" | "OR" = "AND"): string | null {
  const tokens = rawQuery
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^_+|_+$/g, ""))
    .filter((t) => t.length >= 2);

  const unique = [...new Set(tokens)];
  if (unique.length === 0) return null;

  return unique.map((t) => `"${t.replace(/"/g, "")}"*`).join(` ${operator} `);
}

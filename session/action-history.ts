import fs from "fs";
import path, { join } from "path";
import type { ActionLog } from "../modes/agent/types";
import { errorLogger } from "../core/logger";
import { getConfigDir } from "../config/index.ts";
import { getMemoryDb, getMetaFlag, normalizeWorkspacePath, setMetaFlag } from "./db.ts";

export interface PersistentActionEntry {
  globalActionId: string;
  sessionId: string;
  workspacePath: string;
  timestamp: string;
  action: ActionLog;
}

function makeActionIndexKey(sessionId: string, actionId: string): string {
  return `${sessionId}:${actionId}`;
}

export class ActionHistoryManager {
  private static get historyDir(): string {
    return join(getConfigDir(), "history");
  }
  private static get historyFile(): string {
    return join(ActionHistoryManager.historyDir, "actions.jsonl");
  }
  private static recordedKeys = new Set<string>();
  private static readonly MAX_TRACKED_KEYS = 5000;

  private static ensureBackfilled(): void {
    const db = getMemoryDb();
    if (getMetaFlag(db, "legacy_actions_migrated") === "1") return;

    const jsonlPath = this.historyFile;
    if (!fs.existsSync(jsonlPath)) {
      setMetaFlag(db, "legacy_actions_migrated", "1");
      return;
    }

    try {
      const text = fs.readFileSync(jsonlPath, "utf8");
      const lines = text.trim().split("\n").filter(Boolean);
      const tx = db.transaction(() => {
        const stmt = db.query(
          `INSERT OR IGNORE INTO action_index (
            action_id, session_id, workspace_key, type, target_path, status, timestamp, summary, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (const line of lines) {
          try {
            const entry = JSON.parse(line) as PersistentActionEntry;
            if (!entry?.action || !entry.sessionId) continue;
            const actionKey = makeActionIndexKey(entry.sessionId, entry.action.id);
            const wsKey = entry.workspacePath ? normalizeWorkspacePath(entry.workspacePath) : "";
            const summary =
              entry.action.details?.binarySummary ??
              entry.action.details?.command ??
              entry.action.details?.toolName ??
              null;

            stmt.run(
              actionKey,
              entry.sessionId,
              wsKey,
              entry.action.type,
              entry.action.path ?? null,
              entry.action.status,
              entry.timestamp,
              summary,
              JSON.stringify(entry),
            );
          } catch {
            // skip malformed JSONL lines
          }
        }
        setMetaFlag(db, "legacy_actions_migrated", "1");
      });
      tx();
    } catch (error) {
      errorLogger.logAndContinue(
        "ActionHistoryManager",
        `Failed to backfill action history into SQLite: ${(error as Error).message}`,
        { error },
      );
      setMetaFlag(db, "legacy_actions_migrated", "1");
    }
  }

  /**
   * Appends an array of approved/applied actions to both persistent actions.jsonl
   * and SQLite `action_index`, deduplicating within a session.
   */
  static async recordGlobalActions(
    sessionId: string,
    workspacePath: string,
    actions: ActionLog[],
  ): Promise<void> {
    if (!actions || actions.length === 0) return;

    const resolvedWs = path.resolve(workspacePath);
    const configKey = path.resolve(getConfigDir());

    const freshActions = actions.filter((action) => {
      const memKey = `${configKey}|${sessionId}:${action.id}`;
      if (this.recordedKeys.has(memKey)) return false;
      if (this.recordedKeys.size >= this.MAX_TRACKED_KEYS) {
        const first = this.recordedKeys.values().next().value;
        if (first !== undefined) this.recordedKeys.delete(first);
      }
      this.recordedKeys.add(memKey);
      return true;
    });

    if (freshActions.length === 0) return;

    const nowIso = new Date().toISOString();
    const entries: PersistentActionEntry[] = freshActions.map((action) => ({
      globalActionId: `act_${crypto.randomUUID()}`,
      sessionId,
      workspacePath: resolvedWs,
      timestamp: nowIso,
      action,
    }));

    try {
      if (!fs.existsSync(this.historyDir)) {
        fs.mkdirSync(this.historyDir, { recursive: true });
      }
      const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
      fs.appendFileSync(this.historyFile, lines, "utf8");
    } catch (error) {
      errorLogger.logAndContinue(
        "ActionHistoryManager",
        `Failed to write persistent action history: ${(error as Error).message}`,
        { error },
      );
    }

    try {
      this.ensureBackfilled();
      const db = getMemoryDb();
      const wsKey = normalizeWorkspacePath(resolvedWs);
      const tx = db.transaction(() => {
        const stmt = db.query(
          `INSERT OR IGNORE INTO action_index (
            action_id, session_id, workspace_key, type, target_path, status, timestamp, summary, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (const entry of entries) {
          const actionKey = makeActionIndexKey(entry.sessionId, entry.action.id);
          const summary =
            entry.action.details?.binarySummary ??
            entry.action.details?.command ??
            entry.action.details?.toolName ??
            null;

          stmt.run(
            actionKey,
            entry.sessionId,
            wsKey,
            entry.action.type,
            entry.action.path ?? null,
            entry.action.status,
            entry.timestamp,
            summary,
            JSON.stringify(entry),
          );
        }
      });
      tx();
    } catch (error) {
      errorLogger.logAndContinue(
        "ActionHistoryManager",
        `Failed to index persistent action history: ${(error as Error).message}`,
        { error },
      );
    }
  }

  /**
   * Retrieves all historical actions across all sessions (newest first).
   */
  static async getGlobalHistory(limit = 500): Promise<PersistentActionEntry[]> {
    try {
      this.ensureBackfilled();
      const db = getMemoryDb();
      const rows = db
        .query<{ payload_json: string }, [number]>(
          `SELECT payload_json FROM action_index ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
        )
        .all(limit);

      const entries: PersistentActionEntry[] = [];
      for (const r of rows) {
        try {
          entries.push(JSON.parse(r.payload_json) as PersistentActionEntry);
        } catch {
          // ignore malformed payload row
        }
      }
      return entries;
    } catch (error) {
      errorLogger.logAndContinue(
        "ActionHistoryManager",
        `Failed to read global history: ${(error as Error).message}`,
        { error },
      );
      return [];
    }
  }

  /**
   * Search historical actions targeting a specific file path across historical boundaries.
   */
  static async searchHistoryByFile(targetPath: string): Promise<PersistentActionEntry[]> {
    try {
      this.ensureBackfilled();
      const db = getMemoryDb();
      const pat = `%${targetPath}%`;
      const rows = db
        .query<{ payload_json: string }, [string, string]>(
          `SELECT payload_json FROM action_index WHERE target_path LIKE ? OR payload_json LIKE ? ORDER BY timestamp DESC, rowid DESC LIMIT 2000`,
        )
        .all(pat, pat);

      const entries: PersistentActionEntry[] = [];
      for (const r of rows) {
        try {
          entries.push(JSON.parse(r.payload_json) as PersistentActionEntry);
        } catch {
          // ignore malformed payload row
        }
      }
      return entries;
    } catch (error) {
      errorLogger.logAndContinue(
        "ActionHistoryManager",
        `Failed to search global history by file: ${(error as Error).message}`,
        { error },
      );
      return [];
    }
  }
}

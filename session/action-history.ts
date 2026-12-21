import fs from "fs";
import { join } from "path";
import type { ActionLog } from "../modes/agent/types";
import { errorLogger } from "../core/logger";
import { getConfigDir } from "../config/index.ts";

export interface PersistentActionEntry {
  globalActionId: string;
  sessionId: string;
  workspacePath: string;
  timestamp: string;
  action: ActionLog;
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

  /**
   * Appends an array of approved/applied actions to the persistent global log.
   * Synchronous append avoids read-modify-write races and deduplicates within a session.
   */
  static async recordGlobalActions(
    sessionId: string,
    workspacePath: string,
    actions: ActionLog[],
  ): Promise<void> {
    if (!actions || actions.length === 0) return;

    const freshActions = actions.filter((action) => {
      const key = `${sessionId}:${action.id}`;
      if (this.recordedKeys.has(key)) return false;
      if (this.recordedKeys.size >= this.MAX_TRACKED_KEYS) {
        const first = this.recordedKeys.values().next().value;
        if (first !== undefined) this.recordedKeys.delete(first);
      }
      this.recordedKeys.add(key);
      return true;
    });

    if (freshActions.length === 0) return;

    try {
      if (!fs.existsSync(this.historyDir)) {
        fs.mkdirSync(this.historyDir, { recursive: true });
      }

      const lines =
        freshActions
          .map((action) => {
            const entry: PersistentActionEntry = {
              globalActionId: `act_${crypto.randomUUID()}`,
              sessionId,
              workspacePath,
              timestamp: new Date().toISOString(),
              action,
            };
            return JSON.stringify(entry);
          })
          .join("\n") + "\n";

      fs.appendFileSync(this.historyFile, lines, "utf8");
    } catch (error) {
      errorLogger.logAndContinue(
        "ActionHistoryManager",
        `Failed to write persistent action history: ${(error as Error).message}`,
        { error },
      );
    }
  }

  /**
   * Retrieves all historical actions across all sessions.
   */
  static async getGlobalHistory(limit = 500): Promise<PersistentActionEntry[]> {
    if (!fs.existsSync(this.historyFile)) return [];

    try {
      const text = fs.readFileSync(this.historyFile, "utf8");
      const lines = text.trim().split("\n").filter(Boolean);
      const entries: PersistentActionEntry[] = [];

      for (const line of lines.slice(-limit)) {
        try {
          entries.push(JSON.parse(line) as PersistentActionEntry);
        } catch {
          // Skip corrupted JSONL line rather than failing the whole history query
        }
      }

      return entries.reverse(); // Return newest first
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
    const history = await this.getGlobalHistory(2000);
    return history.filter(
      (entry) =>
        (entry.action.path && entry.action.path.includes(targetPath)) ||
        JSON.stringify(entry.action).includes(targetPath),
    );
  }
}

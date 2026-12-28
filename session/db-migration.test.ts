import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionHistoryManager } from "./action-history.ts";
import { getMemoryDb, getMemoryDbPath, normalizeWorkspacePath } from "./db.ts";
import { beginSession, markSessionInterrupted } from "./session-manager.ts";
import {
  _resetSessionStoreCache,
  createSession,
  getSession,
  listSessions,
  readSessionActions,
  searchSessions,
  updateSession,
} from "./store.ts";

let tmpRoot = "";
let prevConfigDir: string | undefined;

beforeEach(() => {
  prevConfigDir = process.env["ASTRA_CONFIG_DIR"];
  tmpRoot = mkdtempSync(join(tmpdir(), "astra-db-mig-"));
  process.env["ASTRA_CONFIG_DIR"] = join(tmpRoot, "config");
  _resetSessionStoreCache();
});

afterEach(() => {
  _resetSessionStoreCache();
  if (prevConfigDir === undefined) {
    delete process.env["ASTRA_CONFIG_DIR"];
  } else {
    process.env["ASTRA_CONFIG_DIR"] = prevConfigDir;
  }
  if (tmpRoot && existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("SQLite WAL migration, concurrency, and FTS5 search", () => {
  test("migrates legacy index.json, per-session actions JSON, and actions.jsonl once without deleting backups", async () => {
    const configDir = process.env["ASTRA_CONFIG_DIR"]!;
    const sessionsDir = join(configDir, "sessions");
    const historyDir = join(configDir, "history");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(historyDir, { recursive: true });

    const workspace = join(tmpRoot, "repo-alpha");
    mkdirSync(workspace, { recursive: true });

    const legacyIndex = {
      version: 1,
      sessions: [
        {
          id: "sess-legacy-1",
          workspacePath: workspace,
          mode: "agent",
          status: "completed",
          summary: "Implemented authentication middleware",
          lastGoal: "Add JWT verification",
          allGoals: ["Add JWT verification"],
          touchedFiles: ["src/auth.ts"],
          appliedActions: 1,
          rejectedActions: 0,
          transcript: [
            { role: "user", content: "Add JWT verification", timestamp: "2026-01-01T10:00:00.000Z" },
          ],
          pendingTasks: [],
          lastAgentResponse: "Done",
          createdAt: "2026-01-01T10:00:00.000Z",
          updatedAt: "2026-01-01T10:05:00.000Z",
          tags: ["auth", "security"],
          labels: { ticket: "SEC-12" },
        },
        {
          id: "sess-legacy-2",
          workspacePath: workspace,
          mode: "ask",
          status: "completed",
          summary: "Explained router",
          lastGoal: "Explain router",
          allGoals: ["Explain router"],
          touchedFiles: [],
          appliedActions: 0,
          rejectedActions: 0,
          transcript: [],
          pendingTasks: [],
          lastAgentResponse: "It routes requests.",
          createdAt: "2026-01-02T10:00:00.000Z",
          updatedAt: "2026-01-02T10:02:00.000Z",
        },
      ],
    };

    const indexPath = join(sessionsDir, "index.json");
    const rawLegacyIndex = JSON.stringify(legacyIndex, null, 2);
    writeFileSync(indexPath, rawLegacyIndex, "utf8");

    const sessionActionsPath = join(sessionsDir, "sess-legacy-1.json");
    writeFileSync(
      sessionActionsPath,
      JSON.stringify([
        {
          id: "act-leg-1",
          type: "file_edit",
          path: "src/auth.ts",
          status: "applied",
          timestamp: "2026-01-01T10:03:00.000Z",
          details: {},
          userApproved: true,
        },
      ]),
      "utf8"
    );

    const actionsJsonlPath = join(historyDir, "actions.jsonl");
    writeFileSync(
      actionsJsonlPath,
      JSON.stringify({
        globalActionId: "sess-legacy-1:act-glob-1",
        sessionId: "sess-legacy-1",
        workspacePath: workspace,
        timestamp: "2026-01-01T10:03:00.000Z",
        action: {
          id: "act-glob-1",
          timestamp: "2026-01-01T10:03:00.000Z",
          type: "file_edit",
          path: "src/auth.ts",
          details: {},
          status: "applied",
          userApproved: true,
        },
      }) + "\n",
      "utf8"
    );

    const loaded = getSession("sess-legacy-1");
    expect(loaded).not.toBeNull();
    expect(loaded?.summary).toBe("Implemented authentication middleware");
    expect(loaded?.tags).toEqual(["auth", "security"]);
    expect(loaded?.labels).toEqual({ ticket: "SEC-12" });

    const actions = readSessionActions("sess-legacy-1") as Array<{ id: string }>;
    expect(actions.length).toBe(1);
    expect(actions[0]?.id).toBe("act-leg-1");

    const globalHist = await ActionHistoryManager.getGlobalHistory(20);
    expect(globalHist.some((r) => r.action.id === "act-glob-1")).toBe(true);

    // Legacy files remain intact on disk as backups
    expect(existsSync(indexPath)).toBe(true);
    expect(readFileSync(indexPath, "utf8")).toBe(rawLegacyIndex);
    expect(existsSync(sessionActionsPath)).toBe(true);

    // Cold reopen does not duplicate sessions or overwrite newer DB state
    _resetSessionStoreCache();
    expect(listSessions(workspace).length).toBe(2);
  });

  test("recovers cleanly from malformed legacy index.json without throwing", () => {
    const configDir = process.env["ASTRA_CONFIG_DIR"]!;
    const sessionsDir = join(configDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(sessionsDir, "index.json"), "{ invalid-json ::: [", "utf8");

    const workspace = join(tmpRoot, "repo-bad-legacy");
    mkdirSync(workspace, { recursive: true });

    expect(listSessions(workspace)).toEqual([]);
    const created = createSession({
      workspacePath: workspace,
      mode: "agent",
      goal: "Fresh session after corrupt legacy",
    });
    expect(getSession(created.id)?.lastGoal).toBe("Fresh session after corrupt legacy");
  });

  test("retains over 100 sessions without evicting oldest records", () => {
    const workspace = join(tmpRoot, "repo-many");
    mkdirSync(workspace, { recursive: true });

    const createdIds: string[] = [];
    for (let i = 0; i < 105; i++) {
      const s = createSession({
        workspacePath: workspace,
        mode: "agent",
        goal: `Goal number ${i}`,
      });
      createdIds.push(s.id);
    }

    const all = listSessions(workspace, 200);
    expect(all.length).toBe(105);
    expect(getSession(createdIds[0]!)).not.toBeNull();
    expect(getSession(createdIds[104]!)).not.toBeNull();
  });

  test("handles concurrent multi-connection WAL writes without SQLITE_BUSY", async () => {
    const workspace = join(tmpRoot, "repo-wal");
    mkdirSync(workspace, { recursive: true });

    const db1 = getMemoryDb();
    const journalRow = db1.query("PRAGMA journal_mode;").get() as { journal_mode?: string } | null;
    expect(journalRow?.journal_mode?.toLowerCase()).toBe("wal");

    const db2 = new Database(getMemoryDbPath());
    db2.run("PRAGMA busy_timeout = 5000;");
    db2.run("PRAGMA journal_mode = WAL;");

    const now = new Date().toISOString();
    const writerA = async () => {
      for (let i = 0; i < 20; i++) {
        createSession({
          workspacePath: workspace,
          mode: "agent",
          goal: `Conn1 goal ${i}`,
        });
        await Bun.sleep(1);
      }
    };

    const writerB = async () => {
      const stmt = db2.query(
        `INSERT INTO sessions (id, workspace_path, workspace_key, mode, status, summary, last_goal, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'ask', 'completed', '', ?4, ?5, ?5)`
      );
      const wsKey = normalizeWorkspacePath(workspace);
      for (let i = 0; i < 20; i++) {
        stmt.run(`conn2-${i}`, workspace, wsKey, `Conn2 goal ${i}`, now);
        await Bun.sleep(1);
      }
    };

    try {
      await Promise.all([writerA(), writerB()]);
    } finally {
      db2.close();
    }

    const listed = listSessions(workspace, 100);
    expect(listed.length).toBe(40);
  });

  test("persists interrupted session status across cold cache and DB reopen", () => {
    const workspace = join(tmpRoot, "repo-interrupt");
    mkdirSync(workspace, { recursive: true });

    const started = beginSession({
      workspacePath: workspace,
      mode: "agent",
      goal: "Refactor parser",
      autoResume: false,
    });
    updateSession(started.entry.id, { pendingTasks: ["Finish AST walk", "Run tests"] });
    markSessionInterrupted(started.entry.id);

    _resetSessionStoreCache();

    const reopened = getSession(started.entry.id);
    expect(reopened?.status).toBe("interrupted");
    expect(reopened?.pendingTasks).toEqual(["Finish AST walk", "Run tests"]);
  });

  test("sessions_fts handles paths, line numbers, underscores, and quotes safely", () => {
    const workspace = join(tmpRoot, "repo-fts");
    mkdirSync(workspace, { recursive: true });

    const s1 = createSession({
      workspacePath: workspace,
      mode: "agent",
      goal: 'Fix SQLITE_BUSY in session/store.ts:142 when quoting "foo-bar"',
    });
    updateSession(s1.id, { tags: ["sqlite", "bugfix"] });

    const s2 = createSession({
      workspacePath: workspace,
      mode: "ask",
      goal: "Explain CSS flexbox layout",
    });
    updateSession(s2.id, { tags: ["css"] });

    const byPath = searchSessions("session/store.ts:142", { workspacePath: workspace });
    expect(byPath.length).toBe(1);
    expect(byPath[0]?.entry.tags).toContain("sqlite");

    const bySymbol = searchSessions("SQLITE_BUSY", { workspacePath: workspace });
    expect(bySymbol.length).toBe(1);

    const byQuoted = searchSessions('"foo-bar" OR (unmatched', { workspacePath: workspace });
    expect(byQuoted.length).toBe(1);

    const byTagAndMode = searchSessions("sqlite", {
      workspacePath: workspace,
      mode: "agent",
      tags: ["bugfix"],
    });
    expect(byTagAndMode.length).toBe(1);
  });

  test("normalizeWorkspacePath canonicalizes separators, trailing slashes, and drive casing", () => {
    if (process.platform === "win32") {
      expect(normalizeWorkspacePath("D:\\Projects\\astra-main\\")).toBe(
        normalizeWorkspacePath("d:/Projects/astra-main")
      );
    } else {
      expect(normalizeWorkspacePath("/tmp/astra-main/")).toBe(
        normalizeWorkspacePath("/tmp/astra-main")
      );
    }
  });
});

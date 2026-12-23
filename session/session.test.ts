import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { ActionTracker } from "../modes/agent/action-tracker.ts";
import { ActionHistoryManager } from "./action-history.ts";
import { ProjectContextLoader } from "./project-context.ts";
import {
  beginSession,
  endSession,
  getResumableSession,
  markSessionInterrupted,
  recordAgentMessage,
  recordUserMessage,
} from "./session-manager.ts";
import {
  _resetSessionStoreCache,
  appendTranscript,
  createSession,
  flushSessionStore,
  getSession,
  listSessions,
  updateSession,
} from "./store.ts";

describe("session subsystem", () => {
  let tmpRoot: string;
  let configDir: string;
  let workspaceDir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-session-test-"));
    configDir = path.join(tmpRoot, "config");
    workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    process.env.ASTRA_CONFIG_DIR = configDir;
    _resetSessionStoreCache();
  });

  afterEach(() => {
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) {
      delete process.env.ASTRA_CONFIG_DIR;
    } else {
      process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("store atomic round-trip, corrupted index recovery, and MAX_SESSIONS pruning", () => {
    const first = createSession({
      workspacePath: workspaceDir,
      mode: "agent",
      goal: "initial setup",
    });
    updateSession(first.id, { summary: "done", status: "completed" });
    flushSessionStore();

    const indexPath = path.join(configDir, "sessions", "index.json");
    expect(fs.existsSync(indexPath)).toBe(true);

    _resetSessionStoreCache();
    const reloaded = getSession(first.id);
    expect(reloaded?.lastGoal).toBe("initial setup");
    expect(reloaded?.summary).toBe("done");

    // Corrupted index.json recovers cleanly to empty store
    fs.writeFileSync(indexPath, "{not-valid-json", "utf8");
    _resetSessionStoreCache();
    expect(listSessions(workspaceDir)).toEqual([]);

    // Pruning caps stored sessions at MAX_SESSIONS (100) and deletes evicted action files
    const createdIds: string[] = [];
    for (let i = 0; i < 105; i++) {
      const s = createSession({
        workspacePath: workspaceDir,
        mode: "ask",
        goal: `goal ${i}`,
      });
      if (i === 0) {
        updateSession(s.id, { summary: "oldest" }, []);
      }
      createdIds.push(s.id);
    }
    flushSessionStore();

    const stored = listSessions(workspaceDir, 200);
    expect(stored.length).toBe(100);
    const oldestId = createdIds[0]!;
    expect(getSession(oldestId)).toBeUndefined();
    expect(fs.existsSync(path.join(configDir, "sessions", `${oldestId}.json`))).toBe(false);
  });

  test("SessionStoreCache coalesces debounced transcript writes and flushes on demand", async () => {
    const entry = createSession({
      workspacePath: workspaceDir,
      mode: "ask",
      goal: "debounced transcript test",
    });
    appendTranscript(entry.id, [{ role: "user", content: "hi", timestamp: new Date().toISOString() }]);
    appendTranscript(entry.id, [{ role: "agent", content: "hello", timestamp: new Date().toISOString() }]);

    flushSessionStore();
    _resetSessionStoreCache();

    const loaded = getSession(entry.id);
    expect(loaded?.transcript.map((m) => m.content)).toEqual(["hi", "hello"]);
  });

  test("beginSession, interrupt, auto-resume hydration, and local endSession summary without LLM calls", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = ((..._args: unknown[]) => {
      fetchCalls++;
      throw new Error("Unexpected network/LLM call during local session lifecycle");
    }) as unknown as typeof fetch;

    try {
      const started = beginSession({
        workspacePath: workspaceDir,
        mode: "agent",
        goal: "refactor auth module",
        autoResume: false,
      });
      expect(started.autoResumed).toBe(false);

      recordUserMessage(started.entry.id, "Check token expiry");
      recordAgentMessage(started.entry.id, "Inspecting auth middleware");
      markSessionInterrupted(started.entry.id);

      const resumable = getResumableSession(workspaceDir);
      expect(resumable?.id).toBe(started.entry.id);
      expect(resumable?.status).toBe("interrupted");

      const resumed = beginSession({
        workspacePath: workspaceDir,
        mode: "agent",
        goal: "continue auth work",
        autoResume: true,
      });
      expect(resumed.autoResumed).toBe(true);
      expect(resumed.resumedFrom?.id).toBe(started.entry.id);
      expect(resumed.entry.previousSessionId).toBe(started.entry.id);
      expect(resumed.contextSummary).toContain("[User] Check token expiry");
      expect(resumed.contextSummary).toContain("[Agent] Inspecting auth middleware");

      const tracker = new ActionTracker();
      tracker.log({
        id: "act_auth_1",
        type: "file_modify",
        path: "src/auth.ts",
        details: { before: "a", after: "b" },
        status: "pending",
      });
      tracker.updateStatus("act_auth_1", "approved", true);

      await endSession(resumed.entry.id, tracker, "Updated src/auth.ts token expiry check.");
      const finished = getSession(resumed.entry.id);
      expect(finished?.status).toBe("completed");
      expect(finished?.appliedActions).toBe(1);
      expect(finished?.touchedFiles).toContain("src/auth.ts");
      expect(finished?.summary).toContain("1 modified");
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("ActionHistoryManager appends JSONL, deduplicates per session, orders newest first, and searches by file", async () => {
    const sid = `sess_hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await ActionHistoryManager.recordGlobalActions(sid, workspaceDir, [
      {
        id: "act_1",
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
        type: "file_create",
        path: "src/alpha.ts",
        details: { after: "export const a = 1;" },
        status: "approved",
      },
      {
        id: "act_1",
        timestamp: new Date("2026-01-01T00:00:01.000Z"),
        type: "file_create",
        path: "src/alpha.ts",
        details: { after: "duplicate within batch" },
        status: "approved",
      },
      {
        id: "act_2",
        timestamp: new Date("2026-01-01T00:00:02.000Z"),
        type: "file_modify",
        path: "src/beta.ts",
        details: { before: "1", after: "2" },
        status: "approved",
      },
    ]);

    // Second call with same session + action id must be deduplicated
    await ActionHistoryManager.recordGlobalActions(sid, workspaceDir, [
      {
        id: "act_1",
        timestamp: new Date(),
        type: "file_create",
        path: "src/alpha.ts",
        details: { after: "duplicate across calls" },
        status: "approved",
      },
    ]);

    const all = await ActionHistoryManager.getGlobalHistory(10);
    expect(all.length).toBe(2);
    expect(all[0]?.action.id).toBe("act_2");
    expect(all[1]?.action.id).toBe("act_1");

    const alphaMatches = await ActionHistoryManager.searchHistoryByFile("alpha.ts");
    expect(alphaMatches.length).toBe(1);
    expect(alphaMatches[0]?.action.path).toBe("src/alpha.ts");
  });

  test("ProjectContextLoader finds ASTRA.md up to git root and stops there when absent", () => {
    const parentOutsideRepo = path.join(tmpRoot, "outer");
    const repoRoot = path.join(parentOutsideRepo, "repo");
    const nestedDir = path.join(repoRoot, "packages", "cli");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(parentOutsideRepo, "ASTRA.md"), "PARENT SHOULD NOT BE READ", "utf8");

    expect(ProjectContextLoader.findAndReadContext(nestedDir)).toBeNull();

    fs.writeFileSync(path.join(repoRoot, "ASTRA.md"), "Strict workspace rule", "utf8");
    const loaded = ProjectContextLoader.findAndReadContext(nestedDir);
    expect(loaded).toBe("Strict workspace rule");
    const wrapped = ProjectContextLoader.injectContextBlock(loaded!);
    expect(wrapped).toContain("Strict workspace rule");
  });
});

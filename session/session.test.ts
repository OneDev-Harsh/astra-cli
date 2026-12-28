import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { ActionTracker } from "../modes/agent/action-tracker.ts";
import { ActionHistoryManager } from "./action-history.ts";
import { ProjectContextLoader } from "./project-context.ts";
import {
  beginSession,
  endMultiSession,
  endSession,
  formatSessionLine,
  getResumableSession,
  getSessionHistory,
  markSessionInterrupted,
  recordAgentMessage,
  recordUserMessage,
  removeSession,
} from "./session-manager.ts";
import {
  _resetSessionStoreCache,
  appendTranscript,
  clearAllSessions,
  createSession,
  deleteSession,
  flushSessionStore,
  getMostRecentSession,
  getSession,
  getSessionStats,
  listSessions,
  readSessionActions,
  searchSessions,
  updateSession,
  type TranscriptMessage,
} from "./store.ts";

describe("session subsystem", () => {
  let tmpRoot: string;
  let configDir: string;
  let workspaceDir: string;
  let otherWorkspaceDir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-session-test-"));
    configDir = path.join(tmpRoot, "config");
    workspaceDir = path.join(tmpRoot, "workspace");
    otherWorkspaceDir = path.join(tmpRoot, "other-workspace");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(otherWorkspaceDir, { recursive: true });
    process.env.ASTRA_CONFIG_DIR = configDir;
    _resetSessionStoreCache();
  });

  afterEach(() => {
    delete (globalThis as { __ASTRA_SKIP_AUTO_RESUME__?: boolean }).__ASTRA_SKIP_AUTO_RESUME__;
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) {
      delete process.env.ASTRA_CONFIG_DIR;
    } else {
      process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("store CRUD, metadata/branching persistence, TRANSCRIPT_CAP, allGoals dedup, actions, delete & clear", () => {
    const first = createSession({
      workspacePath: workspaceDir,
      mode: "agent",
      goal: "initial setup",
    });

    const seedActions = [
      {
        id: "a1",
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
        type: "file_create" as const,
        path: "src/app.ts",
        details: { after: "export const ok = true;" },
        status: "approved" as const,
        userApproved: true,
      },
    ];

    const updated = updateSession(
      first.id,
      {
        summary: "done initial",
        status: "completed",
        lastGoal: "initial setup", // duplicate goal should not duplicate allGoals
        tags: ["auth", "setup"],
        labels: { branch: "feat/auth" },
        branchRootId: first.id,
        branchedFrom: "parent_0",
        childSessionIds: ["child_1"],
        compactionCount: 2,
        totalTokens: 1234,
        touchedFiles: ["src/app.ts"],
        appliedActions: 1,
        rejectedActions: 0,
        pendingTasks: ["write docs"],
      },
      seedActions,
    );

    expect(updated?.allGoals).toEqual(["initial setup"]);
    expect(updated?.tags).toEqual(["auth", "setup"]);
    expect(updated?.labels).toEqual({ branch: "feat/auth" });
    expect(updated?.branchRootId).toBe(first.id);
    expect(updated?.branchedFrom).toBe("parent_0");
    expect(updated?.childSessionIds).toEqual(["child_1"]);
    expect(updated?.compactionCount).toBe(2);
    expect(updated?.totalTokens).toBe(1234);

    // Distinct goal gets appended once
    updateSession(first.id, { lastGoal: "add tests" });
    updateSession(first.id, { lastGoal: "add tests" });
    expect(getSession(first.id)?.allGoals).toEqual(["initial setup", "add tests"]);

    // Transcript cap = 60 across updateSession + appendTranscript
    const bulk: TranscriptMessage[] = Array.from({ length: 70 }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "agent",
      content: `msg-${idx}`,
      timestamp: new Date(Date.now() + idx).toISOString(),
    }));
    appendTranscript(first.id, bulk);
    const afterBulk = getSession(first.id);
    expect(afterBulk?.transcript.length).toBe(60);
    expect(afterBulk?.transcript[0]?.content).toBe("msg-10");
    expect(afterBulk?.transcript[59]?.content).toBe("msg-69");

    // Per-session actions round-trip
    flushSessionStore();
    _resetSessionStoreCache();
    const reloaded = getSession(first.id);
    expect(reloaded?.lastGoal).toBe("add tests");
    expect(reloaded?.summary).toBe("done initial");
    expect(reloaded?.tags).toEqual(["auth", "setup"]);
    expect(reloaded?.branchRootId).toBe(first.id);
    expect(reloaded?.compactionCount).toBe(2);

    const actions = readSessionActions(first.id);
    expect(actions.length).toBe(1);
    expect(actions[0]?.path).toBe("src/app.ts");

    // Workspace scoping for listSessions & getMostRecentSession
    const second = createSession({
      workspacePath: otherWorkspaceDir,
      mode: "ask",
      goal: "other workspace question",
    });
    expect(listSessions(workspaceDir).map((s) => s.id)).toEqual([first.id]);
    expect(listSessions(undefined, 10).length).toBe(2);
    expect(getMostRecentSession(otherWorkspaceDir)?.id).toBe(second.id);

    // deleteSession & clearAllSessions
    expect(deleteSession(first.id)).toBe(true);
    expect(getSession(first.id)).toBeUndefined();
    expect(readSessionActions(first.id)).toEqual([]);
    expect(deleteSession("non_existent_id")).toBe(false);

    const cleared = clearAllSessions();
    expect(cleared).toBe(1);
    expect(listSessions()).toEqual([]);
  });

  test("store recovers cleanly from corrupted legacy index.json", () => {
    const sessionsDir = path.join(configDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, "index.json"), "{not-valid-json", "utf8");

    _resetSessionStoreCache();
    expect(listSessions(workspaceDir)).toEqual([]);
  });

  test("searchSessions filters by mode, status, tags, since/until, and workspacePath and computes getSessionStats", () => {
    const s1 = createSession({ workspacePath: workspaceDir, mode: "agent", goal: "fix auth middleware bug" });
    updateSession(s1.id, {
      status: "completed",
      summary: "patched jwt validation",
      tags: ["auth", "security"],
      touchedFiles: ["src/auth.ts"],
      appliedActions: 2,
      rejectedActions: 1,
      pendingTasks: ["deploy"],
      updatedAt: "2026-06-01T10:00:00.000Z",
    });

    const s2 = createSession({ workspacePath: workspaceDir, mode: "ask", goal: "explain auth tokens" });
    updateSession(s2.id, {
      status: "interrupted",
      tags: ["docs"],
    });

    const s3 = createSession({ workspacePath: otherWorkspaceDir, mode: "agent", goal: "auth in other repo" });
    updateSession(s3.id, {
      status: "completed",
      tags: ["auth"],
    });

    expect(searchSessions("auth", { workspacePath: workspaceDir, mode: "agent" }).map((r) => r.entry.id)).toEqual([
      s1.id,
    ]);
    expect(searchSessions("auth", { workspacePath: workspaceDir, status: "interrupted" }).map((r) => r.entry.id)).toEqual([
      s2.id,
    ]);
    expect(searchSessions("auth", { workspacePath: workspaceDir, tags: ["security"] }).map((r) => r.entry.id)).toEqual([
      s1.id,
    ]);
    const pastIso = new Date(Date.now() - 120_000).toISOString();
    const futureIso = new Date(Date.now() + 120_000).toISOString();
    expect(
      searchSessions("auth", {
        workspacePath: workspaceDir,
        since: pastIso,
        until: futureIso,
      }).length,
    ).toBe(2);
    expect(
      searchSessions("auth", {
        workspacePath: workspaceDir,
        since: futureIso,
      }),
    ).toEqual([]);
    expect(
      searchSessions("auth", {
        workspacePath: workspaceDir,
        until: pastIso,
      }),
    ).toEqual([]);

    const stats = getSessionStats(workspaceDir);
    expect(stats.totalSessions).toBe(2);
    expect(stats.byMode.agent).toBe(1);
    expect(stats.byMode.ask).toBe(1);
    expect(stats.byStatus.completed).toBe(1);
    expect(stats.byStatus.interrupted).toBe(1);
    expect(stats.totalFilesTouched).toBe(1);
    expect(stats.totalActionsApplied).toBe(2);
    expect(stats.totalActionsRejected).toBe(1);
    expect(stats.totalPendingTasks).toBe(1);
    expect(stats.mostActiveWorkspace).toBe(path.resolve(workspaceDir));
    expect(stats.tagCounts["auth"]).toBe(1);
    expect(stats.tagCounts["docs"]).toBe(1);
  });

  test("beginSession fresh/explicit/interrupted/related/skip, record turns, endSession, endMultiSession, history/remove/format", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = ((..._args: unknown[]) => {
      fetchCalls++;
      throw new Error("Unexpected network/LLM call during local session lifecycle");
    }) as unknown as typeof fetch;

    try {
      fs.writeFileSync(path.join(workspaceDir, "ASTRA.md"), "Use TypeScript strict mode.", "utf8");

      // 1. Fresh start with ASTRA.md injection
      const started = beginSession({
        workspacePath: workspaceDir,
        mode: "agent",
        goal: "refactor auth module",
        autoResume: false,
      });
      expect(started.autoResumed).toBe(false);
      expect(started.contextSummary).toContain("Use TypeScript strict mode.");

      recordUserMessage(started.entry.id, "Check token expiry");
      recordAgentMessage(started.entry.id, "Inspecting auth middleware");
      markSessionInterrupted(started.entry.id);

      const resumable = getResumableSession(workspaceDir);
      expect(resumable?.id).toBe(started.entry.id);
      expect(resumable?.status).toBe("interrupted");
      expect(formatSessionLine(resumable!)).toContain("Check token expiry");

      // 2. Skip flag bypasses auto-resume and consumes one-shot flag
      (globalThis as { __ASTRA_SKIP_AUTO_RESUME__?: boolean }).__ASTRA_SKIP_AUTO_RESUME__ = true;
      const skipped = beginSession({
        workspacePath: workspaceDir,
        mode: "ask",
        goal: "unrelated check",
        autoResume: true,
      });
      expect(skipped.autoResumed).toBe(false);
      expect((globalThis as { __ASTRA_SKIP_AUTO_RESUME__?: boolean }).__ASTRA_SKIP_AUTO_RESUME__).toBeUndefined();

      // 3. Interrupted auto-resume triggers cleanly when flag is clear
      markSessionInterrupted(started.entry.id);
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

      // 4. Related recent completed session auto-resumes on overlapping goal keywords
      const related = beginSession({
        workspacePath: workspaceDir,
        mode: "agent",
        goal: "auth expiry validation",
        autoResume: true,
      });
      expect(related.autoResumed).toBe(true);
      expect(related.resumedFrom?.id).toBe(resumed.entry.id);

      // 5. Explicit resumeSessionId
      const explicit = beginSession({
        workspacePath: workspaceDir,
        mode: "plan",
        goal: "plan next phase",
        resumeSessionId: started.entry.id,
        autoResume: false,
      });
      expect(explicit.resumedFrom?.id).toBe(started.entry.id);

      // 6. endMultiSession aggregates across agent trackers
      const multiSess = createSession({ workspacePath: workspaceDir, mode: "multi", goal: "multi refactor" });
      const t1 = new ActionTracker();
      t1.log({ id: "m1", type: "file_create", path: "src/m1.ts", details: { after: "1" }, status: "approved" });
      const t2 = new ActionTracker();
      t2.log({ id: "m2", type: "file_modify", path: "src/m2.ts", details: { before: "x", after: "y" }, status: "rejected" });

      await endMultiSession(
        multiSess.id,
        new Map([
          ["a1", { tracker: t1, response: "Created m1." }],
          ["a2", { tracker: t2, response: "Reviewed m2." }],
        ]),
      );
      const multiLoaded = getSession(multiSess.id);
      expect(multiLoaded?.status).toBe("completed");
      expect(multiLoaded?.appliedActions).toBe(1);
      expect(multiLoaded?.rejectedActions).toBe(1);
      expect(multiLoaded?.touchedFiles).toEqual(["src/m1.ts", "src/m2.ts"]);

      // 7. getSessionHistory & removeSession
      const hist = getSessionHistory(workspaceDir, 20);
      expect(hist.length).toBeGreaterThanOrEqual(4);
      expect(removeSession(multiSess.id)).toBe(true);
      expect(getSession(multiSess.id)).toBeUndefined();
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

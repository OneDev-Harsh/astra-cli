import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAskTools } from "../modes/ask/orchestrator.ts";
import { createGoalTools } from "../modes/agent/goal-tools.ts";
import { ToolExecutor } from "../modes/agent/tool-executor.ts";
import { ActionTracker } from "../modes/agent/action-tracker.ts";
import { defaultAgentConfig } from "../modes/agent/types.ts";
import { filterToolsForProfile } from "../modes/stream-helpers.ts";
import { buildSessionStartupContext, compactConversationWindow } from "./context-builder.ts";
import {
  GoalLifecycleCoordinator,
  extractGoalSeed,
  synthesizeInitialChecklist,
} from "./goal-coordinator.ts";
import { formatGoalsContextBlock, goalManager, type GoalSnapshot } from "./goals.ts";
import { _resetSessionStoreCache, createSession } from "./store.ts";

let tempCfgDir = "";
let tempWsDir = "";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

beforeEach(() => {
  tempCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-gco-cfg-"));
  tempWsDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-gco-ws-"));
  process.env.ASTRA_CONFIG_DIR = tempCfgDir;
  _resetSessionStoreCache();
});

afterEach(() => {
  _resetSessionStoreCache();
  delete process.env.ASTRA_CONFIG_DIR;
  fs.rmSync(tempCfgDir, { recursive: true, force: true });
  fs.rmSync(tempWsDir, { recursive: true, force: true });
});

describe("session/goal-coordinator autonomous goal lifecycle", () => {
  test("synthesizeInitialChecklist scales dynamically across trivial, tweak, single-sentence, and multi-item tasks", () => {
    expect(extractGoalSeed("hi")).toBeNull();
    expect(extractGoalSeed("thanks!")).toBeNull();
    expect(extractGoalSeed("/goal list")).toBeNull();
    expect(synthesizeInitialChecklist("hello")).toEqual([]);
    expect(synthesizeInitialChecklist("/ui enhanced")).toEqual([]);

    const tweak = synthesizeInitialChecklist("fix the typo in README.md");
    expect(tweak.length).toBe(2);
    expect(tweak[0]?.title).toBe("Update README.md");
    expect(tweak[0]?.status).toBe("active");

    const createSingle = synthesizeInitialChecklist("make an html file");
    expect(createSingle.length).toBe(2);
    expect(createSingle[0]?.title).toContain("index.html");
    expect(createSingle[0]?.status).toBe("active");

    const themed = synthesizeInitialChecklist(
      "change the theme to bright colors",
      [],
      ["index.html"],
    );
    expect(themed.length).toBe(3);
    expect(themed[0]?.title).toBe("Inspect index.html");
    expect(themed[1]?.title.toLowerCase()).toContain("bright");
    expect(themed[2]?.title).toBe("Verify updated styles");

    const largeNumbered = synthesizeInitialChecklist(
      [
        "1. Audit storage schema",
        "2. Add WAL migration v4",
        "3. Implement syncChecklist API",
        "4. Add archiveActiveGoals",
        "5. Upgrade goal coordinator",
        "6. Build widget layout",
        "7. Add overflow windowing",
        "8. Update CLI registry",
      ].join("\n"),
    );
    expect(largeNumbered.length).toBe(8);
    expect(largeNumbered[0]?.status).toBe("active");
    expect(largeNumbered.filter((i) => i.status === "pending").length).toBe(7);

    const multi = extractGoalSeed("refactor cache layer and add unit tests");
    expect(multi?.steps).toEqual(["Refactor cache layer", "Add unit tests"]);
  });

  test("drives live tool progression and seamless manage_goals(sync) takeover with zero duplicates", async () => {
    const sess = createSession({ workspacePath: tempWsDir, mode: "agent", goal: "Interactive" });
    const coord = new GoalLifecycleCoordinator(sess.id, tempWsDir, { settleMs: 40 });
    const events: GoalSnapshot[] = [];
    const unsub = goalManager.onGoalsChanged((snap) => events.push(snap));

    try {
      // Auto-populates 3-step checklist at t=0
      const startSnap = coord.onTurnStart("fix cache bug in store.ts", "agent");
      expect(startSnap.goals.length).toBe(3);
      expect(startSnap.goals[0]?.title).toBe("Inspect store.ts");
      expect(startSnap.goals[0]?.status).toBe("active");

      // Inspection tool keeps step 1 active
      coord.onToolStart("read_file", { path: "session/store.ts" });
      coord.onToolEnd("read_file", true);

      // Mutation tool completes step 1 and activates step 2 refined to store.ts
      const afterEditStart = coord.onToolStart("replace_in_file", { path: "session/store.ts" });
      expect(afterEditStart?.goals[0]?.status).toBe("completed");
      expect(afterEditStart?.goals[1]?.title).toBe("Update store.ts");
      expect(afterEditStart?.goals[1]?.status).toBe("active");
      coord.onToolEnd("replace_in_file", true);

      // Verification tool completes step 2 and activates step 3
      const afterTestStart = coord.onToolStart("run_tests", {});
      expect(afterTestStart?.goals[1]?.status).toBe("completed");
      expect(afterTestStart?.goals[2]?.status).toBe("active");
      coord.onToolEnd("run_tests", true);

      // Now simulate LLM calling manage_goals(action: "sync") with a multi-step plan (no truncation at 5!)
      const tools = createGoalTools(sess.id, tempWsDir, { coordinator: coord });
      const items10 = Array.from({ length: 10 }, (_, idx) => ({
        title: `Declarative step ${idx + 1}`,
        status: (idx < 2 ? "completed" : idx === 2 ? "active" : "pending") as
          | "completed"
          | "active"
          | "pending",
      }));
      await tools.manage_goals.execute!(
        { action: "sync", items: items10 },
        { toolCallId: "tc-sync", messages: [] },
      );

      const takenOver = goalManager.listActiveGoals(sess.id);
      expect(takenOver.goals.length).toBe(10); // Full 10 items retained, old auto items cleanly replaced
      expect(takenOver.goals.some((g) => g.source === "auto")).toBe(false);

      // Ask mode never auto-seeds
      const beforeAskCount = takenOver.goals.length;
      const askSnap = coord.onTurnStart("explain how this works", "ask");
      expect(askSnap.goals.length).toBe(beforeAskCount);
    } finally {
      coord.dispose();
      unsub();
    }
  });

  test("adapts unfinished checklist dynamically on follow-ups and respects approval pause/reject", () => {
    const sess = createSession({ workspacePath: tempWsDir, mode: "agent", goal: "Interactive" });
    const coord = new GoalLifecycleCoordinator(sess.id, tempWsDir, { settleMs: 40 });

    try {
      coord.onTurnStart("build header, add sidebar, and run tests", "agent");
      coord.onTurnComplete({ ok: false, aborted: true }); // Interrupted before completion -> left open

      // Dynamic follow-up skips tests & appends new requirement while preserving open/completed work
      const adapted = coord.onTurnStart("skip tests and add dark mode toggle", "agent");
      const titles = adapted.goals.map((g) => g.title.toLowerCase());
      expect(titles.some((t) => t.includes("test"))).toBe(false);
      expect(titles.some((t) => t.includes("dark mode"))).toBe(true);

      // Modal opens -> active item pauses to [||]
      const pausedSnap = coord.onApprovalPaused(true);
      expect(pausedSnap.goals.some((g) => g.status === "paused")).toBe(true);

      // Reject staged changes -> marks blocked [!], NEVER clears
      const rejectedSnap = coord.onApprovalPaused(false, true);
      expect(rejectedSnap.goals.some((g) => g.status === "blocked")).toBe(true);
      const endAfterReject = coord.onTurnComplete({ ok: true, hasAssistantOutput: true });
      expect(endAfterReject.goals.some((g) => g.status === "blocked")).toBe(true);
      expect(goalManager.areAllActiveGoalsCompleted(sess.id)).toBe(false);
    } finally {
      coord.dispose();
    }
  });

  test("auto-archives after settle delay, prevents race on immediate follow-up, and bounds Tier-1 context on 12 items", async () => {
    const sess = createSession({ workspacePath: tempWsDir, mode: "agent", goal: "Interactive" });
    const emitted: GoalSnapshot[] = [];
    const coord = new GoalLifecycleCoordinator(sess.id, tempWsDir, {
      settleMs: 35,
      onChange: (snap) => emitted.push(snap),
    });

    try {
      // Turn 1 completes -> visible briefly -> auto-clears after settleMs
      coord.onTurnStart("make an html file", "agent");
      const doneSnap = coord.onTurnComplete({ ok: true, hasAssistantOutput: true });
      expect(doneSnap.goals.length).toBe(2);
      expect(doneSnap.goals.every((g) => g.status === "completed")).toBe(true);

      await wait(70);
      expect(goalManager.listActiveGoals(sess.id).goals.length).toBe(0);
      expect(goalManager.listArchivedBatches(sess.id).length).toBe(1);
      expect(emitted[emitted.length - 1]?.goals.length).toBe(0);

      // Immediate Turn 2 arrives BEFORE settleMs -> archives synchronously with zero race
      coord.onTurnStart("create styles.css", "agent");
      coord.onTurnComplete({ ok: true, hasAssistantOutput: true });
      expect(goalManager.listActiveGoals(sess.id).goals.every((g) => g.status === "completed")).toBe(
        true,
      );

      // Immediate follow-up before 35ms elapses
      const freshTurn = coord.onTurnStart("change header font", "agent",);
      expect(freshTurn.goals.every((g) => g.title !== "Create styles.css structure")).toBe(true);
      expect(goalManager.listArchivedBatches(sess.id).length).toBe(2);

      // Large 12-item checklist stays strictly bounded in Tier-1 context without progress bars
      const items12 = Array.from({ length: 12 }, (_, idx) => ({
        title: `Task phase item ${idx + 1} with extra detail`,
        status: (idx < 7 ? "completed" : idx === 7 ? "active" : "pending") as
          | "completed"
          | "active"
          | "pending",
      }));
      goalManager.syncChecklist(sess.id, tempWsDir, items12, { source: "agent" });

      const fakeMessages = Array.from({ length: 18 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn message ${i} ` + "x".repeat(400),
      }));
      compactConversationWindow(fakeMessages, { keepLastMessages: 6 });

      const snap12 = goalManager.listActiveGoals(sess.id);
      const boundedBlock = formatGoalsContextBlock(snap12, 160);
      expect(boundedBlock.length).toBeLessThanOrEqual(160 * 4 + 64);
      expect(boundedBlock).toContain("earlier steps completed");
      expect(boundedBlock).not.toContain("%");

      const tier1 = buildSessionStartupContext({
        sessionId: sess.id,
        workspacePath: tempWsDir,
      });
      expect(tier1).toContain("## Active Goals");
      expect(tier1).toContain("Task phase item 8");
    } finally {
      coord.dispose();
    }
  });

  test("manage_goals is included in core profile for Agent/Plan and strictly excluded from Ask Mode", () => {
    const tracker = new ActionTracker();
    const cfg = defaultAgentConfig();
    cfg.codebasePath = tempWsDir;
    const executor = new ToolExecutor(tracker, cfg);

    const coreFiltered = filterToolsForProfile(
      createGoalTools("s1", tempWsDir),
      {
        provider: "ollama",
        backend: "ollama",
        modelId: "qwen3.5:4b",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "local",
        timeoutMs: 5000,
        thinking: "auto",
        structuredOutputs: false,
        toolProfile: "core",
        resolvedToolProfile: "core",
      },
    );
    expect("manage_goals" in coreFiltered).toBe(true);

    const askTools = createAskTools(executor, tracker, tempWsDir);
    expect("manage_goals" in askTools).toBe(false);
  });
});

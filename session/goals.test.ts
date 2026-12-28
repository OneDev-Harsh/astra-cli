import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGoalTools } from "../modes/agent/goal-tools.ts";
import { selectRoleTools } from "../modes/multi/multi-agent-orchestrator.ts";
import { WorkflowBuilder } from "../modes/multi/workflow-builder.ts";
import { createAskTools } from "../modes/ask/orchestrator.ts";
import { ActionTracker } from "../modes/agent/action-tracker.ts";
import { ToolExecutor } from "../modes/agent/tool-executor.ts";
import { defaultAgentConfig } from "../modes/agent/types.ts";
import { buildSessionStartupContext, compactConversationWindow } from "./context-builder.ts";
import {
  formatGoalStatusIcon,
  formatGoalsContextBlock,
  goalManager,
  type GoalSnapshot,
} from "./goals.ts";
import { beginSession } from "./session-manager.ts";
import { _resetSessionStoreCache, createSession } from "./store.ts";

describe("session/goals persistent SQLite goal engine & context integration", () => {
  let tmpRoot = "";
  let wsDir = "";
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env["ASTRA_CONFIG_DIR"];
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-goals-test-"));
    process.env["ASTRA_CONFIG_DIR"] = path.join(tmpRoot, "config");
    wsDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(wsDir, { recursive: true });
    _resetSessionStoreCache();
  });

  afterEach(() => {
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) delete process.env["ASTRA_CONFIG_DIR"];
    else process.env["ASTRA_CONFIG_DIR"] = prevConfigDir;
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("persists goals and steps in SQLite across cold DB reopen and emits progress-bar-free context", () => {
    const sess = createSession({ workspacePath: wsDir, mode: "agent", goal: "Implement cache" });
    const g1 = goalManager.createGoal(sess.id, wsDir, "Audit store.ts cache eviction", {
      status: "completed",
    });
    const g2 = goalManager.createGoal(sess.id, wsDir, "Implement LRU eviction queue", {
      status: "active",
      steps: ["Add LRU tracking structure", "Write unit tests in store.test.ts"],
    });
    goalManager.createGoal(sess.id, wsDir, "Run full test suite");
    goalManager.createGoal(sess.id, wsDir, "Update documentation");

    goalManager.setGoalStatus("2.1", sess.id, "completed");
    goalManager.setStepStatus("2.2", sess.id, "active");

    // Verify paused state persists cleanly across cold reopen too
    expect(formatGoalStatusIcon("paused")).toBe("[||]");
    expect(formatGoalStatusIcon("completed")).toBe("[x]");

    // Reopen SQLite cleanly
    _resetSessionStoreCache();
    const snap = goalManager.listSessionGoals(sess.id);

    expect(snap.total).toBe(4);
    expect(snap.completed).toBe(1);
    expect(snap.percent).toBe(25);
    expect(snap.goals[0]?.id).toBe(g1.id);
    expect(snap.goals[1]?.id).toBe(g2.id);
    expect(snap.goals[1]?.steps[0]?.status).toBe("completed");
    expect(snap.goals[1]?.steps[1]?.status).toBe("active");

    const rendered = formatGoalsContextBlock(snap, 250);
    expect(rendered).toContain("## Active Goals (Durable State - Survives Compaction)");
    expect(rendered).not.toContain("Progress:");
    expect(rendered).not.toContain("%");
    expect(rendered).not.toContain("[#");
    expect(rendered).toContain("[x] 1. Audit store.ts cache eviction");
    expect(rendered).toContain("[>] 2. Implement LRU eviction queue");
    expect(rendered).toContain("[x] 2.1 Add LRU tracking structure");
    expect(rendered).toContain("[>] 2.2 Write unit tests in store.test.ts");
    expect(rendered).toContain("[ ] 3. Run full test suite");

    // Remove and clearCompletedGoals
    expect(goalManager.removeGoal("4", sess.id)).toBe(true);
    expect(goalManager.clearCompletedGoals(sess.id)).toBe(1);
    expect(goalManager.listSessionGoals(sess.id).total).toBe(2);
  });

  test("emits live updates, carries forward open goals across resume, and survives Tier-2 compaction", () => {
    const events: GoalSnapshot[] = [];
    const unsub = goalManager.onGoalsChanged((s) => events.push(s));

    try {
      const s1 = createSession({ workspacePath: wsDir, mode: "agent", goal: "Refactor storage" });
      goalManager.createGoal(s1.id, wsDir, "Finished milestone", { status: "completed" });
      goalManager.createGoal(s1.id, wsDir, "Open critical bugfix", {
        status: "active",
        steps: ["Patch race", "Verify test"],
      });
      goalManager.setStepStatus("2.1", s1.id, "completed");

      expect(events.length).toBe(3);

      // Resume explicitly into new session -> carries forward ONLY open goals, keeping step status
      const resumed = beginSession({
        workspacePath: wsDir,
        mode: "agent",
        goal: "Continue bugfix",
        resumeSessionId: s1.id,
      });

      const resumedGoals = goalManager.listSessionGoals(resumed.entry.id);
      expect(resumedGoals.total).toBe(1);
      expect(resumedGoals.goals[0]?.title).toBe("Open critical bugfix");
      expect(resumedGoals.goals[0]?.steps[0]?.status).toBe("completed");
      expect(resumed.contextSummary).toContain("## Active Goals");

      // Simulate Tier-2 message compaction discarding old messages while rebuilding Tier-1 prompt from SQLite
      const bloatedTurns = Array.from({ length: 16 }, (_, idx) => ({
        role: idx % 2 === 0 ? "user" : "assistant",
        content: `Turn ${idx} working on codebase...`,
      }));
      const compacted = compactConversationWindow(
        [{ role: "system", content: "base" }, ...bloatedTurns],
        { keepLastMessages: 4, compactThresholdMessages: 6 },
      );
      expect(compacted.length).toBe(6);

      const rebuiltTier1 = buildSessionStartupContext({
        sessionId: resumed.entry.id,
        workspacePath: wsDir,
        projectContext: "Follow ASTRA.md rules.",
      });
      expect(rebuiltTier1).toContain("Follow ASTRA.md rules.");
      expect(rebuiltTier1).toContain("Open critical bugfix");
      expect(rebuiltTier1).toContain("[x] 1.1 Patch race");
    } finally {
      unsub();
    }
  });

  test("syncChecklist enforces single-active invariant, preserves user goals, and archives completed batches cleanly", () => {
    const sess = createSession({ workspacePath: wsDir, mode: "agent", goal: "Refactor cache" });
    const events: GoalSnapshot[] = [];
    const unsub = goalManager.onGoalsChanged((s) => events.push(s));

    try {
      // User pinned goal should be preserved across auto/agent syncChecklist calls
      const userGoal = goalManager.createGoal(sess.id, wsDir, "User pinned goal", {
        status: "pending",
        source: "user",
      });

      // Multiple active items -> strictly ONE active allowed; emoji & >64 char title normalized
      const synced1 = goalManager.syncChecklist(
        sess.id,
        wsDir,
        [
          { title: "🚀 Inspect session/store.ts", status: "active" },
          { title: "Implement LRU eviction", status: "active" },
          {
            title:
              "Very long goal title that exceeds sixty-four characters cleanly without overflowing lines",
            status: "pending",
          },
        ],
        { source: "auto" },
      );

      expect(synced1.goals.some((g) => g.id === userGoal.id)).toBe(true);
      const activeItems = synced1.goals.filter((g) => g.status === "active");
      expect(activeItems.length).toBe(1);
      expect(activeItems[0]?.title).toBe("Inspect session/store.ts");
      expect(synced1.goals.some((g) => g.title === "Implement LRU eviction" && g.status === "pending")).toBe(true);

      const inspectId = activeItems[0]!.id;
      const truncatedTitle = synced1.goals[synced1.goals.length - 1]!.title;
      expect(truncatedTitle.length).toBeLessThanOrEqual(64);

      // Updating preserves existing row ID on matching title
      const synced2 = goalManager.syncChecklist(
        sess.id,
        wsDir,
        [
          { title: "Inspect session/store.ts", status: "completed" },
          { title: "Implement LRU eviction", status: "paused" },
        ],
        { source: "agent", includeUserGoals: true },
      );

      expect(synced2.goals.length).toBe(2);
      expect(synced2.goals[0]?.id).toBe(inspectId);
      expect(synced2.goals[0]?.status).toBe("completed");
      expect(synced2.goals[1]?.status).toBe("paused");
      expect(goalManager.areAllActiveGoalsCompleted(sess.id)).toBe(false);

      // Cold reopen preserves paused status
      _resetSessionStoreCache();
      expect(goalManager.listActiveGoals(sess.id).goals[1]?.status).toBe("paused");

      // Mark all complete -> areAllActiveGoalsCompleted becomes true
      goalManager.syncChecklist(
        sess.id,
        wsDir,
        [
          { title: "Inspect session/store.ts", status: "completed" },
          { title: "Implement LRU eviction", status: "completed" },
        ],
        { source: "agent" },
      );
      expect(goalManager.areAllActiveGoalsCompleted(sess.id)).toBe(true);

      // Archive batch -> active panel clears cleanly & emits empty snapshot; Tier-1 emits nothing
      const archivedCount = goalManager.archiveActiveGoals(sess.id);
      expect(archivedCount).toBe(2);
      expect(goalManager.listActiveGoals(sess.id).goals.length).toBe(0);
      expect(goalManager.areAllActiveGoalsCompleted(sess.id)).toBe(false);
      expect(events[events.length - 1]?.goals.length).toBe(0);

      const batches = goalManager.listArchivedBatches(sess.id, 10);
      expect(batches.length).toBe(1);
      expect(batches[0]?.goals.length).toBe(2);

      const idleTier1 = buildSessionStartupContext({
        sessionId: sess.id,
        workspacePath: wsDir,
      });
      expect(idleTier1).not.toContain("Inspect session/store.ts");
      expect(idleTier1).not.toContain("## Active Goals");
    } finally {
      unsub();
    }
  });

  test("manage_goals executes cleanly and Ask Mode / read-only roles remain isolated", async () => {
    const sess = createSession({ workspacePath: wsDir, mode: "agent", goal: "Build UI" });
    const goalTools = createGoalTools(sess.id, wsDir);
    const ctx = { toolCallId: "tc-g1", messages: [] };

    const planOut = await goalTools.manage_goals.execute!(
      { action: "set_plan", items: ["Step A", "Step B", "Step C"] },
      ctx,
    );
    expect(planOut).toContain("Initialized 3 persistent goal(s)");
    expect(planOut).toContain("[>] 1. Step A");

    const doneOut = await goalTools.manage_goals.execute!(
      { action: "complete", target: "1" },
      ctx,
    );
    expect(doneOut).toContain("[x] 1. Step A");
    expect(doneOut).not.toContain("%");

    // Ask Mode must NOT expose manage_goals
    const cfg = defaultAgentConfig();
    cfg.codebasePath = wsDir;
    const tracker = new ActionTracker();
    const askTools = createAskTools(new ToolExecutor(tracker, cfg), tracker, wsDir);
    expect("manage_goals" in askTools).toBe(false);

    // Multi-agent researcher/reviewer/coordinator must NOT get manage_goals; implementer DOES
    const wf = new WorkflowBuilder("wf-g", "Implement feature")
      .addResearcher("r", "Researcher", "Read")
      .addReviewer("v", "Reviewer", "Review")
      .addCoordinator("c", "Coordinator", "Coordinate")
      .addImplementer("i", "Implementer", "Build")
      .build();

    expect("manage_goals" in selectRoleTools(wf.goal, goalTools, wf.agents[0]!)).toBe(false);
    expect("manage_goals" in selectRoleTools(wf.goal, goalTools, wf.agents[1]!)).toBe(false);
    expect("manage_goals" in selectRoleTools(wf.goal, goalTools, wf.agents[2]!)).toBe(false);
    expect("manage_goals" in selectRoleTools(wf.goal, goalTools, wf.agents[3]!)).toBe(true);
  });
});

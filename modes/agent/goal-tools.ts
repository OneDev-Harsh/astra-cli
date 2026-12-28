import { tool } from "ai";
import { z } from "zod";
import type { GoalLifecycleCoordinator } from "../../session/goal-coordinator.ts";
import {
  formatGoalsContextBlock,
  goalManager,
  type ChecklistSyncItem,
  type GoalSnapshot,
} from "../../session/goals.ts";

export interface CreateGoalToolsOptions {
  onNotify?: (snapshot: GoalSnapshot) => void;
  coordinator?: GoalLifecycleCoordinator;
}

const syncItemObjectSchema = z.object({
  title: z.string().min(1),
  status: z.enum(["pending", "active", "completed", "blocked"]),
});

function normalizeToSyncItems(
  rawItems: ReadonlyArray<string | { title: string; status: ChecklistSyncItem["status"] }>,
): ChecklistSyncItem[] {
  const out: ChecklistSyncItem[] = [];
  let assignedActive = false;

  for (const entry of rawItems) {
    if (typeof entry === "string") {
      const clean = entry.trim();
      if (!clean) continue;
      out.push({
        title: clean,
        status: !assignedActive ? "active" : "pending",
      });
      assignedActive = true;
    } else if (entry && typeof entry.title === "string") {
      const clean = entry.title.trim();
      if (!clean) continue;
      out.push({
        title: clean,
        status: entry.status,
      });
    }
  }
  return out;
}

export function createGoalTools(
  sessionId: string,
  workspaceRoot: string,
  options?: CreateGoalToolsOptions,
) {
  const formatOut = (snap: GoalSnapshot, prefix?: string): string => {
    const body =
      snap.goals.length > 0
        ? formatGoalsContextBlock(snap, 600)
        : "No active goals recorded for this session.";
    return prefix ? `${prefix}\n${body}` : body;
  };

  return {
    manage_goals: tool({
      description:
        "Manage the live durable checklist in SQLite (survives compaction and auto-clears when all items complete). " +
        "Prefer action='sync' with items=[{title, status: 'pending'|'active'|'completed'|'blocked'}] scaled to task scope " +
        "(1-2 quick fix, 3-5 feature, 6-12+ complex build; at most one 'active'). Also supports set_plan, add, start, complete, block, list.",
      inputSchema: z.object({
        action: z.enum(["sync", "set_plan", "add", "start", "complete", "block", "list"]),
        title: z.string().optional().describe("Goal title when action='add'"),
        items: z
          .array(z.union([syncItemObjectSchema, z.string()]))
          .optional()
          .describe("Checklist items for action='sync' ([{title, status}]) or action='set_plan' (string[])"),
        target: z
          .string()
          .optional()
          .describe("Goal ID or 1-based index/step path (e.g. '1', '2', or '2.1') for start/complete/block"),
        note: z.string().optional().describe("Optional status or blocker note"),
      }),
      execute: async ({ action, title, items, target, note }) => {
        try {
          let snap: GoalSnapshot;
          switch (action) {
            case "sync": {
              const rawList =
                items && items.length > 0
                  ? items
                  : title?.trim()
                    ? [{ title: title.trim(), status: "active" as const }]
                    : [];
              const syncItems = normalizeToSyncItems(rawList);
              if (syncItems.length === 0) {
                return "Error: 'sync' requires a non-empty 'items' array of { title, status }.";
              }
              snap = options?.coordinator
                ? options.coordinator.syncFromAgent(syncItems)
                : goalManager.syncChecklist(sessionId, workspaceRoot, syncItems, {
                    source: "agent",
                  });
              options?.onNotify?.(snap);
              return formatOut(snap, `Synced ${snap.goals.length} checklist item(s).`);
            }
            case "set_plan": {
              const rawList = items && items.length > 0 ? items : title ? [title] : [];
              const stringTitles = rawList
                .map((it) => (typeof it === "string" ? it.trim() : it.title.trim()))
                .filter(Boolean);
              if (stringTitles.length === 0) {
                return "Error: 'set_plan' requires a non-empty 'items' array.";
              }
              snap = options?.coordinator
                ? options.coordinator.upgradeAutoGoalToLlmPlan(stringTitles)
                : goalManager.setPlanGoals(sessionId, workspaceRoot, stringTitles, "agent");
              options?.onNotify?.(snap);
              return formatOut(snap, `Initialized ${snap.goals.length} persistent goal(s).`);
            }
            case "add": {
              if (!title?.trim()) {
                return "Error: 'add' requires a 'title'.";
              }
              options?.coordinator?.markLlmTouched();
              goalManager.createGoal(sessionId, workspaceRoot, title, {
                details: note,
                source: "agent",
              });
              snap = goalManager.listActiveGoals(sessionId);
              options?.onNotify?.(snap);
              return formatOut(snap, `Added goal: "${title.trim()}".`);
            }
            case "start": {
              if (!target?.trim()) {
                return "Error: 'start' requires 'target' (goal ID or index like '1' or '2.1').";
              }
              options?.coordinator?.markLlmTouched();
              snap = goalManager.setGoalStatus(target, sessionId, "active", note);
              options?.onNotify?.(snap);
              return formatOut(snap, `Started target ${target.trim()}.`);
            }
            case "complete": {
              if (!target?.trim()) {
                return "Error: 'complete' requires 'target' (goal ID or index like '1' or '2.1').";
              }
              options?.coordinator?.markLlmTouched();
              snap = goalManager.setGoalStatus(target, sessionId, "completed", note);
              options?.onNotify?.(snap);
              return formatOut(snap, `Completed target ${target.trim()}.`);
            }
            case "block": {
              if (!target?.trim()) {
                return "Error: 'block' requires 'target' (goal ID or index).";
              }
              options?.coordinator?.markLlmTouched();
              snap = goalManager.setGoalStatus(target, sessionId, "blocked", note);
              options?.onNotify?.(snap);
              return formatOut(snap, `Marked target ${target.trim()} blocked.`);
            }
            case "list":
            default: {
              snap = goalManager.listActiveGoals(sessionId);
              return formatOut(snap);
            }
          }
        } catch (err) {
          return `Goal operation failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
    }),
  };
}

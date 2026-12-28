import { describe, expect, test } from "bun:test";
import { resolveUiConfig } from "../../config/index.ts";
import type { GoalSnapshot, SessionGoal } from "../../session/goals.ts";
import { renderGoalsBodyLines, renderGoalsCard } from "./goals-widget.ts";
import { composeEnhancedFrame, type EnhancedLayoutState } from "./layout.ts";
import { hasEmoji, stripAnsi, visibleWidth } from "./text-utils.ts";

function makeGoalsSnapshot(items: Array<{ title: string; status: SessionGoal["status"] }>): GoalSnapshot {
  const goals: SessionGoal[] = items.map((it, idx) => ({
    id: `g_${idx + 1}`,
    sessionId: "sess-gw",
    workspaceRoot: "/tmp/ws",
    title: it.title,
    status: it.status,
    orderIndex: idx,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    steps: [],
  }));
  const completed = goals.filter((g) => g.status === "completed").length;
  const total = goals.length;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  return { sessionId: "sess-gw", goals, completed, total, percent };
}

function makeFrameState(
  goals: GoalSnapshot,
  overrides?: Partial<EnhancedLayoutState>,
): EnhancedLayoutState {
  return {
    config: resolveUiConfig("enhanced"),
    mode: "agent",
    modelInfo: { provider: "ollama", modelId: "qwen3.5:9b" },
    sessionId: "sess-gw",
    hasSubmittedFirstPrompt: true,
    bannerLines: [],
    entries: [{ kind: "user", text: "build dashboard", timestamp: 1 }],
    reasoningExpanded: false,
    scrollOffsetFromBottom: 0,
    spinnerFrameIndex: 1, // '/'
    isBusy: true,
    goals,
    usage: { inputTokens: 1200, outputTokens: 300, contextWindow: 32768 },
    sidebarCollapsed: false,
    inputLines: [""],
    cursorRow: 0,
    cursorCol: 0,
    autocomplete: [],
    activeModal: null,
    ...overrides,
  };
}

describe("tui/enhanced/goals-widget Antigravity-style checklist & overflow windowing", () => {
  test("renders zero progress bars, zero percentages, zero emojis, and crisp ASCII hierarchy", () => {
    const snap = makeGoalsSnapshot([
      { title: "🚀 Inspect store.ts", status: "completed" },
      { title: "Implement LRU eviction queue", status: "active" },
      { title: "Add unit tests in store.test.ts", status: "pending" },
      { title: "Verify edge case failures", status: "blocked" },
    ]);

    const card = renderGoalsCard({
      goals: snap,
      width: 34,
      maxBodyLines: 10,
      spinnerFrameIndex: 1, // '/'
      approvalPaused: false,
    });
    const plain = card.map(stripAnsi).join("\n");

    expect(plain).toContain("┌─ GOALS ");
    expect(plain).not.toContain("%");
    expect(plain).not.toContain("Progress:");
    expect(plain).not.toContain("[#");
    expect(plain).not.toContain("1/4");
    expect(plain).toContain("[x]  Inspect store.ts");
    expect(plain).toContain("[/]  Implement LRU eviction");
    expect(plain).toContain("     queue");
    expect(plain).toContain("[ ]  Add unit tests in");
    expect(plain).toContain("     store.test.ts");
    expect(plain).toContain("[!]  Verify edge case failures");
    expect(plain).not.toContain("^");
    expect(plain).not.toContain("v ");

    for (const line of card) {
      expect(hasEmoji(line)).toBe(false);
      expect(visibleWidth(line)).toBe(34);
    }

    // Approval modal pause shows [||] indicator smoothly
    const pausedCard = renderGoalsCard({
      goals: snap,
      width: 38,
      maxBodyLines: 10,
      spinnerFrameIndex: 1,
      approvalPaused: true,
    });
    const pausedPlain = pausedCard.map(stripAnsi).join("\n");
    expect(pausedPlain).toContain("[||] Implement LRU eviction queue");
  });

  test("windows 12-item checklists around the active item without pushing CONTEXT off-screen", () => {
    const makeListWithActiveAt = (activeIdx: number) =>
      makeGoalsSnapshot(
        Array.from({ length: 12 }, (_, idx) => ({
          title: `Step ${idx + 1} task`,
          status: idx < activeIdx ? "completed" : idx === activeIdx ? "active" : "pending",
        })),
      );

    for (const activeIdx of [0, 6, 11]) {
      const snap = makeListWithActiveAt(activeIdx);
      const state = makeFrameState(snap);
      // Constrained 28-row terminal
      const frame = composeEnhancedFrame(state, 100, 28, 1000);
      expect(frame.lines.length).toBe(28);
      const plain = frame.lines.map(stripAnsi).join("\n");

      // CONTEXT card MUST remain 100% visible below GOALS!
      expect(plain).toContain("┌─ GOALS ");
      expect(plain).toContain("┌─ CONTEXT ");
      // Active item MUST always appear inside the visible window
      expect(plain).toContain(`Step ${activeIdx + 1} task`);

      if (activeIdx === 0) {
        expect(plain).not.toContain("^ ");
        expect(plain).toContain("v ");
      } else if (activeIdx === 6) {
        expect(plain).toContain("^ ");
        expect(plain).toContain("more");
      } else if (activeIdx === 11) {
        expect(plain).toContain("completed");
        expect(plain).not.toContain("v ");
      }

      for (const line of frame.lines) {
        expect(visibleWidth(line)).toBe(100);
        expect(hasEmoji(line)).toBe(false);
      }
    }
  });

  test("maintains strict ASCII border alignment across widths 80..160 and renders calm empty state after clear", () => {
    const longItemSnap = makeGoalsSnapshot([
      {
        title: "Refactor extremely long module description cleanly with hanging indent across widths",
        status: "active",
      },
    ]);

    for (const width of [80, 100, 120, 160]) {
      const frame = composeEnhancedFrame(makeFrameState(longItemSnap), width, 30, 1000);
      expect(frame.lines.length).toBe(30);
      for (const line of frame.lines) {
        expect(visibleWidth(line)).toBe(width);
        expect(hasEmoji(line)).toBe(false);
      }
    }

    // Empty post-auto-clear state
    const emptyBody = renderGoalsBodyLines({
      goals: makeGoalsSnapshot([]),
      innerWidth: 30,
      maxBodyLines: 6,
      spinnerFrameIndex: 0,
    });
    expect(emptyBody.length).toBe(1);
    expect(stripAnsi(emptyBody[0]!).trim()).toBe("No active goals");
  });
});

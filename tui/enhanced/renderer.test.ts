import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_UI_CONFIG, resolveUiConfig } from "../../config/index.ts";
import { ActionTracker } from "../../modes/agent/action-tracker.ts";
import type { GoalSnapshot } from "../../session/goals.ts";
import { BannerBridge } from "./banner-bridge.ts";
import { EnhancedUiAdapter } from "./enhanced-adapter.ts";
import { composeEnhancedFrame, type EnhancedLayoutState } from "./layout.ts";
import { createDiffModalState, type ShellModalState } from "./modal.ts";
import {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_EXIT,
  DifferentialRenderer,
  type TerminalWriter,
} from "./renderer.ts";
import { hasEmoji, stripAnsi, visibleWidth } from "./text-utils.ts";

class MockTerminalWriter implements TerminalWriter {
  writes: string[] = [];
  cols: number;
  rows: number;
  isTTY = true;
  rawModeStates: boolean[] = [];

  constructor(cols = 100, rows = 30) {
    this.cols = cols;
    this.rows = rows;
  }

  write(chunk: string): void {
    this.writes.push(chunk);
  }

  getColumns(): number {
    return this.cols;
  }

  getRows(): number {
    return this.rows;
  }

  setRawMode(enabled: boolean): void {
    this.rawModeStates.push(enabled);
  }

  resetWrites(): void {
    this.writes = [];
  }
}

function makeLayoutState(overrides?: Partial<EnhancedLayoutState>): EnhancedLayoutState {
  const config = resolveUiConfig("enhanced");
  const goals: GoalSnapshot = {
    sessionId: "sess-1",
    completed: 1,
    total: 2,
    percent: 50,
    goals: [
      {
        id: "g1",
        sessionId: "sess-1",
        workspaceRoot: "/tmp/ws",
        title: "Audit config",
        status: "completed",
        orderIndex: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        steps: [],
      },
      {
        id: "g2",
        sessionId: "sess-1",
        workspaceRoot: "/tmp/ws",
        title: "Ship Enhanced UI",
        status: "active",
        orderIndex: 2,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        steps: [
          {
            id: "s1",
            goalId: "g2",
            title: "Build renderer",
            status: "completed",
            orderIndex: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "s2",
            goalId: "g2",
            title: "Wire slash commands",
            status: "active",
            orderIndex: 2,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    ],
  };

  return {
    config,
    mode: "agent",
    modelInfo: {
      provider: "ollama",
      modelId: "qwen3.5:9b",
      contextWindow: 16384,
      toolProfile: "core",
    },
    sessionId: "sess-1",
    hasSubmittedFirstPrompt: false,
    bannerLines: [],
    entries: [],
    reasoningExpanded: false,
    scrollOffsetFromBottom: 0,
    spinnerFrameIndex: 0,
    isBusy: false,
    goals,
    usage: { inputTokens: 1200, outputTokens: 450, contextWindow: 16384, tokensPerSec: 42 },
    sidebarCollapsed: false,
    inputLines: [""],
    cursorRow: 0,
    cursorCol: 0,
    autocomplete: [],
    activeModal: null,
    ...overrides,
  };
}

const adaptersToCleanup: EnhancedUiAdapter[] = [];

afterEach(async () => {
  while (adaptersToCleanup.length > 0) {
    const adapter = adaptersToCleanup.pop();
    if (adapter) await adapter.unmount();
  }
});

describe("tui/enhanced DifferentialRenderer & Layout", () => {
  test("alt screen enter/exit writes exact ANSI sequences and restores raw mode", () => {
    const writer = new MockTerminalWriter();
    const renderer = new DifferentialRenderer(writer);

    renderer.enterAltScreen();
    expect(renderer.isAltScreenActive).toBe(true);
    expect(writer.writes[0]).toBe(ALT_SCREEN_ENTER);
    expect(writer.rawModeStates).toEqual([true]);

    renderer.exitAltScreen();
    expect(renderer.isAltScreenActive).toBe(false);
    expect(writer.writes[writer.writes.length - 1]).toBe(ALT_SCREEN_EXIT);
    expect(writer.rawModeStates).toEqual([true, false]);
  });

  test("paintNow diffs rows, emits synchronized output markers, and skips identical frames", () => {
    const writer = new MockTerminalWriter(40, 5);
    const renderer = new DifferentialRenderer(writer);
    renderer.enterAltScreen();
    writer.resetWrites();

    const frame1 = ["line 0", "line 1", "line 2", "line 3", "line 4"];
    renderer.paintNow(frame1, { row: 4, col: 3 });
    expect(renderer.stats.totalPaints).toBe(1);
    expect(renderer.stats.dirtyRowsWritten).toBe(5);
    expect(writer.writes[0]).toContain("\u001B[?2026h");
    expect(writer.writes[0]).toContain("\u001B[?2026l");

    writer.resetWrites();
    renderer.paintNow(frame1, { row: 4, col: 3 });
    expect(renderer.stats.skippedNoOpPaints).toBe(1);
    expect(writer.writes.length).toBe(0);

    const frame2 = ["line 0", "line 1 changed", "line 2", "line 3", "line 4"];
    renderer.paintNow(frame2, { row: 4, col: 3 });
    expect(renderer.stats.totalPaints).toBe(2);
    expect(renderer.stats.dirtyRowsWritten).toBe(6); // only 1 new dirty row written
    expect(writer.writes[0]).toContain("\u001B[2;1H");
    expect(writer.writes[0]).not.toContain("\u001B[1;1H");

    // Resize forces full invalidation
    writer.cols = 50;
    writer.rows = 6;
    renderer.paintNow(["a", "b", "c", "d", "e", "f"], null);
    expect(renderer.stats.dirtyRowsWritten).toBe(12);

    renderer.exitAltScreen();
  });

  test("suspendForExternal exits alt-screen cleanly and restores on completion", async () => {
    const writer = new MockTerminalWriter();
    const renderer = new DifferentialRenderer(writer);
    renderer.enterAltScreen();
    writer.resetWrites();

    const value = await renderer.suspendForExternal(async () => {
      expect(renderer.isAltScreenActive).toBe(false);
      return "ok";
    });

    expect(value).toBe("ok");
    expect(renderer.isAltScreenActive).toBe(true);
    expect(writer.writes.some((w) => w.includes(ALT_SCREEN_EXIT))).toBe(true);
    expect(writer.writes.some((w) => w.includes(ALT_SCREEN_ENTER))).toBe(true);
    renderer.exitAltScreen();
  });

  test("composeEnhancedFrame renders across 60..200 cols with zero emojis and exact row bounds", () => {
    const bridge = new BannerBridge();
    const bannerLines = bridge.renderLines({ align: "center", glitter: false, viewportCols: 120 });
    expect(bannerLines.length).toBeGreaterThan(3);
    for (const bLine of bannerLines) {
      expect(hasEmoji(bLine)).toBe(false);
    }

    for (const [cols, rows] of [
      [60, 20],
      [80, 24],
      [100, 30],
      [140, 40],
      [200, 50],
    ] as const) {
      // Welcome state
      const welcomeFrame = composeEnhancedFrame(makeLayoutState({ bannerLines }), cols, rows);
      expect(welcomeFrame.lines.length).toBe(rows);
      expect(welcomeFrame.cursor).not.toBeNull();
      for (const row of welcomeFrame.lines) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(cols);
        expect(hasEmoji(row)).toBe(false);
      }

      // Active work state + autocomplete + reasoning
      const workFrame = composeEnhancedFrame(
        makeLayoutState({
          hasSubmittedFirstPrompt: true,
          isBusy: true,
          activeActivityLabel: "Running unit tests",
          entries: [
            { kind: "user", text: "Fix the test suite", timestamp: 1 },
            { kind: "reasoning", text: "Inspecting failure trace", timestamp: 2 },
            { kind: "tool", id: "t1", text: "run_tests", status: "running", timestamp: 3 },
            { kind: "assistant", text: "Applying fix now.", timestamp: 4 },
            { kind: "milestone", text: "Completed: Audit config", timestamp: 5 },
          ],
          autocomplete: [
            { command: "/goal", description: "Manage persistent goals", selected: true },
            { command: "/ui", description: "Switch legacy/enhanced", selected: false },
          ],
        }),
        cols,
        rows,
      );
      expect(workFrame.lines.length).toBe(rows);
      for (const row of workFrame.lines) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(cols);
        expect(hasEmoji(row)).toBe(false);
      }
    }
  });

  test("DEFAULT_UI_CONFIG respects calm minimal defaults and metrics stay hidden unless enabled", () => {
    expect(DEFAULT_UI_CONFIG.widgets.metrics).toBe(false);
    expect(DEFAULT_UI_CONFIG.widgets.sessionMeta).toBe(false);
    expect(DEFAULT_UI_CONFIG.widgets.shortcuts).toBe(false);

    const frame = composeEnhancedFrame(
      makeLayoutState({
        hasSubmittedFirstPrompt: true,
        indexedFilesCount: 99,
        memoryCount: 12,
      }),
      120,
      30,
    );
    const plain = frame.lines.map(stripAnsi).join("\n");
    expect(plain).not.toContain("Index: 99 files");
    expect(plain).not.toContain("Metrics:");

    const withMetricsConfig = resolveUiConfig("enhanced");
    withMetricsConfig.widgets.metrics = true;
    const expandedFrame = composeEnhancedFrame(
      makeLayoutState({
        config: withMetricsConfig,
        hasSubmittedFirstPrompt: true,
      }),
      120,
      30,
    );
    const expandedPlain = expandedFrame.lines.map(stripAnsi).join("\n");
    expect(expandedPlain).toContain("METRIC");
  });

  test("EnhancedUiAdapter drives shell/diff modals, tool stream, and clean unmount", async () => {
    const writer = new MockTerminalWriter(100, 30);
    const adapter = new EnhancedUiAdapter({
      writer,
      enterAltScreenOnMount: true,
      attachCrashGuard: false,
    });
    adaptersToCleanup.push(adapter);

    await adapter.mount();
    expect(adapter.isMounted()).toBe(true);

    adapter.onUserMessage("⚡ Deploy project 🚀");
    adapter.onToolStart({ id: "tool-1", name: "run_tests", label: "🧪 Run tests" });
    adapter.onTextDelta("All green.");
    adapter.onToolEnd({ id: "tool-1", name: "run_tests", ok: true, durationMs: 45 });
    adapter.onAssistantDone();

    // Verify zero emojis in rendered tool labels
    const snap = adapter.getStateSnapshot();
    const toolEntry = snap.entries.find((e) => e.kind === "tool");
    expect(toolEntry).toBeDefined();
    expect(hasEmoji(toolEntry!.text)).toBe(false);

    // Shell modal approval flow
    const shellPromise = adapter.requestShellApproval({
      command: "rm -rf dist",
      isBackground: false,
      cwd: "/tmp/ws",
      risk: "mutating",
      reason: "Destructive command",
    });
    expect(adapter.hasActiveModal()).toBe(true);
    adapter.handleModalKey({ name: "down" }); // move to "allow_session"
    adapter.handleModalKey({ name: "enter" });
    expect(await shellPromise).toBe("allow_session");
    expect(adapter.hasActiveModal()).toBe(false);

    // Diff modal flow via ActionTracker
    const tracker = new ActionTracker();
    tracker.log({
      type: "file_modify",
      path: "src/app.ts",
      status: "pending",
      details: {
        before: "const a = 1;\n",
        after: "const a = 2;\n",
      },
    });
    const diffPromise = adapter.requestDiffApproval({
      tracker,
      pending: tracker.getPendingMutations(),
    });
    expect(adapter.hasActiveModal()).toBe(true);
    // Render frame with diff modal overlay and check zero emojis
    const modalFrame = composeEnhancedFrame(adapter.getStateSnapshot(), 100, 30);
    for (const line of modalFrame.lines) {
      expect(hasEmoji(line)).toBe(false);
    }
    adapter.handleModalKey({ name: "enter" }); // approve default selected
    expect(await diffPromise).toBe(true);
    expect(tracker.getActions().filter((a) => a.status === "approved").length).toBe(1);

    // Shell modal explicit test helper sanity
    const shellState: ShellModalState = {
      kind: "shell",
      req: { command: "ls", isBackground: false, cwd: "/tmp", risk: "mutating", reason: "test" },
      selectedIndex: 2,
      resolve: () => {},
    };
    const diffState = createDiffModalState(tracker, () => {});
    expect(shellState.selectedIndex).toBe(2);
    expect(diffState).toBeNull(); // no remaining pending items

    await adapter.unmount();
    expect(adapter.isMounted()).toBe(false);
  });
});

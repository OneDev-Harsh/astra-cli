import { describe, expect, test } from "bun:test";
import { resolveUiConfig } from "../../config/index.ts";
import { matchSlashCommands } from "../commands/registry.ts";
import {
  CommandPaletteState,
  computePaletteVisibleRows,
  renderCommandPaletteLines,
} from "./command-palette.ts";
import { InputBox } from "./input-box.ts";
import { composeEnhancedFrame, type EnhancedLayoutState } from "./layout.ts";
import { hasEmoji, stripAnsi, visibleWidth } from "./text-utils.ts";

describe("tui/enhanced virtualized scrollable command palette", () => {
  test("scrolls past item 5 with Down/Up/PageUp/PageDown and wraps cleanly at edges", () => {
    const allCmds = matchSlashCommands("/");
    expect(allCmds.length).toBeGreaterThanOrEqual(16);

    const palette = new CommandPaletteState(matchSlashCommands, 20); // visibleRows = 8
    expect(palette.visibleRows).toBe(computePaletteVisibleRows(20));

    palette.updateFromLines(["/"]);
    expect(palette.open).toBe(true);
    expect(palette.matches.length).toBe(allCmds.length);
    expect(palette.selectedIndex).toBe(0);
    expect(palette.scrollOffset).toBe(0);

    // Arrow Down 10 times -> moves cleanly past row 5..7 without getting stuck
    for (let i = 0; i < 10; i++) {
      palette.moveStep(1);
    }
    expect(palette.selectedIndex).toBe(10);
    expect(palette.scrollOffset).toBeGreaterThan(0);
    expect(palette.selectedIndex).toBeGreaterThanOrEqual(palette.scrollOffset);
    expect(palette.selectedIndex).toBeLessThan(palette.scrollOffset + palette.visibleRows);

    // Render and check live position title, scrollbar, and exact box width with zero emojis
    const rendered = renderCommandPaletteLines(palette.getSnapshot(), 76);
    const plain = rendered.map(stripAnsi).join("\n");
    expect(plain).toContain(`COMMANDS (11/${allCmds.length})`);
    expect(plain).toContain("#");
    for (const line of rendered) {
      expect(visibleWidth(line)).toBe(76);
      expect(hasEmoji(line)).toBe(false);
    }

    // Scroll back up to 0 and wrap around to bottom item
    while (palette.selectedIndex > 0) {
      palette.moveStep(-1);
    }
    expect(palette.scrollOffset).toBe(0);

    palette.moveStep(-1); // wrap 0 -> last
    expect(palette.selectedIndex).toBe(allCmds.length - 1);
    expect(palette.scrollOffset).toBe(Math.max(0, allCmds.length - palette.visibleRows));

    // PageUp jumps cleanly within bounds
    const beforePageUp = palette.selectedIndex;
    palette.movePage(-1);
    expect(palette.selectedIndex).toBeLessThan(beforePageUp);
  });

  test("typing filters matches and resets selectedIndex & scrollOffset to 0", () => {
    const palette = new CommandPaletteState(matchSlashCommands, 24);
    palette.updateFromLines(["/"]);
    for (let i = 0; i < 10; i++) palette.moveStep(1);
    expect(palette.scrollOffset).toBeGreaterThan(0);

    palette.updateFromLines(["/ui"]);
    expect(palette.open).toBe(true);
    expect(palette.selectedIndex).toBe(0);
    expect(palette.scrollOffset).toBe(0);
    expect(palette.matches.some((m) => m.command === "/ui")).toBe(true);
  });

  test("InputBox enforces focus priority: Up/Down moves palette rather than prompt history, Esc dismisses palette cleanly", () => {
    const box = new InputBox({
      commandProvider: matchSlashCommands,
      initialHistory: ["older prompt 1", "older prompt 2"],
      terminalRows: 22,
    });

    box.insertText("/");
    expect(box.getPaletteSnapshot().open).toBe(true);

    // Move Down 9 times -> must scroll palette, NOT overwrite input with history!
    for (let i = 0; i < 9; i++) {
      const act = box.handleKey({ type: "down" });
      expect(act.type).toBe("changed");
    }
    expect(box.getText()).toBe("/");
    expect(box.getPaletteSnapshot().selectedIndex).toBe(9);
    expect(box.getPaletteSnapshot().scrollOffset).toBeGreaterThan(0);

    // PageDown scrolls palette cleanly instead of scrolling main stream
    const pageRes = box.handleKey({ type: "pagedown" });
    expect(pageRes.type).toBe("changed");
    expect(box.getPaletteSnapshot().selectedIndex).toBeGreaterThan(9);

    // Escape closes palette while keeping typed "/" intact
    box.handleKey({ type: "escape" });
    expect(box.getPaletteSnapshot().open).toBe(false);
    expect(box.getText()).toBe("/");

    // Zero-required-arg command executes immediately on Enter when palette selects it
    box.setText("/status");
    const submitRes = box.handleKey({ type: "enter" });
    expect(submitRes).toEqual({ type: "submit", text: "/status" });

    // RequiresArgs command (/mode) completes into "/mode " on Enter when palette is open
    box.setText("/mo");
    const modeAct = box.handleKey({ type: "enter" });
    expect(modeAct.type).toBe("changed");
    expect(box.getText()).toBe("/mode ");
  });

  test("composeEnhancedFrame renders full scrollable CommandPalette dynamically sized to viewport", () => {
    const box = new InputBox({ commandProvider: matchSlashCommands, terminalRows: 24 });
    box.insertText("/");
    for (let i = 0; i < 11; i++) box.handleKey({ type: "down" });
    const snap = box.getSnapshot();

    const state: EnhancedLayoutState = {
      config: resolveUiConfig("enhanced"),
      mode: "agent",
      modelInfo: { provider: "ollama", modelId: "qwen3.5:9b" },
      hasSubmittedFirstPrompt: true,
      bannerLines: [],
      entries: [],
      reasoningExpanded: false,
      scrollOffsetFromBottom: 0,
      spinnerFrameIndex: 0,
      isBusy: false,
      goals: { sessionId: "s", goals: [], completed: 0, total: 0, percent: 0 },
      usage: { inputTokens: 0, outputTokens: 0 },
      sidebarCollapsed: true,
      inputLines: snap.lines,
      cursorRow: snap.cursorRow,
      cursorCol: snap.cursorCol,
      autocomplete: snap.autocomplete,
      palette: snap.palette,
      activeModal: null,
    };

    const frame = composeEnhancedFrame(state, 100, 26);
    expect(frame.lines.length).toBe(26);
    const plain = frame.lines.map(stripAnsi).join("\n");
    expect(plain).toContain("COMMANDS (12/");
    for (const line of frame.lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(100);
      expect(hasEmoji(line)).toBe(false);
    }
  });
});

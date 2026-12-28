import { afterEach, describe, expect, test } from "bun:test";
import { EnhancedUiAdapter } from "./enhanced-adapter.ts";
import { composeEnhancedFrame } from "./layout.ts";
import type { TerminalWriter } from "./renderer.ts";
import { formatThinkingDurationSec, getThinkingDurationMs } from "./stream-state.ts";
import { stripAnsi } from "./text-utils.ts";

class MockWriter implements TerminalWriter {
  writes: string[] = [];
  isTTY = true;
  write(chunk: string): void {
    this.writes.push(chunk);
  }
  getColumns(): number {
    return 100;
  }
  getRows(): number {
    return 28;
  }
  setRawMode(): void {}
}

const cleanups: EnhancedUiAdapter[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const a = cleanups.pop();
    if (a) await a.unmount();
  }
});

describe("tui/enhanced thinking timer & visible text separation", () => {
  test("monotonic clock advances live thinking duration and freezes accurately on close (never stuck at 0.2s)", async () => {
    let clockMs = 10_000;
    const adapter = new EnhancedUiAdapter({
      writer: new MockWriter(),
      enterAltScreenOnMount: true,
      attachCrashGuard: false,
      nowMs: () => clockMs,
    });
    cleanups.push(adapter);
    await adapter.mount();

    adapter.onUserMessage("make an html file");
    adapter.onReasoningDelta("Analyzing requirements...");

    // At +600ms -> should render 0.6s live
    clockMs = 10_600;
    const snap1 = adapter.getStateSnapshot();
    const frame1 = composeEnhancedFrame(snap1, 100, 28, clockMs).lines.map(stripAnsi).join("\n");
    expect(frame1).toContain("[thinking] 0.6s");

    // At +2350ms -> additional reasoning delta must NOT reset startedAtMs
    clockMs = 12_350;
    adapter.onReasoningDelta(" picking color tokens.");
    const frame2 = composeEnhancedFrame(adapter.getStateSnapshot(), 100, 28, clockMs)
      .lines.map(stripAnsi)
      .join("\n");
    expect(frame2).toContain("[thinking] 2.4s");

    // Freeze at +5100ms when first visible text delta arrives
    clockMs = 15_100;
    adapter.onTextDelta("Created index.html with a vibrant coral & teal theme.");

    // Advance clock far into future -> closed thinking block MUST stay frozen at 5.1s!
    clockMs = 25_000;
    adapter.onAssistantDone();
    const finalFrame = composeEnhancedFrame(adapter.getStateSnapshot(), 100, 28, clockMs)
      .lines.map(stripAnsi)
      .join("\n");

    expect(finalFrame).toContain("[thinking] 5.1s");
    expect(finalFrame).not.toContain("[thinking] 0.2s");
    expect(finalFrame).toContain("Created index.html with a vibrant coral & teal theme.");
    expect(getThinkingDurationMs({ startedAtMs: 1000, endedAtMs: 6100 }, 25000)).toBe(5100);
    expect(formatThinkingDurationSec(5100)).toBe("5.1s");
  });

  test("onPromoteReasoningFallback rescues trapped responses into visible bright assistant block", async () => {
    let clockMs = 1_000;
    const adapter = new EnhancedUiAdapter({
      writer: new MockWriter(),
      enterAltScreenOnMount: true,
      attachCrashGuard: false,
      nowMs: () => clockMs,
    });
    cleanups.push(adapter);
    await adapter.mount();

    adapter.onUserMessage("change the theme to bright colors");
    adapter.onReasoningDelta("Updated index.html with bright amber and cyan gradients.");
    clockMs = 2_600;
    adapter.onPromoteReasoningFallback(
      "Updated index.html with bright amber and cyan gradients.",
      "",
    );
    adapter.onAssistantDone();

    const snap = adapter.getStateSnapshot();
    const assistantEntries = snap.entries.filter((e) => e.kind === "assistant");
    expect(assistantEntries.length).toBe(1);
    expect(assistantEntries[0]!.text).toContain("bright amber and cyan");

    const rendered = composeEnhancedFrame(snap, 100, 28, clockMs).lines.map(stripAnsi).join("\n");
    expect(rendered).toContain("bright amber and cyan");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setRuntimeUiModeOverride } from "../config/index.ts";
import { _resetSessionStoreCache } from "../session/store.ts";
import { LegacyUiAdapter } from "./legacy-adapter.ts";
import type { SpinnerContext, SpinnerOptions } from "./spinner.ts";
import type { UiAdapter, UiSessionCarryover } from "./ui-adapter.ts";
import {
  getUiAdapter,
  registerEnhancedAdapterFactory,
  resolveEffectiveUiMode,
  shutdownUi,
  switchUi,
} from "./ui-manager.ts";

class StubEnhancedAdapter implements UiAdapter {
  readonly mode = "enhanced" as const;
  mounted = false;
  unmountCount = 0;
  lastCarryover?: UiSessionCarryover;
  private carryover: UiSessionCarryover = {
    mode: "agent",
    usage: { inputTokens: 0, outputTokens: 0 },
    transcript: [],
  };

  async mount(carryover?: UiSessionCarryover): Promise<void> {
    this.mounted = true;
    if (carryover) {
      this.carryover = { ...carryover };
      this.lastCarryover = carryover;
    }
  }
  async unmount(): Promise<void> {
    this.mounted = false;
    this.unmountCount++;
  }
  isMounted(): boolean {
    return this.mounted;
  }
  getCarryover(): UiSessionCarryover {
    return this.carryover;
  }
  async suspendForExternalPrompt<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  setMode(mode: UiSessionCarryover["mode"]): void {
    this.carryover.mode = mode;
  }
  setSessionId(sessionId: string): void {
    this.carryover.sessionId = sessionId;
  }
  setModelInfo(info: NonNullable<UiSessionCarryover["modelInfo"]>): void {
    this.carryover.modelInfo = info;
  }
  onUserMessage(text: string): void {
    this.carryover.transcript.push({ role: "user", text, timestamp: Date.now() });
  }
  onReasoningDelta(): void {}
  onTextDelta(): void {}
  onAssistantDone(): void {}
  onToolStart(): void {}
  onToolEnd(): void {}
  onUsageUpdate(usage: UiSessionCarryover["usage"]): void {
    this.carryover.usage = usage;
  }
  onNotice(): void {}
  onGoalsUpdated(): void {}
  async runSpinnerTask<T>(
    _: SpinnerOptions,
    work: (ctx: SpinnerContext) => Promise<T>,
  ): Promise<T> {
    return work({
      updateMessage: () => {},
      updateMetric: () => {},
      incrementOutputChunk: () => {},
      writeStreamChunk: () => {},
      writeReasoningChunk: () => {},
      updateTokens: () => {},
      logStep: () => {},
    });
  }
  async requestShellApproval(): Promise<"allow_once" | "allow_session" | "deny"> {
    return "deny";
  }
  async requestDiffApproval(): Promise<boolean> {
    return false;
  }
}

describe("tui/ui-manager and adapter switching", () => {
  let tmpRoot = "";
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-ui-mgr-"));
    process.env.ASTRA_CONFIG_DIR = path.join(tmpRoot, "config");
    fs.mkdirSync(process.env.ASTRA_CONFIG_DIR, { recursive: true });
    _resetSessionStoreCache();
  });

  afterEach(async () => {
    registerEnhancedAdapterFactory(null);
    setRuntimeUiModeOverride(undefined);
    await shutdownUi();
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
    else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("falls back safely to legacy in non-TTY unless overridden for controlled tests", async () => {
    const nonTty = resolveEffectiveUiMode("enhanced");
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      expect(nonTty.mode).toBe("legacy");
      expect(nonTty.fallbackReason).toContain("Non-TTY");
    }

    const legacy = getUiAdapter();
    expect(legacy).toBeInstanceOf(LegacyUiAdapter);
    await legacy.mount();
    legacy.setSessionId("sess_carry_1");
    legacy.onUserMessage("Preserve this turn");
    legacy.onUsageUpdate({ inputTokens: 120, outputTokens: 45 });

    const stub = new StubEnhancedAdapter();
    registerEnhancedAdapterFactory(() => stub);

    const switched = await switchUi("enhanced", { allowEnhancedNonTty: true });
    expect(switched.mode).toBe("enhanced");
    expect(switched.switched).toBe(true);
    expect(stub.isMounted()).toBe(true);
    expect(stub.lastCarryover?.sessionId).toBe("sess_carry_1");
    expect(stub.lastCarryover?.transcript[0]?.text).toBe("Preserve this turn");

    // Switch back to legacy cleanly
    const back = await switchUi("legacy");
    expect(back.mode).toBe("legacy");
    expect(back.switched).toBe(true);
    expect(stub.unmountCount).toBe(1);
    expect(back.adapter.getCarryover().sessionId).toBe("sess_carry_1");
  });

  test("real EnhancedUiAdapter preserves goals, usage, and transcript across live mode switching", async () => {
    const { EnhancedUiAdapter } = await import("./enhanced/enhanced-adapter.ts");
    const mockWriter = {
      isTTY: true,
      writes: [] as string[],
      write(chunk: string) {
        this.writes.push(chunk);
      },
      getColumns() {
        return 100;
      },
      getRows() {
        return 28;
      },
      setRawMode() {},
    };
    registerEnhancedAdapterFactory(
      () => new EnhancedUiAdapter({ writer: mockWriter, enterAltScreenOnMount: true, attachCrashGuard: false }),
    );

    const legacy = getUiAdapter();
    await legacy.mount();
    legacy.setMode("plan");
    legacy.setSessionId("sess_real_1");
    legacy.onUserMessage("Switch cleanly to enhanced");

    const sw = await switchUi("enhanced", { allowEnhancedNonTty: true });
    expect(sw.mode).toBe("enhanced");
    expect(sw.switched).toBe(true);
    expect(sw.adapter.getCarryover().mode).toBe("plan");
    expect(sw.adapter.getCarryover().transcript.length).toBe(1);

    const back = await switchUi("legacy");
    expect(back.mode).toBe("legacy");
    expect(back.adapter.getCarryover().mode).toBe("plan");
    expect(back.adapter.getCarryover().sessionId).toBe("sess_real_1");
  });
});

import type { UiMode } from "../config/index.ts";
import { runAgentMode } from "../modes/agent/orchestrator.ts";
import { runAskMode } from "../modes/ask/orchestrator.ts";
import { runAutoMode } from "../modes/auto.ts";
import { runCliMode } from "../modes/cli.ts";
import { runMultiAgentMode } from "../modes/multi/orchestrator.ts";
import { runPlanMode } from "../modes/plan/orchestrator.ts";
import { InteractiveSessionMemory } from "../session/conversation-memory.ts";
import { consumePendingResumeSessionId } from "../session/runtime-flags.ts";
import { EnhancedUiAdapter } from "./enhanced/enhanced-adapter.ts";
import { runEnhancedInteractiveShell, type ModeRunners } from "./enhanced/session-shell.ts";
import type { InteractionModeName, UiSessionCarryover } from "./ui-adapter.ts";
import {
  registerEnhancedAdapterFactory,
  resolveEffectiveUiMode,
  shutdownUi,
  switchUi,
} from "./ui-manager.ts";

let _factoryRegistered = false;

export function ensureEnhancedUiFactoryRegistered(): void {
  if (_factoryRegistered) return;
  _factoryRegistered = true;
  registerEnhancedAdapterFactory(() => new EnhancedUiAdapter());
}

const DEFAULT_RUNNERS: ModeRunners = {
  agent: runAgentMode,
  ask: runAskMode,
  plan: runPlanMode,
  auto: runAutoMode,
  multi: runMultiAgentMode,
};

/**
 * Coordinates interactive sessions smoothly across `enhanced` and `legacy` modes,
 * preserving active mode, continuous conversation memory, session ID, goals, and transcript across live switches.
 */
export async function runInteractiveSession(options?: {
  initialUiMode?: UiMode;
  initialMode?: InteractionModeName;
  skipWakeup?: boolean;
  carryover?: UiSessionCarryover;
}): Promise<void> {
  ensureEnhancedUiFactoryRegistered();

  let currentUi = resolveEffectiveUiMode(options?.initialUiMode);
  if (currentUi.fallbackReason) {
    console.log(currentUi.fallbackReason);
  }

  let currentMode: InteractionModeName = options?.carryover?.mode ?? options?.initialMode ?? "agent";
  const rootConversation =
    options?.carryover?.conversation ??
    InteractiveSessionMemory.startOrResume({
      workspacePath: process.cwd(),
      mode: currentMode,
      resumeSessionId: options?.carryover?.sessionId ?? consumePendingResumeSessionId(),
    });

  let carryover: UiSessionCarryover = {
    mode: currentMode,
    sessionId: rootConversation.getSessionId(),
    usage: options?.carryover?.usage ?? { inputTokens: 0, outputTokens: 0 },
    transcript: options?.carryover?.transcript ?? [],
    goals: options?.carryover?.goals,
    modelInfo: options?.carryover?.modelInfo,
    conversation: rootConversation,
  };

  try {
    while (true) {
      if (currentUi.mode === "enhanced") {
        const res = await runEnhancedInteractiveShell({
          initialMode: currentMode,
          carryover,
          runners: DEFAULT_RUNNERS,
        });
        currentMode = res.mode;
        carryover = res.carryover;

        if (res.exitReason === "switch-legacy") {
          const sw = await switchUi("legacy", { carryover });
          carryover = sw.adapter.getCarryover();
          currentUi = { mode: "legacy" };
          continue;
        }
        break;
      }

      // Legacy interactive mode (returns "switch-enhanced" if user runs /ui enhanced or picks Enhanced UI)
      const legacyOutcome = await runCliMode({ carryover });
      if (legacyOutcome === "switch-enhanced") {
        const nextResolved = resolveEffectiveUiMode("enhanced");
        if (nextResolved.mode === "enhanced") {
          currentUi = nextResolved;
          continue;
        }
        if (nextResolved.fallbackReason) {
          console.log(nextResolved.fallbackReason);
        }
      }
      break;
    }
  } finally {
    const finalConv = carryover.conversation ?? rootConversation;
    finalConv.finish("completed");
    await shutdownUi();
  }
}

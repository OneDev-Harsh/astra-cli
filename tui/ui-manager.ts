import { isLocalProvider, resolveProviderConfigSafe } from "../ai/index.ts";
import { resolveUiConfig, type UiMode } from "../config/index.ts";
import { logAndContinue } from "../core/logger.ts";
import { disposeAllGoalSettleTimers } from "../session/goal-coordinator.ts";
import { goalManager } from "../session/goals.ts";
import { LegacyUiAdapter } from "./legacy-adapter.ts";
import type { UiAdapter, UiModelInfo, UiSessionCarryover } from "./ui-adapter.ts";

export type EnhancedAdapterFactory = () => UiAdapter;

let _activeAdapter: UiAdapter | null = null;
let _enhancedFactory: EnhancedAdapterFactory | null = null;
let _fallbackLogged = false;
let _goalsUnsub: (() => void) | null = null;

export function registerEnhancedAdapterFactory(factory: EnhancedAdapterFactory | null): void {
  _enhancedFactory = factory;
}

export function isInteractiveTty(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function detectCurrentUiModelInfo(): UiModelInfo {
  const resolved = resolveProviderConfigSafe();
  if (!resolved) {
    return { provider: "unconfigured", modelId: "(not set)" };
  }
  return {
    provider: isLocalProvider(resolved.provider)
      ? resolved.backend ?? resolved.provider
      : resolved.provider,
    modelId: resolved.modelId || "(not set)",
    backend: resolved.backend,
    profileName: resolved.profileName,
    contextWindow: resolved.contextWindow,
    toolProfile: resolved.resolvedToolProfile,
  };
}

export function resolveEffectiveUiMode(
  requestedMode?: UiMode,
  options?: { allowEnhancedNonTty?: boolean },
): { mode: UiMode; fallbackReason?: string } {
  const cfg = resolveUiConfig(requestedMode);
  if (cfg.mode === "enhanced" && !options?.allowEnhancedNonTty && !isInteractiveTty()) {
    if (!_fallbackLogged) {
      _fallbackLogged = true;
      logAndContinue("ui-manager", new Error("Enhanced UI skipped: non-TTY stream"), {
        stdinTty: Boolean(process.stdin.isTTY),
        stdoutTty: Boolean(process.stdout.isTTY),
      });
    }
    return {
      mode: "legacy",
      fallbackReason: "Non-TTY terminal detected; using legacy UI.",
    };
  }
  return { mode: cfg.mode };
}

function attachGoalSubscription(adapter: UiAdapter): void {
  if (_goalsUnsub) {
    _goalsUnsub();
    _goalsUnsub = null;
  }
  _goalsUnsub = goalManager.onGoalsChanged((snapshot) => {
    const activeSess = adapter.getCarryover().sessionId;
    if (!activeSess || activeSess === snapshot.sessionId) {
      adapter.onGoalsUpdated(snapshot);
    }
  });
}

function createAdapterForMode(mode: UiMode): UiAdapter {
  if (mode === "enhanced" && _enhancedFactory) {
    return _enhancedFactory();
  }
  return new LegacyUiAdapter();
}

export function getUiAdapter(): UiAdapter {
  if (!_activeAdapter) {
    _activeAdapter = new LegacyUiAdapter();
    attachGoalSubscription(_activeAdapter);
  }
  return _activeAdapter;
}

export function getActiveUiMode(): UiMode {
  return getUiAdapter().mode;
}

export async function switchUi(
  requestedMode?: UiMode,
  options?: { allowEnhancedNonTty?: boolean; carryover?: UiSessionCarryover },
): Promise<{ mode: UiMode; switched: boolean; fallbackReason?: string; adapter: UiAdapter }> {
  const { mode: effectiveMode, fallbackReason } = resolveEffectiveUiMode(requestedMode, {
    allowEnhancedNonTty: options?.allowEnhancedNonTty,
  });

  const targetMode: UiMode =
    effectiveMode === "enhanced" && !_enhancedFactory ? "legacy" : effectiveMode;
  const resolvedFallback =
    effectiveMode === "enhanced" && !_enhancedFactory
      ? "Enhanced UI adapter not registered; using legacy UI."
      : fallbackReason;

  if (_activeAdapter && _activeAdapter.mode === targetMode && _activeAdapter.isMounted()) {
    return {
      mode: targetMode,
      switched: false,
      fallbackReason: resolvedFallback,
      adapter: _activeAdapter,
    };
  }

  const carryover: UiSessionCarryover =
    options?.carryover ??
    _activeAdapter?.getCarryover() ?? {
      mode: "agent",
      modelInfo: detectCurrentUiModelInfo(),
      usage: { inputTokens: 0, outputTokens: 0 },
      transcript: [],
    };

  if (_activeAdapter && _activeAdapter.isMounted()) {
    await _activeAdapter.unmount();
  }

  const nextAdapter = createAdapterForMode(targetMode);
  await nextAdapter.mount(carryover);
  _activeAdapter = nextAdapter;
  attachGoalSubscription(nextAdapter);

  return {
    mode: nextAdapter.mode,
    switched: true,
    fallbackReason: resolvedFallback,
    adapter: nextAdapter,
  };
}

export async function shutdownUi(): Promise<void> {
  disposeAllGoalSettleTimers();
  if (_goalsUnsub) {
    _goalsUnsub();
    _goalsUnsub = null;
  }
  if (_activeAdapter) {
    try {
      await _activeAdapter.unmount();
    } finally {
      _activeAdapter = null;
    }
  }
}

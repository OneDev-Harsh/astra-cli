/**
 * AI Model Entry Point & Cache Façade
 *
 * Delegates model resolution, caching, and instantiation to the scalable
 * provider registry (`ai/providers/`), while preserving full backward
 * compatibility for existing callers and tests.
 */

import type { LanguageModel } from "ai";
import {
  clearModelCache,
  getModelFromRegistry,
  resolveProviderConfigSafe,
  type ModelOverride,
} from "./providers/index.ts";
import { isSandboxEnabled, SANDBOX_MODEL } from "./sandbox-config.ts";

/**
 * Get the cached agent model instance.
 * Accepts an optional sessionId for prompt caching and optional per-run/per-agent overrides.
 */
export async function getAgentModel(
  sessionId?: string,
  overrides?: ModelOverride,
): Promise<LanguageModel> {
  return getModelFromRegistry(sessionId, overrides);
}

export function isSandboxMode(): boolean {
  const resolved = resolveProviderConfigSafe();
  if (resolved) return resolved.provider === "sandbox";
  return isSandboxEnabled();
}

export function getSandboxConfigSafe(): {
  enabled: boolean;
  model: string;
} {
  return {
    enabled: isSandboxMode(),
    model: SANDBOX_MODEL,
  };
}

export function invalidateModelCache(): void {
  clearModelCache();
}

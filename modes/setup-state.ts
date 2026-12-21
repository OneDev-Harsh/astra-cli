import {
  getConfig,
  updateGlobalConfig,
  type AstraConfig,
  type LocalBackend,
  type ProviderProfileConfig,
  type ThinkingMode,
  type ToolProfile,
} from "../config/index.ts";
import {
  clearModelCache,
  getLocalPreset,
  isLocalProvider,
  normalizeOpenAIBaseUrl,
  saveConfig,
  SANDBOX_MODEL,
} from "../ai/index.ts";

export interface LocalSetupStateInput {
  backend: LocalBackend;
  baseUrl?: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  contextWindow?: number;
  thinking?: ThinkingMode;
  structuredOutputs?: boolean;
  toolProfile?: ToolProfile;
  profileName?: string;
}

export interface StandardSetupStateInput {
  apiKey?: string;
  model?: string;
  firecrawlKey?: string;
  skillsDirs?: string;
}

/**
 * Non-destructively persist a Local LLM profile into `<configDir>/astra.json`,
 * storing any optional API token only in `<configDir>/.env` (`ASTRA_LOCAL_API_KEY`).
 * Preserves existing OpenRouter keys, Firecrawl keys, skillsDirs, retry settings, and other profiles.
 */
export function applyLocalSetupState(input: LocalSetupStateInput): {
  profileName: string;
  config: AstraConfig;
} {
  const preset = getLocalPreset(input.backend);
  const normalizedUrl = normalizeOpenAIBaseUrl(input.baseUrl ?? preset.defaultBaseUrl);
  const profileName = (input.profileName?.trim() || `local-${input.backend}`).replace(/[^a-zA-Z0-9._-]/g, "-");
  const cleanKey = input.apiKey?.trim();
  const hasExplicitKey = Boolean(cleanKey && cleanKey !== "local" && !cleanKey.startsWith("{env:"));

  const envEntries: Record<string, string> = {
    ASTRA_SANDBOX_ENABLED: "false",
  };
  if (hasExplicitKey && cleanKey) {
    envEntries.ASTRA_LOCAL_API_KEY = cleanKey;
  }
  saveConfig(envEntries);

  const apiKeyRef = hasExplicitKey
    ? "{env:ASTRA_LOCAL_API_KEY}"
    : cleanKey?.startsWith("{env:")
      ? cleanKey
      : undefined;

  const profileEntry: ProviderProfileConfig = {
    provider: input.backend,
    backend: input.backend,
    baseUrl: normalizedUrl,
    model: input.model.trim(),
    timeoutMs: input.timeoutMs ?? 120_000,
    thinking: input.thinking ?? "auto",
    toolProfile: input.toolProfile ?? "auto",
    ...(input.structuredOutputs !== undefined ? { structuredOutputs: input.structuredOutputs } : {}),
    ...(input.contextWindow && input.contextWindow > 0 ? { contextWindow: input.contextWindow } : {}),
    ...(apiKeyRef ? { apiKey: apiKeyRef } : {}),
  };

  const config = updateGlobalConfig((current) => {
    current.provider = input.backend;
    current.activeProfile = profileName;
    current.profiles = {
      ...(current.profiles ?? {}),
      [profileName]: profileEntry,
    };
    return current;
  });

  clearModelCache();
  return { profileName, config };
}

/**
 * Switch cleanly to Standard OpenRouter Mode without losing saved local profiles.
 * Clears any previous local `activeProfile` so it cannot shadow OpenRouter.
 */
export function applyStandardSetupState(input: StandardSetupStateInput): AstraConfig {
  const entries: Record<string, string> = {
    ASTRA_SANDBOX_ENABLED: "false",
  };
  if (input.apiKey?.trim()) entries.OPENROUTER_API_KEY = input.apiKey.trim();
  if (input.model?.trim()) entries.OPENROUTER_DEFAULT_MODEL = input.model.trim();
  if (input.firecrawlKey?.trim()) entries.FIRECRAWL_API_KEY = input.firecrawlKey.trim();
  if (input.skillsDirs?.trim()) entries.SKILLS_DIRS = input.skillsDirs.trim();
  saveConfig(entries);

  const config = updateGlobalConfig((current) => {
    current.provider = "openrouter";
    delete current.activeProfile;
    if (input.model?.trim()) {
      current.model = input.model.trim();
    } else if (typeof current.model === "string" && !current.model.includes("/")) {
      delete current.model;
    }
    return current;
  });

  clearModelCache();
  return config;
}

/**
 * Switch cleanly to Sandbox Mode while preserving saved local profiles for later switching.
 */
export function applySandboxSetupState(): AstraConfig {
  saveConfig({ ASTRA_SANDBOX_ENABLED: "true" });

  const config = updateGlobalConfig((current) => {
    current.provider = "sandbox";
    delete current.activeProfile;
    return current;
  });

  clearModelCache();
  return config;
}

/**
 * Switch the active profile (or built-in cloud provider `"openrouter"` / `"sandbox"`).
 */
export function switchActiveProfile(targetName: string): {
  kind: "profile" | "openrouter" | "sandbox";
  name: string;
  config: AstraConfig;
} {
  const cfg = getConfig();
  const profile = cfg.profiles?.[targetName];

  if (profile) {
    const isLocal = isLocalProvider(profile.provider);
    saveConfig({
      ASTRA_SANDBOX_ENABLED: profile.provider === "sandbox" ? "true" : "false",
    });
    const updated = updateGlobalConfig((current) => {
      current.activeProfile = targetName;
      current.provider = profile.provider;
      return current;
    });
    clearModelCache();
    return { kind: isLocal ? "profile" : profile.provider === "sandbox" ? "sandbox" : "openrouter", name: targetName, config: updated };
  }

  if (targetName === "openrouter") {
    const updated = applyStandardSetupState({});
    return { kind: "openrouter", name: "openrouter", config: updated };
  }

  if (targetName === "sandbox") {
    saveConfig({ ASTRA_SANDBOX_ENABLED: "true" });
    const updated = updateGlobalConfig((current) => {
      current.provider = "sandbox";
      delete current.activeProfile;
      return current;
    });
    clearModelCache();
    return { kind: "sandbox", name: `sandbox (${SANDBOX_MODEL})`, config: updated };
  }

  const available = Object.keys(cfg.profiles ?? {});
  throw new Error(
    `Profile "${targetName}" does not exist.` +
      (available.length ? `\n  Saved profiles: ${available.join(", ")}` : '\n  Run "astra setup" to create a profile.'),
  );
}

/**
 * Remove a saved profile from global `<configDir>/astra.json`.
 */
export function removeSavedProfile(name: string): { removed: boolean; clearedActive: boolean } {
  const cfg = getConfig();
  if (!cfg.profiles?.[name]) {
    return { removed: false, clearedActive: false };
  }
  let clearedActive = false;
  updateGlobalConfig((current) => {
    if (current.profiles) {
      delete current.profiles[name];
      if (Object.keys(current.profiles).length === 0) {
        delete current.profiles;
      }
    }
    if (current.activeProfile === name) {
      delete current.activeProfile;
      clearedActive = true;
    }
    return current;
  });
  clearModelCache();
  return { removed: true, clearedActive };
}

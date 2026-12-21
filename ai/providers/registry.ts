import type { LanguageModel } from "ai";
import {
  getConfig,
  getConfigDir,
  substituteValue,
  type LocalBackend,
  type ProviderProfileConfig,
  type ProviderType,
  type ThinkingMode,
  type ToolProfile,
} from "../../config/index.ts";
import { PROVIDER_TYPES } from "../../config/index.ts";
import { getEnv, getProcessEnvOnly } from "../config-loader.ts";
import { SANDBOX_MODEL } from "../sandbox-config.ts";
import { localOpenAIAdapter } from "./local-openai.ts";
import { openRouterAdapter } from "./openrouter.ts";
import { getLocalPreset, isLocalProvider, normalizeOpenAIBaseUrl } from "./presets.ts";
import { sandboxAdapter } from "./sandbox.ts";
import type { ModelOverride, ProviderAdapter, ResolvedProviderConfig } from "./types.ts";

// ── Runtime CLI Override State ─────────────────────────────────────────────

let _runtimeOverrides: ModelOverride = {};

export function setRuntimeModelOverrides(overrides: ModelOverride): void {
  _runtimeOverrides = { ...overrides };
}

export function getRuntimeModelOverrides(): ModelOverride {
  return { ..._runtimeOverrides };
}

export function clearRuntimeModelOverrides(): void {
  _runtimeOverrides = {};
}

// ── Adapter Registry ───────────────────────────────────────────────────────

const _adapters: ProviderAdapter[] = [
  localOpenAIAdapter,
  sandboxAdapter,
  openRouterAdapter,
];

export function registerProviderAdapter(adapter: ProviderAdapter): void {
  const existing = _adapters.findIndex((a) => a.id === adapter.id);
  if (existing >= 0) {
    _adapters[existing] = adapter;
  } else {
    _adapters.unshift(adapter);
  }
  clearModelCache();
}

// ── Model Cache ────────────────────────────────────────────────────────────

interface CachedEntry {
  cacheKey: string;
  model: LanguageModel;
}

let _modelCache: CachedEntry | null = null;

export function clearModelCache(): void {
  _modelCache = null;
}

// ── Precedence Helpers ─────────────────────────────────────────────────────

function parseProviderType(raw: string | undefined): ProviderType | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase() as ProviderType;
  if (PROVIDER_TYPES.includes(normalized)) return normalized;
  throw new Error(
    `Unknown provider "${raw}". Supported providers: ${PROVIDER_TYPES.join(", ")}.`,
  );
}

function parseToolProfile(raw: string | undefined): ToolProfile | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "auto" || normalized === "full" || normalized === "core") {
    return normalized;
  }
  throw new Error(
    `Invalid tool profile "${raw}". Use: auto, full, or core.`,
  );
}

function resolveApiKeyPlaceholder(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.includes("{env:") || raw.includes("{file:")) {
    const resolved = substituteValue(raw, getConfigDir());
    return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
  }
  return raw.trim() || undefined;
}

function resolveEffectiveToolProfile(
  toolProfile: ToolProfile,
  provider: ProviderType,
  contextWindow?: number,
): "core" | "full" {
  if (toolProfile === "core") return "core";
  if (toolProfile === "full") return "full";
  if (isLocalProvider(provider)) {
    return contextWindow !== undefined && contextWindow >= 32_768 ? "full" : "core";
  }
  return "full";
}

function mergeOverrides(callOverrides?: ModelOverride): ModelOverride {
  return {
    ..._runtimeOverrides,
    ...callOverrides,
  };
}

/**
 * Resolve complete provider configuration using strict 5-tier precedence:
 * 1. Per-run CLI flags / direct call overrides
 * 2. External process environment variables (`ASTRA_*`, `OPENROUTER_*`, etc.)
 * 3. Merged layered `astra.json` / `astra.jsonc`
 * 4. Legacy `<configDir>/.env`
 * 5. Built-in defaults (`DEFAULT_CONFIG`)
 */
export function resolveProviderConfig(callOverrides?: ModelOverride): ResolvedProviderConfig {
  // Ensure <configDir>/.env is loaded into process.env BEFORE getConfig() performs {env:} substitution
  getEnv("ASTRA_SANDBOX_ENABLED");

  const overrides = mergeOverrides(callOverrides);
  const config = getConfig();

  const shellProvider = parseProviderType(getProcessEnvOnly("ASTRA_PROVIDER"));
  const shellProfile = getProcessEnvOnly("ASTRA_PROFILE");
  const shellModel = getProcessEnvOnly("ASTRA_MODEL");
  const shellLocalModel = getProcessEnvOnly("ASTRA_LOCAL_MODEL");
  const shellLocalBaseUrl = getProcessEnvOnly("ASTRA_LOCAL_BASE_URL");
  const shellLocalApiKey = getProcessEnvOnly("ASTRA_LOCAL_API_KEY");
  const shellOpenRouterModel = getProcessEnvOnly("OPENROUTER_DEFAULT_MODEL");
  const shellSandboxEnabled = getProcessEnvOnly("ASTRA_SANDBOX_ENABLED");
  const shellToolProfile = parseToolProfile(getProcessEnvOnly("ASTRA_TOOL_PROFILE"));

  const envProvider = parseProviderType(getEnv("ASTRA_PROVIDER"));
  const envProfile = getEnv("ASTRA_PROFILE");
  const envModel = getEnv("ASTRA_MODEL");
  const envLocalModel = getEnv("ASTRA_LOCAL_MODEL");
  const envLocalBaseUrl = getEnv("ASTRA_LOCAL_BASE_URL");
  const envLocalApiKey = getEnv("ASTRA_LOCAL_API_KEY");
  const envOpenRouterModel = getEnv("OPENROUTER_DEFAULT_MODEL");
  const envSandboxEnabled = getEnv("ASTRA_SANDBOX_ENABLED");
  const envToolProfile = parseToolProfile(getEnv("ASTRA_TOOL_PROFILE"));

  // Explicit profile selection vs config activeProfile
  const explicitProfileName = overrides.profile ?? shellProfile;
  const fallbackProfileName = envProfile ?? config.activeProfile;

  let profileName: string | undefined = explicitProfileName ?? fallbackProfileName;
  let profileObj: ProviderProfileConfig | undefined;

  if (explicitProfileName) {
    profileObj = config.profiles?.[explicitProfileName];
    if (!profileObj) {
      const available = Object.keys(config.profiles ?? {});
      throw new Error(
        `Profile "${explicitProfileName}" not found in astra.json.` +
          (available.length ? `\n  Available profiles: ${available.join(", ")}` : '\n  Run "astra setup" to create a profile.'),
      );
    }
  } else if (profileName && config.profiles?.[profileName]) {
    profileObj = config.profiles[profileName];
  } else {
    profileName = undefined;
  }

  // If caller overrode provider to a DIFFERENT provider without passing --profile,
  // avoid leaking a stale activeProfile's baseUrl or model.
  const highProviderOverride = overrides.provider ?? shellProvider;
  if (highProviderOverride && !explicitProfileName && profileObj && profileObj.provider !== highProviderOverride) {
    profileObj = undefined;
    profileName = undefined;
  }

  // Determine effective provider
  const configProviderStr = typeof config.provider === "string" ? config.provider : undefined;
  let provider: ProviderType;

  if (highProviderOverride) {
    provider = highProviderOverride;
  } else if (overrides.baseUrl || shellLocalBaseUrl) {
    const inferred = profileObj?.provider ?? envProvider ?? configProviderStr;
    provider = inferred && isLocalProvider(inferred) ? inferred : "openai-compatible";
  } else if (explicitProfileName && profileObj?.provider) {
    provider = profileObj.provider;
  } else if (shellSandboxEnabled === "true") {
    provider = "sandbox";
  } else if (profileObj?.provider) {
    provider = profileObj.provider;
  } else if (configProviderStr) {
    provider = configProviderStr;
  } else if (envProvider) {
    provider = envProvider;
  } else if (envSandboxEnabled === "true") {
    provider = "sandbox";
  } else {
    provider = "openrouter";
  }

  // Clear profileObj if shellSandboxEnabled preempted activeProfile
  if (!explicitProfileName && !highProviderOverride && !overrides.baseUrl && !shellLocalBaseUrl && shellSandboxEnabled === "true") {
    profileObj = undefined;
    profileName = undefined;
  }

  // Same-backend local config lookup (avoid bleeding another backend's baseUrl)
  const localCfg = config.local;
  const localCfgMatchesProvider =
    isLocalProvider(provider) &&
    localCfg &&
    (!profileObj || (localCfg.backend ?? configProviderStr) === provider);

  const backend: LocalBackend | undefined = isLocalProvider(provider)
    ? profileObj?.backend ??
      (localCfgMatchesProvider ? localCfg?.backend : undefined) ??
      provider
    : undefined;

  // Thinking mode resolution (overrides > env > profile > localCfg > default)
  const thinking: ThinkingMode =
    overrides.noThink
      ? "off"
      : overrides.thinking ??
        profileObj?.thinking ??
        (localCfgMatchesProvider ? localCfg?.thinking : undefined) ??
        "auto";

  const structuredOutputs =
    overrides.structuredOutputs ??
    profileObj?.structuredOutputs ??
    (localCfgMatchesProvider ? localCfg?.structuredOutputs : undefined) ??
    false;

  const timeoutMs =
    overrides.timeoutMs ??
    profileObj?.timeoutMs ??
    (localCfgMatchesProvider ? localCfg?.timeoutMs : undefined) ??
    120_000;

  const contextWindow =
    overrides.contextWindow ??
    profileObj?.contextWindow ??
    (localCfgMatchesProvider ? localCfg?.contextWindow : undefined);

  const toolProfile: ToolProfile =
    overrides.toolProfile ??
    shellToolProfile ??
    profileObj?.toolProfile ??
    (localCfgMatchesProvider ? localCfg?.toolProfile : undefined) ??
    envToolProfile ??
    "auto";

  const resolvedToolProfile = resolveEffectiveToolProfile(toolProfile, provider, contextWindow);

  const extraBody =
    overrides.extraBody ??
    profileObj?.extraBody ??
    (localCfgMatchesProvider ? localCfg?.extraBody : undefined);

  // Provider-specific modelId, baseUrl, apiKey
  let modelId = "";
  let baseUrl: string | undefined;
  let apiKey: string | undefined;

  if (isLocalProvider(provider)) {
    const preset = getLocalPreset(backend ?? provider);
    const rawBaseUrl =
      overrides.baseUrl ??
      shellLocalBaseUrl ??
      profileObj?.baseUrl ??
      (localCfgMatchesProvider ? localCfg?.baseUrl : undefined) ??
      envLocalBaseUrl ??
      preset.defaultBaseUrl;

    baseUrl = normalizeOpenAIBaseUrl(rawBaseUrl);

    modelId =
      overrides.model ??
      shellModel ??
      shellLocalModel ??
      profileObj?.model ??
      (localCfgMatchesProvider ? localCfg?.model : undefined) ??
      (configProviderStr && isLocalProvider(configProviderStr) ? config.model : undefined) ??
      envModel ??
      envLocalModel ??
      "";

    const rawKey =
      overrides.apiKey ??
      shellLocalApiKey ??
      resolveApiKeyPlaceholder(profileObj?.apiKey) ??
      resolveApiKeyPlaceholder(localCfgMatchesProvider ? localCfg?.apiKey : undefined) ??
      envLocalApiKey;

    apiKey = rawKey || "local";
  } else if (provider === "sandbox") {
    modelId =
      overrides.model ??
      shellModel ??
      profileObj?.model ??
      envModel ??
      SANDBOX_MODEL;
  } else {
    // OpenRouter (Tier 1 overrides > Tier 2 shell env > Tier 3 astra.json > Tier 4 .env)
    modelId =
      overrides.model ??
      shellModel ??
      shellOpenRouterModel ??
      profileObj?.model ??
      config.model ??
      envModel ??
      envOpenRouterModel ??
      "";

    apiKey =
      overrides.apiKey ??
      resolveApiKeyPlaceholder(profileObj?.apiKey) ??
      getEnv("OPENROUTER_API_KEY");
  }

  return {
    provider,
    backend,
    profileName,
    modelId: modelId.trim(),
    baseUrl,
    apiKey,
    timeoutMs,
    contextWindow,
    thinking,
    structuredOutputs,
    toolProfile,
    resolvedToolProfile,
    extraBody,
  };
}

/**
 * Resolve current provider configuration without throwing on invalid/missing overrides.
 */
export function resolveProviderConfigSafe(callOverrides?: ModelOverride): ResolvedProviderConfig | null {
  try {
    return resolveProviderConfig(callOverrides);
  } catch {
    return null;
  }
}

/**
 * Instantiate (or reuse from cache) a Vercel AI SDK v6 LanguageModel for any configured provider.
 */
export async function getModelFromRegistry(
  sessionId?: string,
  overrides?: ModelOverride,
): Promise<LanguageModel> {
  const resolved = resolveProviderConfig(overrides);

  if (isLocalProvider(resolved.provider) && !resolved.modelId) {
    throw new Error(
      `No model configured for local provider "${resolved.provider}".` +
        '\n  Run "astra setup" -> Local LLM, or pass --model <model>.',
    );
  }

  const cacheKey = [
    resolved.provider,
    resolved.backend ?? "",
    resolved.baseUrl ?? "",
    resolved.modelId,
    resolved.thinking,
    String(resolved.structuredOutputs),
    resolved.apiKey ?? "",
    sessionId ?? "",
  ].join("|");

  if (_modelCache && _modelCache.cacheKey === cacheKey) {
    return _modelCache.model;
  }

  const adapter = _adapters.find((a) => a.supports(resolved.provider));
  if (!adapter) {
    throw new Error(`No provider adapter registered for "${resolved.provider}".`);
  }

  const model = await adapter.createModel(resolved, sessionId);
  _modelCache = { cacheKey, model };
  return model;
}

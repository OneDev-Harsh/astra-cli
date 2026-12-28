/**
 * Config validation + editor schema.
 *
 * `astra.schema.json` provides editor autocomplete for any `astra.json` /
 * `astra.jsonc` file. `validateConfig` performs a lightweight structural
 * check at load time with actionable error messages — deliberately not a
 * full JSON-Schema validator (no extra runtime dependency).
 */

import type {
  AstraConfig,
  LocalBackend,
  LocalProviderConfig,
  MemoryConfig,
  PermissionAction,
  ProviderProfileConfig,
  ProviderType,
  RagConfig,
  RagDevice,
  RagEmbeddingProvider,
  SafetyConfig,
  ShellPolicyMode,
  ThinkingMode,
  ToolProfile,
} from "./types.ts";

export const ASTRA_CONFIG_SCHEMA_ID = "https://astra.dev/config.json";
export const ASTRA_CONFIG_SCHEMA_URL = ASTRA_CONFIG_SCHEMA_ID;

import schema from "./astra.schema.json" with { type: "json" };

export function getSchemaJson(): unknown {
  return schema;
}

const PERMISSION_ACTIONS: PermissionAction[] = ["allow", "ask", "deny"];
export const PROVIDER_TYPES: ProviderType[] = [
  "openrouter",
  "sandbox",
  "ollama",
  "unsloth",
  "llama-cpp",
  "lmstudio",
  "vllm",
  "openai-compatible",
];
export const LOCAL_BACKENDS: LocalBackend[] = [
  "ollama",
  "unsloth",
  "llama-cpp",
  "lmstudio",
  "vllm",
  "openai-compatible",
];
export const TOOL_PROFILES: ToolProfile[] = ["auto", "full", "core"];
export const THINKING_MODES: ThinkingMode[] = ["auto", "on", "off"];
export const SHELL_POLICY_MODES: ShellPolicyMode[] = ["ask", "allow-readonly", "allow-all"];
export const RAG_EMBEDDING_PROVIDERS: RagEmbeddingProvider[] = ["none", "ollama", "openai-compatible"];
export const RAG_DEVICES: RagDevice[] = ["cpu", "auto"];

function isLocalProviderType(provider: unknown): provider is LocalBackend {
  return typeof provider === "string" && LOCAL_BACKENDS.includes(provider as LocalBackend);
}

/**
 * Lightweight structural validation. Returns a list of human-readable
 * issues (empty = valid).
 */
export function validateConfig(config: AstraConfig): string[] {
  const issues: string[] = [];

  if (typeof config.provider === "string") {
    if (!PROVIDER_TYPES.includes(config.provider)) {
      issues.push(
        `"provider" must be one of ${PROVIDER_TYPES.join(", ")} (got "${config.provider}").`
      );
    }
  } else if (config.provider !== undefined && (config.provider === null || typeof config.provider !== "object" || Array.isArray(config.provider))) {
    issues.push(`"provider" must be a provider name string or provider settings map.`);
  }

  if (config.activeProfile !== undefined && typeof config.activeProfile !== "string") {
    issues.push(`"activeProfile" must be a string.`);
  }

  if (config.model !== undefined && typeof config.model !== "string") {
    issues.push(`"model" must be a string like "provider/model" (got ${typeof config.model}).`);
  }
  const activeProfileProvider =
    config.activeProfile && config.profiles?.[config.activeProfile]?.provider;
  const effectiveProvider = typeof config.provider === "string" ? config.provider : activeProfileProvider;
  if (
    typeof config.model === "string" &&
    config.model &&
    !isLocalProviderType(effectiveProvider) &&
    config.model.split("/").length < 2
  ) {
    issues.push(
      `"model" should be in "provider/model" form (got "${config.model}"). ` +
        `Example: "anthropic/claude-sonnet-4-5".`
    );
  }
  if (config.small_model !== undefined && typeof config.small_model !== "string") {
    issues.push(`"small_model" must be a string.`);
  }
  if (config.share !== undefined && !["manual", "auto", "disabled"].includes(config.share)) {
    issues.push(`"share" must be one of "manual", "auto", "disabled" (got "${config.share}").`);
  }
  if (config.instructions !== undefined && !Array.isArray(config.instructions)) {
    issues.push(`"instructions" must be an array of glob patterns.`);
  }
  if (config.skillsDirs !== undefined && !Array.isArray(config.skillsDirs)) {
    issues.push(`"skillsDirs" must be an array of paths.`);
  }

  validateLocalLike(issues, "local", config.local, false);
  validateProfiles(issues, config.profiles);
  validateSafety(issues, config.safety);
  validateMemory(issues, config.memory);
  validateRag(issues, config.rag);
  validatePermission(issues, "permission", config.permission);
  validateAgents(issues, config.agent);
  validateCommands(issues, config.command);

  return issues;
}

function validateLocalLike(
  issues: string[],
  label: string,
  entry: LocalProviderConfig | ProviderProfileConfig | undefined,
  requireProvider: boolean
): void {
  if (entry === undefined) return;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    issues.push(`"${label}" must be an object.`);
    return;
  }

  if (requireProvider) {
    const profile = entry as ProviderProfileConfig;
    if (typeof profile.provider !== "string" || !PROVIDER_TYPES.includes(profile.provider)) {
      issues.push(
        `"${label}.provider" must be one of ${PROVIDER_TYPES.join(", ")} (got "${String(profile.provider)}").`
      );
    }
  }

  if (entry.backend !== undefined && !LOCAL_BACKENDS.includes(entry.backend)) {
    issues.push(
      `"${label}.backend" must be one of ${LOCAL_BACKENDS.join(", ")} (got "${entry.backend}").`
    );
  }
  if (entry.baseUrl !== undefined && (typeof entry.baseUrl !== "string" || entry.baseUrl.trim() === "")) {
    issues.push(`"${label}.baseUrl" must be a non-empty URL string.`);
  }
  if (entry.model !== undefined && (typeof entry.model !== "string" || entry.model.trim() === "")) {
    issues.push(`"${label}.model" must be a non-empty string.`);
  }
  if (entry.apiKey !== undefined && typeof entry.apiKey !== "string") {
    issues.push(`"${label}.apiKey" must be a string (literal or "{env:VAR}").`);
  }
  if (entry.timeoutMs !== undefined && (typeof entry.timeoutMs !== "number" || entry.timeoutMs <= 0)) {
    issues.push(`"${label}.timeoutMs" must be a positive number.`);
  }
  if (entry.contextWindow !== undefined && (typeof entry.contextWindow !== "number" || entry.contextWindow <= 0)) {
    issues.push(`"${label}.contextWindow" must be a positive integer.`);
  }
  if (entry.thinking !== undefined && !THINKING_MODES.includes(entry.thinking)) {
    issues.push(`"${label}.thinking" must be "auto", "on", or "off" (got "${entry.thinking}").`);
  }
  if (entry.structuredOutputs !== undefined && typeof entry.structuredOutputs !== "boolean") {
    issues.push(`"${label}.structuredOutputs" must be a boolean.`);
  }
  if (entry.toolProfile !== undefined && !TOOL_PROFILES.includes(entry.toolProfile)) {
    issues.push(`"${label}.toolProfile" must be "auto", "full", or "core" (got "${entry.toolProfile}").`);
  }
  if (
    entry.extraBody !== undefined &&
    (entry.extraBody === null || typeof entry.extraBody !== "object" || Array.isArray(entry.extraBody))
  ) {
    issues.push(`"${label}.extraBody" must be a JSON object.`);
  }
}

function validateProfiles(issues: string[], profiles: AstraConfig["profiles"]): void {
  if (profiles === undefined) return;
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles)) {
    issues.push(`"profiles" must be an object keyed by profile name.`);
    return;
  }
  for (const [name, profile] of Object.entries(profiles)) {
    validateLocalLike(issues, `profiles.${name}`, profile, true);
  }
}

function validatePermission(
  issues: string[],
  label: string,
  permission: AstraConfig["permission"]
): void {
  if (permission === undefined) return;
  if (typeof permission === "string") {
    if (!PERMISSION_ACTIONS.includes(permission as PermissionAction)) {
      issues.push(`"${label}" must be "allow", "ask", or "deny" (got "${permission}").`);
    }
    return;
  }
  if (typeof permission !== "object") {
    issues.push(`"${label}" must be a shorthand action or an object of rules.`);
    return;
  }
  for (const [key, rule] of Object.entries(permission)) {
    if (typeof rule === "string") {
      if (!PERMISSION_ACTIONS.includes(rule as PermissionAction)) {
        issues.push(`"${label}.${key}" must be "allow", "ask", or "deny" (got "${rule}").`);
      }
      continue;
    }
    if (rule !== null && typeof rule === "object") {
      for (const [pattern, action] of Object.entries(rule)) {
        if (!PERMISSION_ACTIONS.includes(action as PermissionAction)) {
          issues.push(
            `"${label}.${key}.${pattern}" must be "allow", "ask", or "deny" (got "${action}").`
          );
        }
      }
    }
  }
}

function validateAgents(issues: string[], agents: AstraConfig["agent"]): void {
  if (!agents) return;
  for (const [name, agent] of Object.entries(agents)) {
    if (!agent || typeof agent !== "object") {
      issues.push(`"agent.${name}" must be an object.`);
      continue;
    }
    if (agent.mode !== undefined && !["primary", "subagent", "all"].includes(agent.mode)) {
      issues.push(
        `"agent.${name}.mode" must be "primary", "subagent", or "all" (got "${agent.mode}").`
      );
    }
    if (agent.description === undefined) {
      issues.push(`"agent.${name}" is missing a "description" (required for @-mentions).`);
    }
    if (agent.steps !== undefined && (typeof agent.steps !== "number" || agent.steps < 1)) {
      issues.push(`"agent.${name}.steps" must be a positive integer.`);
    }
    validatePermission(issues, `agent.${name}.permission`, agent.permission);
  }
}

function validateSafety(issues: string[], safety: SafetyConfig | undefined): void {
  if (safety === undefined) return;
  if (safety === null || typeof safety !== "object" || Array.isArray(safety)) {
    issues.push(`"safety" must be an object.`);
    return;
  }
  if (safety.shellPolicy !== undefined && !SHELL_POLICY_MODES.includes(safety.shellPolicy)) {
    issues.push(
      `"safety.shellPolicy" must be one of ${SHELL_POLICY_MODES.join(", ")} (got "${safety.shellPolicy}").`,
    );
  }
}

function validateMemory(issues: string[], memory: MemoryConfig | undefined): void {
  if (memory === undefined) return;
  if (memory === null || typeof memory !== "object" || Array.isArray(memory)) {
    issues.push(`"memory" must be an object.`);
    return;
  }
  if (memory.enabled !== undefined && typeof memory.enabled !== "boolean") {
    issues.push(`"memory.enabled" must be a boolean.`);
  }
  if (memory.includeGlobal !== undefined && typeof memory.includeGlobal !== "boolean") {
    issues.push(`"memory.includeGlobal" must be a boolean.`);
  }
  if (
    memory.maxPromptTokens !== undefined &&
    (typeof memory.maxPromptTokens !== "number" || !Number.isFinite(memory.maxPromptTokens) || memory.maxPromptTokens < 0)
  ) {
    issues.push(`"memory.maxPromptTokens" must be a non-negative number.`);
  }
}

function validateRag(issues: string[], rag: RagConfig | undefined): void {
  if (rag === undefined) return;
  if (rag === null || typeof rag !== "object" || Array.isArray(rag)) {
    issues.push(`"rag" must be an object.`);
    return;
  }
  if (rag.enabled !== undefined && typeof rag.enabled !== "boolean") {
    issues.push(`"rag.enabled" must be a boolean.`);
  }
  if (rag.autoIndex !== undefined && typeof rag.autoIndex !== "boolean") {
    issues.push(`"rag.autoIndex" must be a boolean.`);
  }
  if (
    rag.maxFileSizeBytes !== undefined &&
    (typeof rag.maxFileSizeBytes !== "number" || !Number.isFinite(rag.maxFileSizeBytes) || rag.maxFileSizeBytes < 1024)
  ) {
    issues.push(`"rag.maxFileSizeBytes" must be an integer >= 1024.`);
  }
  if (rag.extraPaths !== undefined && !Array.isArray(rag.extraPaths)) {
    issues.push(`"rag.extraPaths" must be an array of directory paths.`);
  }
  if (rag.exclude !== undefined && !Array.isArray(rag.exclude)) {
    issues.push(`"rag.exclude" must be an array of patterns.`);
  }
  if (rag.embedding !== undefined) {
    if (rag.embedding === null || typeof rag.embedding !== "object" || Array.isArray(rag.embedding)) {
      issues.push(`"rag.embedding" must be an object.`);
    } else {
      if (!RAG_EMBEDDING_PROVIDERS.includes(rag.embedding.provider)) {
        issues.push(
          `"rag.embedding.provider" must be one of ${RAG_EMBEDDING_PROVIDERS.join(", ")} (got "${String(rag.embedding.provider)}").`,
        );
      }
      if (rag.embedding.device !== undefined && !RAG_DEVICES.includes(rag.embedding.device)) {
        issues.push(
          `"rag.embedding.device" must be one of ${RAG_DEVICES.join(", ")} (got "${String(rag.embedding.device)}").`,
        );
      }
      if (
        rag.embedding.timeoutMs !== undefined &&
        (typeof rag.embedding.timeoutMs !== "number" || rag.embedding.timeoutMs < 500)
      ) {
        issues.push(`"rag.embedding.timeoutMs" must be a number >= 500.`);
      }
    }
  }
}

function validateCommands(issues: string[], commands: AstraConfig["command"]): void {
  if (!commands) return;
  for (const [name, command] of Object.entries(commands)) {
    if (!command || typeof command !== "object") {
      issues.push(`"command.${name}" must be an object.`);
      continue;
    }
    if (typeof command.template !== "string" || command.template.trim() === "") {
      issues.push(`"command.${name}.template" is required (a prompt template string).`);
    }
  }
}

import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { getConfig, getConfigDir as getResolvedConfigDir, getConfigSources, deepMerge } from "../config/index.ts";

let loadedDir: string | null = null;
const dotenvOnlyKeys = new Set<string>();

function getEnvFilePath(): string {
  return path.join(getResolvedConfigDir(), ".env");
}

/**
 * Ensure `<configDir>/.env` is loaded into process.env.
 * Reloads if `ASTRA_CONFIG_DIR` changes between calls; skips re-reading otherwise.
 */
function ensureConfigLoaded(): void {
  const currentDir = getResolvedConfigDir();
  if (loadedDir === currentDir) return;

  dotenvOnlyKeys.clear();
  const envFile = getEnvFilePath();
  if (fs.existsSync(envFile)) {
    const parsed = dotenv.parse(fs.readFileSync(envFile, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (process.env[k] === undefined) {
        process.env[k] = v;
        dotenvOnlyKeys.add(k);
      }
    }
  }

  loadedDir = currentDir;
}

/**
 * Distinguish true shell/process env overrides (Tier 2) from legacy values
 * that were only injected by `<configDir>/.env` (Tier 4).
 */
export function getEnvSource(key: string): "process" | "dotenv" | "unset" {
  ensureConfigLoaded();
  if (process.env[key] === undefined) return "unset";
  return dotenvOnlyKeys.has(key) ? "dotenv" : "process";
}

/**
 * Return an env var ONLY if it originated from the external process environment
 * (not loaded solely from `<configDir>/.env`).
 */
export function getProcessEnvOnly(key: string): string | undefined {
  return getEnvSource(key) === "process" ? process.env[key] : undefined;
}

/**
 * Resolve an environment variable, checking process.env first,
 * then the config file (which is already merged into process.env).
 */
export function getEnv(key: string): string | undefined {
  ensureConfigLoaded();
  return process.env[key];
}

/**
 * Return the path to the config file.
 */
export function getConfigPath(): string {
  return getEnvFilePath();
}

/**
 * Return the path to the config directory.
 */
export function getConfigDir(): string {
  return getResolvedConfigDir();
}

/**
 * Write a key=value pair into the config file, creating the directory
 * if it doesn't exist. Overwrites existing values for the same key.
 */
export function saveConfig(entries: Record<string, string>): void {
  const configDir = getResolvedConfigDir();
  const configFile = getEnvFilePath();

  // Read existing content so we can merge
  let existing = "";
  if (fs.existsSync(configFile)) {
    existing = fs.readFileSync(configFile, "utf8");
  }

  const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
  // Drop a single trailing blank line produced by trailing newline so we don't accumulate empty lines
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const keys = new Set(Object.keys(entries));

  // Update existing lines that match a key
  const updated: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      updated.push(line);
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) {
      updated.push(line);
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    if (keys.has(key)) {
      updated.push(`${key}=${entries[key]}`);
      keys.delete(key);
    } else {
      updated.push(line);
    }
  }

  // Append any keys that weren't already present
  for (const key of keys) {
    const value = entries[key];
    if (value) {
      updated.push(`${key}=${value}`);
    }
  }

  // Ensure directory exists
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  fs.writeFileSync(configFile, updated.join("\n") + "\n", "utf8");

  // Also inject into current process immediately (even if ensureConfigLoaded already ran)
  ensureConfigLoaded();
  for (const [key, value] of Object.entries(entries)) {
    if (value === "") {
      delete process.env[key];
      dotenvOnlyKeys.delete(key);
    } else if (value !== undefined) {
      process.env[key] = value;
      dotenvOnlyKeys.add(key);
    }
  }
}

// ─── Retry Configuration ───────────────────────────────────────────────────

function getExplicitRetryConfig(): NonNullable<ReturnType<typeof getConfig>["retry"]> {
  let merged: NonNullable<ReturnType<typeof getConfig>["retry"]> = {};
  for (const source of getConfigSources()) {
    if (source.id !== "defaults" && source.config.retry) {
      merged = deepMerge(merged, source.config.retry);
    }
  }
  return merged;
}

/**
 * Get retry configuration. Precedence:
 * 1. Explicit astra.json config (non-defaults)
 * 2. Legacy ASTRA_AGENT_RETRY_* env vars (~/.astra/.env or process.env)
 * 3. Built-in DEFAULT_CONFIG defaults
 */
export function getRetryConfig(): {
    enabled: boolean;
    maxRetries: number;
    showProgress: boolean;
} {
    const explicit = getExplicitRetryConfig().agent;
    const defaults = getConfig().retry?.agent;
    const envEnabled = getEnv("ASTRA_AGENT_RETRY_ENABLED");
    const envMax = getEnv("ASTRA_AGENT_RETRY_MAX");
    const envProgress = getEnv("ASTRA_AGENT_RETRY_PROGRESS");

    const parsedMax = envMax !== undefined ? parseInt(envMax, 10) : NaN;

    return {
        enabled: explicit?.enabled ?? (envEnabled !== undefined ? envEnabled !== "false" : (defaults?.enabled ?? true)),
        maxRetries: explicit?.maxRetries ?? (!Number.isNaN(parsedMax) ? parsedMax : (defaults?.maxRetries ?? 3)),
        showProgress: explicit?.showProgress ?? (envProgress !== undefined ? envProgress !== "false" : (defaults?.showProgress ?? true)),
    };
}

/**
 * Get multi-agent retry configuration. Precedence:
 * 1. Explicit astra.json config (non-defaults)
 * 2. Legacy ASTRA_MULTI_RETRY_* env vars (~/.astra/.env or process.env)
 * 3. Built-in DEFAULT_CONFIG defaults
 */
export function getMultiRetryConfig(): {
    enabled: boolean;
    maxRetries: number;
    backoffMultiplier: number;
} {
    const explicit = getExplicitRetryConfig().multi;
    const defaults = getConfig().retry?.multi;
    const envEnabled = getEnv("ASTRA_MULTI_RETRY_ENABLED");
    const envMax = getEnv("ASTRA_MULTI_RETRY_MAX");
    const envBackoff = getEnv("ASTRA_MULTI_RETRY_BACKOFF");

    const parsedMax = envMax !== undefined ? parseInt(envMax, 10) : NaN;
    const parsedBackoff = envBackoff !== undefined ? parseInt(envBackoff, 10) : NaN;

    return {
        enabled: explicit?.enabled ?? (envEnabled !== undefined ? envEnabled !== "false" : (defaults?.enabled ?? true)),
        maxRetries: explicit?.maxRetries ?? (!Number.isNaN(parsedMax) ? parsedMax : (defaults?.maxRetries ?? 2)),
        backoffMultiplier: explicit?.backoffMultiplier ?? (!Number.isNaN(parsedBackoff) ? parsedBackoff : (defaults?.backoffMultiplier ?? 2)),
    };
}

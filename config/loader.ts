/**
 * Config loader — precedence, merging, and legacy migration.
 *
 * Sources are loaded and merged in order; later sources win for
 * conflicting keys, non-conflicting keys from all sources are preserved.
 *
 *   1. built-in defaults          (DEFAULT_CONFIG)
 *   2. global config              ~/.astra/astra.json
 *   3. custom config              $ASTRA_CONFIG (path override)
 *   4. project config             astra.json / astra.jsonc, walked up to
 *                                 the nearest .git directory
 *   5. inline config              $ASTRA_CONFIG_CONTENT (JSON/JSONC text)
 *
 * Each file is parsed (JSON or JSONC), variable-substituted relative to its
 * own directory, then deep-merged into the running result. Arrays are
 * replaced (not concatenated) by later sources.
 */

import fs from "fs";
import path from "path";
import { homedir } from "os";
import type { AstraConfig, ResolvedUiConfig, UiMode } from "./types.ts";
import { DEFAULT_CONFIG, DEFAULT_UI_CONFIG } from "./types.ts";
import { substituteConfig } from "./variables.ts";

// ── Types ──────────────────────────────────────────────────────────────────

export interface ConfigSource {
  /** Stable identifier: "defaults" | "global" | "custom" | "project" | "inline". */
  id: string;
  /** Absolute path of the file (null for defaults / inline). */
  path: string | null;
  inline: boolean;
  config: AstraConfig;
}

export interface MigrationResult {
  migrated: boolean;
  created: string | null;
  message: string;
}

// ── Paths ──────────────────────────────────────────────────────────────────

export function getConfigDir(): string {
  return process.env.ASTRA_CONFIG_DIR ?? path.join(homedir(), ".astra");
}

export function getGlobalConfigPath(): string {
  return path.join(getConfigDir(), "astra.json");
}

/** Locate the project config by walking up to the nearest git root. */
export function findProjectConfigPath(startDir?: string): string | null {
  let dir = path.resolve(startDir ?? process.cwd());
  for (;;) {
    for (const name of ["astra.json", "astra.jsonc"]) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    // Never look above a git root.
    if (fs.existsSync(path.join(dir, ".git"))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// ── Parsing (JSON + JSONC) ─────────────────────────────────────────────────

/** Strip // line comments and /* *\/ block comments while preserving strings. */
export function stripJsoncComments(text: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Parse a config file's text; throws with a clear, actionable message. */
export function parseConfigText(text: string, fileLabel: string): AstraConfig {
  const cleaned = stripJsoncComments(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid config in ${fileLabel}: ${message}\n` +
        `  Fix the JSON and try again (JSON with comments is allowed).`
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config in ${fileLabel}: expected a JSON object.`);
  }
  return parsed as AstraConfig;
}

// ── Merging ────────────────────────────────────────────────────────────────

/** Deep-merge `next` onto `base` (mutates and returns `base`). */
export function deepMerge<T>(base: T, next: T): T {
  if (isPlainObject(base) && isPlainObject(next)) {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [key, value] of Object.entries(next as Record<string, unknown>)) {
      out[key] =
        key in out ? deepMerge(out[key], value) : (value as unknown);
    }
    return out as unknown as T;
  }
  // Arrays and scalars: later source wins.
  return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ── Loading ────────────────────────────────────────────────────────────────

interface LoadResult {
  config: AstraConfig;
  sources: ConfigSource[];
}

let _cache: LoadResult | null = null;

function readConfigFile(filePath: string, id: string): ConfigSource | null {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, "utf8");
  const baseDir = path.dirname(path.resolve(filePath));
  const label = `${id} (${path.resolve(filePath)})`;
  const config = substituteConfig(parseConfigText(text, label), baseDir);
  return { id, path: path.resolve(filePath), inline: false, config };
}

export function loadConfig(force = false): LoadResult {
  if (!force && _cache) return _cache;

  const sources: ConfigSource[] = [];

  // 1. Defaults
  sources.push({ id: "defaults", path: null, inline: false, config: DEFAULT_CONFIG });

  // 2. Global
  const global = readConfigFile(getGlobalConfigPath(), "global");
  if (global) sources.push(global);

  // 3. Custom path override
  const customPath = process.env.ASTRA_CONFIG;
  if (customPath) {
    const custom = readConfigFile(customPath, "custom");
    if (custom) sources.push(custom);
  }

  // 4. Project (nearest git root)
  const projectPath = findProjectConfigPath();
  if (projectPath) {
    const project = readConfigFile(projectPath, "project");
    if (project) sources.push(project);
  }

  // 5. Inline content
  const inlineContent = process.env.ASTRA_CONFIG_CONTENT;
  if (inlineContent) {
    sources.push({
      id: "inline",
      path: null,
      inline: true,
      config: parseConfigText(inlineContent, "inline config"),
    });
  }

  let config: AstraConfig = {};
  for (const source of sources) {
    config = deepMerge(config, source.config);
  }

  _cache = { config, sources };
  return _cache;
}

export function getConfig(): AstraConfig {
  return loadConfig().config;
}

export function getConfigSources(): ConfigSource[] {
  return loadConfig().sources;
}

/** Clear the cache and reload from disk. */
export function reloadConfig(): AstraConfig {
  return loadConfig(true).config;
}

/**
 * Atomically update `<configDir>/astra.json`, preserving all existing keys
 * and `{env:}` / `{file:}` variable placeholders without expanding them into plaintext.
 */
export function updateGlobalConfig(
  mutator: (current: AstraConfig) => AstraConfig | void
): AstraConfig {
  const targetPath = getGlobalConfigPath();
  const dir = getConfigDir();

  let current: AstraConfig = {};
  if (fs.existsSync(targetPath)) {
    const raw = fs.readFileSync(targetPath, "utf8");
    if (raw.trim()) {
      current = parseConfigText(raw, `global (${targetPath})`);
    }
  }

  // Deep clone before passing to mutator so callers can safely mutate nested objects
  const working = JSON.parse(JSON.stringify(current)) as AstraConfig;
  const returned = mutator(working);
  const next = returned ?? working;

  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tempPath, targetPath);

  return reloadConfig();
}

// ── Legacy ~/.astra/.env migration ─────────────────────────────────────────

/** Minimal .env parser (no inline comment handling beyond `#` at line start). */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/**
 * One-time migration of non-secret settings from the legacy `~/.astra/.env`
 * into `~/.astra/astra.json`. Secrets (API keys) are left in place — the
 * existing `.env` loader continues to read them.
 */
export function migrateLegacyEnv(force = false): MigrationResult {
  const legacyPath = path.join(getConfigDir(), ".env");
  const targetPath = getGlobalConfigPath();

  if (!fs.existsSync(legacyPath)) {
    return { migrated: false, created: null, message: "No legacy ~/.astra/.env found." };
  }
  if (fs.existsSync(targetPath) && !force) {
    return {
      migrated: false,
      created: null,
      message: `astra.json already exists at ${targetPath}; no migration needed.`,
    };
  }

  const entries = parseDotEnv(fs.readFileSync(legacyPath, "utf8"));
  const config: AstraConfig = {};

  if (entries.OPENROUTER_DEFAULT_MODEL) {
    config.model = entries.OPENROUTER_DEFAULT_MODEL;
  }
  if (entries.SKILLS_DIRS) {
    config.skillsDirs = entries.SKILLS_DIRS.split(";")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  config.retry = {
    agent: {
      enabled: entries.ASTRA_AGENT_RETRY_ENABLED !== "false",
      maxRetries: parseInt(entries.ASTRA_AGENT_RETRY_MAX ?? "3", 10),
      showProgress: entries.ASTRA_AGENT_RETRY_PROGRESS !== "false",
    },
    multi: {
      enabled: entries.ASTRA_MULTI_RETRY_ENABLED !== "false",
      maxRetries: parseInt(entries.ASTRA_MULTI_RETRY_MAX ?? "2", 10),
      backoffMultiplier: parseInt(entries.ASTRA_MULTI_RETRY_BACKOFF ?? "2", 10),
    },
  };

  fs.mkdirSync(getConfigDir(), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(config, null, 2) + "\n", "utf8");

  return {
    migrated: true,
    created: targetPath,
    message:
      `Migrated settings to ${targetPath}. ` +
      `API keys stay in ${legacyPath} (secrets are never copied into astra.json).`,
  };
}

// ── UI Config Resolution & Precedence ──────────────────────────────────────

let _runtimeUiModeOverride: UiMode | undefined;

export function parseUiMode(raw: string): UiMode {
  const clean = raw.trim().toLowerCase();
  if (clean === "legacy" || clean === "enhanced") {
    return clean;
  }
  throw new Error(`Invalid UI mode "${raw}". Expected "legacy" or "enhanced".`);
}

export function setRuntimeUiModeOverride(mode?: UiMode): void {
  _runtimeUiModeOverride = mode;
}

export function getRuntimeUiModeOverride(): UiMode | undefined {
  return _runtimeUiModeOverride;
}

function getEnvUiMode(): UiMode | undefined {
  const raw = process.env["ASTRA_UI_MODE"];
  if (!raw || !raw.trim()) return undefined;
  const clean = raw.trim().toLowerCase();
  return clean === "enhanced" || clean === "legacy" ? clean : undefined;
}

/**
 * Resolve effective UI config with strict precedence:
 *   explicit arg > CLI runtime override (`--ui`) > `ASTRA_UI_MODE` > merged `astra.json` > default (`legacy`)
 */
export function resolveUiConfig(explicitMode?: UiMode): ResolvedUiConfig {
  const cfg = getConfig();
  const ui = cfg.ui;
  const mode: UiMode =
    explicitMode ?? _runtimeUiModeOverride ?? getEnvUiMode() ?? ui?.mode ?? DEFAULT_UI_CONFIG.mode;

  return {
    mode,
    density: ui?.density ?? DEFAULT_UI_CONFIG.density,
    banner: {
      show: ui?.banner?.show ?? DEFAULT_UI_CONFIG.banner.show,
      align: ui?.banner?.align ?? DEFAULT_UI_CONFIG.banner.align,
      glitter: ui?.banner?.glitter ?? DEFAULT_UI_CONFIG.banner.glitter,
      collapseOnFirstPrompt:
        ui?.banner?.collapseOnFirstPrompt ?? DEFAULT_UI_CONFIG.banner.collapseOnFirstPrompt,
    },
    sidebar: {
      enabled: ui?.sidebar?.enabled ?? DEFAULT_UI_CONFIG.sidebar.enabled,
      position: ui?.sidebar?.position ?? DEFAULT_UI_CONFIG.sidebar.position,
      widthPercent: ui?.sidebar?.widthPercent ?? DEFAULT_UI_CONFIG.sidebar.widthPercent,
      minTerminalCols: ui?.sidebar?.minTerminalCols ?? DEFAULT_UI_CONFIG.sidebar.minTerminalCols,
    },
    widgets: {
      goals: ui?.widgets?.goals ?? DEFAULT_UI_CONFIG.widgets.goals,
      context: ui?.widgets?.context ?? DEFAULT_UI_CONFIG.widgets.context,
      activity: ui?.widgets?.activity ?? DEFAULT_UI_CONFIG.widgets.activity,
      metrics: ui?.widgets?.metrics ?? DEFAULT_UI_CONFIG.widgets.metrics,
      sessionMeta: ui?.widgets?.sessionMeta ?? DEFAULT_UI_CONFIG.widgets.sessionMeta,
      shortcuts: ui?.widgets?.shortcuts ?? DEFAULT_UI_CONFIG.widgets.shortcuts,
    },
    stream: {
      showThinking: ui?.stream?.showThinking ?? DEFAULT_UI_CONFIG.stream.showThinking,
      showToolOutput: ui?.stream?.showToolOutput ?? DEFAULT_UI_CONFIG.stream.showToolOutput,
      timestamps: ui?.stream?.timestamps ?? DEFAULT_UI_CONFIG.stream.timestamps,
    },
  };
}

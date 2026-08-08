/**
 * Config variable substitution.
 *
 * Supports two placeholders anywhere a string appears in a config file:
 *
 *   `{env:VARIABLE_NAME}`  → replaced with the value of an environment
 *                            variable (empty string if unset)
 *   `{file:path/to/file}`  → replaced with the trimmed contents of a file;
 *                            relative paths resolve against the directory
 *                            of the config file that contained them
 *
 * Substitution is applied per-source during loading (see `loader.ts`) so
 * `{file:}` references resolve relative to the file that declared them.
 */

import fs from "fs";
import os from "os";
import path from "path";

const ENV_PATTERN = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const FILE_PATTERN = /\{file:(.*?)\}/g;

/** Resolve a `{file:path}` reference against a config file's directory. */
export function resolveFileRef(raw: string, baseDir: string): string {
  const trimmed = raw.trim();
  let p = trimmed;
  if (p.startsWith("~/") || p === "~") {
    p = path.join(os.homedir(), p.slice(2));
  } else if (!path.isAbsolute(p)) {
    p = path.resolve(baseDir, p);
  }
  return p;
}

/** Read a referenced file; returns "" and swallows errors like OpenCode does. */
export function readFileValue(raw: string, baseDir: string): string {
  try {
    return fs.readFileSync(resolveFileRef(raw, baseDir), "utf8").trim();
  } catch {
    return "";
  }
}

/** Substitute both placeholder kinds in a single string value. */
export function substituteValue(value: string, baseDir: string): string {
  let out = value;
  out = out.replace(ENV_PATTERN, (_m, key: string) => process.env[key] ?? "");
  out = out.replace(FILE_PATTERN, (_m, raw: string) => readFileValue(raw, baseDir));
  return out;
}

/** Recursively substitute placeholders in a loaded config value. */
export function substituteConfig<T>(value: T, baseDir: string): T {
  if (typeof value === "string") {
    return substituteValue(value, baseDir) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => substituteConfig(v, baseDir)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = substituteConfig(child, baseDir);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Config validation + editor schema.
 *
 * `astra.schema.json` provides editor autocomplete for any `astra.json` /
 * `astra.jsonc` file. `validateConfig` performs a lightweight structural
 * check at load time with actionable error messages — deliberately not a
 * full JSON-Schema validator (no extra runtime dependency).
 */

import type { AstraConfig, PermissionAction } from "./types.ts";

export const ASTRA_CONFIG_SCHEMA_ID = "https://astra.dev/config.json";
export const ASTRA_CONFIG_SCHEMA_URL = ASTRA_CONFIG_SCHEMA_ID;

import schema from "./astra.schema.json" with { type: "json" };

export function getSchemaJson(): unknown {
  return schema;
}

const PERMISSION_ACTIONS: PermissionAction[] = ["allow", "ask", "deny"];

/**
 * Lightweight structural validation. Returns a list of human-readable
 * issues (empty = valid).
 */
export function validateConfig(config: AstraConfig): string[] {
  const issues: string[] = [];

  if (config.model !== undefined && typeof config.model !== "string") {
    issues.push(`"model" must be a string like "provider/model" (got ${typeof config.model}).`);
  }
  if (typeof config.model === "string" && config.model && config.model.split("/").length < 2) {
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

  validatePermission(issues, "permission", config.permission);
  validateAgents(issues, config.agent);
  validateCommands(issues, config.command);

  return issues;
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

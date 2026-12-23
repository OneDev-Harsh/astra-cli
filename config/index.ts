/**
 * Config system — public API.
 *
 * The single source of truth for all Astra settings. See `loader.ts` for
 * precedence/merging semantics, `variables.ts` for `{env:}`/`{file:}`
 * substitution, and `schema.ts` for validation + editor autocomplete.
 */

export * from "./types.ts";
export {
  getConfig,
  getConfigSources,
  reloadConfig,
  loadConfig,
  updateGlobalConfig,
  getGlobalConfigPath,
  getConfigDir,
  findProjectConfigPath,
  migrateLegacyEnv,
  deepMerge,
} from "./loader.ts";
export type { ConfigSource, MigrationResult } from "./loader.ts";
export { substituteConfig, substituteValue } from "./variables.ts";
export {
  validateConfig,
  getSchemaJson,
  ASTRA_CONFIG_SCHEMA_ID,
  ASTRA_CONFIG_SCHEMA_URL,
  PROVIDER_TYPES,
  LOCAL_BACKENDS,
  TOOL_PROFILES,
  THINKING_MODES,
  SHELL_POLICY_MODES,
} from "./schema.ts";

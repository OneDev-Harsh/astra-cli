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
  getGlobalConfigPath,
  getConfigDir,
  findProjectConfigPath,
  migrateLegacyEnv,
} from "./loader.ts";
export type { ConfigSource, MigrationResult } from "./loader.ts";
export { substituteConfig, substituteValue } from "./variables.ts";
export {
  validateConfig,
  getSchemaJson,
  ASTRA_CONFIG_SCHEMA_ID,
  ASTRA_CONFIG_SCHEMA_URL,
} from "./schema.ts";

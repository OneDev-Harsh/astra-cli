import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { getConfigPath, getEnv } from "../config-loader.ts";
import type { ProviderAdapter, ResolvedProviderConfig } from "./types.ts";

export function createOpenRouterLanguageModel(
  config: ResolvedProviderConfig,
  sessionId?: string,
): LanguageModel {
  const apiKey = config.apiKey ?? getEnv("OPENROUTER_API_KEY");

  if (!apiKey) {
    throw new Error(
      "OPENROUTER_API_KEY is not set." +
        '\n  Run "astra setup" to configure your keys, or set the env var.' +
        `\n  Config file: ${getConfigPath()}`,
    );
  }

  if (!config.modelId) {
    throw new Error(
      'No default model is configured. Set OPENROUTER_DEFAULT_MODEL (via "astra setup")' +
        '  or add "model": "provider/model" to astra.json.' +
        `\n  Config file: ${getConfigPath()}`,
    );
  }

  const provider = createOpenRouter({
    apiKey,
    headers: {
      "X-OpenRouter-Cache": "true",
      ...(sessionId ? { session_id: sessionId } : {}),
    },
  });

  return provider.chat(config.modelId);
}

export const openRouterAdapter: ProviderAdapter = {
  id: "openrouter",
  supports: (provider) => provider === "openrouter",
  createModel: (config, sessionId) => createOpenRouterLanguageModel(config, sessionId),
};

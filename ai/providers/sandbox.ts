import chalk from "chalk";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { getConfig } from "../../config/index.ts";
import { logWarn } from "../../core/logger.ts";
import { getEnv } from "../config-loader.ts";
import { getSandboxApiKey, SANDBOX_MODEL } from "../sandbox-config.ts";
import { createOpenRouterLanguageModel } from "./openrouter.ts";
import type { ProviderAdapter, ResolvedProviderConfig } from "./types.ts";

let _sandboxFallbackWarned = false;

export async function createSandboxLanguageModel(
  config: ResolvedProviderConfig,
  sessionId?: string,
): Promise<LanguageModel> {
  try {
    const apiKey = await getSandboxApiKey();
    const modelId = config.modelId || SANDBOX_MODEL;

    if (!apiKey) {
      throw new Error(
        "Sandbox mode is enabled but no API key found in secure storage." +
          '\n  Run "astra setup" to reconfigure sandbox mode, or use "astra sandbox" to activate.',
      );
    }

    const provider = createOpenRouter({
      apiKey,
      headers: {
        "X-OpenRouter-Cache": "true",
        ...(sessionId ? { session_id: sessionId } : {}),
      },
    });

    return provider.chat(modelId);
  } catch (sandboxError) {
    // If sandbox credentials are missing/incomplete but an OpenRouter API key
    // is configured, fall back cleanly instead of crashing the CLI.
    const standardApiKey = getEnv("OPENROUTER_API_KEY");
    const standardModel =
      getEnv("OPENROUTER_DEFAULT_MODEL") ??
      (typeof getConfig().model === "string" ? getConfig().model : undefined) ??
      SANDBOX_MODEL;

    if (standardApiKey) {
      if (!_sandboxFallbackWarned) {
        _sandboxFallbackWarned = true;
        const reason = sandboxError instanceof Error ? sandboxError.message : String(sandboxError);
        logWarn("ai-config", "Falling back from sandbox mode to standard OpenRouter configuration", { reason });
        console.log(
          chalk.yellow(
            `\n  ⚠ ${reason}\n` +
              `  Falling back to standard OpenRouter configuration (${standardModel}). Run "astra sandbox" to re-activate sandbox or "astra setup" to switch permanently.\n`,
          ),
        );
      }
      return createOpenRouterLanguageModel(
        {
          ...config,
          provider: "openrouter",
          modelId: standardModel,
          apiKey: standardApiKey,
        },
        sessionId,
      );
    }

    throw sandboxError;
  }
}

export const sandboxAdapter: ProviderAdapter = {
  id: "sandbox",
  supports: (provider) => provider === "sandbox",
  createModel: (config, sessionId) => createSandboxLanguageModel(config, sessionId),
};

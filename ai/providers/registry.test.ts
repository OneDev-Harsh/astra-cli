import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { reloadConfig } from "../../config/index.ts";
import {
  clearModelCache,
  clearRuntimeModelOverrides,
  getModelFromRegistry,
  resolveProviderConfig,
} from "./index.ts";
import { getAgentModel } from "../ai.config.ts";

const ENV_KEYS = [
  "ASTRA_CONFIG_DIR",
  "ASTRA_CONFIG",
  "ASTRA_CONFIG_CONTENT",
  "ASTRA_PROFILE",
  "ASTRA_PROVIDER",
  "ASTRA_MODEL",
  "ASTRA_LOCAL_BASE_URL",
  "ASTRA_LOCAL_MODEL",
  "ASTRA_LOCAL_API_KEY",
  "ASTRA_SANDBOX_ENABLED",
  "ASTRA_TOOL_PROFILE",
  "OPENROUTER_API_KEY",
  "OPENROUTER_DEFAULT_MODEL",
] as const;

describe("ai/providers/registry precedence, caching & regressions", () => {
  let tmpHome: string;
  let cfgDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-reg-test-"));
    cfgDir = path.join(tmpHome, ".astra");
    fs.mkdirSync(cfgDir, { recursive: true });

    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.ASTRA_CONFIG_DIR = cfgDir;
    clearRuntimeModelOverrides();
    clearModelCache();
    reloadConfig();
  });

  afterEach(() => {
    clearRuntimeModelOverrides();
    clearModelCache();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    reloadConfig();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  test("resolves 5-tier precedence cleanly and resolves toolProfile based on contextWindow", async () => {
    fs.writeFileSync(
      path.join(cfgDir, ".env"),
      "OPENROUTER_DEFAULT_MODEL=anthropic/claude-3.5-sonnet\nASTRA_LOCAL_API_KEY=tok-123\n",
    );
    fs.writeFileSync(
      path.join(cfgDir, "astra.json"),
      JSON.stringify({
        activeProfile: "local-ollama",
        profiles: {
          "local-ollama": {
            provider: "ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            model: "qwen3.5:9b",
            apiKey: "{env:ASTRA_LOCAL_API_KEY}",
            toolProfile: "auto",
          },
          "high-ctx": {
            provider: "vllm",
            model: "Qwen/Qwen3-32B",
            contextWindow: 65536,
            toolProfile: "auto",
          },
        },
      }),
    );
    reloadConfig();

    const p1 = resolveProviderConfig();
    expect(p1.provider).toBe("ollama");
    expect(p1.modelId).toBe("qwen3.5:9b");
    expect(p1.apiKey).toBe("tok-123");
    expect(p1.resolvedToolProfile).toBe("core");

    const p2 = resolveProviderConfig({ profile: "high-ctx" });
    expect(p2.provider).toBe("vllm");
    expect(p2.modelId).toBe("Qwen/Qwen3-32B");
    expect(p2.resolvedToolProfile).toBe("full");

    const p3 = resolveProviderConfig({
      provider: "llama-cpp",
      model: "override-model",
      baseUrl: "http://127.0.0.1:9999",
      noThink: true,
      toolProfile: "full",
    });
    expect(p3.provider).toBe("llama-cpp");
    expect(p3.modelId).toBe("override-model");
    expect(p3.baseUrl).toBe("http://127.0.0.1:9999/v1");
    expect(p3.thinking).toBe("off");
    expect(p3.resolvedToolProfile).toBe("full");

    const m1 = await getModelFromRegistry();
    const m1Cached = await getModelFromRegistry();
    expect(m1).toBe(m1Cached);

    clearModelCache();
    const m2 = await getModelFromRegistry(undefined, { model: "qwen3.5:35b" });
    expect(m1).not.toBe(m2);
  });

  test("preserves OpenRouter default resolution when no local provider is set", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test-openrouter-1234567890";
    process.env.OPENROUTER_DEFAULT_MODEL = "anthropic/claude-3.5-sonnet";

    const cfg = resolveProviderConfig();
    const model = await getAgentModel();

    expect(cfg.provider).toBe("openrouter");
    expect(cfg.resolvedToolProfile).toBe("full");
    expect(typeof model === "string" ? model : model.modelId).toBe("anthropic/claude-3.5-sonnet");
  });
});

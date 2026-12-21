import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { getConfig, reloadConfig, validateConfig } from "../config/index.ts";
import { clearModelCache, clearRuntimeModelOverrides, getEnv, resolveProviderConfig } from "../ai/index.ts";
import {
  applyLocalSetupState,
  applySandboxSetupState,
  applyStandardSetupState,
  switchActiveProfile,
} from "./setup-state.ts";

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
  "OPENROUTER_API_KEY",
  "OPENROUTER_DEFAULT_MODEL",
  "FIRECRAWL_API_KEY",
  "SKILLS_DIRS",
] as const;

describe("modes/setup non-breaking state transitions", () => {
  let tmpHome: string;
  let cfgDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-setup-test-"));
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

  test("bidirectional OpenRouter <-> Local <-> Sandbox switching preserves keys and profiles", () => {
    fs.writeFileSync(
      path.join(cfgDir, ".env"),
      [
        "OPENROUTER_API_KEY=sk-or-v1-preserved-openrouter-key-1234567890",
        "OPENROUTER_DEFAULT_MODEL=anthropic/claude-3.5-sonnet",
        "FIRECRAWL_API_KEY=fc-preserved-key",
        "SKILLS_DIRS=/custom/skills",
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(cfgDir, "astra.json"),
      JSON.stringify({
        skillsDirs: ["/custom/skills"],
        retry: { agent: { maxRetries: 5 } },
      }),
    );
    reloadConfig();

    // 1. OpenRouter -> Local
    applyLocalSetupState({
      backend: "unsloth",
      baseUrl: "http://127.0.0.1:8888",
      model: "qwen3.5-9b",
      apiKey: "sk-unsloth-secret-token",
    });

    const afterLocal = resolveProviderConfig();
    expect(afterLocal.provider).toBe("unsloth");
    expect(afterLocal.modelId).toBe("qwen3.5-9b");
    expect(afterLocal.apiKey).toBe("sk-unsloth-secret-token");
    expect(afterLocal.profileName).toBe("local-unsloth");

    const rawJsonAfterLocal = JSON.parse(fs.readFileSync(path.join(cfgDir, "astra.json"), "utf8"));
    expect(JSON.stringify(rawJsonAfterLocal)).not.toContain("sk-unsloth-secret-token");
    expect(rawJsonAfterLocal.profiles["local-unsloth"].apiKey).toBe("{env:ASTRA_LOCAL_API_KEY}");
    expect(rawJsonAfterLocal.skillsDirs).toEqual(["/custom/skills"]);
    expect(rawJsonAfterLocal.retry.agent.maxRetries).toBe(5);
    expect(getEnv("OPENROUTER_API_KEY")).toBe("sk-or-v1-preserved-openrouter-key-1234567890");
    expect(getEnv("FIRECRAWL_API_KEY")).toBe("fc-preserved-key");

    // 2. Local -> Standard OpenRouter
    applyStandardSetupState({ model: "openai/gpt-4o" });
    const afterStandard = resolveProviderConfig();
    expect(afterStandard.provider).toBe("openrouter");
    expect(afterStandard.modelId).toBe("openai/gpt-4o");
    expect(afterStandard.profileName).toBeUndefined();
    expect(getConfig().profiles?.["local-unsloth"]).toBeDefined();

    // 3. Switch back to saved Local profile via profile switcher
    switchActiveProfile("local-unsloth");
    const afterSwitchBack = resolveProviderConfig();
    expect(afterSwitchBack.provider).toBe("unsloth");
    expect(afterSwitchBack.modelId).toBe("qwen3.5-9b");

    // 4. Local -> Sandbox
    applySandboxSetupState();
    const afterSandbox = resolveProviderConfig();
    expect(afterSandbox.provider).toBe("sandbox");
    expect(afterSandbox.profileName).toBeUndefined();
    expect(getConfig().profiles?.["local-unsloth"]).toBeDefined();
    expect(validateConfig(getConfig())).toEqual([]);
  });
});

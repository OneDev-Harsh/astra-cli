import { expect, test, describe } from "bun:test";
import { validateConfig, getSchemaJson } from "./schema.ts";
import type { AstraConfig } from "./types.ts";

describe("validateConfig", () => {
  test("accepts a valid config", () => {
    const config: AstraConfig = {
      model: "anthropic/claude-sonnet-4-5",
      permission: { bash: { "*": "ask", "git *": "allow" } },
      command: { test: { template: "Run the tests" } },
    };
    expect(validateConfig(config)).toEqual([]);
  });

  test("flags malformed model strings", () => {
    const issues = validateConfig({ model: "no-slash" });
    expect(issues.some((i) => i.includes("provider/model"))).toBe(true);
  });

  test("flags non-string model", () => {
    expect(validateConfig({ model: 42 as unknown as string }).length).toBeGreaterThan(0);
  });

  test("flags invalid share value", () => {
    const issues = validateConfig({ share: "sometimes" as unknown as "manual" });
    expect(issues.some((i) => i.includes('"share"'))).toBe(true);
  });

  test("flags invalid permission action", () => {
    const issues = validateConfig({
      permission: { bash: { "*": "maybe" } },
    } as unknown as AstraConfig);
    expect(issues.some((i) => i.includes('permission.bash.*'))).toBe(true);
  });

  test("flags a command missing its template", () => {
    const issues = validateConfig({
      command: { lint: {} },
    } as unknown as AstraConfig);
    expect(issues.some((i) => i.includes("command.lint.template"))).toBe(true);
  });

  test("warns when an agent has no description", () => {
    const issues = validateConfig({
      agent: { review: { mode: "subagent" } },
    } as unknown as AstraConfig);
    expect(issues.some((i) => i.includes('agent.review') && i.includes('description'))).toBe(true);
  });

  test("flags invalid agent mode", () => {
    const issues = validateConfig({
      agent: { x: { description: "x", mode: "tertiary" } },
    } as unknown as AstraConfig);
    expect(issues.some((i) => i.includes('"primary"'))).toBe(true);
  });

  test("accepts local provider and profiles configs (example schema)", () => {
    const example: AstraConfig = {
      activeProfile: "local-ollama",
      profiles: {
        "local-ollama": {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen3.5:9b",
          timeoutMs: 120000,
          thinking: "auto",
          toolProfile: "auto",
        },
      },
    };
    expect(validateConfig(example)).toEqual([]);

    const bareLocalModel: AstraConfig = {
      provider: "llama-cpp",
      model: "qwen3.5-9b",
      local: {
        backend: "llama-cpp",
        baseUrl: "http://127.0.0.1:9931/v1",
        apiKey: "{env:ASTRA_LOCAL_API_KEY}",
        contextWindow: 65536,
        thinking: "off",
        structuredOutputs: true,
        toolProfile: "full",
      },
    };
    expect(validateConfig(bareLocalModel)).toEqual([]);
  });

  test("flags invalid provider, thinking, toolProfile, and timeoutMs", () => {
    const issues = validateConfig({
      provider: "bad-provider",
      local: {
        thinking: "sometimes",
        toolProfile: "extreme",
        timeoutMs: -5,
      },
      profiles: {
        broken: { provider: "unknown" },
      },
      safety: {
        shellPolicy: "yolo",
      },
    } as unknown as AstraConfig);

    expect(issues.some((i) => i.includes("safety.shellPolicy"))).toBe(true);
    expect(validateConfig({ safety: { shellPolicy: "allow-readonly" } })).toEqual([]);
    expect(validateConfig({
      ui: {
        mode: "enhanced",
        density: "compact",
        banner: { show: true, align: "left", glitter: true, collapseOnFirstPrompt: true },
        sidebar: { enabled: true, position: "right", widthPercent: 30, minTerminalCols: 100 },
        widgets: { goals: true, context: true, activity: true, metrics: false },
        stream: { showThinking: "collapsed", showToolOutput: "summary", timestamps: false },
      },
    })).toEqual([]);
    const uiBad = validateConfig({
      ui: {
        mode: "fancy" as unknown as "enhanced",
        density: "ultra" as unknown as "compact",
        sidebar: { widthPercent: 80, minTerminalCols: 20 },
        stream: { showThinking: "loud" as unknown as "collapsed" },
      },
    });
    expect(uiBad.some((i) => i.includes("ui.mode"))).toBe(true);
    expect(uiBad.some((i) => i.includes("ui.density"))).toBe(true);
    expect(uiBad.some((i) => i.includes("ui.sidebar.widthPercent"))).toBe(true);
    expect(uiBad.some((i) => i.includes("ui.sidebar.minTerminalCols"))).toBe(true);
    expect(uiBad.some((i) => i.includes("ui.stream.showThinking"))).toBe(true);
    expect(issues.some((i) => i.includes('"provider"'))).toBe(true);
    expect(issues.some((i) => i.includes("local.thinking"))).toBe(true);
    expect(issues.some((i) => i.includes("local.toolProfile"))).toBe(true);
    expect(issues.some((i) => i.includes("local.timeoutMs"))).toBe(true);
    expect(issues.some((i) => i.includes("profiles.broken.provider"))).toBe(true);
  });
});

describe("getSchemaJson", () => {
  test("returns a JSON-schema object with the expected title", () => {
    const schema = getSchemaJson() as { title?: string; type?: string };
    expect(schema.type).toBe("object");
    expect(schema.title).toBe("Astra Config");
  });
});

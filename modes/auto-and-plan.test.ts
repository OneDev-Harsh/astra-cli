import { describe, expect, test } from "bun:test";
import { wrapModelForStructuredOutput, type ResolvedProviderConfig } from "../ai/index.ts";
import { cleanLocalJsonOutput } from "../ai/providers/local-openai.ts";
import { getFastPathIntent } from "./auto.ts";
import {
  detectRequestedDocumentFormats,
  isBrowserAutomationRequest,
} from "./stream-helpers.ts";

describe("modes/auto routing and local planner JSON extraction", () => {
  test("isBrowserAutomationRequest detects live browser prompts without matching source filenames", () => {
    expect(isBrowserAutomationRequest("open example.com and click login")).toBe(true);
    expect(isBrowserAutomationRequest("take a screenshot of localhost:3000")).toBe(true);
    expect(isBrowserAutomationRequest("play me a song on youtube")).toBe(true);

    expect(isBrowserAutomationRequest("explain modes/agent/browser-tools.ts")).toBe(false);
    expect(isBrowserAutomationRequest("fix a race condition in cdp-browser.ts")).toBe(false);
    expect(isBrowserAutomationRequest("how does authentication middleware work?")).toBe(false);
  });

  test("detectRequestedDocumentFormats isolates requested formats and ignores source filenames", () => {
    expect([...detectRequestedDocumentFormats("create a docx report")]).toEqual(["docx"]);
    expect(detectRequestedDocumentFormats("summarize budget.xlsx and export to pdf")).toEqual(
      new Set(["xlsx", "pdf"]),
    );
    expect(detectRequestedDocumentFormats("refactor docx-engine.ts").size).toBe(0);
    expect(detectRequestedDocumentFormats("fix pdf-engine.ts bug").size).toBe(0);
  });

  test("getFastPathIntent routes browser action questions to agent and conceptual questions to ask", () => {
    expect(getFastPathIntent("open localhost:3000 and click login?")).toBe("agent");
    expect(getFastPathIntent("take a screenshot of example.com?")).toBe("agent");

    expect(getFastPathIntent("how does cdp-browser.ts connect over WebSocket?")).toBe("ask");
    expect(getFastPathIntent("what are the modes supported by astra?")).toBe("ask");
    expect(getFastPathIntent("is there a rate limiter in this codebase?")).toBe("ask");

    expect(getFastPathIntent("plan an upgrade to bun 2")).toBe("plan");
    expect(getFastPathIntent("swarm to audit security")).toBe("multi");
    expect(getFastPathIntent("fix the broken test in store.test.ts")).toBe("agent");
  });

  test("cleanLocalJsonOutput and wrapModelForStructuredOutput extract JSON from think tags, fences, and prose", async () => {
    const wrapped = [
      "<think>Let me figure out the JSON schema fields first.</think>",
      "Here is the structured plan:",
      "```json",
      '{"researchSummary": "Checked workspace", "steps": [{"title": "Step 1", "description": "Inspect code"}]}',
      "```",
      "Let me know if you want changes!",
    ].join("\n");

    const parsed = JSON.parse(cleanLocalJsonOutput(wrapped)) as {
      researchSummary: string;
      steps: Array<{ title: string }>;
    };
    expect(parsed.researchSummary).toBe("Checked workspace");
    expect(parsed.steps[0]?.title).toBe("Step 1");

    const prosePrefixed = `Sure, the array is: [{"id": 1}, {"id": 2}] trailing text.`;
    expect(JSON.parse(cleanLocalJsonOutput(prosePrefixed))).toEqual([{ id: 1 }, { id: 2 }]);

    const localCfg: ResolvedProviderConfig = {
      provider: "ollama",
      backend: "ollama",
      modelId: "qwen3.5:9b",
      baseUrl: "http://127.0.0.1:11434/v1",
      timeoutMs: 120_000,
      thinking: "auto",
      structuredOutputs: false,
      toolProfile: "core",
      resolvedToolProfile: "core",
    };

    const mockV3Model = {
      specificationVersion: "v3" as const,
      provider: "ollama",
      modelId: "qwen3.5:9b",
      supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: "text" as const, text: wrapped }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 10, text: 10, reasoning: undefined },
        },
        warnings: [],
      }),
      doStream: async () => {
        throw new Error("not used");
      },
    };

    const structuredModel = wrapModelForStructuredOutput(mockV3Model, localCfg);
    expect(structuredModel).not.toBe(mockV3Model);

    // When structuredOutputs is true or provider is cloud OpenRouter, wrapper is a no-op
    const passthrough = wrapModelForStructuredOutput(mockV3Model, {
      ...localCfg,
      structuredOutputs: true,
    });
    expect(passthrough).toBe(mockV3Model);
  });
});

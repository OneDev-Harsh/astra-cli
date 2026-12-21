import { afterEach, describe, expect, test } from "bun:test";
import { Output, ToolLoopAgent, generateText, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import {
  LocalProviderError,
  buildLocalFetch,
  createLocalLanguageModel,
  findLocalProviderError,
  normalizeOpenAIBaseUrl,
  wrapModelForStructuredOutput,
  type ResolvedProviderConfig,
} from "./index.ts";
import {
  buildCompactContextSummary,
  decorateLocalToolError,
  filterToolsForProfile,
  streamAgentResponse,
} from "../../modes/stream-helpers.ts";

function makeLocalConfig(overrides: Partial<ResolvedProviderConfig> = {}): ResolvedProviderConfig {
  return {
    provider: "ollama",
    backend: "ollama",
    modelId: "qwen3.5:9b",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "local",
    timeoutMs: 5000,
    thinking: "auto",
    structuredOutputs: false,
    toolProfile: "auto",
    resolvedToolProfile: "core",
    ...overrides,
  };
}

function getHeader(headers: HeadersInit | undefined, key: string): string {
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(key) ?? "";
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === key.toLowerCase());
    return found?.[1] ?? "";
  }
  const foundEntry = Object.entries(headers).find(([k]) => k.toLowerCase() === key.toLowerCase());
  return foundEntry?.[1] ?? "";
}

describe("ai/providers/local-openai", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("normalizeOpenAIBaseUrl appends single /v1 and strips trailing slashes", () => {
    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:11434/")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:11434/v1///")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeOpenAIBaseUrl("127.0.0.1:9931")).toBe("http://127.0.0.1:9931/v1");
  });

  test("streams SSE responses with usage telemetry and extracts <think> tags", async () => {
    let seenAuth = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenAuth = getHeader(init?.headers, "authorization");
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          const chunks = [
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3.5:9b",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "<think>hidden chain</think>Hello " },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3.5:9b",
              choices: [{ index: 0, delta: { content: "world!" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
            })}\n\n`,
            `data: [DONE]\n\n`,
          ];
          for (const c of chunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    const model = createLocalLanguageModel(
      makeLocalConfig({
        apiKey: "sk-local-secret",
      }),
    );

    const result = streamText({
      model,
      prompt: "Say hello",
      maxRetries: 0,
    });

    const parts: Array<{ type: string; text?: string }> = [];
    for await (const part of result.fullStream) {
      if (part.type === "reasoning-delta" || part.type === "text-delta") {
        parts.push({ type: part.type, text: part.text });
      }
    }

    const finalText = await result.text;
    const usage = await result.totalUsage;

    expect(seenAuth).toBe("Bearer sk-local-secret");
    expect(finalText).toBe("Hello world!");
    expect(finalText).not.toContain("hidden chain");
    expect(parts.some((p) => p.type === "reasoning-delta" && p.text?.includes("hidden chain"))).toBe(true);
    expect(usage.inputTokens).toBe(12);
    expect(usage.outputTokens).toBe(8);
  });

  test("extracts fenced JSON in structured-output mode and executes ToolLoopAgent tools", async () => {
    let callCount = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { tools?: unknown[] };
      callCount++;

      if (Array.isArray(body.tools) && body.tools.length > 0) {
        if (callCount === 1) {
          return Response.json({
            id: "cmpl-tool-1",
            object: "chat.completion",
            created: 1,
            model: "qwen3.5:9b",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "ping_tool", arguments: JSON.stringify({ msg: "astra" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }
        return Response.json({
          id: "cmpl-tool-2",
          object: "chat.completion",
          created: 1,
          model: "qwen3.5:9b",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Tool replied pong:astra" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
        });
      }

      return Response.json({
        id: "cmpl-json",
        object: "chat.completion",
        created: 1,
        model: "qwen3.5:9b",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: '<think>planning JSON</think>\n```json\n{"status":"ok","count":2}\n```',
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 10, total_tokens: 18 },
      });
    }) as typeof fetch;

    const cfg = makeLocalConfig();
    const baseModel = createLocalLanguageModel(cfg);

    let toolExecuted = false;
    const agent = new ToolLoopAgent({
      model: baseModel,
      stopWhen: stepCountIs(4),
      tools: {
        ping_tool: tool({
          description: "Ping",
          inputSchema: z.object({ msg: z.string() }),
          execute: async ({ msg }) => {
            toolExecuted = true;
            return `pong:${msg}`;
          },
        }),
      },
    });

    const agentRes = await agent.generate({ prompt: "Run ping_tool with astra" });
    expect(toolExecuted).toBe(true);
    expect(agentRes.text).toContain("pong:astra");

    const schema = z.object({ status: z.string(), count: z.number() });
    const structuredModel = wrapModelForStructuredOutput(baseModel, cfg);
    const jsonRes = await generateText({
      model: structuredModel,
      prompt: "Return status",
      maxRetries: 0,
      output: Output.object({ schema }),
    });
    expect(jsonRes.output).toEqual({ status: "ok", count: 2 });
  });

  test("injects thinking=off flags per backend and merges extraBody", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      receivedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Response.json({
        id: "cmpl-1",
        object: "chat.completion",
        created: 1,
        model: "qwen",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      });
    }) as typeof fetch;

    const ollamaModel = createLocalLanguageModel(
      makeLocalConfig({
        backend: "ollama",
        provider: "ollama",
        thinking: "off",
        extraBody: { num_ctx: 16384 },
      }),
    );
    await generateText({ model: ollamaModel, prompt: "hi", maxRetries: 0 });

    const llamaCppModel = createLocalLanguageModel(
      makeLocalConfig({
        backend: "llama-cpp",
        provider: "llama-cpp",
        thinking: "off",
        extraBody: { repeat_penalty: 1.1 },
      }),
    );
    await generateText({ model: llamaCppModel, prompt: "hi", maxRetries: 0 });

    expect(receivedBodies[0]?.think).toBe(false);
    expect(receivedBodies[0]?.num_ctx).toBe(16384);
    expect((receivedBodies[1]?.chat_template_kwargs as { enable_thinking?: boolean })?.enable_thinking).toBe(false);
    expect(receivedBodies[1]?.repeat_penalty).toBe(1.1);
  });

  test("maps 401, 404, timeout, and ECONNREFUSED into descriptive LocalProviderError without slow AI SDK retries", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.searchParams.get("mode") === "auth") {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.searchParams.get("mode") === "404") {
        return new Response("model not found", { status: 404 });
      }
      if (url.searchParams.get("mode") === "slow") {
        return new Promise((_resolve, reject) => {
          const keepAlive = setTimeout(() => reject(new Error("Keepalive fallback")), 500);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive);
              reject(init.signal?.reason ?? new Error("TimeoutError"));
            },
            { once: true },
          );
        });
      }
      throw Object.assign(new Error("Unable to connect. ConnectionRefused"), { code: "ConnectionRefused" });
    }) as typeof fetch;

    const fetchLocal = buildLocalFetch(makeLocalConfig());

    await expect(fetchLocal("http://127.0.0.1:11434/v1/chat/completions?mode=auth")).rejects.toMatchObject({
      name: "LocalProviderError",
      statusCode: 401,
    });

    await expect(fetchLocal("http://127.0.0.1:11434/v1/chat/completions?mode=404")).rejects.toMatchObject({
      name: "LocalProviderError",
      statusCode: 404,
    });

    const fetchSlow = buildLocalFetch(makeLocalConfig({ timeoutMs: 25 }));
    await expect(fetchSlow("http://127.0.0.1:11434/v1/chat/completions?mode=slow")).rejects.toMatchObject({
      name: "LocalProviderError",
      code: "ETIMEDOUT",
    });

    // Verify fast-fail (< 250ms) even with AI SDK generateText default retries active on ECONNREFUSED
    const model = createLocalLanguageModel(makeLocalConfig());
    const start = Date.now();
    await expect(generateText({ model, prompt: "hello" })).rejects.toMatchObject({
      name: "LocalProviderError",
      originalCode: "ECONNREFUSED",
    });
    expect(Date.now() - start).toBeLessThan(250);
  });

  test("converts 400 context-length overflow into actionable LocalProviderError and unwraps wrappers", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message:
              "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a larger context length",
            type: "invalid_request_error",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const cfg = makeLocalConfig({ backend: "ollama", provider: "ollama" });
    const fetchLocal = buildLocalFetch(cfg);

    let captured: unknown;
    try {
      await fetchLocal("http://127.0.0.1:11434/v1/chat/completions");
    } catch (err) {
      captured = err;
    }
    expect(captured).toBeInstanceOf(LocalProviderError);
    expect((captured as LocalProviderError).statusCode).toBe(400);
    expect((captured as LocalProviderError).hint).toContain("OLLAMA_CONTEXT_LENGTH");

    const wrapped = new Error("Cannot connect to API", { cause: captured });
    expect(findLocalProviderError(wrapped)).toBe(captured as LocalProviderError);
    expect(decorateLocalToolError(wrapped, cfg)).toBe(captured as LocalProviderError);
  });

  test("filterToolsForProfile and buildCompactContextSummary keep core local footprint compact", async () => {
    const sampleTools = {
      read_file: {},
      create_file: {},
      replace_in_file: {},
      run_command: {},
      git_status: {},
      web_search: {},
      fetch_url: {},
      fetch_premium_ui_component: {},
      query_global_design_system: {},
      browser_navigate: {},
      session_resume_context: {},
      list_mcp_servers: {},
      custom_mcp_tool: {},
    };

    const coreCfg = makeLocalConfig({ resolvedToolProfile: "core" });
    const coreFiltered = filterToolsForProfile(sampleTools, coreCfg, {
      isUiRequest: false,
      dynamicMcpNames: ["custom_mcp_tool"],
    });
    expect(Object.keys(coreFiltered)).toEqual([
      "read_file",
      "create_file",
      "replace_in_file",
      "run_command",
      "git_status",
      "web_search",
      "fetch_url",
      "custom_mcp_tool",
    ]);

    const uiFiltered = filterToolsForProfile(sampleTools, coreCfg, { isUiRequest: true });
    expect("fetch_premium_ui_component" in uiFiltered).toBe(true);
    expect("query_global_design_system" in uiFiltered).toBe(true);
    expect("browser_navigate" in uiFiltered).toBe(false);

    const fullCfg = makeLocalConfig({ resolvedToolProfile: "full", toolProfile: "full" });
    expect(Object.keys(filterToolsForProfile(sampleTools, fullCfg))).toHaveLength(
      Object.keys(sampleTools).length,
    );

    const verboseBlock = `${"=".repeat(40)}\nASTRA\n${"=".repeat(40)}\n${"x".repeat(2500)}`;
    const compacted = buildCompactContextSummary(verboseBlock, coreCfg, 600);
    expect(compacted).not.toBeNull();
    expect(compacted!.length).toBeLessThanOrEqual(700);
    expect(compacted!).not.toContain("=====");
    expect(buildCompactContextSummary(verboseBlock, fullCfg, 600)).toBe(verboseBlock);

    const bulkyToolSet = {
      read_file: { execute: async (_args: unknown, _ctx: unknown) => "A".repeat(12_000) },
    };
    const boundedTools = filterToolsForProfile(bulkyToolSet, coreCfg);
    const boundedOut = await boundedTools.read_file.execute({}, {});
    expect(typeof boundedOut).toBe("string");
    expect((boundedOut as string).length).toBeLessThan(5_000);
    expect(boundedOut as string).toContain("truncated");
  });

  test("streamAgentResponse warns clearly when finishReason is length", async () => {
    const logged: string[] = [];
    const chunks: string[] = [];
    const fakeAgent = {
      stream: async () => ({
        fullStream: (async function* () {
          yield { type: "text-delta", text: "Partial answer..." };
          yield { type: "tool-error", toolName: "read_file", error: new Error("bad args") };
          yield { type: "finish-step", finishReason: "length" };
          yield { type: "finish", finishReason: "length" };
        })(),
      }),
    };

    const res = await streamAgentResponse(
      fakeAgent,
      "hi",
      {
        updateMessage: () => {},
        updateMetric: () => {},
        incrementOutputChunk: () => {},
        writeStreamChunk: (c) => chunks.push(c),
        writeReasoningChunk: () => {},
        updateTokens: () => {},
        logStep: (msg) => logged.push(msg),
      },
      {
        showReasoning: true,
        onStepFinish: () => {},
        resolvedConfig: makeLocalConfig(),
      },
    );

    expect(res).toBe("Partial answer...");
    expect(chunks).toEqual(["Partial answer..."]);
    expect(logged.some((l) => l.includes("bad args"))).toBe(true);
    expect(logged.some((l) => l.includes("finishReason: length") && l.includes("OLLAMA_CONTEXT_LENGTH"))).toBe(true);
  });
});

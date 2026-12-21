import { afterEach, describe, expect, test } from "bun:test";
import {
  LocalProviderError,
  discoverLocalServers,
  fetchModelsFromServer,
  testLocalConnection,
  type ResolvedProviderConfig,
} from "./index.ts";

describe("ai/providers/local-discovery", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("discoverLocalServers probes in parallel, deduplicates port 8000, handles 401 and Ollama fallback", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "http://127.0.0.1:11434/v1/models") {
        return new Response("not found", { status: 404 });
      }
      if (url === "http://127.0.0.1:11434/api/tags") {
        return Response.json({ models: [{ name: "qwen3.5:9b" }, { name: "llama3.2:3b" }] });
      }

      if (url === "http://127.0.0.1:8888/v1/models") {
        return new Response("Unauthorized", { status: 401 });
      }

      if (url === "http://127.0.0.1:8000/v1/models") {
        return Response.json({ data: [{ id: "Qwen/Qwen3-8B" }] });
      }

      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    }) as typeof fetch;

    const found = await discoverLocalServers(400);

    const ollama = found.find((s) => s.backend === "ollama");
    expect(ollama).toBeDefined();
    expect(ollama?.models).toEqual(["qwen3.5:9b", "llama3.2:3b"]);
    expect(ollama?.authRequired).toBe(false);

    const unsloth = found.find((s) => s.backend === "unsloth");
    expect(unsloth).toBeDefined();
    expect(unsloth?.authRequired).toBe(true);
    expect(unsloth?.models).toEqual([]);

    const port8000Matches = found.filter((s) => s.baseUrl === "http://127.0.0.1:8000/v1");
    expect(port8000Matches.length).toBe(1);
    expect(port8000Matches[0]?.models).toEqual(["Qwen/Qwen3-8B"]);
  });

  test("fetchModelsFromServer passes Bearer token and throws LocalProviderError on 401", async () => {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") !== "Bearer sk-valid") {
        return new Response("Unauthorized", { status: 401 });
      }
      return Response.json({ data: [{ id: "unsloth/qwen3.5-9b" }] });
    }) as typeof fetch;

    const url = "http://127.0.0.1:8888/v1";
    await expect(fetchModelsFromServer(url, undefined, "unsloth", 1000)).rejects.toBeInstanceOf(LocalProviderError);

    const models = await fetchModelsFromServer(url, "sk-valid", "unsloth", 1000);
    expect(models).toEqual(["unsloth/qwen3.5-9b"]);
  });

  test("testLocalConnection returns ttftMs on success and hint on connection refusal", async () => {
    let simulateDown = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (simulateDown) {
        throw Object.assign(new Error("ConnectionRefused"), { code: "ECONNREFUSED" });
      }
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        return Response.json({ data: [{ id: "qwen3.5:9b" }] });
      }
      return Response.json({
        id: "cmpl-test",
        object: "chat.completion",
        created: 1,
        model: "qwen3.5:9b",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      });
    }) as typeof fetch;

    const cfg: ResolvedProviderConfig = {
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
    };

    const okRes = await testLocalConnection(cfg);
    expect(okRes.ok).toBe(true);
    expect(okRes.ttftMs).toBeGreaterThanOrEqual(1);
    expect(okRes.modelCount).toBe(1);

    simulateDown = true;
    const failRes = await testLocalConnection(cfg);
    expect(failRes.ok).toBe(false);
    expect(failRes.hint).toContain("ollama serve");
  });
});

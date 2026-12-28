import { describe, expect, test } from "bun:test";
import {
  NoopEmbedder,
  OllamaEmbedder,
  OpenAICompatibleEmbedder,
  cosineSimilarityNormalized,
  deserializeEmbedding,
  l2Normalize,
  serializeEmbedding,
} from "./embedder.ts";

describe("core/rag embedders & vector math", () => {
  test("OllamaEmbedder enforces CPU execution (num_gpu: 0), normalizes vectors, and falls back to /api/embeddings on 404", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });

      if (url.endsWith("/api/embed")) {
        return new Response("Not found", { status: 404 });
      }
      if (url.endsWith("/api/embeddings")) {
        return new Response(JSON.stringify({ embedding: [3, 4, 0] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Bad", { status: 500 });
    }) as unknown as typeof fetch;

    const embedder = new OllamaEmbedder(
      { model: "nomic-embed-text", baseUrl: "http://127.0.0.1:11434/v1", device: "cpu" },
      mockFetch,
    );

    const vecs = await embedder.embedBatch(["hello world"]);
    expect(vecs.length).toBe(1);
    expect(embedder.isAvailable).toBe(true);
    expect(embedder.dim).toBe(3);

    // Must force num_gpu: 0 to avoid evicting local GPU LLM
    expect(calls.length).toBe(2);
    expect(calls[0]?.url).toBe("http://127.0.0.1:11434/api/embed");
    expect((calls[0]?.body["options"] as { num_gpu?: number })?.num_gpu).toBe(0);
    expect(calls[1]?.url).toBe("http://127.0.0.1:11434/api/embeddings");
    expect((calls[1]?.body["options"] as { num_gpu?: number })?.num_gpu).toBe(0);

    // Check L2 normalization ([3, 4, 0] -> [0.6, 0.8, 0])
    const v = vecs[0]!;
    expect(Math.abs(v[0]! - 0.6)).toBeLessThan(1e-5);
    expect(Math.abs(v[1]! - 0.8)).toBeLessThan(1e-5);
  });

  test("OllamaEmbedder degrades cleanly to null on connection refusal without throwing", async () => {
    const failFetch = (async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:11434");
    }) as unknown as typeof fetch;

    const embedder = new OllamaEmbedder({ model: "nomic-embed-text" }, failFetch);
    const out = await embedder.embedBatch(["a", "b"]);
    expect(out).toEqual([null, null]);
    expect(embedder.isAvailable).toBe(false);
    // Subsequent query short-circuits once degraded
    expect(await embedder.embedQuery("c")).toBeNull();
  });

  test("OpenAICompatibleEmbedder resolves {env:} Bearer token and handles out-of-order indices", async () => {
    const prevKey = process.env["ASTRA_TEST_EMB_KEY"];
    process.env["ASTRA_TEST_EMB_KEY"] = "secret-emb-token";
    let capturedAuth = "";

    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      capturedAuth = headers["Authorization"] ?? "";
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    try {
      const embedder = new OpenAICompatibleEmbedder(
        { model: "text-embedding-3-small", baseUrl: "http://127.0.0.1:8080", apiKey: "{env:ASTRA_TEST_EMB_KEY}" },
        mockFetch,
      );
      const out = await embedder.embedBatch(["first", "second"]);
      expect(capturedAuth).toBe("Bearer secret-emb-token");
      expect(out[0]![0]).toBeCloseTo(1, 5);
      expect(out[1]![1]).toBeCloseTo(1, 5);
    } finally {
      if (prevKey === undefined) delete process.env["ASTRA_TEST_EMB_KEY"];
      else process.env["ASTRA_TEST_EMB_KEY"] = prevKey;
    }
  });

  test("serialization round-trip and dimension-mismatch safety work accurately", async () => {
    const norm = l2Normalize(new Float32Array([1, 2, 2]));
    const round = deserializeEmbedding(serializeEmbedding(norm));
    expect(cosineSimilarityNormalized(norm, round)).toBeCloseTo(1, 5);
    expect(cosineSimilarityNormalized(norm, new Float32Array([1, 0]))).toBe(0);

    const noop = new NoopEmbedder();
    expect(noop.isAvailable).toBe(false);
    expect(await noop.embedBatch(["x"])).toEqual([null]);
  });
});

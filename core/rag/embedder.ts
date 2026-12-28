import { substituteValue } from "../../config/variables.ts";
import { logAndContinue } from "../logger.ts";
import type { Embedder, RagEmbeddingConfig } from "./types.ts";

export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (sumSq === 0) return new Float32Array(vec.length);
  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i]! / norm;
  }
  return out;
}

export function serializeEmbedding(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function deserializeEmbedding(blob: Uint8Array | Buffer): Float32Array {
  const byteLength = blob.byteLength - (blob.byteLength % 4);
  const copy = new Uint8Array(byteLength);
  copy.set(blob.subarray(0, byteLength));
  return new Float32Array(copy.buffer);
}

export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
  }
  return dot;
}

function resolveOptionalSecret(raw?: string): string | undefined {
  if (!raw) return undefined;
  const resolved = substituteValue(raw, process.cwd()).trim();
  return resolved.length > 0 ? resolved : undefined;
}

function toFloat32Embedding(raw: unknown): Float32Array | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== "number" || !Number.isFinite(val)) return null;
    out[i] = val;
  }
  return l2Normalize(out);
}

export class NoopEmbedder implements Embedder {
  readonly modelId = null;
  readonly dim = null;
  readonly isAvailable = false;

  async embedBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    return texts.map(() => null);
  }

  async embedQuery(_text: string): Promise<Float32Array | null> {
    return null;
  }
}

export class OllamaEmbedder implements Embedder {
  readonly modelId: string;
  private _dim: number | null = null;
  private _available = true;
  private readonly baseRoot: string;
  private readonly device: "cpu" | "auto";
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private loggedDegradation = false;

  constructor(
    config: {
      model: string;
      baseUrl?: string;
      device?: "cpu" | "auto";
      timeoutMs?: number;
    },
    fetchFn: typeof fetch = globalThis.fetch,
  ) {
    this.modelId = config.model;
    const rawUrl = (config.baseUrl ?? "http://127.0.0.1:11434").trim().replace(/\/+$/, "");
    this.baseRoot = rawUrl.endsWith("/v1") ? rawUrl.slice(0, -3) : rawUrl;
    this.device = config.device ?? "cpu";
    this.timeoutMs = config.timeoutMs ?? 8000;
    this.fetchFn = fetchFn;
  }

  get dim(): number | null {
    return this._dim;
  }

  get isAvailable(): boolean {
    return this._available;
  }

  private markDegraded(reason: unknown): void {
    this._available = false;
    if (!this.loggedDegradation) {
      this.loggedDegradation = true;
      logAndContinue("rag-embedder", reason, {
        provider: "ollama",
        model: this.modelId,
        baseRoot: this.baseRoot,
      });
    }
  }

  private buildOptions(): Record<string, unknown> | undefined {
    // Crucial for 8GB GPU VRAM: run embeddings on CPU so active local LLM is never evicted
    return this.device === "cpu" ? { num_gpu: 0 } : undefined;
  }

  async embedBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    if (texts.length === 0) return [];
    if (!this._available) return texts.map(() => null);

    const options = this.buildOptions();
    const body: Record<string, unknown> = {
      model: this.modelId,
      input: texts,
    };
    if (options) body["options"] = options;

    try {
      const res = await this.fetchFn(`${this.baseRoot}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 404) {
        return await this.embedBatchLegacy(texts);
      }

      if (!res.ok) {
        this.markDegraded(new Error(`Ollama /api/embed HTTP ${res.status}`));
        return texts.map(() => null);
      }

      const payload = (await res.json()) as { embeddings?: unknown[] };
      const rawList = Array.isArray(payload?.embeddings) ? payload.embeddings : [];
      const vectors = texts.map((_, i) => toFloat32Embedding(rawList[i]));
      const firstValid = vectors.find((v) => v !== null);
      if (firstValid && this._dim === null) {
        this._dim = firstValid.length;
      }
      return vectors;
    } catch (err) {
      this.markDegraded(err);
      return texts.map(() => null);
    }
  }

  private async embedBatchLegacy(texts: string[]): Promise<(Float32Array | null)[]> {
    const out: (Float32Array | null)[] = [];
    const options = this.buildOptions();

    for (const prompt of texts) {
      try {
        const body: Record<string, unknown> = {
          model: this.modelId,
          prompt,
        };
        if (options) body["options"] = options;

        const res = await this.fetchFn(`${this.baseRoot}/api/embeddings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!res.ok) {
          this.markDegraded(new Error(`Ollama /api/embeddings HTTP ${res.status}`));
          out.push(null);
          continue;
        }

        const payload = (await res.json()) as { embedding?: unknown };
        const vec = toFloat32Embedding(payload?.embedding);
        if (vec && this._dim === null) {
          this._dim = vec.length;
        }
        out.push(vec);
      } catch (err) {
        this.markDegraded(err);
        out.push(null);
      }
    }
    return out;
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    const res = await this.embedBatch([text]);
    return res[0] ?? null;
  }
}

export class OpenAICompatibleEmbedder implements Embedder {
  readonly modelId: string;
  private _dim: number | null = null;
  private _available = true;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private loggedDegradation = false;

  constructor(
    config: {
      model: string;
      baseUrl: string;
      apiKey?: string;
      timeoutMs?: number;
    },
    fetchFn: typeof fetch = globalThis.fetch,
  ) {
    this.modelId = config.model;
    const trimmed = config.baseUrl.trim().replace(/\/+$/, "");
    this.baseUrl = trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
    this.apiKey = resolveOptionalSecret(config.apiKey);
    this.timeoutMs = config.timeoutMs ?? 8000;
    this.fetchFn = fetchFn;
  }

  get dim(): number | null {
    return this._dim;
  }

  get isAvailable(): boolean {
    return this._available;
  }

  private markDegraded(reason: unknown): void {
    this._available = false;
    if (!this.loggedDegradation) {
      this.loggedDegradation = true;
      logAndContinue("rag-embedder", reason, {
        provider: "openai-compatible",
        model: this.modelId,
        baseUrl: this.baseUrl,
      });
    }
  }

  async embedBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    if (texts.length === 0) return [];
    if (!this._available) return texts.map(() => null);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    try {
      const res = await this.fetchFn(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.modelId, input: texts }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        this.markDegraded(new Error(`Embeddings endpoint HTTP ${res.status}`));
        return texts.map(() => null);
      }

      const payload = (await res.json()) as {
        data?: Array<{ index?: number; embedding?: unknown }>;
      };
      const results = new Array<Float32Array | null>(texts.length).fill(null);

      for (let i = 0; i < (payload.data?.length ?? 0); i++) {
        const item = payload.data![i]!;
        const idx = typeof item.index === "number" ? item.index : i;
        if (idx >= 0 && idx < results.length) {
          const vec = toFloat32Embedding(item.embedding);
          results[idx] = vec;
          if (vec && this._dim === null) {
            this._dim = vec.length;
          }
        }
      }
      return results;
    } catch (err) {
      this.markDegraded(err);
      return texts.map(() => null);
    }
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    const res = await this.embedBatch([text]);
    return res[0] ?? null;
  }
}

export function createEmbedder(
  config?: RagEmbeddingConfig,
  fetchFn: typeof fetch = globalThis.fetch,
): Embedder {
  if (!config || config.provider === "none" || !config.model?.trim()) {
    return new NoopEmbedder();
  }

  if (config.provider === "ollama") {
    return new OllamaEmbedder(
      {
        model: config.model.trim(),
        baseUrl: config.baseUrl,
        device: config.device ?? "cpu",
        timeoutMs: config.timeoutMs ?? 8000,
      },
      fetchFn,
    );
  }

  if (config.provider === "openai-compatible" && config.baseUrl?.trim()) {
    return new OpenAICompatibleEmbedder(
      {
        model: config.model.trim(),
        baseUrl: config.baseUrl.trim(),
        apiKey: config.apiKey,
        timeoutMs: config.timeoutMs ?? 8000,
      },
      fetchFn,
    );
  }

  return new NoopEmbedder();
}

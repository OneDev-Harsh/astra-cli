import { generateText } from "ai";
import { LOCAL_PRESETS, getLocalPreset, normalizeOpenAIBaseUrl } from "./presets.ts";
import { createLocalLanguageModel } from "./local-openai.ts";
import {
  LocalProviderError,
  findLocalProviderError,
  type DiscoveredServer,
  type LocalConnectionTestResult,
  type ResolvedProviderConfig,
} from "./types.ts";
import type { LocalBackend } from "../../config/index.ts";

interface PortProbeResult {
  reachable: boolean;
  authRequired: boolean;
  models: string[];
  latencyMs: number;
  serverHeader?: string;
}

function parseModelsPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;

  // OpenAI /v1/models shape: { data: [{ id: "..." }] }
  if (Array.isArray(obj.data)) {
    const ids = obj.data
      .map((item) => (item && typeof item === "object" ? (item as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    return [...new Set(ids)];
  }

  // Ollama /api/tags shape: { models: [{ name: "...", model: "..." }] }
  if (Array.isArray(obj.models)) {
    const names = obj.models
      .map((item) => {
        if (!item || typeof item !== "object") return undefined;
        const m = item as { name?: unknown; model?: unknown; id?: unknown };
        return typeof m.name === "string"
          ? m.name
          : typeof m.model === "string"
            ? m.model
            : typeof m.id === "string"
              ? m.id
              : undefined;
      })
      .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
    return [...new Set(names)];
  }

  return [];
}

async function fetchOllamaTags(origin: string, timeoutMs: number): Promise<string[]> {
  try {
    const res = await fetch(`${origin}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const json = await res.json();
    return parseModelsPayload(json);
  } catch {
    return [];
  }
}

/**
 * Fetch available model IDs from a local or custom OpenAI-compatible server.
 * Falls back to Ollama `/api/tags` when applicable.
 */
export async function fetchModelsFromServer(
  baseUrl: string,
  apiKey?: string,
  backend?: LocalBackend,
  timeoutMs = 3000,
): Promise<string[]> {
  const normalized = normalizeOpenAIBaseUrl(baseUrl);
  const origin = normalized.replace(/\/v1$/i, "");
  const headers: Record<string, string> = {};
  if (apiKey && apiKey !== "local") {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let openAiAuthErr: LocalProviderError | null = null;

  try {
    const res = await fetch(`${normalized}/models`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) {
      openAiAuthErr = new LocalProviderError(
        `Server at ${normalized} requires authentication (${res.status}).`,
        {
          statusCode: res.status,
          baseUrl: normalized,
          backend,
          hint: "Enter your API key / Bearer token (e.g. sk-unsloth-...).",
        },
      );
    } else if (res.ok) {
      const json = await res.json().catch(() => null);
      const ids = parseModelsPayload(json);
      if (ids.length > 0) return ids;
    }
  } catch {
    // Allow Ollama native fallback below when backend is ollama
  }

  if (openAiAuthErr) {
    throw openAiAuthErr;
  }

  if (backend === "ollama" || /:11434$/i.test(origin)) {
    const tags = await fetchOllamaTags(origin, timeoutMs);
    if (tags.length > 0) return tags;
  }

  return [];
}

async function probeLocalPort(port: number, allowOllamaFallback: boolean, timeoutMs: number): Promise<PortProbeResult> {
  const origin = `http://127.0.0.1:${port}`;
  const start = Date.now();

  try {
    const res = await fetch(`${origin}/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(1, Date.now() - start);
    const serverHeader = res.headers.get("server") ?? undefined;

    if (res.status === 401 || res.status === 403) {
      return {
        reachable: true,
        authRequired: true,
        models: [],
        latencyMs,
        serverHeader,
      };
    }

    if (res.ok) {
      const json = await res.json().catch(() => null);
      let models = parseModelsPayload(json);
      if (models.length === 0 && allowOllamaFallback) {
        models = await fetchOllamaTags(origin, timeoutMs);
      }
      return {
        reachable: true,
        authRequired: false,
        models,
        latencyMs,
        serverHeader,
      };
    }

    if (allowOllamaFallback) {
      const tags = await fetchOllamaTags(origin, timeoutMs);
      if (tags.length > 0) {
        return {
          reachable: true,
          authRequired: false,
          models: tags,
          latencyMs: Math.max(1, Date.now() - start),
          serverHeader,
        };
      }
    }
  } catch {
    // Connection refused / timed out -> not reachable
  }

  return {
    reachable: false,
    authRequired: false,
    models: [],
    latencyMs: Math.max(1, Date.now() - start),
  };
}

/**
 * Probe all local runtime presets on 127.0.0.1 in parallel within `timeoutMs`.
 * Deduplicates shared ports (such as port 8000 shared by Unsloth and vLLM).
 */
export async function discoverLocalServers(timeoutMs = 800): Promise<DiscoveredServer[]> {
  // Share one network probe per distinct port
  const portPromises = new Map<number, Promise<PortProbeResult>>();

  for (const preset of LOCAL_PRESETS) {
    for (const port of preset.probePorts) {
      if (!portPromises.has(port)) {
        const allowOllama = Boolean(preset.ollamaNativeFallback) || port === 11434;
        portPromises.set(port, probeLocalPort(port, allowOllama, timeoutMs));
      }
    }
  }

  const resolvedPorts = new Map<number, PortProbeResult>();
  await Promise.all(
    [...portPromises.entries()].map(async ([port, promise]) => {
      resolvedPorts.set(port, await promise);
    }),
  );

  // Attribute each reachable port cleanly once (prefer primary backend when port is shared)
  const seenBaseUrls = new Set<string>();
  const discovered: DiscoveredServer[] = [];

  for (const preset of LOCAL_PRESETS) {
    for (const port of preset.probePorts) {
      const probe = resolvedPorts.get(port);
      if (!probe?.reachable) continue;

      const baseUrl = `http://127.0.0.1:${port}/v1`;
      if (seenBaseUrls.has(baseUrl)) continue;

      // On shared port 8000: if server header mentions vllm (or non-auth default without unsloth hint),
      // prefer Unsloth on 8888 and attribute 8000 to vLLM unless server header mentions unsloth.
      if (port === 8000 && preset.backend === "unsloth" && !/unsloth/i.test(probe.serverHeader ?? "")) {
        continue;
      }

      seenBaseUrls.add(baseUrl);
      discovered.push({
        backend: preset.backend,
        label: preset.label,
        baseUrl,
        reachable: true,
        authRequired: probe.authRequired,
        models: probe.models,
        latencyMs: probe.latencyMs,
      });
    }
  }

  return discovered;
}

/**
 * Validate reachability and execute a fast 1-token chat completion handshake
 * against the configured local server.
 */
export async function testLocalConnection(
  config: ResolvedProviderConfig,
): Promise<LocalConnectionTestResult> {
  const backend = config.backend ?? "openai-compatible";
  const preset = getLocalPreset(backend);
  const baseUrl = normalizeOpenAIBaseUrl(config.baseUrl ?? preset.defaultBaseUrl);
  const handshakeTimeoutMs = config.timeoutMs > 0 ? config.timeoutMs : 45_000;

  let modelCount: number | undefined;
  try {
    const models = await fetchModelsFromServer(baseUrl, config.apiKey, backend, Math.min(handshakeTimeoutMs, 3000));
    modelCount = models.length;
  } catch (err) {
    const localErr = findLocalProviderError(err);
    if (localErr) {
      return { ok: false, error: localErr.rawMessage, hint: localErr.hint };
    }
  }

  const start = Date.now();
  try {
    const model = createLocalLanguageModel({
      ...config,
      thinking: "off",
      baseUrl,
      timeoutMs: handshakeTimeoutMs,
    });
    await generateText({
      model,
      prompt: "Reply with OK.",
      maxOutputTokens: 8,
      maxRetries: 0,
    });
    return {
      ok: true,
      ttftMs: Math.max(1, Date.now() - start),
      modelCount,
    };
  } catch (err) {
    const localErr = findLocalProviderError(err);
    if (localErr) {
      return {
        ok: false,
        modelCount,
        error: localErr.rawMessage,
        hint: localErr.hint,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      modelCount,
      error: msg,
      hint: `Ensure ${preset.label} is running (${preset.startHint}) and "${config.modelId}" is available.`,
    };
  }
}

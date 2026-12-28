import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  extractJsonMiddleware,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { getLocalPreset, isLocalProvider, normalizeOpenAIBaseUrl } from "./presets.ts";
import { createRobustReasoningMiddleware } from "./reasoning-parser.ts";
import {
  LocalProviderError,
  type ProviderAdapter,
  type ResolvedProviderConfig,
} from "./types.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function combineSignals(callerSignal: AbortSignal | null | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal.aborted ? callerSignal : timeoutSignal;
}

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  if ("code" in err && typeof err.code === "string") return err.code;
  if ("cause" in err && err.cause && typeof err.cause === "object") {
    return extractErrorCode(err.cause);
  }
  return undefined;
}

function injectThinkingAndExtraBody(rawBody: string, config: ResolvedProviderConfig): string {
  try {
    const parsed = JSON.parse(rawBody);
    if (!isPlainObject(parsed)) return rawBody;

    let merged: Record<string, unknown> = { ...parsed };

    if (config.thinking === "off") {
      if (config.backend === "ollama") {
        if (merged.think === undefined) merged.think = false;
      } else {
        const existingKwargs = isPlainObject(merged.chat_template_kwargs)
          ? merged.chat_template_kwargs
          : {};
        merged.chat_template_kwargs = {
          ...existingKwargs,
          enable_thinking: false,
        };
      }
    }

    if (config.extraBody && isPlainObject(config.extraBody)) {
      merged = { ...merged, ...config.extraBody };
      if (isPlainObject(parsed.chat_template_kwargs) && isPlainObject(config.extraBody.chat_template_kwargs)) {
        merged.chat_template_kwargs = {
          ...parsed.chat_template_kwargs,
          ...config.extraBody.chat_template_kwargs,
        };
      }
    }

    return JSON.stringify(merged);
  } catch {
    return rawBody;
  }
}

/**
 * Create a fetch wrapper for local OpenAI-compatible endpoints enforcing timeout,
 * `extraBody` merging, thinking-disable kwargs, and crisp remediation errors.
 */
export function buildLocalFetch(config: ResolvedProviderConfig): typeof fetch {
  const backend = config.backend ?? (isLocalProvider(config.provider) ? config.provider : "openai-compatible");
  const preset = getLocalPreset(backend);
  const baseUrl = normalizeOpenAIBaseUrl(config.baseUrl ?? preset.defaultBaseUrl);
  const timeoutMs = config.timeoutMs > 0 ? config.timeoutMs : 120_000;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let nextInit = init;
    const callerSignal = init?.signal;

    if (init?.method?.toUpperCase() === "POST" && typeof init.body === "string") {
      nextInit = {
        ...init,
        body: injectThinkingAndExtraBody(init.body, config),
        signal: combineSignals(callerSignal, timeoutMs),
      };
    } else {
      nextInit = {
        ...init,
        signal: combineSignals(callerSignal, timeoutMs),
      };
    }

    let res: Response;
    try {
      res = await fetch(input, nextInit);
    } catch (error) {
      if (error instanceof LocalProviderError) throw error;

      // Respect explicit caller cancellation cleanly without rewriting as timeout
      if (callerSignal?.aborted) {
        throw error;
      }

      const code = extractErrorCode(error);
      const msg = error instanceof Error ? error.message : String(error);

      if ((error instanceof Error && error.name === "TimeoutError") || code === "ETIMEDOUT") {
        throw new LocalProviderError(
          `Local model request to ${baseUrl} timed out after ${Math.round(timeoutMs / 1000)}s.`,
          {
            code: "ETIMEDOUT",
            baseUrl,
            modelId: config.modelId,
            backend,
            hint: `Increase local timeoutMs or test a smaller/faster model (server start: ${preset.startHint}).`,
            cause: error,
          },
        );
      }

      if (
        code === "ECONNREFUSED" ||
        code === "ConnectionRefused" ||
        /connection\s*refused|unable to connect|econnrefused/i.test(msg)
      ) {
        // Use LOCAL_ECONNREFUSED (and omit raw socket cause) so AI SDK's internal retry
        // loop fails fast instead of waiting 6s across retries against a down local server.
        throw new LocalProviderError(
          `Could not connect to local ${preset.label} server at ${baseUrl} (ECONNREFUSED).`,
          {
            code: "LOCAL_ECONNREFUSED",
            originalCode: "ECONNREFUSED",
            baseUrl,
            modelId: config.modelId,
            backend,
            hint: `Start the server (${preset.startHint}) or run "astra local status" / "astra setup".`,
          },
        );
      }

      if (code === "ENOTFOUND" || /enotfound|failed to resolve/i.test(msg)) {
        throw new LocalProviderError(
          `Host for local server ${baseUrl} could not be resolved (${code ?? "ENOTFOUND"}).`,
          {
            code: "LOCAL_ENOTFOUND",
            originalCode: code ?? "ENOTFOUND",
            baseUrl,
            modelId: config.modelId,
            backend,
            hint: `Verify local baseUrl ("${baseUrl}") or run "astra local status".`,
          },
        );
      }

      throw error;
    }

    if (res.ok) {
      return res;
    }

    const bodyText = await res.text().catch(() => "");
    let extractedErrorMsg = bodyText;
    try {
      const parsedBody = JSON.parse(bodyText);
      if (
        isPlainObject(parsedBody) &&
        isPlainObject(parsedBody.error) &&
        typeof parsedBody.error.message === "string"
      ) {
        extractedErrorMsg = parsedBody.error.message;
      }
    } catch {
      // Keep plain bodyText when error response is non-JSON
    }

    if (res.status === 401 || res.status === 403) {
      throw new LocalProviderError(
        `Authentication failed (${res.status}) for local ${preset.label} server at ${baseUrl}.`,
        {
          statusCode: res.status,
          baseUrl,
          modelId: config.modelId,
          backend,
          hint: `Set ASTRA_LOCAL_API_KEY in ~/.astra/.env or run "astra setup" -> Local LLM to enter your token.`,
        },
      );
    }

    if (res.status === 404) {
      const pullTip =
        backend === "ollama"
          ? `Run "ollama pull ${config.modelId}" or verify available models with "astra local models".`
          : `Verify "${config.modelId}" is loaded on ${baseUrl} ("astra local models").`;
      throw new LocalProviderError(
        `Model "${config.modelId}" not found (404) on ${preset.label} at ${baseUrl}.${extractedErrorMsg ? ` (${extractedErrorMsg.slice(0, 160)})` : ""}`,
        {
          statusCode: 404,
          baseUrl,
          modelId: config.modelId,
          backend,
          hint: pullTip,
        },
      );
    }

    if (
      res.status === 400 &&
      /context\s*(?:length|size|window)|n_ctx|maximum\s*context|prompt\s*(?:is\s*)?(?:too\s*long|longer\s*than)|too\s*many\s*tokens/i.test(
        extractedErrorMsg,
      )
    ) {
      const ctxHint =
        backend === "ollama"
          ? `Increase Ollama context length (set OLLAMA_CONTEXT_LENGTH=32768 or Ollama App Settings -> Context Length) or start a fresh prompt.`
          : backend === "llama-cpp"
            ? `Start llama-server with a larger context (-c 32768) or shorten the prompt.`
            : `Increase your local server's context window (e.g. 32768 tokens) or shorten the prompt.`;
      throw new LocalProviderError(
        `Prompt exceeded ${preset.label} context length at ${baseUrl}.${extractedErrorMsg ? ` (${extractedErrorMsg.slice(0, 180)})` : ""}`,
        {
          statusCode: 400,
          baseUrl,
          modelId: config.modelId,
          backend,
          hint: ctxHint,
        },
      );
    }

    if (res.status === 400 && /jinja|tool|template|function/i.test(extractedErrorMsg)) {
      throw new LocalProviderError(
        `Local server rejected tool/template request (400): ${extractedErrorMsg.slice(0, 220) || res.statusText}`,
        {
          statusCode: 400,
          baseUrl,
          modelId: config.modelId,
          backend,
          hint: `Start llama-server with --jinja or switch to a tool-capable model like qwen3.5:9b.`,
        },
      );
    }

    // Reconstruct unread Response for @ai-sdk/openai-compatible's handler (503, 429, 500, etc.)
    return new Response(bodyText, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }) as typeof fetch;
}

/**
 * Instantiate a Vercel AI SDK v6 LanguageModel for any local OpenAI-compatible runtime.
 */
export function createLocalLanguageModel(config: ResolvedProviderConfig): LanguageModel {
  const backend = config.backend ?? (isLocalProvider(config.provider) ? config.provider : "openai-compatible");
  const preset = getLocalPreset(backend);
  const baseURL = normalizeOpenAIBaseUrl(config.baseUrl ?? preset.defaultBaseUrl);

  const provider = createOpenAICompatible({
    name: backend,
    baseURL,
    apiKey: config.apiKey || "local",
    includeUsage: true,
    supportsStructuredOutputs: config.structuredOutputs,
    fetch: buildLocalFetch(config),
  });

  const rawModel = provider.chatModel(config.modelId);
  const middleware: LanguageModelMiddleware[] = [
    createRobustReasoningMiddleware(),
  ];

  return wrapLanguageModel({
    model: rawModel,
    middleware,
    providerId: backend,
    modelId: config.modelId,
  });
}

/**
 * Strip `<think>` blocks, markdown code fences, and surrounding prose so local
 * model structured-output responses parse cleanly under `Output.object()`.
 */
export function cleanLocalJsonOutput(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  if (cleaned.startsWith("```")) {
    cleaned = cleaned
      .replace(/^```[^\r\n]*\r?\n?/, "")
      .replace(/\r?\n?```\s*$/, "")
      .trim();
  } else {
    const fenced = /```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/.exec(cleaned);
    if (fenced?.[1]) {
      cleaned = fenced[1].trim();
    }
  }

  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    return cleaned;
  }

  const objStart = cleaned.indexOf("{");
  const arrStart = cleaned.indexOf("[");
  let start = -1;
  if (objStart !== -1 && arrStart !== -1) {
    start = Math.min(objStart, arrStart);
  } else {
    start = Math.max(objStart, arrStart);
  }

  if (start === -1) {
    return cleaned;
  }

  const openChar = cleaned[start];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }

    if (ch === "\"") {
      inString = true;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return cleaned.slice(start, i + 1);
      }
    }
  }

  return cleaned.slice(start);
}

/**
 * Wrap a model with `extractJsonMiddleware()` for structured-output calls (`Output.object()`)
 * when targeting local providers with `structuredOutputs: false`.
 */
export function wrapModelForStructuredOutput(
  model: LanguageModel,
  config?: ResolvedProviderConfig,
): LanguageModel {
  if (!config || !isLocalProvider(config.provider) || config.structuredOutputs) {
    return model;
  }
  if (typeof model === "string" || model.specificationVersion !== "v3") {
    return model;
  }
  return wrapLanguageModel({
    model,
    middleware: extractJsonMiddleware({ transform: cleanLocalJsonOutput }),
  });
}

export const localOpenAIAdapter: ProviderAdapter = {
  id: "local-openai",
  supports: (provider) => isLocalProvider(provider),
  createModel: (config) => createLocalLanguageModel(config),
};

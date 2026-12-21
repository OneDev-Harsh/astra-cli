import type { LanguageModel } from "ai";
import type {
  LocalBackend,
  ProviderType,
  ThinkingMode,
  ToolProfile,
} from "../../config/index.ts";

/** Per-run overrides supplied via CLI flags or direct function calls. */
export interface ModelOverride {
  profile?: string;
  provider?: ProviderType;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  noThink?: boolean;
  thinking?: ThinkingMode;
  toolProfile?: ToolProfile;
  structuredOutputs?: boolean;
  timeoutMs?: number;
  contextWindow?: number;
  extraBody?: Record<string, unknown>;
}

/** Built-in definition for a supported local OpenAI-compatible runtime. */
export interface LocalPreset {
  backend: LocalBackend;
  label: string;
  defaultBaseUrl: string;
  probePorts: number[];
  ollamaNativeFallback?: boolean;
  startHint: string;
  defaultModelPlaceholder: string;
}

/** Auto-discovery probe result for a local server port. */
export interface DiscoveredServer {
  backend: LocalBackend;
  label: string;
  baseUrl: string;
  reachable: boolean;
  authRequired: boolean;
  models: string[];
  latencyMs: number;
}

/** Fully resolved provider configuration after applying all 5 precedence tiers. */
export interface ResolvedProviderConfig {
  provider: ProviderType;
  backend?: LocalBackend;
  profileName?: string;
  modelId: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs: number;
  contextWindow?: number;
  thinking: ThinkingMode;
  structuredOutputs: boolean;
  toolProfile: ToolProfile;
  resolvedToolProfile: "core" | "full";
  extraBody?: Record<string, unknown>;
}

/** Result of `testLocalConnection()`. */
export interface LocalConnectionTestResult {
  ok: boolean;
  ttftMs?: number;
  modelCount?: number;
  error?: string;
  hint?: string;
}

/** Provider adapter interface returning a Vercel AI SDK v6 LanguageModel. */
export interface ProviderAdapter {
  readonly id: string;
  supports(provider: ProviderType): boolean;
  createModel(config: ResolvedProviderConfig, sessionId?: string): Promise<LanguageModel> | LanguageModel;
}

/** Error class for local OpenAI-compatible runtime failures with actionable remediation hints. */
export class LocalProviderError extends Error {
  readonly rawMessage: string;
  readonly code?: string;
  readonly originalCode?: string;
  readonly statusCode?: number;
  readonly baseUrl?: string;
  readonly modelId?: string;
  readonly backend?: LocalBackend;
  readonly hint?: string;
  readonly isLocalError = true;

  constructor(
    message: string,
    opts?: {
      code?: string;
      originalCode?: string;
      statusCode?: number;
      baseUrl?: string;
      modelId?: string;
      backend?: LocalBackend;
      hint?: string;
      cause?: unknown;
    },
  ) {
    super(opts?.hint ? `${message}\n  Tip: ${opts.hint}` : message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "LocalProviderError";
    this.rawMessage = message;
    this.code = opts?.code;
    this.originalCode = opts?.originalCode;
    this.statusCode = opts?.statusCode;
    this.baseUrl = opts?.baseUrl;
    this.modelId = opts?.modelId;
    this.backend = opts?.backend;
    this.hint = opts?.hint;
  }
}

/**
 * Unwrap nested AI SDK wrapper errors (`APICallError`, `RetryError`) to
 * recover the originating `LocalProviderError` when present.
 */
export function findLocalProviderError(err: unknown, depth = 0): LocalProviderError | undefined {
  if (!err || depth > 5) return undefined;
  if (err instanceof LocalProviderError) return err;
  if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (rec.isLocalError === true && typeof rec.message === "string") {
      return err as LocalProviderError;
    }
    if (rec.cause !== undefined) {
      const found = findLocalProviderError(rec.cause, depth + 1);
      if (found) return found;
    }
    if (rec.lastError !== undefined) {
      const found = findLocalProviderError(rec.lastError, depth + 1);
      if (found) return found;
    }
    if (Array.isArray(rec.errors)) {
      for (const item of rec.errors) {
        const found = findLocalProviderError(item, depth + 1);
        if (found) return found;
      }
    }
  }
  return undefined;
}

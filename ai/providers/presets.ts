import type { LocalBackend, ProviderType } from "../../config/index.ts";
import type { LocalPreset } from "./types.ts";

export const LOCAL_BACKENDS_SET: ReadonlySet<ProviderType> = new Set<LocalBackend>([
  "ollama",
  "unsloth",
  "llama-cpp",
  "lmstudio",
  "vllm",
  "openai-compatible",
]);

/**
 * Built-in local server presets (127.0.0.1 first to avoid Windows IPv6 ::1 stalls).
 */
export const LOCAL_PRESETS: readonly LocalPreset[] = [
  {
    backend: "ollama",
    label: "Ollama",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    probePorts: [11434],
    ollamaNativeFallback: true,
    startHint: "ollama serve",
    defaultModelPlaceholder: "qwen3.5:9b",
  },
  {
    backend: "unsloth",
    label: "Unsloth Studio / CLI",
    defaultBaseUrl: "http://127.0.0.1:8888/v1",
    probePorts: [8888, 8000],
    startHint: "unsloth studio",
    defaultModelPlaceholder: "qwen3.5-9b",
  },
  {
    backend: "llama-cpp",
    label: "llama.cpp (llama-server)",
    defaultBaseUrl: "http://127.0.0.1:9931/v1",
    probePorts: [9931, 8080],
    startHint: "llama-server -m <model.gguf> --jinja",
    defaultModelPlaceholder: "qwen3.5-9b",
  },
  {
    backend: "lmstudio",
    label: "LM Studio",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    probePorts: [1234],
    startHint: "Open LM Studio -> Local Server -> Start",
    defaultModelPlaceholder: "qwen3.5-9b",
  },
  {
    backend: "vllm",
    label: "vLLM",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    probePorts: [8000],
    startHint: "vllm serve <model>",
    defaultModelPlaceholder: "Qwen/Qwen3-8B",
  },
  {
    backend: "openai-compatible",
    label: "Custom OpenAI-Compatible URL",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    probePorts: [],
    startHint: "Start your OpenAI-compatible server",
    defaultModelPlaceholder: "local-model",
  },
];

export function isLocalProvider(provider: ProviderType): provider is LocalBackend {
  return LOCAL_BACKENDS_SET.has(provider);
}

export function getLocalPreset(backend: LocalBackend): LocalPreset {
  return LOCAL_PRESETS.find((p) => p.backend === backend) ?? LOCAL_PRESETS[LOCAL_PRESETS.length - 1]!;
}

/**
 * Normalize an OpenAI-compatible endpoint URL:
 * - ensures `http://` when no scheme is supplied
 * - trims trailing slashes
 * - appends `/v1` cleanly when missing (never producing `/v1/v1`)
 */
export function normalizeOpenAIBaseUrl(input: string): string {
  let cleaned = input.trim();
  if (!cleaned) {
    throw new Error("Local server URL cannot be empty.");
  }
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = `http://${cleaned}`;
  }
  cleaned = cleaned.replace(/\/+$/, "");
  if (!/\/v1$/i.test(cleaned)) {
    cleaned = `${cleaned}/v1`;
  }
  return cleaned;
}

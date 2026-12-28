/**
 * Astra configuration schema types.
 *
 * Mirrors the OpenCode-style config surface, scoped to what Astra
 * implements (or plans to implement in the phases of PLAN.md). The
 * loader merges multiple JSON/JSONC sources into a single `AstraConfig`
 * before anything in the app reads it.
 *
 * Unknown keys are preserved for forward-compatibility with later
 * phases (e.g. agent-specific provider options passed straight through
 * to the LLM provider).
 */

// ── Permission system (Phase 3) ────────────────────────────────────────────

export type PermissionAction = "allow" | "ask" | "deny";

/**
 * A permission rule is either a shorthand action ("allow" | "ask" | "deny")
 * or a pattern → action map. Pattern keys are simple globs (`*`, `?`) that
 * match tool names, bash command strings, file paths, URLs, subagent types,
 * or skill names depending on which permission key the rule belongs to.
 */
export type PermissionRule = PermissionAction | Record<string, PermissionAction>;

/** Top-level permission config, keyed by permission/tool name. */
export type PermissionConfig =
  | PermissionAction
  | Record<string, PermissionRule>;

// ── Providers (Phase 2 & Local LLM Support) ────────────────────────────────

export type ProviderType =
  | "openrouter"
  | "sandbox"
  | "ollama"
  | "unsloth"
  | "llama-cpp"
  | "lmstudio"
  | "vllm"
  | "openai-compatible";

export type LocalBackend =
  | "ollama"
  | "unsloth"
  | "llama-cpp"
  | "lmstudio"
  | "vllm"
  | "openai-compatible";

export type ToolProfile = "auto" | "full" | "core";

export type ThinkingMode = "auto" | "on" | "off";

export type ShellPolicyMode = "ask" | "allow-readonly" | "allow-all";

export type RagDevice = "cpu" | "auto";
export type RagEmbeddingProvider = "none" | "ollama" | "openai-compatible";

export type UiMode = "legacy" | "enhanced";
export type UiDensity = "comfortable" | "compact";
export type UiBannerAlign = "left" | "center";
export type UiSidebarPosition = "right" | "left";
export type UiThinkingMode = "collapsed" | "expanded" | "hidden";
export type UiToolOutputMode = "summary" | "full" | "minimal";

export interface UiBannerConfig {
  show?: boolean;
  align?: UiBannerAlign;
  glitter?: boolean;
  collapseOnFirstPrompt?: boolean;
}

export interface UiSidebarConfig {
  enabled?: boolean;
  position?: UiSidebarPosition;
  widthPercent?: number;
  minTerminalCols?: number;
}

export interface UiWidgetsConfig {
  goals?: boolean;
  context?: boolean;
  activity?: boolean;
  metrics?: boolean;
  sessionMeta?: boolean;
  shortcuts?: boolean;
}

export interface UiStreamConfig {
  showThinking?: UiThinkingMode;
  showToolOutput?: UiToolOutputMode;
  timestamps?: boolean;
}

export interface UiConfig {
  mode?: UiMode;
  density?: UiDensity;
  banner?: UiBannerConfig;
  sidebar?: UiSidebarConfig;
  widgets?: UiWidgetsConfig;
  stream?: UiStreamConfig;
}

export interface ResolvedUiConfig {
  mode: UiMode;
  density: UiDensity;
  banner: Required<UiBannerConfig>;
  sidebar: Required<UiSidebarConfig>;
  widgets: Required<UiWidgetsConfig>;
  stream: Required<UiStreamConfig>;
}

export const DEFAULT_UI_CONFIG: ResolvedUiConfig = {
  mode: "legacy",
  density: "comfortable",
  banner: {
    show: true,
    align: "center",
    glitter: true,
    collapseOnFirstPrompt: true,
  },
  sidebar: {
    enabled: true,
    position: "right",
    widthPercent: 28,
    minTerminalCols: 100,
  },
  widgets: {
    goals: true,
    context: true,
    activity: true,
    metrics: false,
    sessionMeta: false,
    shortcuts: false,
  },
  stream: {
    showThinking: "collapsed",
    showToolOutput: "summary",
    timestamps: false,
  },
};

export interface SafetyConfig {
  /** Shell execution policy for run_command / run_background_command. */
  shellPolicy?: ShellPolicyMode;
}

export interface MemoryConfig {
  /** Enable durable structured user memory & pinned recall. Default: true. */
  enabled?: boolean;
  /** Token budget cap for pinned user memories injected into system prompts. Default: 350. */
  maxPromptTokens?: number;
  /** Include global user memories alongside workspace-scoped memories. Default: true. */
  includeGlobal?: boolean;
}

export interface RagEmbeddingConfig {
  provider: RagEmbeddingProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  /** Default "cpu" runs Ollama embeddings on RAM (`num_gpu: 0`) so GPU VRAM stays free for LLM inference. */
  device?: RagDevice;
  timeoutMs?: number;
}

export interface RagConfig {
  /** Enable local hybrid workspace indexing & `search_workspace`. Default: true. */
  enabled?: boolean;
  /** Automatically index workspace on first `search_workspace` call when empty. Default: true. */
  autoIndex?: boolean;
  /** Maximum text file size indexed (bytes). Default: 524288 (512 KB). */
  maxFileSizeBytes?: number;
  /** Additional local directory paths to include in workspace search index. */
  extraPaths?: string[];
  /** Additional glob/basename exclude patterns. */
  exclude?: string[];
  /** Optional local/compatible embedding model configuration (defaults to FTS5 BM25 only). */
  embedding?: RagEmbeddingConfig;
}

export interface LocalProviderConfig {
  backend?: LocalBackend;
  baseUrl?: string;
  model?: string;
  /** Supports "{env:ASTRA_LOCAL_API_KEY}" or literal value in memory. */
  apiKey?: string;
  timeoutMs?: number;
  contextWindow?: number;
  thinking?: ThinkingMode;
  structuredOutputs?: boolean;
  toolProfile?: ToolProfile;
  extraBody?: Record<string, unknown>;
}

export interface ProviderProfileConfig {
  provider: ProviderType;
  backend?: LocalBackend;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  contextWindow?: number;
  thinking?: ThinkingMode;
  structuredOutputs?: boolean;
  toolProfile?: ToolProfile;
  extraBody?: Record<string, unknown>;
}

export interface ProviderOptions {
  /** API key. May be a `{env:VAR}` or `{file:path}` reference. */
  apiKey?: string;
  /** Custom base URL for the provider API. */
  baseURL?: string;
  /** Request timeout in ms, or `false` to disable. */
  timeout?: number | false;
  /** Timeout between streamed chunks in ms. */
  chunkTimeout?: number;
  [key: string]: unknown;
}

export interface ProviderConfig {
  /** Model IDs offered by this provider (default: fetched from catalog). */
  models?: string[];
  options?: ProviderOptions;
  /** Set true to skip loading this provider even if credentials exist. */
  disabled?: boolean;
}

// ── Agents (Phase 4) ───────────────────────────────────────────────────────

export interface AgentConfig {
  mode?: "primary" | "subagent" | "all";
  description?: string;
  /** Provider/model override for this agent. */
  model?: string;
  /** System prompt (inline text or `{file:path}` reference). */
  prompt?: string;
  temperature?: number;
  top_p?: number;
  /** Max agentic iterations. */
  steps?: number;
  permission?: PermissionConfig;
  /** UI color: hex or theme token. */
  color?: string;
  /** Hide from the `@` autocomplete menu (subagents only). */
  hidden?: boolean;
  disable?: boolean;
  /** Provider-specific passthrough options. */
  [key: string]: unknown;
}

// ── Slash commands (Phase 5) ───────────────────────────────────────────────

export interface CommandConfig {
  /** Prompt template; `$ARGUMENTS` is replaced with the user's args. */
  template: string;
  description?: string;
  /** Agent to run the command with. */
  agent?: string;
  /** Model override for the command. */
  model?: string;
}

// ── MCP (Phase 5) ──────────────────────────────────────────────────────────

export interface McpServerConfig {
  type?: "stdio" | "remote";
  /** Executable for stdio servers. */
  command?: string;
  args?: string[];
  /** URL for remote servers. */
  url?: string;
  env?: Record<string, string>;
  enabled?: boolean;
}

// ── Server / web (Phase 8) ─────────────────────────────────────────────────

export interface ServerConfig {
  port?: number;
  hostname?: string;
  mdns?: boolean;
  mdnsDomain?: string;
  cors?: string[];
}

// ── Formatters & LSP (Phase 6) ─────────────────────────────────────────────

export type FormatterConfig =
  | boolean
  | {
      [name: string]: {
        disabled?: boolean;
        command?: string[];
        environment?: Record<string, string>;
        extensions?: string[];
      };
    };

export type LspConfig =
  | boolean
  | {
      [server: string]: {
        disabled?: boolean;
        command?: string[];
      };
    };

// ── Compaction (Phase 7) ───────────────────────────────────────────────────

export interface CompactionConfig {
  auto?: boolean;
  prune?: boolean;
  /** Token buffer left after compaction. */
  reserved?: number;
}

// ── Retry (legacy env migration) ───────────────────────────────────────────

export interface RetryConfig {
  enabled?: boolean;
  maxRetries?: number;
  showProgress?: boolean;
  backoffMultiplier?: number;
}

// ── Root config ────────────────────────────────────────────────────────────

export interface AstraConfig {
  /** URL of the config JSON schema for editor autocomplete. */
  $schema?: string;
  /** Name of the active named profile under `profiles`. */
  activeProfile?: string;
  /** Default model (in `provider/model` form for cloud, or bare name for local). */
  model?: string;
  /** Cheap model for titles/summaries; falls back to `model`. */
  small_model?: string;
  /** Local OpenAI-compatible provider settings. */
  local?: LocalProviderConfig;
  /** Named provider/model presets switchable via `astra profile use <name>`. */
  profiles?: Record<string, ProviderProfileConfig>;
  /** Active provider route ("openrouter", "sandbox", "ollama", etc.) or provider map. */
  provider?: ProviderType | Record<string, ProviderConfig>;
  permission?: PermissionConfig;
  agent?: Record<string, AgentConfig>;
  command?: Record<string, CommandConfig>;
  /** Glob patterns for instruction/rules files (AGENTS.md etc.). */
  instructions?: string[];
  mcp?: Record<string, McpServerConfig>;
  server?: ServerConfig;
  formatter?: FormatterConfig;
  lsp?: LspConfig;
  compaction?: CompactionConfig;
  share?: "manual" | "auto" | "disabled";
  shell?: string;
  theme?: string;
  keybinds?: Record<string, string>;
  autoupdate?: boolean | "notify";
  /** Retry behaviour (migrated from ASTRA_* env vars). */
  retry?: {
    agent?: RetryConfig;
    multi?: RetryConfig;
  };
  /** Custom skill directories (migrated from SKILLS_DIRS). */
  skillsDirs?: string[];
  /** Runtime safety guardrails (shell execution policy). */
  safety?: SafetyConfig;
  /** Durable SQLite user memory settings. */
  memory?: MemoryConfig;
  /** On-device Hybrid RAG workspace indexing settings. */
  rag?: RagConfig;
  /** Dual TUI configuration (`legacy` | `enhanced`). */
  ui?: UiConfig;
  experimental?: Record<string, unknown>;
}

/** Built-in defaults applied as the lowest-precedence config source. */
export const DEFAULT_CONFIG: AstraConfig = {
  share: "manual",
  autoupdate: true,
  compaction: { auto: true, prune: false, reserved: 10000 },
  retry: {
    agent: { enabled: true, maxRetries: 3, showProgress: true },
    multi: { enabled: true, maxRetries: 2, backoffMultiplier: 2 },
  },
  safety: {
    shellPolicy: "ask",
  },
  memory: {
    enabled: true,
    maxPromptTokens: 350,
    includeGlobal: true,
  },
  rag: {
    enabled: true,
    autoIndex: true,
    maxFileSizeBytes: 512 * 1024,
    extraPaths: [],
    exclude: [],
    embedding: {
      provider: "none",
      device: "cpu",
      timeoutMs: 8000,
    },
  },
  ui: DEFAULT_UI_CONFIG,
};

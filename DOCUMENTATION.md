# Astra CLI — Complete Technical Documentation

> **Version:** 0.2.2
> **Runtime:** Bun (>=1.0.0)
> **License:** MIT
> **Package name:** `astrabot`
> **Bin name:** `astra`

---

## Table of Contents

1. [What Is Astra CLI?](#1-what-is-astra-cli)
2. [Feature Overview](#2-feature-overview)
3. [Prerequisites & Installation](#3-prerequisites--installation)
4. [Environment Variables & Configuration](#4-environment-variables--configuration)
5. [Commands](#5-commands)
6. [Interaction Modes — Deep Dive](#6-interaction-modes--deep-dive)
   - 6.1 [Wakeup, Dual UI & Antigravity-Style Autonomous Goals](#61-wakeup-dual-ui--antigravity-style-autonomous-goals)
   - 6.2 [CLI Mode Loop](#62-cli-mode-loop)
   - 6.3 [Agent Mode](#63-agent-mode)
   - 6.4 [Ask Mode](#64-ask-mode)
   - 6.5 [Plan Mode](#65-plan-mode)
   - 6.6 [Multi-Agent Mode](#66-multi-agent-mode)
7. [Tool System — Complete Reference](#7-tool-system--complete-reference)
8. [Staging & Approval Pipeline](#8-staging--approval-pipeline)
9. [Action Tracking System](#9-action-tracking-system)
10. [Session Management, Memory & Hybrid RAG](#10-session-management-memory--hybrid-rag)
11. [Multi-Agent Orchestration](#11-multi-agent-orchestration)
12. [Sandbox Mode & Secure Storage](#12-sandbox-mode--secure-storage)
13. [Skills System](#13-skills-system)
14. [Error Logging](#14-error-logging)
15. [Project Structure — Every File](#15-project-structure--every-file)
16. [Dependencies](#16-dependencies)
17. [Roadmap](#17-roadmap)

---

## 1. What Is Astra CLI?

Astra CLI (package name: `astrabot`) is an **AI-native development companion** that brings **agentic coding capabilities** to your terminal. It gives a Large Language Model (LLM) **full programmatic access** to your filesystem, shell, and the web — all gated behind a **carefully designed approval system** that keeps the human developer in control at all times.

Built on [Bun](https://bun.sh), supporting **Local OpenAI-compatible runtimes** (Ollama, Unsloth Studio/CLI, llama.cpp, LM Studio, vLLM), **[OpenRouter](https://openrouter.ai)**, and **Sandbox Mode**, and leveraging the [Vercel AI SDK](https://sdk.vercel.ai)'s `ToolLoopAgent` for autonomous, multi-step tool-driven workflows.

| Mode | Purpose | Mutations? |
|------|---------|------------|
| **Auto** | LLM-powered intent router — automatically picks the best mode | Depends on route |
| **Agent** | Autonomous multi-step code modifications | Yes (staged) |
| **Ask** | Read-only Q&A about your codebase | No (except optional save) |
| **Plan** | Structured multi-step planning with selective execution | Yes (staged) |
| **Multi-Agent** | Multiple agents working together in configurable topologies | Yes (staged) |

A standalone **arcade** with 6 mini-games (HTML canvas) is also included.

---

## 2. Feature Overview

- **Five interaction modes** — Auto, Agent, Ask, Plan, and Multi-Agent
- **80+ built-in tools** — 39 core/dev/UI/web/MCP tools, 10 native document tools (`.docx`/`.xlsx`/`.pptx`/`.pdf`), 3 Hybrid RAG & user memory tools (`search_workspace`, `recall_memory`, `save_memory`), declarative `manage_goals` (`action="sync"`), 26 Bun-native CDP browser automation tools, 3 session tools, `web_crawl`, plus dynamically registered MCP server tools
- **Dual Terminal UI (`legacy` & `enhanced`) & Antigravity-Style Autonomous Goals (`tui/`, `session/goals.ts`, `session/goal-coordinator.ts`)** — Switch seamlessly (`Tab` / `F2` / `/ui legacy|enhanced`) between classic `legacy` prompts and a pure-TS differential `enhanced` shell featuring a progress-bar-free `GOALS` checklist (auto-populated by scope, updated via live tool hooks & declarative sync, `[||]` paused during modals, auto-archived on completion), scrollable `/` command palette (`command-palette.ts`), dual-channel `<think>` splitter with monotonic elapsed timers (`reasoning-parser.ts`, `stream-state.ts`), and continuous multi-turn memory (`conversation-memory.ts`).
- **Unified SQLite WAL Memory & On-Device Hybrid RAG (`session/db.ts`, `core/rag/`, `core/memory/`)** — Single `bun:sqlite` WAL database (`<configDir>/memory.db`) with `porter unicode61` FTS5 tables (`sessions_fts`, `file_chunks_fts`, `user_memories_fts`), automatic one-time migration from legacy JSON stores, fail-closed secret scanning and secret filtering, optional CPU-only Ollama embeddings (`num_gpu: 0`) via RRF fusion, and a 3-tier token-budget context pipeline (`context-builder.ts`)
- **Native Office & PDF Engines (`core/documents/`)** — Pure-JS/TS in-memory creation, inspection, paginated reading, and lossless surgical editing for Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), and PDF (`.pdf`) via lazy `await import(...)` loaders (zero cold-start tax)
- **Browser Automation via Bun-Native CDP (`cdp-browser.ts`)** — Singleton Chromium/Chrome/Edge controller (`browser-service.ts`) with 26 tools (navigation, history, clicking, typing, form filling, key presses, waiting, scrolling, viewport sizing, page snapshots, HTML extraction, workspace-confined screenshots, tab lifecycle, and JS evaluation)
- **Model Context Protocol (MCP) Support** — Async `@ai-sdk/mcp` v2 client connecting stdio MCP servers merged from `~/.astra/mcp.json` and `.astra/mcp-config.json`, with 60s tool timeout protection and fast-fail on missing binaries
- **Layered JSON/JSONC Config (`config/`)** — Five-tier merged configuration (`astra.json` / `astra.jsonc`) with `{env:VAR}` and `{file:path}` substitution, schema validation, and one-time legacy `.env` migration
- **Workspace-level Context (`ASTRA.md`)** — Automatic parsing and injection of `ASTRA.md` workspace guidelines into agent system prompts
- **Streaming output** — Agent, Ask, and Plan modes stream via `agent.stream()` with ANSI-safe terminal updates, nested spinner pausing, and live token telemetry (↑input / ↓output counters, tok/s velocity)
- **Full filesystem access** — read, create, modify, and delete files and directories through an AI agent, all via an in-memory staging overlay
- **Shell execution & policy guard** — sync (`run_command`), detached background (`run_background_command`), and queued post-approval execution (`execute_shell`), gated by `allowShellExecution` and fail-closed `shell-policy.ts` confirmation (`safety.shellPolicy`: `"ask" | "allow-readonly" | "allow-all"`)
- **Git integration** — `git status`, `git diff`, and `git log` tools for repository awareness
- **Project-aware tooling & UI** — run tests, linting, formatting, framework detection (`package.json`), design system queries (`query_global_design_system`), and shadcn component installs (`fetch_premium_ui_component`)
- **Web research** — built-in web search (Firecrawl or DuckDuckGo fallback), URL crawling (Firecrawl or `fetch` fallback), and HTTP fetching
- **Staging-first mutations** — no text or binary Office/PDF file is ever written or deleted without explicit user approval
- **Per-file diff & binary summary review** — granular approval flow with unified text diffs and readable binary structural summary cards (`formatBinarySummaryCard`)
- **Skill system** — discover and load `SKILL.md` files from workspace `.skills/`, built-in `.skills/`, `SKILLS_DIRS`, Cursor, and Claude directories
- **Configurable safety** — exclude patterns (`node_modules`, `.git`, `dist`, `build`, `.next`, `*.log`, `.env*` while allowing `.env.example`), file size limits (default 1 MB), per-tool permission toggles per agent role
- **Session management** — persisted to disk with fast local summaries, synchronous exit flush, auto-resume on interruption, and debounced cache layer
- **Session tools** — `session_status`, `session_search`, and `session_resume_context` built-in tools
- **Rich terminal UI** — interactive prompts via `@clack/prompts`, markdown rendering via `marked` + `marked-terminal`, figlet ASCII banner, animated spinners, colored logging
- **Multi-model support** — per-agent model override in Multi-Agent mode
- **Retry on failure** — configurable retry logic for AI provider calls and multi-agent step failures
- **Sandbox mode** — optional secure execution environment (`openrouter/free`) with OS keychain credential storage, HMAC-signed communication, and graceful fallback to `OPENROUTER_API_KEY`
- **Cross-platform installers** — automated setup scripts for Linux/macOS and Windows
- **Centralised error logging** — rotating log file at `<configDir>/logs/astra.log` with ring buffer for post-mortem debugging
- **Persistent action history** — all approved actions logged to `<configDir>/history/actions.jsonl` with session ID, workspace path, and timestamps; queryable across sessions via `ActionHistoryManager`

---

## 3. Prerequisites & Installation

### Prerequisites

| Requirement | Version | Purpose |
|-------------|---------|---------|
| [Bun](https://bun.sh) | >= 1.0.0 | Runtime and package manager |
| LLM Provider | — | Local LLM (`astra local`), [OpenRouter](https://openrouter.ai) API key, or `astra sandbox` |
| [Firecrawl](https://www.firecrawl.dev/) API key | — | Web search and crawling (optional) |

### Installation Options

#### Option 1: Cross-Platform Installer (Recommended)

- **Linux/macOS:** `bash install/install.sh`
- **Windows:** Run `install/install.bat`

The installers automatically detect and install Node.js, Bun, and the `astrabot` npm package, then configure your PATH.

#### Option 2: npm (Global)

```bash
npm install -g astrabot
```

#### Option 3: npx (No Installation)

```bash
npx astrabot setup
npx astrabot wakeup
```

#### Option 4: From Source

```bash
git clone <repository-url>
cd Astra
bun install
bun run index.ts setup
```

---

## 4. Environment Variables & Configuration

Astra uses **two complementary configuration mechanisms**:
1. **Environment variables** loaded from `~/.astra/.env` (`ai/config-loader.ts`) for secrets (API keys) and legacy settings.
2. **Layered JSON/JSONC config** (`config/`) validated against `config/astra.schema.json`.

### Layered JSON/JSONC Configuration (`astra.json` / `astra.jsonc`)

`config/loader.ts` deep-merges sources in ascending order of precedence (later wins per scalar key; arrays replace earlier values):

1. Built-in defaults (`DEFAULT_CONFIG`)
2. Global config (`<configDir>/astra.json`, where `<configDir>` defaults to `~/.astra`)
3. Custom file (`$ASTRA_CONFIG`)
4. Project config (`astra.json` or `astra.jsonc`, searched upward to the nearest `.git` directory)
5. Inline config (`$ASTRA_CONFIG_CONTENT` JSON/JSONC text)

`config/variables.ts` resolves `{env:VAR}` and `{file:path}` (relative to the declaring config file, with `~` expansion). `updateGlobalConfig(mutator)` performs atomic write-temp + rename updates on `<configDir>/astra.json` while preserving unexpanded `{env:...}` placeholders and existing settings (`skillsDirs`, `retry`, `profiles`). `migrateLegacyEnv()` imports non-secret settings into global `astra.json` while keeping API keys in `.env`.

### Provider Registry & Strict 5-Tier Precedence (`ai/providers/`)

All model instantiation routes through `ai/providers/registry.ts` (`getModelFromRegistry` / `getAgentModel`), supporting OpenRouter, Sandbox, Ollama, Unsloth Studio/CLI, llama.cpp (`llama-server`), LM Studio, vLLM, and any OpenAI-compatible endpoint:

1. Per-run CLI flags (`--profile`, `--provider`, `--model`, `--base-url`, `--no-think`, `--tool-profile`)
2. External environment variables (`ASTRA_PROFILE`, `ASTRA_PROVIDER`, `ASTRA_MODEL`, `ASTRA_LOCAL_BASE_URL`, `ASTRA_LOCAL_MODEL`, `ASTRA_LOCAL_API_KEY`, `ASTRA_TOOL_PROFILE`, `OPENROUTER_DEFAULT_MODEL`, `ASTRA_SANDBOX_ENABLED`)
3. Merged layered `astra.json` / `astra.jsonc` (`activeProfile`, `provider`, `local`, `profiles`)
4. Legacy `<configDir>/.env`
5. Built-in `DEFAULT_CONFIG`

`astra.json` `local` & `profiles.<name>` options include: `backend`, `baseUrl` (auto-normalized via `normalizeOpenAIBaseUrl()` to a single `/v1`), `model`, `apiKey` (`"{env:ASTRA_LOCAL_API_KEY}"`), `timeoutMs` (default `120000`), `contextWindow`, `thinking` (`"auto" | "on" | "off"`), `structuredOutputs` (default `false`), `toolProfile` (`"auto" | "full" | "core"`, resolving to `"core"` for local models unless `contextWindow >= 32768` or `"full"` is chosen), and `extraBody`.

### Required Variables (Standard Mode)

| Variable | Description |
|----------|-------------|
| `OPENROUTER_API_KEY` | OpenRouter API key for LLM access |
| `OPENROUTER_DEFAULT_MODEL` | Model identifier (falls back to `config.model`, then `SANDBOX_MODEL`) |

### Optional Variables

| Variable | Description |
|----------|-------------|
| `ASTRA_PROFILE` | Activate a named profile from `astra.json` |
| `ASTRA_PROVIDER` | Override provider (`openrouter`, `sandbox`, `ollama`, `unsloth`, `llama-cpp`, `lmstudio`, `vllm`, `openai-compatible`) |
| `ASTRA_MODEL` | Override model ID for the active provider |
| `ASTRA_LOCAL_BASE_URL` | Override local OpenAI-compatible endpoint URL |
| `ASTRA_LOCAL_MODEL` | Override local model identifier |
| `ASTRA_LOCAL_API_KEY` | Optional Bearer token referenced via `"{env:ASTRA_LOCAL_API_KEY}"` in `astra.json` |
| `ASTRA_TOOL_PROFILE` | Override tool profile (`auto`, `full`, or `core`) |
| `ASTRA_SHELL_POLICY` | Override shell command confirmation policy (`ask`, `allow-readonly`, or `allow-all`) |
| `FIRECRAWL_API_KEY` | Enables `web_search` and `web_crawl` via Firecrawl SDK (otherwise falls back to DuckDuckGo search and direct `fetch()`) |
| `SKILLS_DIRS` | Semicolon-separated paths to additional custom skill directories |
| `ASTRA_CONFIG_DIR` | Overrides the global config root directory (`~/.astra`) for config, logs, history, and MCP config |
| `ASTRA_CONFIG` | Path to a custom `astra.json` / `astra.jsonc` overlay |
| `ASTRA_CONFIG_CONTENT` | Inline JSON/JSONC configuration payload |

### Sandbox Variables

| Variable | Description |
|----------|-------------|
| `ASTRA_SANDBOX_ENABLED` | Set to `true` when sandbox mode is active (managed by `astra sandbox` / `astra setup`) |

> **Note:** In sandbox mode, the API key is stored in the OS keychain (or encrypted file), **not** in `~/.astra/.env`. Only the boolean flag `ASTRA_SANDBOX_ENABLED=true` is stored in the config file. If sandbox tokens are missing but `OPENROUTER_API_KEY` is present, `getAgentModel()` logs a warning once and falls back to the standard OpenRouter configuration.

### Retry Configuration Variables

`getRetryConfig()` and `getMultiRetryConfig()` apply explicit `astra.json` `retry` overrides first, then `ASTRA_*` env vars, then `DEFAULT_CONFIG`:

| Variable | Default | Description |
|----------|---------|-------------|
| `ASTRA_AGENT_RETRY_ENABLED` | `true` | Enable automatic retry for agent AI calls |
| `ASTRA_AGENT_RETRY_MAX` | `3` | Maximum retry attempts for agent calls |
| `ASTRA_AGENT_RETRY_PROGRESS` | `true` | Show retry progress in the terminal |
| `ASTRA_MULTI_RETRY_ENABLED` | `true` | Enable retry for multi-agent steps |
| `ASTRA_MULTI_RETRY_MAX` | `2` | Maximum retry attempts for multi-agent steps |
| `ASTRA_MULTI_RETRY_BACKOFF` | `2` | Backoff multiplier for multi-agent retries |

### Config File Locations

| Path | Purpose |
|------|---------|
| `~/.astra/.env` | Environment variables (API keys, model, sandbox flag, legacy settings) |
| `<configDir>/astra.json` | Global JSON/JSONC configuration |
| `./astra.json` / `./astra.jsonc` | Project-level JSON/JSONC configuration |
| `<configDir>/mcp.json` | Global stdio MCP server config |
| `.astra/mcp-config.json` | Project-level stdio MCP server overrides |
| `~/.astra/sessions/index.json` | Session store (persisted conversation history) |
| `~/.astra/sessions/<session-id>.json` | Individual session action logs |
| `~/.astra/.secure/sandbox.enc` | Encrypted sandbox credentials (if OS keychain unavailable) |
| `<configDir>/logs/astra.log` | Rotating error log file (5 MiB max, 3 backups) |
| `<configDir>/history/actions.jsonl` | Persistent action history log (JSONL, all approved actions across sessions) |

### Setup Wizard (`astra setup`)

1. Displays currently active provider/model/profile at startup
2. Presents four provider options: **Local LLM**, **Standard Mode (OpenRouter)**, **Sandbox Mode**, or **Keep Current Provider**
3. **Local LLM** (`modes/local-setup.ts`): scans localhost ports (`11434`, `8888`, `8000`, `9931`, `8080`, `1234`) in parallel (`discoverLocalServers(800)`), prompts for Bearer token only on `401` / custom auth (`ASTRA_LOCAL_API_KEY` in `~/.astra/.env`), lists discovered models (plus manual fallback), offers smart defaults (`thinking: "auto"`, `120s` timeout, smart `toolProfile`) or custom options, tests live TTFT (`testLocalConnection()`), and writes `<configDir>/astra.json` non-destructively via `applyLocalSetupState()`
4. **Standard Mode (OpenRouter)**: prompts for key + model via OpenRouter API, disables sandbox cleanly, updates `<configDir>/.env` and `astra.json` via `applyStandardSetupState()` without deleting saved local profiles
5. **Sandbox Mode**: connects to remote sandbox server and updates `<configDir>/astra.json` via `applySandboxSetupState()` without deleting saved local profiles
6. All paths finish cleanly with shared optional Firecrawl & Skills directory prompts

### TypeScript Configuration (`tsconfig.json`)

- Target: `ESNext`
- Module: `Preserve` (Bun-native resolution)
- Module resolution: `bundler`
- Strict mode enabled
- Types: `bun`
- Key strict flags: `noFallthroughCasesInSwitch`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`
- Dead-code checks (`noUnusedLocals: true`, `noUnusedParameters: true`) are enforced cleanly across the codebase

---

## 5. Commands

Astra uses **Commander** (`commander@^15.0.0`) for CLI argument parsing.

### `astra` (Default Action & Options)

```
astra [-a | --auto] [-m <mode> | --mode <mode>] [--ui <legacy|enhanced>] [--profile <name>] [--provider <provider>] [--model <model>] [--base-url <url>] [--no-think] [--tool-profile <profile>] [--shell-policy <policy>] [prompt...]
```

- **With prompt:** `astra "fix the bug"` → joins words and invokes **`runAgentMode()`** directly.
- **`-a, --auto`:** routes the prompt via `runAutoMode()` intent detection (`astra --auto "explain how this works"`).
- **`-m, --mode <mode>`:** explicitly invokes `agent`, `ask`, `plan`, `multi`, or `auto`.
- **`--ui <legacy|enhanced>`:** selects the interactive terminal UI (`legacy` default, or `enhanced` anchored pure-TS TUI when running in a TTY; non-TTY / piped invocations safely stay on `legacy`). Also configurable via `ASTRA_UI_MODE` and `astra.json`'s `ui` section (`mode`, `density`, `banner`, `sidebar`, `widgets`, `stream`).
- **Provider override flags (`--profile`, `--provider`, `--model`, `--base-url`, `--no-think`, `--tool-profile`):** applied via `program.hook("preAction")` through `setRuntimeModelOverrides()`.
- **Without prompt or flags:** `astra` → launches **`runInteractiveSession({ initialUiMode: "enhanced" })`** when effective UI mode is `"enhanced"`, or **`runWakeup()`** otherwise.

### Direct Mode Subcommands

- `astra auto [prompt...]` — Auto Mode intent router (`modes/auto.ts` fast-path regex + LLM classifier)
- `astra agent [prompt...]` — Agent Mode
- `astra ask [prompt...]` — Ask Mode (read-only Q&A)
- `astra plan [prompt...]` — Plan Mode (plan & selective execution)
- `astra multi [prompt...]` — Multi-Agent Mode

### Local LLM & Profile Subcommands

- `astra local` / `astra local setup` — Standalone streamlined local LLM setup wizard (`modes/local-setup.ts`)
- `astra local status` (alias: `astra doctor`) — Inspects active provider config, scans local runtimes, and runs live connection/TTFT checks
- `astra local models` — Lists models reported by active or discovered local server(s)
- `astra profile list` — Displays active provider/profile and all saved entries in `<configDir>/astra.json`
- `astra profile use <name>` — Switches active profile (also supports `"openrouter"` and `"sandbox"`)
- `astra profile remove <name>` — Removes a saved profile cleanly

### `astra memory` & `astra index`

- `astra memory [list]` (`--scope <global|workspace>`, `--category <cat>`) — Lists durable memories for the active workspace and global scope.
- `astra memory add <key> <content>` (`--category <cat>`, `--scope <scope>`) — Persists a durable fact/preference cleanly after running deterministic secret detection.
- `astra memory search <query>` — Searches saved memories and related historical sessions.
- `astra memory forget <idOrKey>` — Marks matching active memories deleted and removes them from FTS5.
- `astra memory clear` (`--scope <scope>`, `-y, --yes`) — Clears saved memories (requires `--yes` in non-interactive shells).
- `astra index [targetPath]` (`--rebuild`) — Incrementally indexes workspace files and supported documents into `memory.db` (FTS5 + optional CPU embeddings).
- `astra index status|rebuild|clear [targetPath]` — Inspects chunk/vector counts, rebuilds from scratch, or clears a workspace index.

### `astra wakeup`

Displays the animated ASCII banner (including active provider + model summary) and presents a top-level mode selection:
- **CLI** → enters the CLI mode loop (Auto / Agent / Plan / Ask / Multi-Agent)
- **Exit** → quits

Checks for resumable (interrupted) sessions before the mode menu.

### `astra setup`

Interactive configuration wizard for Local LLM, Standard OpenRouter, or Sandbox mode, API keys, and settings.

### `astra sandbox`

Activates sandbox mode (`openrouter/free`). Connects to the sandbox server (`https://astra-server-oh6s.onrender.com`), performs health check, bootstraps with the server, and stores credentials in OS keychain or AES-256-GCM encrypted file.

### `astra play`

Launches the arcade — 6 mini-games (Retro Snake Classic, Neon Brick Breaker, Neon Pong, Neon Memory, Neon Tetris, and Neon Rush). Spawns a local Bun HTTP server on port `4321` and opens the default browser.

### `astra reset`

Interactive danger-zone command that completely purges all stored configurations, sessions, and credentials from `~/.astra/`. Requires explicit confirmation.

---

## 6. Interaction Modes — Deep Dive

### 6.1 Wakeup, Dual UI & Antigravity-Style Autonomous Goals

**Files:** `tui/wakeup.ts`, `tui/ui-adapter.ts`, `tui/legacy-adapter.ts`, `tui/ui-manager.ts`, `tui/interactive-session.ts`, `tui/enhanced/*`, `tui/commands/registry.ts`, `session/goals.ts`, `session/goal-coordinator.ts`, `session/conversation-memory.ts`

1. Animated breathing banner renders ASCII art using `figlet` (`ANSI Shadow`, fallback `Standard`) alongside a twinkling star field, version (`package.json`), working directory, and active environment details. In **`enhanced`** mode, `BannerBridge` (`tui/enhanced/banner-bridge.ts`) reuses the exact glittering-stars generator inside the alternate-screen frame and collapses cleanly upon the user's first prompt.
2. **Autonomous Goals Checklist, Auto-Clear & Multi-Turn Continuity:** `GoalLifecycleCoordinator` (`session/goal-coordinator.ts`) and `GoalManager` (`session/goals.ts`, migration `v4`) auto-populate scope-aware checklists on task start, advance steps via `manage_goals(action='sync')` or live tool execution hooks, show `[||]` while approval modals are open, hold briefly on completion, and auto-archive completed batches in `memory.db` (resetting the `GOALS` card to a calm idle state with zero progress bars or percentages). `InteractiveSessionMemory` (`session/conversation-memory.ts`) keeps one continuous session ID and an Active Session Working Set across multi-turn prompts, while Ask Mode remains strictly read-only.
3. **Interactive Dual UI, Virtualized Slash Palette & Reasoning Recovery:** `runInteractiveSession()` supports live hot-switching between **`legacy`** and **`enhanced`** via **`Tab`**, **`F2`**, or **`/ui legacy|enhanced`** while preserving mode, session ID, model info, usage counters, transcript carryover, and goals. `tui/commands/registry.ts` exposes `/ui`, `/goal` (`/goals`, `/goals history`), `/mode`, `/profile`, `/model`, `/think`, `/status`, `/memory`, `/index`, `/session` (`/session new`, `/session resume`), `/diff`, `/config`, `/local`, `/sandbox`, `/setup`, `/clear`, `/help`, and `/exit` inside a scrollable virtualized `/` command palette (`command-palette.ts`), paired with dual-channel reasoning isolation & monotonic `[thinking]` timers (`ai/providers/reasoning-parser.ts`, `tui/enhanced/stream-state.ts`).
3. Mode selection via `@clack/prompts` `select()`: **CLI** and **Exit** (Telegram remains commented out)
4. Default action without subcommand: if `[prompt...]` is provided without `--auto`/`--mode`, runs `runAgentMode()` directly; otherwise falls back to `runWakeup()`.

### 6.2 CLI Mode Loop

**File:** `modes/cli.ts`

Infinite `while(true)` loop with `@clack/prompts` `select()`:
- **Auto Mode** → `runAutoMode()`
- **Agent Mode** → `runAgentMode()`
- **Plan Mode** → `runPlanMode()`
- **Ask Mode** → `runAskMode()`
- **Multi-Agent Mode** → `runMultiAgentMode()`
- **⬅ Back to main menu** → returns to wakeup loop
- Ctrl+C returns to wakeup

### 6.3 Agent Mode

**File:** `modes/agent/orchestrator.ts`

#### Flow

1. **Goal input & model preload** — starts `getAgentModel()` asynchronously while prompting "What would you like the agent to do for you?"; awaits preload inside `try/catch` (setting `process.exitCode = 1` on error instead of throwing an uncaught exception)
2. **Initialization** — `defaultAgentConfig()` with codebase path, 1 MB file size limit, exclude patterns, all tool permissions enabled
3. **File creation, mutation & UI component hooks** — `approveCreatedFile`, `approveMutation`, and `approveComponentInstall` callbacks approve & apply staged operations cleanly
4. **Session & Autonomous Goals init** — Interactive loops reuse `InteractiveSessionMemory` (`conversation`) and its `activeSessionId` across turns; standalone runs call `beginSession()`. `GoalLifecycleCoordinator` seeds scope-aware active checklists via `onTurnStart()` and emits live updates into the `GOALS` widget (`ui.onGoalsUpdated()`).
5. **Agent construction & local scoping** — `ToolLoopAgent` with model from `getAgentModel(sessionEntry.id)`, `stopWhen: stepCountIs(50)`, workspace/`ASTRA.md`/Active Working Set instructions (plus `BROWSER_AUTOMATION_INSTRUCTION` and `DOCUMENT_AUTOMATION_INSTRUCTION` when attached). In `"full"` mode, registers all 39 agent tools + 10 document tools + 3 memory tools + `manage_goals` + 3 session tools + 3 web tools + 60s timeout-wrapped MCP tools + 26 CDP browser tools. In `"core"` local mode (`resolvedToolProfile === "core"`), `filterToolsForProfile()` narrows the schema to essential coding/memory/goal tools + connected MCP tools, bounds tool outputs (`4,500`–`10,000` chars), caps `ASTRA.md`/resumed session context (`buildCompactContextSummary()`), and enables 10 essential CDP browser tools (`isBrowserAutomationRequest()`), format-scoped native document tools (`detectRequestedDocumentFormats()`), or UI tools automatically on demand.
6. **Agent execution & approval pause** — wrapped in `ui.runSpinnerTask()`, streams via shared `streamAgentResponse()` (`IncrementalReasoningSplitter` dual-channel `<think>` isolation, trapped-response rescue, monotonic `[thinking]` timers, `onToolStart`/`onToolResult` advancing the active checklist, `onStepFinish` step telemetry, and clean mid-stream `abortSignal` detection). Modal diff/shell confirmations set `[||]` pause state (`onApprovalPaused(true/false)`) so paused or rejected mutations never falsely complete/clear goals.
7. **Apply & auto-clear settle** — `executor.applyApprovedFromTracker()` applies approved mutations cleanly; `onTurnComplete()` reconciles outcomes and starts a `.unref()` settle timer (`~1800ms`) that archives all-completed goal batches in SQLite unless interrupted or superseded by a follow-up request.
8. **Session end & cleanup (`try/finally`)** — Interactive mode records turn artifacts into `InteractiveSessionMemory`; standalone runs call `endSession()`. `finally` guarantees `BrowserService.getInstance().shutdown()`, `McpProxyManager.getInstance().shutdown()`, and `flushSessionStore()` execute cleanly so the CLI exits promptly.

### 6.4 Ask Mode

**File:** `modes/ask/orchestrator.ts`

Read-only Q&A interface.

1. **Question input & model preload** — "What would you like to ask?" (model preload errors caught cleanly with `process.exitCode = 1`)
2. **Read-only config** — all mutation permissions disabled (`allowShellExecution`, `allowFileModification`, `allowFileCreation`, `allowFolderCreation`)
3. **Tool set** — `createAskTools()` picks an explicit allowlist of 13 read-only filesystem/git/skill tools (`read_file`, `read_multiple_files`, `list_files`, `search_files`, `analyze_codebase`, `grep`, `git_status`, `git_diff`, `git_log`, `read_package_json`, `detect_framework`, `list_skills`, `read_skill`), read-only document inspection/reading (`inspect_document`, `read_document` on `full` or `isDocumentRequest()`), `createWebTools()`, and `createSessionTools()`. It never exposes `create_*` / `edit_*` document tools, mutating text tools, shell tools, or browser tools.
4. **Agent execution** — `ToolLoopAgent` with `stopWhen: stepCountIs(25)`, spinner "Thinking...", tool calls logged in cyan, streamed live without duplicating the final text afterward
5. **Optional save & cleanup** — user can save Q&A as `.md` file with `## Question` / `## Answer` headings; file creation is temporarily enabled for that one file and approved cleanly, followed by `endSession()` + `flushSessionStore()` in `finally`.

### 6.5 Plan Mode

**File:** `modes/plan/orchestrator.ts`

1. **Goal input & model preload** — "What is your goal?" (model preload errors caught cleanly)
2. **Plan generation** — `generatePlan(goal)` uses `Output.object()` with schema expecting `researchSummary` and `steps[]` (1–20 steps with `title`, `description`, `hints?`, `complexity?`), plus `ProjectContextLoader` (`ASTRA.md`) context
3. **Display plan & select steps** — `printPlan()` renders numbered steps with color-coded complexity (low=green, medium=yellow, high=red); `selectSteps()` lets user pick steps (`@clack/prompts` `multiselect()`)
4. **Execution** — each selected step runs as an independent `ToolLoopAgent` (50 steps max) with full agent, web, session, MCP, and browser tools (or scoped via `filterToolsForProfile()`, `buildCompactContextSummary()`, and on-demand `isBrowserAutomationRequest()` in `"core"` local mode); `planner.ts` wraps local models without native `structuredOutputs` using `wrapModelForStructuredOutput()` (`cleanLocalJsonOutput` transform)
5. **Approval, apply & cleanup (`try/finally`)** — single `runApprovalFlow()` for pending changes across steps, `endSession()`, plus `BrowserService.getInstance().shutdown()`, `McpProxyManager.getInstance().shutdown()`, and `flushSessionStore()` in `finally`.

> **Note (`modes/auto.ts` & Ollama):** Action-oriented browser automation requests and document creation/editing requests (`isDocumentMutationRequest()`) route straight to `agent` mode even if phrased as a question ending in `?`, keeping read-only codebase and document summarization/inspection queries (`"summarize report.pdf"`) in `Ask` mode. For local Ollama on 8GB VRAM GPUs (`/v1/chat/completions` ignores per-request `num_ctx`), set `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, and `OLLAMA_CONTEXT_LENGTH=16384` (or `8192`).

### 6.6 Multi-Agent Mode

**File:** `modes/multi/orchestrator.ts`

1. **Workflow design** — LLM analyzes goal and selects one of 6 pre-built templates or designs a custom JSON agent topology (with hardened JSON parsing and validation)
2. **Validation** — 10+ structural checks while preserving strategy configuration
3. **Execution** — `MultiAgentOrchestrator.execute()` dispatches by strategy (`sequential`, `parallel` via `Promise.allSettled`, `hierarchical`, `collaborative`, `dag` with failure propagation), registering session lifecycle + spinner-safe logging
4. **Results display & cleanup (`try/finally`)** — status, numeric `duration`, pool stats, per-agent results, per-agent approval flow (`runMultiAgentApprovalFlow()`), `endMultiSession()`, and clean shutdown of `McpProxyManager` + `flushSessionStore()`.

---

## 7. Tool System — Complete Reference

### Architecture

1. **`ToolExecutor`** (`modes/agent/tool-executor.ts`) — Core execution engine with dual text (`overlay`) and binary (`binaryOverlay`) in-memory staging plus `shell-policy.ts` enforcement.
2. **`createAgentTools()`** (`modes/agent/agent-tools.ts`) — Wraps `ToolExecutor`, UI, and MCP helpers as 39 Vercel AI SDK `tool()` entries with Zod schemas.
3. **`createDocumentTools()` / `createReadOnlyDocumentTools()`** (`modes/agent/document-tools.ts`) — 10 compact tools (`inspect_document`, `read_document`, `create_*` / `edit_*` for `.docx`/`.xlsx`/`.pptx`/`.pdf`) with lazy dynamic imports to `core/documents/`.
4. **`createMemoryTools()` & `createGoalTools()`** (`modes/agent/memory-tools.ts`, `modes/agent/goal-tools.ts`) — Expose secret-hardened `search_workspace`/`recall_memory`/`save_memory` plus declarative Antigravity-style `manage_goals` (`sync`) checklists for writable modes (omitted in Ask Mode and read-only multi-agent roles).
5. **`createWebTools()`** (`modes/plan/web-tools.ts`) — Firecrawl web tools with DuckDuckGo search and direct `fetch()` crawl fallbacks.
6. **`createSessionTools()`** (`session/session-tools.ts`) — 3 session management tools injected into every agent.
7. **`createNativeBrowserTools()`** (`modes/agent/browser-tools.ts`) — 26 Bun-native CDP browser automation tools.
8. **`McpProxyManager`** (`modes/mcp/manager.ts`) — Async `@ai-sdk/mcp` v2 stdio MCP client and server proxy manager.

### Complete Tool List

| Tool Name | Description | Mutates? |
|-----------|-------------|:--------:|
| `read_file` | Read a text file (overlay-aware) | ❌ |
| `create_file` | Stage creation of a new file | ✅ |
| `modify_file` | Stage a full-file replacement | ✅ |
| `delete_file` | Stage deletion of a file | ✅ |
| `create_folder` | Stage creation of a directory tree | ✅ |
| `list_files` | List files and directories | ❌ |
| `search_files` | Find files matching a glob pattern (with optional content filter) | ❌ |
| `analyze_codebase` | Summarize structure | ❌ |
| `read_multiple_files` | Read multiple files in one call (overlay-aware) | ❌ |
| `grep` | Text search across files | ❌ |
| `replace_in_file` | Replace text inside a file (supports `replaceAll`) | ✅ |
| `append_to_file` | Append content to end of a file | ✅ |
| `insert_at_line` | Insert content at a specific line | ✅ |
| `run_command` | Run a shell command synchronously (enforces `allowShellExecution` & `shell-policy.ts`) | ⚠️ Confirmed if mutating |
| `run_background_command` | Start a detached background process (requires approval under `"ask"` policy) | ⚠️ Confirmed |
| `execute_shell` | Queue a shell command for post-approval | ✅ |
| `run_tests` | Auto-detect and run test suite (enforces `allowShellExecution` & `shellPolicy`) | ❌/⚠️ |
| `run_test_file` | Run a specific test file (enforces `allowShellExecution` & `shellPolicy`) | ❌/⚠️ |
| `lint_project` | Auto-detect and run linting (enforces `allowShellExecution` & `shellPolicy`) | ❌/⚠️ |
| `format_project` | Auto-detect and run formatting (mutating; requires approval under `"ask"`) | ✅ |
| `inspect_document` | Inspect `.docx`/`.xlsx`/`.pptx`/`.pdf` structure, sheets, slides, pages, or forms | ❌ |
| `read_document` | Read paginated text, tables, slide contents/notes, or worksheet rows cleanly | ❌ |
| `create_word_doc` | Stage creation of a formatted `.docx` document (`docx` engine) | ✅ |
| `edit_word_doc` | Losslessly edit an existing `.docx` (split-run find/replace, insert/append, tables, metadata) | ✅ |
| `create_excel_workbook` | Stage creation of a styled multi-sheet `.xlsx` workbook with formulas & validations | ✅ |
| `edit_excel_workbook` | Edit existing `.xlsx` sheets, cells, formulas, rows, freeze panes & auto-filters in-place | ✅ |
| `create_presentation` | Stage creation of a themed 16:9 `.pptx` presentation with charts, tables & notes | ✅ |
| `edit_presentation` | Losslessly edit `.pptx` slides, split-run text, speaker notes, order, delete & append | ✅ |
| `create_pdf_doc` | Stage creation of a multi-page `.pdf` via `pdf-lib` or self-contained CDP HTML-to-PDF | ✅ |
| `edit_pdf_doc` | Merge, extract, reorder, rotate, delete, watermark/overlay, or fill/flatten PDF AcroForms | ✅ |
| `search_workspace` | Search indexed code & document chunks via Hybrid FTS5 BM25 + CPU vector RRF | ❌ |
| `recall_memory` | Recall durable `user_memories` and related historical sessions | ❌ |
| `save_memory` | Save durable user preference, constraint, workflow, or architecture note (secret-filtered; omitted in Ask Mode & read-only roles) | 💾 Memory DB |
| `manage_goals` | Sync or update active durable SQLite checklist (`sync`, `set_plan`, `add`, `start`, `complete`, `block`, `list`; auto-clears after completion; omitted in Ask Mode) | 💾 Goals DB |
| `git_status` | `git status --short` | ❌ |
| `git_diff` | `git diff` (optionally staged) | ❌ |
| `git_log` | `git log --oneline` | ❌ |
| `read_package_json` | Read and summarize `package.json` | ❌ |
| `detect_framework` | Detect framework from `package.json` | ❌ |
| `query_global_design_system` | Query UI/UX design palettes, typography, charts, landing & style datasets | ❌ |
| `fetch_premium_ui_component` | Stage & install official `shadcn/ui` components | ✅ |
| `web_search` | Search the web (Firecrawl or DuckDuckGo fallback) | ❌ |
| `fetch_url` | HTTP GET, returns response body | ❌ |
| `web_crawl` | Scrape a URL into markdown (Firecrawl or direct `fetch` fallback) | ❌ |
| `create_plan` | Create an in-memory plan object | ❌ |
| `get_plan` | Retrieve the current plan as JSON | ❌ |
| `show_pending_changes` | Return pending mutations | ❌ |
| `discard_changes` | Clear the staging overlay | ❌ |
| `list_skills` | List `SKILL.md` files | ❌ |
| `read_skill` | Read a specific `SKILL.md` file | ❌ |
| `session_status` | Show recent sessions | ❌ |
| `session_search` | Search previous sessions | ❌ |
| `session_resume_context` | Get full context of a previous session | ❌ |
| `browser_navigate` | Navigate browser to a URL (supports http/https/file) | ❌ |
| `browser_go_back` | Navigate back in tab history | ❌ |
| `browser_go_forward` | Navigate forward in tab history | ❌ |
| `browser_reload` | Reload the active page | ❌ |
| `browser_snapshot` | Capture accessibility/page text snapshot, title, and URL | ❌ |
| `browser_get_text` | Get text content of the page or a specific element | ❌ |
| `browser_get_html` | Retrieve raw HTML of the page or selector | ❌ |
| `browser_click` | Click on page element matching a selector | ❌ |
| `browser_type` | Enter text into form input fields | ❌ |
| `browser_press_key` | Dispatch keyboard key or combination (`Enter`, `Control+a`) | ❌ |
| `browser_hover` | Hover mouse over a target selector | ❌ |
| `browser_select` | Select option value/label in `<select>` dropdown | ❌ |
| `browser_checkbox` | Check or uncheck checkboxes and radios | ❌ |
| `browser_fill_form` | Batch-fill multiple form fields by selector | ❌ |
| `browser_wait` | Wait for a fixed duration (ms) | ❌ |
| `browser_wait_for_element` | Wait for a selector to appear/change visibility | ❌ |
| `browser_wait_for_url` | Wait until URL matches pattern | ❌ |
| `browser_scroll` | Scroll vertically by pixel offset | ❌ |
| `browser_scroll_to_element` | Scroll a target selector into view | ❌ |
| `browser_take_screenshot` | Capture screenshot safely inside workspace root | ❌ |
| `browser_evaluate` | Run custom JavaScript inside the browser context | ❌ |
| `browser_new_tab` | Open a new browser tab (with optional URL) | ❌ |
| `browser_switch_tab` | Switch focus to a tab index | ❌ |
| `browser_list_tabs` | List open browser tabs | ❌ |
| `browser_set_viewport` | Set browser viewport width and height | ❌ |
| `browser_close` | Shut down the CDP browser session | ❌ |
| `list_mcp_servers` | List configured stdio MCP servers and connection status | ❌ |
| `add_mcp_server` | Add and configure a new stdio-based MCP server | ❌ |
| `remove_mcp_server` | Disconnect and remove a configured MCP server | ❌ |
| `invoke_mcp_tool` | Forward a tool execution to a connected MCP server | ❌ |

### Staging Overlay & Shell Policy Internals

`ToolExecutor` maintains four core staging structures alongside shell policy gating:

```typescript
private overlay = new Map<string, string>()                       // staged UTF-8 text files
private binaryOverlay = new Map<string, StagedBinaryEntry>()        // staged binary docs (.docx/.xlsx/.pptx/.pdf)
private deleted = new Set<string>()                               // staged deletions
private appliedActionIds = new Set<string>()                      // already-applied action IDs
```

- `createFile()` / `modifyFile()` / `replaceInFile()`: UTF-8 text staging (guards reject binary Office/PDF paths cleanly with a pointer to document tools)
- `stageBinaryFile()` / `readBinaryFile()`: stores `Uint8Array` payloads + `DocumentChangeSummary` up to 50 MB without dumping base64 megabytes into `actions.jsonl` (only SHA-256 + summary saved on approval)
- `deleteFile()`: supports both UTF-8 files and binary documents; removes from `overlay`/`binaryOverlay` and adds to `deleted`
- `getEffectiveText()` / `readBinaryFile()`: checks `deleted` → `overlay` / `binaryOverlay` → disk, supporting multi-step create → inspect → edit chains inside one session
- `discardStagedPath()`: resets pending actions for that path and rebuilds remaining non-rejected text and binary state cleanly
- `modes/agent/shell-policy.ts`: fail-closed `classifyShellCommand()` escalates metacharacters (`&&`, `||`, `;`, `|`, redirection, `$()`, backticks, newlines, Windows unshielded quotes) and blocks catastrophic commands before inline `approveShellCommand` confirmation
- Exclude safety: blocks `node_modules`, `.git`, `dist`, `build`, `.next`, `*.log`, and `.env*` while explicitly allowing `.env.example`

### Browser Automation (Bun-Native CDP)

Astra integrates a Bun-native WebSocket Chrome DevTools Protocol client (`CdpConnection`, `CdpPage`, `CdpLocator` in `modes/agent/cdp-browser.ts`) paired with direct `--remote-debugging-port=0` Chrome/Edge/cached-Chromium spawning in `BrowserService` (`modes/agent/browser-service.ts`), exposing **26 tools** without a runtime Playwright dependency.

Key safety & helper utilities in `modes/agent/browser-tools.ts`:
- **`normalizeUrl()`**: Normalizes bare hostnames (`localhost:3000` -> `http://...`, external domains -> `https://...`) while allowing `http://`, `https://`, and `file://`.
- **`resolveBrowserFilePath()`**: Confines screenshot file paths strictly within the workspace root.
- **`parseSelector()`**: Supports CSS, `role=...[name=...]`, `text=...` (leaf-first matching), `aria=...` (with quote escaping), and `xpath=...` selectors.
- **`validateKey()`**: Validates named CDP keyboard keys, punctuation, single characters, and combinations (`Control+a`, `Shift+Tab`).
- **`browser_evaluate`**: Evaluates JavaScript in the page context, retrying parenthesized object-literal syntax only when initial evaluation throws a `SyntaxError`.

### Model Context Protocol (MCP)

Astra integrates `@ai-sdk/mcp` v2 so stdio-based MCP servers dynamically expose their tools to Astra's agent environment with a 60-second execution timeout wrapper.

`McpProxyManager` (`modes/mcp/manager.ts`) merges global servers from `<configDir>/mcp.json` (default `~/.astra/mcp.json`) with project overrides from `.astra/mcp-config.json` at runtime, unrefs its background health-check timer, fast-fails non-retryable spawn errors (`ENOENT`/`EACCES`), and closes cleanly on shutdown without leaving open timers.

**Client Tools:**
- **`list_mcp_servers`**: Lists all active and configured MCP servers, showing connection health and metrics.
- **`add_mcp_server`**: Registers a new stdio-based server.
- **`remove_mcp_server`**: Disconnects and removes a server config.
- **`invoke_mcp_tool`**: Forwards tool calls to the target MCP server and returns the results.

### Workspace Context (`ASTRA.md`)

Astra supports workspace-level instruction customisation via a local `ASTRA.md` file.

The `ProjectContextLoader` (`session/project-context.ts`) searches for an `ASTRA.md` file in the workspace directory tree on session initialization. If discovered, it reads the conventions (e.g. project rules, coding standards, framework configurations) and wraps them inside a project conventions context block. This context is then prepended to the system prompt of all agents launched during the session.

---

## 8. Staging & Approval Pipeline

### Phase 1: Staging (during agent execution)

1. `ToolExecutor` validates path safety (within workspace root, not excluded)
2. Operation recorded in the in-memory overlay
3. `ActionLog` entry created with `status: "pending"` and appended to `ActionTracker`
4. Tool returns "Staged new file: path/to/file.ts"

### Phase 2: Approval Flow (`modes/agent/approval.ts`)

1. `tracker.getPendingMutations()` collects mutation-type actions with `status: "pending"`
2. If no pending mutations → returns `false`
3. User chooses:
   - **"Approve and apply all"** → marks all as `"approved"`
   - **"Review one by one"** → groups by file path, iterates with accept/reject/diff
   - **"Cancel"** → marks all as `"rejected"`

#### Review Groups

`groupPending()` sorts into `ReviewGroup[]`:
- File mutations grouped by path, ordered alphabetically
- Multiple text actions on same path → combined `composeBeforeAfter()` diff
- Binary document actions (`.docx`, `.xlsx`, `.pptx`, `.pdf`) → combined `composeBinaryDetails()` + `formatBinarySummaryCard()` structural card (`[CREATE]` / `[MODIFY]` / `[DELETE]`, sizes, structure & changes)
- Folder creations show no diff
- Shell commands shown individually

#### Diff Generation (`modes/agent/diff-view.ts`)

- `formatPatch()`: `diff.createTwoFilesPatch()` with 3 lines of context
- `composeBeforeAfter()`: first action's `before` → last action's `after`
- `formatBinarySummaryCard()`: human-readable structural summary card for binary documents

### Phase 3: Application (`applyApprovedFromTracker`)

1. Folder creation first (sorted by time)
2. File operations sorted by timestamp, grouped by path → only the **last** action per path applied (atomic temp-file + rename binary `Uint8Array` writes for `isBinary` entries; UTF-8 writes for text entries)
3. Shell commands executed via `spawnSync` with 16 MB buffer
4. Action IDs tracked in `appliedActionIds` to prevent double-application; `actions.jsonl` stores metadata & SHA-256 checksums without raw binary dumps

---

## 9. Action Tracking System

**File:** `modes/agent/action-tracker.ts`

Append-only log of every action the agent takes.

```typescript
type ActionType = 'file_create' | 'file_modify' | 'file_delete' | 'folder_create' | 'code_analysis' | 'tool_execute'
type ActionStatus = 'pending' | 'executed' | 'approved' | 'rejected'

interface ActionLog {
    id: string              // "action_0", "action_1", ...
    timestamp: Date
    type: ActionType
    path: string            // file path or "shell" or "skills" or "web"
    details: {
        before?: string
        after?: string
        toolName?: string
        toolResult?: string
        error?: string
        command?: string
    }
    status: ActionStatus
    userApproved?: boolean
}
```

| Method | Description |
|--------|-------------|
| `log(entry)` | Append a new action, auto-assigns ID and timestamp |
| `getActions()` | Returns the full readonly array |
| `getPendingMutations()` | Filters to mutation-type actions with `status === "pending"` |
| `getPendingMutationsForPath(path)` | Filters pending mutations to a specific path |
| `updateStatus(id, status, userApproved?)` | Updates an action's status |

`code_analysis` actions are tracked for auditability but never subject to approval (read-only, marked `"executed"` immediately).

---

## 10. Session Management, Memory & Hybrid RAG

### SQLite WAL Storage (`session/db.ts`, `session/store.ts`, `session/conversation-memory.ts`)

Sessions, multi-turn conversation records (`session_turns`), Active Session Working Set (`working_state_json`), active & archived checklist batches (`session_goals`, `session_goal_steps`, migrations `v2`/`v4`), session action logs, indexed workspace chunks, and distilled user memories live in a unified `bun:sqlite` WAL-mode database at `<configDir>/memory.db` (resolved dynamically via `getConfigDir()` / `ASTRA_CONFIG_DIR`). `InteractiveSessionMemory` preserves one continuous `activeSessionId` across multi-turn prompts and tracks recent workspace artifacts so follow-ups resolve cleanly across turns and UI switches. On first open, Astra automatically imports any existing legacy `~/.astra/sessions/index.json`, `<id>.json`, and `~/.astra/history/actions.jsonl` records non-destructively once (leaving legacy JSON files untouched as backups) and enforces no 100-session eviction cap. `sessions_fts` (`porter unicode61`) powers ranked keyword search with SQL filtering.

### 3-Tier Token-Budget Context Pipeline (`session/context-builder.ts`)

1. **Tier 1 (`buildSessionStartupContext`)** — Packs `ASTRA.md` project instructions first, bounded active unarchived checklist (`formatGoalsContextBlock()`, omitted automatically when idle/auto-cleared), Active Session Working Set (`recentArtifacts`), top pinned durable `user_memories` (capped to `memory.maxPromptTokens`, default `350` tokens), and resumed session transcript context proportionally.
2. **Tier 2 (`compactConversationWindow`)** — Preserves the system prompt and recent conversation turns verbatim while compacting older turns into a single `<session_working_state>` recap without splitting AI SDK tool-call/result pairs.
3. **Tier 3 (`buildRetrievalHint`)** — Appends concise guidance encouraging `search_workspace` and `recall_memory` before broad manual scans.

### Durable User Memory & Secret Filter (`core/memory/`)

- **`secret-filter.ts`** — Deterministically blocks API keys (`sk-or-v1-`, `sk-`, `ghp_`, `AKIA`, `AIza`, `fc-`, `hf_`, `npm_`, `pypi-`, Slack tokens), PEM private keys, `Bearer` headers, credentialed database URLs, and sensitive env assignments before persistence (`MemorySecretError`).
- **`memory-manager.ts`** — Manages `global` and `workspace` memories (`preference`, `workflow`, `architecture`, `tech_stack`, `constraint`, `fact`), canonicalizes keys to kebab-case, supersedes conflicting older entries in-place while removing stale FTS rows, and isolates workspace queries cleanly.

### On-Device Hybrid RAG (`core/rag/`)

- **`scanner.ts`** — Scans `workspacePath` + `rag.extraPaths`, honors nested `.gitignore` and realpath symlink boundaries, skips binary blobs and lockfiles, unconditionally blocks secret files (`.env*` except `.env.example`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*credentials*`, `*secret*`, `auth.json`, `memory.db*`), and lazily extracts `.pdf`/`.docx`/`.xlsx`/`.pptx` text via `core/documents/`.
- **`chunker.ts`** — Produces structure-aware overlapping chunks (~1,600 chars, 5-line overlap) tracking 1-based line numbers and code/heading symbol hints.
- **`embedder.ts`** — Supports `NoopEmbedder` (pure FTS5 BM25 zero-dependency fallback), `OllamaEmbedder` (defaulting `options: { num_gpu: 0 }` for CPU execution so 8 GB GPU VRAM stays free for inference), and `OpenAICompatibleEmbedder`, degrading silently on connection refusal/timeout.
- **`indexer.ts` & `retriever.ts`** — Performs incremental `mtime_ms`/`size_bytes`/`sha256` updates with explicit FTS5 virtual-table synchronization and Reciprocal Rank Fusion (`RRF_K = 60`).

---

## 11. Multi-Agent Orchestration

### Agent Roles

| Role | Permissions | Max Steps | Tools |
|------|------------|:---------:|:-----:|
| `researcher` | Read-only | 30 | 16 |
| `implementer` | Full read/write/execute | 50 | 24 |
| `reviewer` | Read + execute (no write) | 25 | 14 |
| `coordinator` | Read-only + planning | 20 | 8 |
| `custom` | Configurable | 30 | Variable |

### Orchestration Strategies

| Strategy | Behavior |
|----------|----------|
| **Sequential** | Agents run one after another; each sees previous outputs |
| **Parallel** | Agents run in batches of `maxConcurrentAgents` (default 3) via `Promise.allSettled()` with per-agent timeouts |
| **Hierarchical** | Coordinator runs first, then specialists with coordinator's plan |
| **Collaborative** | Round-robin turns; output broadcast via `MessageBroker` |
| **DAG** | Agents run when dependencies satisfied; cycle detection, failure propagation, and `"fail-at-end"` handling |

### Message Broker (`message-broker.ts`)

- `broadcast(msg)` — send to specific agent or all
- `subscribe(agentId, callback)` — register callback; returns unsubscribe function
- `getMessagesFor(agentId)` — filter messages (direct or broadcast)
- `replayMessages(agentId, callback)` — async iteration

### Workflow Builder (`workflow-builder.ts`)

Fluent API:

```typescript
new WorkflowBuilder(id, goal)
  .addResearcher(...)
  .addImplementer(...)
  .addReviewer(...)
  .withDagStrategy(maxConcurrent, timeout)
  .withRetryOnFailure(maxRetries)
  .build()
```

### Workflow Templates

1. `codeReviewWorkflow` — Sequential, retry(1): Researcher → Implementer → Reviewer
2. `featureDevelopmentWorkflow` — DAG: Coordinator → Backend + Frontend → QA
3. `bugFixingWorkflow` — Sequential, retry(2): Debug → Fix → Test
4. `collaborativeResearchWorkflow` — Parallel (3 concurrent, 45s): Researcher 1 + 2 + 3
5. `securityAuditWorkflow` — DAG: Scanner → Static + Dependency Auditor → Report
6. `fullStackFeatureWorkflow` — DAG: Architect → DB + API + UI Dev → Integration Tester

### Validation Checks

- Workflow ID and goal present
- At least one agent, no duplicate IDs, no empty names
- `maxSteps > 0`, at least 1 tool per agent
- Valid strategy type
- Hierarchical requires a coordinator
- Collaborative with >1 agent needs a timeout
- Fallback agent IDs exist
- Dependency references valid, no self-references
- DAG cycle detection
- Warning if DAG strategy used without dependencies

---

## 12. Sandbox Mode & Secure Storage

### Sandbox Configuration (`ai/sandbox-config.ts`)

- **NO secrets in config files** — API keys never touch `~/.astra/.env`
- **OS keychain storage** — macOS Keychain, Windows Credential Vault, Linux Secret Service
- **HMAC-signed requests** — SHA-256 HMAC with timestamps
- **Default model** — `openrouter/free` (`SANDBOX_MODEL`)
- **Graceful fallback (`ai/ai.config.ts`)** — if sandbox mode is enabled without stored credentials while `OPENROUTER_API_KEY` is configured, Astra warns once and falls back cleanly to standard OpenRouter configuration
- **Remote server** — `https://astra-server-oh6s.onrender.com`
- **Key caching** — 5-minute TTL
- **Key validation** — sanitizes and validates `sk-or-v1-*` format

### Activation Flow

1. Health check the sandbox server
2. Generate secure random auth token (32 bytes hex)
3. Bootstrap with server (POST `/bootstrap`)
4. Validate and sanitize returned API key
5. Store credentials in secure storage
6. Set `ASTRA_SANDBOX_ENABLED=true`

### Secure Storage (`ai/secure-storage.ts`)

- **Primary:** OS native credential managers via `keytar`
- **Fallback:** AES-256-GCM encrypted file at `~/.astra/.secure/sandbox.enc`
  - Key derived from machine-id via `scrypt`
  - Device-bound, 0o600 permissions, atomic writes

| Key | Purpose |
|-----|---------|
| `sandbox-api-key` | OpenRouter API key |
| `sandbox-auth-token` | Server auth token |
| `sandbox-signing-secret` | HMAC signing secret |

---

## 13. Skills System

Skills are `SKILL.md` files providing structured guidance to the AI agent.

### Skill Directories (in order)

1. **Workspace:** `.skills/`
2. **Built-in package:** `.skills/` bundled with Astra
3. **Custom:** `SKILLS_DIRS` env var (semicolon-separated)
4. **Cursor:** `~/.cursor/skills-cursor/`
5. **Claude:** `~/.claude/skills/`

### Built-in Skills

| Skill | Purpose |
|-------|---------|
| `code-review` | Code review checklist (quality, error handling, security, performance, testing) |
| `documentation` | Documentation standards for README, CHANGELOG, TSDoc |
| `git-workflow` | Branch naming, conventional commits, pre-commit checklist |
| `project-setup` | Development environment setup guide |
| `test-runner` | Test execution patterns and result interpretation |

### Skill File Format

```markdown
---
name: skill-name
description: When to use this skill
---

# Skill Title

Instructions for the agent...
```

---

## 14. Error Logging

**File:** `core/logger.ts`

Centralised error logging with rotating file output (resolved dynamically from `getConfigDir()` so `ASTRA_CONFIG_DIR` overrides apply).

- **Location:** `<configDir>/logs/astra.log` (default `~/.astra/logs/astra.log`)
- **Max size:** 5 MiB per file
- **Backups:** 3 rotating backups
- **Format:** One JSON object per line (`timestamp`, `level`, `source`, `message`, `stack`, `context`)

| Function | Description |
|----------|-------------|
| `logAndThrow(source, error, context?)` | Log and re-throw |
| `logAndContinue(source, error, context?)` | Log without throwing |
| `logWarn(source, message, context?)` | Log a warning |
| `logInfo(source, message, context?)` | Log informational |
| `errorLogger.onError(fn)` | Subscribe to log entries |
| `errorLogger.getRecentEntries(count?)` | Ring buffer copy (default 50) |
| `errorLogger.getLogFilePath()` | Absolute path of active log file |

---

## 15. Project Structure — Every File

```
astrabot/
├── index.ts                        # CLI entry point (Commander)
├── package.json                    # Package config
├── tsconfig.json                   # TS config: ESNext, strict, Bun types
├── bun.lock                        # Bun lockfile
├── ASTRA.md                        # Workspace context conventions loaded by agents
├── PLAN.md                         # Multi-phase architectural roadmap
├── CHANGELOG.md                    # Release changelog
├── DOCUMENTATION.md                # Full technical documentation
├── README.md                       # Project README
├── .gitignore                      # Standard ignores
├── .npmignore                      # Excludes tests, .github, private from npm
│
├── .astra/
│   └── mcp-config.json             # Default workspace MCP server config
│
├── bin/astra                       # Binary entry point (#!/usr/bin/env bun)
│
├── install/                        # Cross-platform installer scripts
│   ├── README.md                   # Installer documentation
│   ├── install.sh                  # Linux/macOS
│   └── install.bat                 # Windows
│
├── config/                         # Layered JSON/JSONC configuration
│   ├── index.ts                    # Public API exports
│   ├── types.ts                    # AstraConfig types & DEFAULT_CONFIG
│   ├── loader.ts                   # Precedence merging & legacy migration
│   ├── variables.ts                # {env:VAR} and {file:path} substitution
│   ├── schema.ts                   # Config validation & schema URL
│   ├── astra.schema.json           # JSON Schema for editor autocomplete
│   └── *.test.ts                   # loader/schema/variables tests
│
├── ai/                             # AI provider configuration
│   ├── index.ts                    # Public API re-exports
│   ├── ai.config.ts                # OpenRouter setup & sandbox fallback
│   ├── config-loader.ts            # ~/.astra/.env management & retry precedence
│   ├── auto-retry.ts               # AI call retry wrapper
│   ├── retry-prompt.ts             # Manual retry prompt
│   ├── sandbox-config.ts           # Sandbox activation & HMAC signing
│   ├── secure-storage.ts           # Encrypted credential storage
│   ├── *.test.ts                   # ai.config & config-loader tests
│   └── providers/                  # Scalable AI SDK v6 provider registry
│       ├── index.ts                # Barrel exports
│       ├── types.ts                # ProviderAdapter, LocalProviderError, types
│       ├── presets.ts              # Local runtime presets & URL normalizer
│       ├── local-openai.ts         # @ai-sdk/openai-compatible adapter + middleware
│       ├── local-discovery.ts      # Parallel localhost probing & TTFT check
│       ├── openrouter.ts           # OpenRouter adapter
│       ├── sandbox.ts              # Sandbox adapter + fallback
│       ├── registry.ts             # 5-tier precedence resolver & model cache
│       ├── reasoning-parser.ts     # Dual-channel <think> splitter & fail-safe recovery
│       └── *.test.ts               # Adapter, discovery, reasoning & registry tests
│
├── core/                           # Core utilities & pure-JS document engines
│   ├── logger.ts                   # Centralised error logger
│   ├── documents/                  # Pure-JS Office & PDF engines (lazy imported)
│   │   ├── index.ts                # Unified inspectDocument / readDocument dispatcher
│   │   ├── types.ts                # Shared document contracts & error types
│   │   ├── ooxml-utils.ts          # Magic-byte detection, zip-bomb checks & XML surgery
│   │   ├── docx-engine.ts          # Word create / inspect / read / lossless edit
│   │   ├── xlsx-engine.ts          # Excel multi-sheet create / inspect / read / edit
│   │   ├── pptx-engine.ts          # PowerPoint 16:9 deck create / inspect / read / edit
│   │   ├── pdf-engine.ts           # PDF structured / CDP HTML create, inspect & edit
│   │   └── *.test.ts               # Document engine & OOXML safety unit tests
│   ├── rag/                        # On-device Hybrid RAG (FTS5 BM25 + optional CPU embeddings)
│   │   ├── index.ts                # Public RAG exports
│   │   ├── types.ts                # Config, chunk, embedder & search result types
│   │   ├── scanner.ts              # Fail-closed secret scanner, .gitignore & lazy doc extractor
│   │   ├── chunker.ts              # Structure-aware overlapping code/markdown chunker
│   │   ├── embedder.ts             # CPU-first Ollama (`num_gpu: 0`), OpenAI-compat & Noop fallback
│   │   ├── indexer.ts              # Incremental workspace indexer w/ FTS5 sync
│   │   ├── retriever.ts            # Hybrid RRF retriever & bounded formatter
│   │   └── *.test.ts               # Scanner, chunker, embedder & pipeline tests
│   ├── memory/                     # Secret-hardened durable user memory (`user_memories`)
│   │   ├── index.ts                # Public memory exports
│   │   ├── secret-filter.ts        # Fail-closed API token, PEM & password blocker
│   │   ├── memory-manager.ts       # Canonical-key superseding & unified recall
│   │   └── memory.test.ts          # Secret filter, isolation & recall tests
│   └── retry/                      # Retry engine
│       ├── index.ts                # Re-exports
│       ├── retry-config.ts         # ErrorCategory, RetryConfig, presets
│       ├── retry-engine.ts         # withRetry(), RetryPresets
│       ├── error-classifier.ts     # Error classification
│       └── error-classifier.test.ts
│
├── tui/                            # Terminal UI (Dual legacy + enhanced differential TUI)
│   ├── ui-adapter.ts               # UiAdapter port & ModeExecutionOptions contracts
│   ├── legacy-adapter.ts           # LegacyUiAdapter delegating to spinner/approval prompts
│   ├── ui-manager.ts               # Non-TTY fallback, Enhanced factory & live switchUi()
│   ├── ui-adapter.test.ts          # Adapter carryover & switch lifecycle tests
│   ├── interactive-session.ts      # Live legacy <-> enhanced interactive session coordinator
│   ├── commands/
│   │   ├── registry.ts             # Unified slash command engine (/ui, /goal, /mode, ...)
│   │   └── registry.test.ts        # Slash command execution tests
│   ├── enhanced/
│   │   ├── text-utils.ts           # ANSI/CJK width, truncation, wrapping & strict ASCII boxes
│   │   ├── renderer.ts             # Alternate screen & Synchronized Output diff painter
│   │   ├── banner-bridge.ts        # Reuses wakeup.ts glittering-stars banner cleanly
│   │   ├── goals-widget.ts         # Progress-bar-free GOALS card, [||] pause & overflow windowing
│   │   ├── command-palette.ts      # Virtualized scrollable `/` palette & ASCII scrollbar
│   │   ├── stream-state.ts         # Monotonic elapsed thinking timers
│   │   ├── layout.ts               # Minimal Focus Rail, stream pane & anchored dock compositor
│   │   ├── modal.ts                # In-TUI shell approval & diff review modals
│   │   ├── key-parser.ts           # Raw-mode key, bracketed-paste & SGR mouse parser
│   │   ├── input-box.ts            # Multi-line prompt buffer, history & / palette focus
│   │   ├── enhanced-adapter.ts     # UiAdapter implementation driving Enhanced state & modals
│   │   ├── session-shell.ts        # Anchored interactive REPL + Esc/Ctrl+C interrupt loop
│   │   └── *.test.ts               # Widget, palette, timer, renderer & E2E session tests
│   ├── terminal-md.ts              # Markdown-to-terminal rendering
│   ├── spinner.ts                  # ANSI-safe streaming spinner
│   ├── spinner.test.ts             # Spinner & ANSI truncation tests
│   └── wakeup.ts                   # ASCII banner + mode selection
│
├── modes/                          # Interaction modes
│   ├── cli.ts                      # CLI mode loop
│   ├── auto.ts                     # Auto mode (intent classifier)
│   ├── local-setup.ts              # Streamlined Local LLM auto-discovery flow
│   ├── setup-state.ts              # Non-destructive provider/profile state helpers
│   ├── setup.ts                    # Top-level setup wizard
│   ├── setup.test.ts               # Provider-switching & setup state tests
│   ├── stream-helpers.ts           # Shared reasoning/text stream & hint helper
│   ├── agent/                      # Agent mode
│   │   ├── types.ts                # ActionType, ActionLog, AgentConfig, StagedBinaryEntry
│   │   ├── action-tracker.ts       # Append-only action log
│   │   ├── agent-tools.ts          # 39 Vercel AI SDK tools
│   │   ├── document-tools.ts       # 10 lazy-imported Office/PDF AI SDK tools
│   │   ├── memory-tools.ts         # Compact search_workspace, recall_memory & save_memory tools
│   │   ├── goal-tools.ts           # Compact manage_goals SQLite tool
│   │   ├── shell-policy.ts         # Fail-closed shell command classifier & precedence
│   │   ├── cdp-browser.ts          # Bun-native WebSocket CDP driver (CdpConnection, CdpPage, CdpLocator)
│   │   ├── browser-service.ts      # Chromium/Chrome/Edge CDP browser lifecycle manager
│   │   ├── browser-tools.ts        # 26 browser automation tools
│   │   ├── tool-executor.ts        # Text & binary staging overlays + implementations
│   │   ├── diff-view.ts            # Unified text diffs & binary summary card formatter
│   │   ├── approval.ts             # Approval flow & inline shell prompt
│   │   ├── orchestrator.ts         # Full agent lifecycle
│   │   └── *.test.ts               # Staging, shell-policy, document, browser & diff tests
│   ├── ask/                        # Ask mode
│   │   └── orchestrator.ts         # Read-only Q&A
│   ├── plan/                       # Plan mode
│   │   ├── types.ts                # PlanStep, Plan interfaces
│   │   ├── planner.ts              # LLM-structured planning
│   │   ├── selection.ts            # Step selection UI
│   │   ├── web-tools.ts            # Firecrawl / fallback web tools
│   │   └── orchestrator.ts         # Plan → select → execute → approve
│   ├── mcp/                        # Model Context Protocol
│   │   ├── manager.ts              # MCP v2 client and server proxy manager
│   │   └── manager.test.ts         # MCP lifecycle & stdio integration tests
│   └── multi/                      # Multi-agent mode
│       ├── types.ts                # Full type system
│       ├── agent-pool-manager.ts   # Agent registration & tracking
│       ├── message-broker.ts       # Pub-sub communication
│       ├── multi-agent-orchestrator.ts  # Strategy dispatch
│       ├── workflow-builder.ts     # Fluent API + templates
│       ├── examples.ts             # Example workflows
│       ├── orchestrator.ts         # AI workflow designer + execution
│       └── multi-agent-orchestrator.test.ts
│
├── session/                        # Session management & SQLite WAL engine
│   ├── index.ts                    # Re-exports
│   ├── db.ts                       # bun:sqlite WAL connection pool, FTS5 & v1-v4 schemas
│   ├── goals.ts                    # Declarative GoalManager, syncChecklist & archive lifecycle
│   ├── goal-coordinator.ts         # Scope-aware autonomous goals, tool & modal pause hooks
│   ├── conversation-memory.ts      # Multi-turn session memory & Active Session Working Set
│   ├── store.ts                    # SQLite-backed session store & FTS5 search
│   ├── runtime-flags.ts            # Typed auto-resume flag helpers
│   ├── context-builder.ts          # 3-tier token-budget startup & window compaction pipeline
│   ├── session-manager.ts          # Lifecycle & auto-resume
│   ├── session-context.ts          # Context summary for resumption
│   ├── session-tools.ts            # session_status, search, resume
│   ├── session-cache.ts            # Legacy/compatibility store cache
│   ├── action-history.ts           # Append-only actions.jsonl + SQLite action_index
│   ├── project-context.ts          # Workspace ASTRA.md context loader
│   └── *.test.ts                   # Regression, WAL migration/concurrency & context-builder tests
│
├── .skills/                        # Built-in skills
│   ├── code-review/SKILL.md
│   ├── documentation/SKILL.md
│   ├── git-workflow/SKILL.md
│   ├── project-setup/SKILL.md
│   └── test-runner/SKILL.md
│
├── game/                           # Arcade easter egg
│   ├── index.html                  # Retro Snake Classic
│   ├── neon-breaker.html           # Neon Brick Breaker
│   ├── neon-pong.html              # Neon Pong
│   ├── neon-memory.html            # Neon Memory
│   ├── neon-tetris.html            # Neon Tetris
│   └── neon-rush.html              # Neon Rush arcade game
│
└── tests/
    └── cli.test.ts                 # CLI smoke tests
```

---

## 16. Dependencies

### Runtime

| Package | Version | Purpose |
|---------|---------|---------|
| `ai` | ^6.0.209 | Vercel AI SDK core & `ToolLoopAgent` |
| `@ai-sdk/mcp` | ^2.0.0 | MCP client & stdio transport |
| `@ai-sdk/openai-compatible` | ^2.0.96 | Local OpenAI-compatible runtime provider adapter |
| `@modelcontextprotocol/sdk` | ^1.29.0 | Model Context Protocol SDK |
| `@openrouter/ai-sdk-provider` | ^2.9.0 | OpenRouter LLM provider |
| `@clack/prompts` | ^1.4.0 | Interactive terminal prompts |
| `@mendable/firecrawl-js` | ^4.25.1 | Firecrawl SDK |
| `commander` | ^15.0.0 | CLI argument parsing |
| `chalk` | ^5.6.2 | Terminal string styling |
| `figlet` | ^1.11.0 | ASCII art banner |
| `marked` | ^18.0.4 | Markdown parser |
| `marked-terminal` | ^7.3.0 | Markdown terminal renderer |
| `diff` | ^9.0.0 | Unified diff generation |
| `dotenv` | ^17.4.2 | `.env` file loading |
| `docx` | ^9.19.0 | Structured Word (`.docx`) document creation |
| `exceljs` | ^4.4.0 | Styled multi-sheet Excel (`.xlsx`) read/create/edit |
| `pptxgenjs` | ^4.0.1 | Structured 16:9 PowerPoint (`.pptx`) deck generation |
| `pdf-lib` | ^1.17.1 | PDF creation, merge, split, rotate, watermark & AcroForms |
| `unpdf` | ^3.1.0 | Serverless/Bun-native PDF text, metadata & form extraction |
| `jszip` | ^3.10.2 | Pure-JS OOXML ZIP inspection & surgical XML mutation |
| `fast-xml-parser` | ^5.12.1 | Safe XML parsing for OOXML document metadata |

### Dev

| Package | Version | Purpose |
|---------|---------|---------|
| `@types/bun` | latest | Bun type definitions |
| `@types/marked-terminal` | ^6.1.1 | `marked-terminal` type definitions |
| `@types/node` | ^25.9.1 | Node.js type definitions |

### Peer

| Package | Version | Purpose |
|---------|---------|---------|
| `typescript` | ^5 | TypeScript compiler |

### Optional

| Package | Purpose |
|---------|---------|
| `keytar` | OS keychain access for sandbox credentials |

---

## 17. Roadmap

- [x] ~~Streaming token output~~ — implemented in v0.1.2
- [x] ~~Direct prompt argument~~ — `astra "goal"` runs Agent Mode (`--auto` uses intent router)
- [x] ~~Layered JSON/JSONC configuration~~ — `astra.json` / `astra.jsonc` (`config/`)
- [x] ~~Sandbox mode~~ — implemented in v0.1.3 (`openrouter/free` + OpenRouter fallback)
- [x] ~~Session store cache~~ — implemented in v0.1.3 (with exit flush)
- [x] ~~Cross-platform installers~~ — implemented in v0.1.3
- [x] ~~Skills system~~ — 5 built-in skills
- [x] ~~Centralised error logger~~ — implemented with rotating file output
- [x] ~~Sandbox remote server~~ — migrated in v0.1.5
- [x] ~~Persistent action history across sessions~~ — implemented in v0.1.7
- [x] ~~Local LLM support~~ — OpenAI-compatible provider registry (`ai/providers/`), `astra setup` discovery, profiles & smart context budgeting
- [x] ~~Bun-native CDP browser control~~ — 26 tools implemented via `cdp-browser.ts` (with on-demand core subset for local models)
- [x] ~~Native Office & PDF document tools~~ — `.docx`, `.xlsx`, `.pptx`, `.pdf` create/inspect/read/surgical-edit with binary staging overlay
- [x] ~~Model Context Protocol (MCP) integration~~ — implemented in v0.1.7 (v2 client & 60s timeout)
- [x] ~~Workspace context (`ASTRA.md`)~~ — implemented in v0.1.7
- [x] ~~Dual `legacy` / `enhanced` terminal UI & Antigravity-style autonomous goals checklist~~ — differential renderer, scrollable `/` palette, multi-turn `InteractiveSessionMemory`, `GoalLifecycleCoordinator` auto-populate/auto-clear, and monotonic `[thinking]` timers
- [ ] Telegram mode
- [ ] Undo/redo support via action log replay
- [ ] Configurable tool allowlists per mode
- [ ] Per-mode model selection

---

## Appendix: Data Flow Diagrams

### Agent Mode Flow

```
User Input (goal)
    │
    ▼
┌─────────────────┐
│  ToolExecutor    │◄──── Dual Text & Binary Staging Overlays + Shell Policy
│  ActionTracker   │◄──── Append-only ActionLog[]
└────────┬────────┘
         │ agent.stream()
         ▼
┌─────────────────┐
│  ToolLoopAgent   │──── 75+ built-in + MCP tools available
│  (Vercel AI SDK) │◄──── max 50 steps
│                  │◄──── context summary (if resuming)
└────────┬────────┘
         │ tool calls (onStepFinish)
         ▼
    ┌─────────┐
    │ Terminal │──── ANSI-safe streaming + step telemetry
    └────┬────┘
         │ agent finishes
         ▼
┌─────────────────┐
│ runApprovalFlow  │◄──── pending mutations
│                  │──── "all" / "review" / "cancel"
└────────┬────────┘
         │ approved
         ▼
┌──────────────────────────┐
│ applyApprovedFromTracker  │──── mkdir + writeFileSync + rmSync + spawnSync
└────────┬─────────────────┘
         │
         ▼
    ┌──────────────────────┐
    │ finally cleanup      │──── endSession() + flushSessionStore()
    │                      │     + BrowserService.shutdown() + McpProxyManager.shutdown()
    └──────────────────────┘
```

### Multi-Agent Mode Flow

```
User selects template or builds custom workflow
    │
    ▼
┌──────────────────────────┐
│ MultiAgentOrchestrator    │
│  ├─ AgentPoolManager     │──── registers N agents
│  ├─ MessageBroker        │──── pub-sub for collaborative mode
│  └─ Shared ActionTracker  │
└────────┬─────────────────┘
         │ strategy.dispatch()
         ▼
┌──────────────────────────────────────────────────────┐
│ Sequential: for each agent → executeAgent()           │
│ Parallel: batch Promise.allSettled(executeWithTimeout)│
│ Hierarchical: coordinator first, then specs           │
│ Collaborative: round-robin + MessageBroker            │
│ DAG: dependency scheduling + failure propagation      │
└────────┬─────────────────────────────────────────────┘
         │ each agent:
         ▼
┌─────────────────────┐
│ createExecutorForAgent│──── role-based permissions
│ filterToolsForAgent  │──── role-based tool subset
│ getModelForAgent     │──── per-agent model override
│ ToolLoopAgent        │──── maxSteps (role-dependent)
└────────┬────────────┘
         │
         ▼
┌──────────────────────────┐
│ runMultiAgentApprovalFlow │◄──── per-agent tracker groups
└────────┬─────────────────┘
         │ each executor.applyApprovedFromTracker()
         ▼
    ┌──────────────────────┐
    │ Applied & Cleaned Up  │──── endMultiSession() + flushSessionStore() + MCP shutdown
    └──────────────────────┘
```

### Sandbox Mode Flow

```
User runs: astra sandbox
    │
    ▼
┌──────────────────────┐
│ 1. Health check      │──── GET /health → 200 OK?
│ 2. Generate token    │──── randomBytes(32).toString("hex")
│ 3. Bootstrap         │──── POST /bootstrap { authToken }
│ 4. Validate key      │──── sanitizeApiKey(data.key)
│ 5. Store credentials │──── OS keychain (or encrypted file)
│    - API key         │     ├─ sandbox-api-key
│    - Auth token      │     ├─ sandbox-auth-token
│    - Signing secret  │     └─ sandbox-signing-secret
│ 6. Enable flag       │──── ASTRA_SANDBOX_ENABLED=true
└──────────────────────┘
    │
    ▼
Subsequent AI calls (getAgentModel):
    │
    ▼
┌──────────────────────┐
│ getSandboxApiKey()   │
│ 1. Check keychain    │───(missing + OPENROUTER_API_KEY set)──► Warn & fall back
│ 2. Check mem cache   │──── 5-min TTL                           to standard OpenRouter
│ 3. Fetch from server │──── GET /api/key (HMAC-signed)
│    + validate        │
│    + cache + store   │
└──────────────────────┘
    │
    ▼
Use key for OpenRouter API calls with openrouter/free (SANDBOX_MODEL)
```

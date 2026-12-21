<div align="center">

# ✨ Astra

**Your secure, browser-aware AI pair programmer — right inside your terminal.**

[![npm version](https://img.shields.io/npm/v/astrabot?style=flat-square&logo=npm)](https://www.npmjs.com/package/astrabot)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Bun](https://img.shields.io/badge/runtime-bun-black?style=flat-square&logo=bun)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)

</div>

---

## Table of Contents

- [What Is Astra?](#what-is-astra)
- [Features](#features)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Local LLMs](#local-llms)
- [Configuration](#configuration)
- [Commands](#commands)
- [Interaction Modes](#interaction-modes)
- [Tool System](#tool-system)
- [Staging & Approval Pipeline](#staging--approval-pipeline)
- [Session Management](#session-management)
- [Multi-Agent Orchestration](#multi-agent-orchestration)
- [Sandbox Mode](#sandbox-mode)
- [Skills System](#skills-system)
- [Example Walkthroughs](#example-walkthroughs)
- [Project Structure](#project-structure)
- [Dependencies](#dependencies)
- [Roadmap](#roadmap)
- [License](#license)
- [Easter Eggs & Fun](#easter-eggs--fun)

---

## What Is Astra?

Astra is a **secure, browser-aware AI pair programmer** that lives in your terminal. Point it at your codebase, give it a goal, and it autonomously reads files, makes surgical edits, runs commands, browses the web, and controls a browser — all gated behind an interactive **staging-and-approval pipeline** that ensures no file is ever written without your sign-off.

Built on [Bun](https://bun.sh) and Vercel AI SDK v6, Astra supports **[Local LLMs](#local-llms)** (Ollama, Unsloth, llama.cpp, LM Studio, vLLM), **[OpenRouter](https://openrouter.ai)** frontier models, and **Sandbox Mode**. Whether you are fixing a bug across a dozen files, scraping or automating a live website, or coordinating a team of specialized AI agents, Astra gives you full control without locking you into a single workflow.

| Mode | Purpose | File Mutations? |
|------|---------|:---------------:|
| **Auto** | Smart intent router — picks the right mode for your request automatically | Depends on route |
| **Agent** | Autonomous multi-step code modifications with browser control | ✅ (staged) |
| **Ask** | Read-only Q&A and deep analysis of your codebase | ❌ (except optional save) |
| **Plan** | Structured step-by-step planning with selective execution | ✅ (staged) |
| **Multi-Agent** | Multiple AI specialists working in parallel or sequence | ✅ (staged) |

---

## Features

- **Five interaction modes** — Auto, Agent, Ask, Plan, and Multi-Agent
- **Local & Cloud LLMs (`ai/providers/`)** — First-class local runtime support (Ollama, Unsloth Studio/CLI, llama.cpp, LM Studio, vLLM, and custom OpenAI-compatible URLs) alongside OpenRouter Standard Mode and Sandbox Mode, with saved profiles (`astra profile use <name>`) and automatic fallback/fast-fail error hints
- **65+ built-in tools** — filesystem, shell, git, UI design/components, web research, project intelligence, Playwright browser automation (26 tools), session history, and MCP
- **Native browser control** — full Playwright integration (26 tools) for navigation, history, form filling, clicking, typing, key presses, waiting, scrolling, viewport sizing, screenshots, tab management, and JavaScript evaluation
- **Model Context Protocol (MCP)** — load stdio MCP servers from `~/.astra/mcp.json` and `.astra/mcp-config.json` and expose their tools dynamically with 60s timeout protection
- **Layered JSON/JSONC & `.env` config** — `astra.json` / `astra.jsonc` merging across defaults, global, custom, project, and inline sources with `{env:VAR}` and `{file:path}` substitution
- **Workspace conventions (`ASTRA.md`)** — drop an `ASTRA.md` rules file in your workspace root; all agents load and follow it automatically
- **Surgical file editing** — agents prefer minimal, targeted edits (`replace_in_file`, `insert_at_line`, `append_to_file`) over full rewrites to keep token usage low
- **Loop detection** — runtime warning when an agent calls the same tool with identical inputs repeatedly, prompting human intervention
- **Streaming output** — real-time text generation with ANSI-safe terminal updates and live token telemetry (↑input / ↓output, tok/s)
- **Staging-first mutations** — no file is written or deleted without your explicit approval
- **Per-file diff review** — granular approval flow with unified diffs
- **Persistent sessions** — stored to disk with fast local summaries, flushed immediately on exit, and auto-resumed on interruption
- **Multi-agent orchestration** — 5 strategies (Sequential, Parallel, Hierarchical, Collaborative, DAG), 5 agent roles, 6 pre-built workflow templates
- **Sandbox mode** — secure execution environment (`openrouter/free`) with OS keychain credential storage, HMAC-signed communication, and graceful fallback to standard `OPENROUTER_API_KEY` if sandbox credentials are missing
- **Skills system** — 5 built-in skills discoverable by agents (code-review, documentation, git-workflow, project-setup, test-runner)
- **Web research** — search (Firecrawl or DuckDuckGo fallback), crawl (Firecrawl or direct `fetch` fallback), and URL fetch
- **Rich terminal UI** — interactive prompts, markdown rendering, animated ASCII banner, colored logging
- **Cross-platform installers** — automated setup for Linux/macOS and Windows
- **Persistent action history** — all approved actions logged to `~/.astra/history/actions.jsonl` with session ID, workspace path, and timestamps

---

## Prerequisites

| Requirement | Version | Purpose |
|-------------|---------|---------|
| [Bun](https://bun.sh) | >= 1.0.0 | JavaScript/TypeScript runtime |
| LLM Provider | — | **Local LLM server** (Ollama, Unsloth, llama.cpp, LM Studio, vLLM), **[OpenRouter](https://openrouter.ai) API key**, or built-in **Sandbox** |
| [Firecrawl](https://www.firecrawl.dev/) API key | — | Web search and crawling (**optional**) |

> **Note:** Astra runs on **Bun**, not Node.js. npm/npx are used only for package distribution.

---

## Installation

### Option 1: Cross-Platform Installer (Recommended)

**Linux / macOS:**
```bash
bash install/install.sh
```

**Windows:**
```cmd
install\install.bat
```

Both scripts handle PATH configuration and guide you to run `astra setup` afterward.

### Option 2: Install Globally via npm

```bash
npm install -g astrabot
astra --version
```

Update: `npm update -g astrabot` · Uninstall: `npm uninstall -g astrabot`

### Option 3: Run Directly with npx (No Installation)

```bash
npx astrabot setup
npx astrabot wakeup
npx astrabot "explain how this works"
```

### Option 4: Install from Source

```bash
git clone https://github.com/OneDev-Harsh/astra-cli.git
cd astra-cli
bun install
bun run index.ts setup
```

---

## Quick Start

```bash
# 1. Install
npm install -g astrabot

# 2. Run interactive setup (choose Local LLM, Standard OpenRouter, or Sandbox)
astra setup
# Or jump straight into Local LLM auto-discovery & verification:
astra local setup

# 3. Navigate to your project
cd /path/to/your/project

# 4. Use it
astra wakeup                          # Interactive menu
astra "fix the bug in store.ts"       # Direct Agent Mode execution
astra --auto "explain how this works" # Route automatically via Auto Mode
```

---

## Local LLMs

Run Astra 100% locally and privately with **zero cloud API keys required**. `astra setup` (→ **Local LLM**) and `astra local` auto-discover running local servers on `127.0.0.1` in under a second, let you pick a loaded model with one tap, and verify Time-To-First-Token (`TTFT`).

### Supported Backends & Quick Start

| Backend | Default Endpoint | Quick Start | Notes |
|---------|------------------|-------------|-------|
| **Ollama** | `http://127.0.0.1:11434/v1` | `ollama serve` | Auto-discovers `/api/tags` models |
| **Unsloth Studio / CLI** | `http://127.0.0.1:8888/v1` | `unsloth studio` | Detects Bearer auth (`401`) & stores `ASTRA_LOCAL_API_KEY` securely in `.env` |
| **llama.cpp (`llama-server`)** | `http://127.0.0.1:9931/v1` | `llama-server -m <model.gguf> --jinja` | Pass `--jinja` for reliable tool calling; also probes `:8080` |
| **LM Studio** | `http://127.0.0.1:1234/v1` | Local Server → Start | Uses currently loaded OpenAI-compatible model |
| **vLLM** | `http://127.0.0.1:8000/v1` | `vllm serve <model>` | Supports custom context & thinking flags |
| **Custom OpenAI-Compatible** | User URL | — | Auto-normalizes base URLs to `/v1`; optional Bearer token |

### Managing Profiles & One-Off Overrides

Local and cloud setups are stored cleanly in `~/.astra/astra.json` under `profiles`:

```bash
astra local setup                     # Fast auto-discovery setup wizard
astra local status                    # Diagnostics & live TTFT check (alias: astra doctor)
astra local models                    # List models on the active local server
astra profile list                    # View all saved profiles
astra profile use local-ollama        # Switch to a saved local profile
astra profile use openrouter          # Switch back to OpenRouter without deleting local profiles
```

Per-run overrides (highest precedence):

```bash
astra --provider ollama --model qwen3.5:9b "refactor logger.ts"
astra --profile local-llamacpp --no-think --tool-profile full "open localhost:3000"
```

- **Smart Tool Profiles & Context Budgeting**: Local endpoints default to `toolProfile: "core"` unless `contextWindow >= 32768` or `--tool-profile full` is set. `"core"` narrows the prompt to 14 essential coding tools (plus connected MCP servers), compacts injected `ASTRA.md`/session context, bounds oversized tool outputs (`4.5K`–`10K` chars), and automatically attaches **10 essential Playwright browser tools** (or UI design tools) on demand whenever a prompt requests browser automation or UI generation. OpenRouter and Sandbox default to `"full"`.
- **Reasoning Hygiene & Diagnostics**: `<think>...</think>` tags are extracted cleanly via AI SDK middleware (`extractReasoningMiddleware`), `finishReason: "length"` early stops warn clearly, and HTTP `400` context-length or template errors fail fast with remediation hints; pass `--no-think` (`thinking: "off"`) to disable thinking tokens.
- **Ollama Context Length Tip (8GB VRAM GPUs)**: Because Ollama's `/v1/chat/completions` endpoint ignores per-request `num_ctx`, start Ollama with `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, and `OLLAMA_CONTEXT_LENGTH=16384` (or `8192`) for smooth multi-step agent runs, verifying `100% GPU` via `ollama ps`.

---

## Configuration

Astra combines **environment variables** (`~/.astra/.env`) for secrets and legacy overrides with a **layered JSON/JSONC config system** (`astra.json` / `astra.jsonc`) validated against [config/astra.schema.json](config/astra.schema.json).

### Layered Config Precedence (`astra.json` / `astra.jsonc`)

Sources are deep-merged in order (later wins per key; arrays replace earlier values):

1. Built-in defaults (`DEFAULT_CONFIG`)
2. Global config (`~/.astra/astra.json`)
3. Custom config (`$ASTRA_CONFIG` file path)
4. Project config (`astra.json` or `astra.jsonc`, walked up to the nearest `.git` root)
5. Inline JSON/JSONC (`$ASTRA_CONFIG_CONTENT`)

Values inside JSON/JSONC configs support `{env:VAR}` and `{file:path}` (relative to the config file or `~`-expanded) substitution. Run `migrateLegacyEnv()` or edit `~/.astra/astra.json` cleanly without copying API keys out of `.env`.

### Required (Standard Mode)

| Variable | Description | Example |
|----------|-------------|---------|
| `OPENROUTER_API_KEY` | OpenRouter API key | `sk-or-v1-abc123...` |
| `OPENROUTER_DEFAULT_MODEL` | Default model identifier (or `model` in `astra.json`) | `anthropic/claude-3.5-sonnet` |

> **Tip:** You can also use `astra sandbox` instead of supplying your own OpenRouter key.

### Optional Environment Overrides

| Variable | Description | Example |
|----------|-------------|---------|
| `ASTRA_PROFILE` | Activate a named profile from `astra.json` for this run | `local-ollama` |
| `ASTRA_PROVIDER` | Override active provider (`openrouter`, `sandbox`, `ollama`, etc.) | `ollama` |
| `ASTRA_MODEL` | Override model identifier across any active provider | `qwen3.5:9b` |
| `ASTRA_LOCAL_BASE_URL` | Override local OpenAI-compatible server base URL | `http://127.0.0.1:11434/v1` |
| `ASTRA_LOCAL_MODEL` | Override local model identifier | `qwen3.5:9b` |
| `ASTRA_LOCAL_API_KEY` | Optional Bearer token for local servers (`"{env:ASTRA_LOCAL_API_KEY}"`) | `sk-unsloth-...` |
| `ASTRA_TOOL_PROFILE` | Override tool profile (`auto`, `full`, `core`) | `core` |
| `FIRECRAWL_API_KEY` | Enables `web_search` and `web_crawl` via Firecrawl SDK | `fc-abc123...` |
| `SKILLS_DIRS` | Semicolon-separated paths to custom skill directories | `/path/to/skills;/another/dir` |
| `ASTRA_CONFIG_DIR` | Override the global `~/.astra` directory path | `/tmp/astra-home` |
| `ASTRA_CONFIG` | Path to a custom `astra.json` / `astra.jsonc` overlay | `./custom.astra.jsonc` |
| `ASTRA_CONFIG_CONTENT` | Inline JSON/JSONC configuration override | `{"model":"openrouter/free"}` |
| `ASTRA_SANDBOX_ENABLED` | Set to `true` when sandbox mode is active | `true` |

### Retry Configuration

Explicit `retry` settings in `astra.json` take precedence over `ASTRA_*` env vars, which override `DEFAULT_CONFIG`:

| Variable | Default | Description |
|----------|---------|-------------|
| `ASTRA_AGENT_RETRY_ENABLED` | `true` | Enable automatic retry for agent AI calls |
| `ASTRA_AGENT_RETRY_MAX` | `3` | Maximum retry attempts for agent calls |
| `ASTRA_AGENT_RETRY_PROGRESS` | `true` | Show retry progress in the terminal |
| `ASTRA_MULTI_RETRY_ENABLED` | `true` | Enable retry for multi-agent steps |
| `ASTRA_MULTI_RETRY_MAX` | `2` | Maximum retry attempts for multi-agent steps |
| `ASTRA_MULTI_RETRY_BACKOFF` | `2` | Backoff multiplier for multi-agent retries |

### File Locations

| Path | Purpose |
|------|---------|
| `~/.astra/.env` | Environment variables (API keys, model, sandbox flag, legacy settings) |
| `~/.astra/astra.json` | Global JSON/JSONC configuration |
| `./astra.json` / `./astra.jsonc` | Workspace-level JSON/JSONC configuration |
| `~/.astra/mcp.json` | Global stdio MCP server registry |
| `.astra/mcp-config.json` | Workspace-level MCP server overrides |
| `~/.astra/sessions/index.json` | Session store (persisted conversation history) |
| `~/.astra/sessions/<session-id>.json` | Individual session action logs |
| `~/.astra/.secure/sandbox.enc` | Encrypted sandbox credentials (if OS keychain unavailable) |
| `~/.astra/logs/astra.log` | Rotating error log file (5 MiB max, 3 backups) |
| `~/.astra/history/actions.jsonl` | Persistent action history log (JSONL, all approved actions across sessions) |

### Setup Wizard

```bash
astra setup
```

Shows your current active provider/model and offers a top-level choice between **Local LLM** (with instant auto-discovery across Ollama, Unsloth, llama.cpp, LM Studio, and vLLM), **Standard Mode (OpenRouter)**, **Sandbox Mode**, or **Keep Current Provider** (updating only optional Firecrawl and skills settings cleanly without clobbering existing credentials or saved profiles).

---

## Commands

### `astra` (Default & Flags)

```bash
astra [options] [prompt...]
```

- **With prompt (`astra "fix the bug in store.ts"`)** — runs **Agent Mode** directly.
- **`-a, --auto`** — routes the prompt automatically via **Auto Mode** intent classification (`astra --auto "explain how this works"`).
- **`-m, --mode <mode>`** — targets a specific mode directly (`agent`, `ask`, `plan`, `multi`, `auto`).
- **`--profile <name>`** — activates a named profile from `astra.json` for this run.
- **`--provider <provider>`** — overrides the provider (`openrouter`, `sandbox`, `ollama`, `unsloth`, `llama-cpp`, `lmstudio`, `vllm`, `openai-compatible`).
- **`--model <model>`** — overrides the model identifier for this run.
- **`--base-url <url>`** — overrides the OpenAI-compatible local base URL for this run.
- **`--no-think`** — disables thinking/reasoning output on local models for this run.
- **`--tool-profile <profile>`** — forces `auto`, `core`, or `full` tool registration.
- **Without prompt or flags (`astra`)** — opens the interactive `wakeup` menu.

### Local LLM & Profile Commands

```bash
astra local               # Alias for 'astra local setup' (streamlined auto-discovery setup)
astra local setup         # Interactive local server scan, model selection & TTFT verification
astra local status        # Check active provider health, discover servers, and measure TTFT (alias: astra doctor)
astra local models        # List models reported by the active or detected local server(s)
astra profile list        # List saved profiles and active provider configuration
astra profile use <name>  # Switch to a saved profile (or 'openrouter' / 'sandbox')
astra profile remove <name> # Remove a saved profile from ~/.astra/astra.json
```

### Mode Subcommands

```bash
astra agent [prompt...]   # Autonomous coding & browser automation
astra ask [prompt...]     # Read-only codebase Q&A
astra plan [prompt...]    # Structured planning & selective step execution
astra multi [prompt...]   # Multi-agent orchestration
astra auto [prompt...]    # Auto Mode intent router
```

### `astra wakeup`

Launches the interactive menu with animated ASCII banner. Checks for interrupted sessions and offers to resume before showing mode options.

### `astra setup`

Interactive configuration wizard. See [Configuration](#configuration).

### `astra sandbox`

Activates sandbox mode — a secure execution environment (`openrouter/free`) with OS keychain credential storage and HMAC-signed server communication.

### `astra reset`

Purges **all** stored configurations, sessions, and credentials from `~/.astra/`. Requires explicit confirmation.

---

## Interaction Modes

### Auto Mode

An LLM-based intent classifier that routes your request to the best mode:

```
"fix the bug in store.ts"          → agent
"explain how this app works"       → ask
"design a new authentication system" → plan
"run a security audit"             → multi
```

Falls back to `agent` on classification failure. The original prompt is forwarded to the selected mode.

### Agent Mode

The primary autonomous coding mode. The agent has full tool access and performs multi-step file modifications, shell commands, and web research. All mutations are staged and presented for approval with diffs. Up to 50 tool-calling steps per run.

### Ask Mode

Read-only Q&A. The agent can read files, search the codebase, and browse the web, but cannot modify files (except optionally saving the response as `.md`). Up to 25 steps.

### Plan Mode

Breaks a high-level goal into a structured plan (1–20 steps) with complexity ratings. You select which steps to execute; each runs as an independent agent. All changes are batched for a single approval review.

### Multi-Agent Mode

Coordinates multiple AI agents working together. The LLM analyzes your goal and either selects a pre-built template or designs a custom agent team. Supports 5 orchestration strategies and per-agent model overrides.

---

## Tool System

Astra exposes **65+ built-in tools** (39 core/dev/UI/web/MCP tools, 26 Playwright browser tools, 3 session tools, plus `web_crawl` and any dynamically connected MCP server tools):

### File System

| Tool | Description | Mutates? |
|------|-------------|:--------:|
| `read_file` | Read a text file (overlay-aware) | ❌ |
| `read_multiple_files` | Read multiple files in one call (overlay-aware) | ❌ |
| `create_file` | Stage creation of a new file | ✅ |
| `modify_file` | Stage a full-file replacement | ✅ |
| `delete_file` | Stage deletion of a file | ✅ |
| `create_folder` | Stage creation of a directory tree | ✅ |
| `list_files` | List files and directories | ❌ |
| `search_files` | Find files matching a glob pattern (with optional content filter) | ❌ |
| `analyze_codebase` | Summarize project structure | ❌ |
| `grep` | Search file contents by text query | ❌ |
| `replace_in_file` | Replace text inside a file (supports `replaceAll`) | ✅ |
| `append_to_file` | Append content to a file | ✅ |
| `insert_at_line` | Insert content at a specific line | ✅ |

### Shell & Execution

| Tool | Description | Mutates? |
|------|-------------|:--------:|
| `run_command` | Run a command synchronously | ❌ |
| `run_background_command` | Start a long-running detached process | ❌ |
| `execute_shell` | Queue a command for post-approval execution | ✅ |
| `run_tests` | Run the project's test suite | ❌ |
| `run_test_file` | Run a specific test file | ❌ |
| `lint_project` | Run linting | ❌ |
| `format_project` | Run formatting | ❌ |

### Git

| Tool | Description |
|------|-------------|
| `git_status` | Get `git status --short` |
| `git_diff` | Get `git diff` (optionally staged) |
| `git_log` | Get recent commits |

### Project Intelligence & UI

| Tool | Description |
|------|-------------|
| `detect_framework` | Detect framework from `package.json` |
| `read_package_json` | Read and summarize `package.json` |
| `query_global_design_system` | Query UI/UX design palettes, typography, charts, landing, and guideline datasets |
| `fetch_premium_ui_component` | Stage & install official `shadcn/ui` components |

### Web

| Tool | Description | Requires |
|------|-------------|----------|
| `web_search` | Search the web (title/url/snippet) | Firecrawl key or DuckDuckGo fallback |
| `web_crawl` | Scrape a URL into markdown or readable text | Firecrawl key or direct `fetch` fallback |
| `fetch_url` | HTTP GET, returns response body | — |

### Planning

| Tool | Description |
|------|-------------|
| `create_plan` | Create a task execution plan |
| `get_plan` | Retrieve the current plan |

### Staging

| Tool | Description |
|------|-------------|
| `show_pending_changes` | Display all staged operations |
| `discard_changes` | Discard all staged operations |

### Skills

| Tool | Description |
|------|-------------|
| `list_skills` | List `SKILL.md` files from skill directories |
| `read_skill` | Read a specific `SKILL.md` file |

### Session

| Tool | Description |
|------|-------------|
| `session_status` | Check recent session history |
| `session_search` | Search previous sessions by keyword |
| `session_resume_context` | Get full context of a previous session |

### Browser Automation (Playwright — 26 Tools)

| Category | Tools |
|----------|-------|
| Navigation | `browser_navigate`, `browser_go_back`, `browser_go_forward`, `browser_reload` |
| Inspection & Capture | `browser_snapshot`, `browser_get_text`, `browser_get_html`, `browser_take_screenshot` |
| Interaction | `browser_click`, `browser_type`, `browser_press_key`, `browser_hover`, `browser_select`, `browser_checkbox`, `browser_fill_form` |
| Waiting & Scrolling | `browser_wait`, `browser_wait_for_element`, `browser_wait_for_url`, `browser_scroll`, `browser_scroll_to_element` |
| Tabs, Viewport & JS | `browser_new_tab`, `browser_switch_tab`, `browser_list_tabs`, `browser_set_viewport`, `browser_evaluate`, `browser_close` |

### Model Context Protocol (MCP)

| Tool | Description |
|------|-------------|
| `list_mcp_servers` | List configured stdio MCP servers |
| `add_mcp_server` | Add/configure a new MCP server |
| `remove_mcp_server` | Remove a configured MCP server |
| `invoke_mcp_tool` | Execute a tool on a connected MCP server |

---

## Staging & Approval Pipeline

No mutation ever touches disk without explicit user consent.

```
Agent calls mutation tool (create_file, modify_file, etc.)
    │
    ▼
┌──────────────────────────────┐
│ 1. Path safety validation    │  ← Must be within workspace root
│ 2. Exclude pattern check     │  ← node_modules, .git, etc. blocked
│ 3. File size check           │  ← Max 1 MB for reads
│ 4. Stage in memory overlay   │  ← Map<string,string> + Set<string>
│ 5. Log to ActionTracker      │  ← Append-only audit trail
└──────────────────────────────┘
    │
    ▼
Agent finishes → Approval Flow
    │
    ├─ "Approve and apply all"
    ├─ "Review one by one"  ← per-file with diffs
    └─ "Cancel"             ← all discarded
    │
    ▼ (if approved)
┌──────────────────────────────┐
│ applyApprovedFromTracker()   │
│ 1. Create folders            │
│ 2. Write/delete files        │
│ 3. Execute queued shell cmds │
└──────────────────────────────┘
```

Diffs use unified format with 3 lines of context. Large diffs are truncated for readability.

---

## Session Management

- **Persistent storage** — sessions saved to `~/.astra/sessions/index.json` with fast local summaries generated synchronously on exit
- **In-memory cache** — debounced disk writes (500ms) with synchronous `flushSessionStore()` on exit so the CLI yields back control immediately
- **Auto-resume** — interrupted sessions detected on startup and offered for resumption
- **3-tier resume priority** — explicit ID → interrupted in same workspace → keyword overlap ≥30%
- **Rich context on resume** — goals, summary, pending files, action counts, recent transcript

---

## Multi-Agent Orchestration

### Strategies

| Strategy | Behavior |
|----------|----------|
| **Sequential** | Agents run one after another; each sees previous outputs |
| **Parallel** | Agents run simultaneously in configurable `Promise.allSettled` batches |
| **Hierarchical** | Coordinator plans, then specialists execute |
| **Collaborative** | Agents take turns; outputs broadcast via MessageBroker |
| **DAG** | Agents run when dependencies are satisfied; cycle detection & failure propagation included |

### Agent Roles

| Role | Permissions | Max Steps | Tools |
|------|------------|:---------:|:-----:|
| `researcher` | Read-only | 30 | 16 |
| `implementer` | Full read/write/execute | 50 | 24 |
| `reviewer` | Read + execute (no writes) | 25 | 14 |
| `coordinator` | Read-only + planning | 20 | 8 |
| `custom` | Configurable | 30 | Variable |

### Workflow Templates

| Template | Agents | Strategy |
|----------|--------|----------|
| **Code Review** | Researcher → Implementer → Reviewer | Sequential |
| **Feature Development** | Coordinator → Backend + Frontend → QA | DAG |
| **Bug Fixing** | Debug → Fix → Test | Sequential |
| **Collaborative Research** | Researcher 1 + 2 + 3 | Parallel |
| **Security Audit** | Scanner → Static + Dependency Auditor → Report | DAG |
| **Full-Stack Feature** | Architect → DB + API + UI Dev → Integration Tester | DAG |

---

## Sandbox Mode

A secure, self-contained execution environment:

- **One-click activation** — `astra sandbox`
- **OS keychain storage** — API keys stored in macOS Keychain, Windows Credential Vault, or Linux Secret Service, with AES-256-GCM encrypted file fallback
- **HMAC-signed requests** — SHA-256 HMAC with timestamps for replay protection
- **Default model** — Uses `openrouter/free`
- **Remote server** — `https://astra-server-oh6s.onrender.com`
- **Graceful fallback** — If sandbox credentials are missing while `OPENROUTER_API_KEY` is configured, Astra logs a warning and falls back to standard OpenRouter configuration instead of crashing

---

## Skills System

Five built-in skills discoverable by agents via `list_skills` and `read_skill`:

| Skill | Description |
|-------|-------------|
| **code-review** | Structured code review checklist (quality, security, testing) |
| **documentation** | Standards for README, CHANGELOG, and TSDoc comments |
| **git-workflow** | Branch naming, conventional commits, pre-commit checklist |
| **project-setup** | Development environment setup guide |
| **test-runner** | Test execution patterns and result interpretation |

Skills are loaded from (in order): workspace `.skills/`, built-in `.skills/`, custom paths via `SKILLS_DIRS`, `~/.cursor/skills-cursor/`, and `~/.claude/skills/`.

---

## Project Structure

```
astrabot/
├── index.ts                        # CLI entry point (Commander)
├── package.json                    # Package config
├── tsconfig.json                   # TypeScript config
├── bun.lock                        # Bun lockfile
├── ASTRA.md                        # Workspace context conventions loaded by agents
├── bin/astra                       # Binary entry point (#!/usr/bin/env bun)
│
├── .astra/
│   └── mcp-config.json             # Default workspace MCP server config
│
├── install/                        # Cross-platform installer scripts
│   ├── README.md                   # Installer documentation
│   ├── install.sh                  # Linux/macOS
│   └── install.bat                 # Windows
│
├── config/                         # Layered JSON/JSONC configuration
│   ├── index.ts                    # Public config API
│   ├── types.ts                    # AstraConfig schema & defaults
│   ├── loader.ts                   # Merging, precedence, legacy migration
│   ├── variables.ts                # {env:VAR} and {file:path} substitution
│   ├── schema.ts                   # Validation & JSON schema helper
│   ├── astra.schema.json           # JSON schema for editor autocomplete
│   └── *.test.ts                   # Config unit tests
│
├── ai/                             # AI provider registry & configuration
│   ├── index.ts                    # Public API re-exports
│   ├── ai.config.ts                # Backward-compatible model cache facade
│   ├── config-loader.ts            # ~/.astra/.env management & retry precedence
│   ├── auto-retry.ts               # AI call retry wrapper
│   ├── retry-prompt.ts             # Manual retry prompt
│   ├── sandbox-config.ts           # Sandbox activation & HMAC signing
│   ├── secure-storage.ts           # Encrypted credential storage
│   ├── *.test.ts                   # AI config unit tests
│   └── providers/                  # Scalable AI SDK v6 provider registry
│       ├── index.ts                # Barrel exports
│       ├── types.ts                # ProviderAdapter, LocalProviderError, types
│       ├── presets.ts              # Local backend presets & URL normalizer
│       ├── local-openai.ts         # @ai-sdk/openai-compatible adapter + middleware
│       ├── local-discovery.ts      # Parallel localhost discovery & TTFT checks
│       ├── openrouter.ts           # OpenRouter adapter
│       ├── sandbox.ts              # Sandbox adapter + fallback
│       ├── registry.ts             # 5-tier precedence resolver & model cache
│       └── *.test.ts               # Local adapter, discovery & registry tests
│
├── core/                           # Core utilities
│   ├── logger.ts                   # Centralised error logger (rotating file)
│   └── retry/                      # Retry engine
│       ├── index.ts                # Re-exports
│       ├── retry-config.ts         # ErrorCategory enum, RetryConfig, presets
│       ├── retry-engine.ts         # withRetry(), RetryPresets
│       ├── error-classifier.ts     # Error classification
│       └── error-classifier.test.ts
│
├── tui/                            # Terminal UI
│   ├── terminal-md.ts              # Markdown-to-terminal rendering
│   ├── spinner.ts                  # ANSI-safe streaming spinner
│   ├── spinner.test.ts             # Spinner & truncation tests
│   └── wakeup.ts                   # ASCII banner & mode selector
│
├── modes/                          # Interaction modes
│   ├── cli.ts                      # CLI mode loop
│   ├── auto.ts                     # Auto mode (intent classifier)
│   ├── local-setup.ts              # Streamlined Local LLM auto-discovery wizard
│   ├── setup-state.ts              # Non-destructive provider/profile switching state
│   ├── setup.ts                    # Top-level setup wizard (Local / OpenRouter / Sandbox)
│   ├── setup.test.ts               # Provider-switching & setup state tests
│   ├── stream-helpers.ts           # Shared reasoning/text stream & hint helper
│   ├── agent/                      # Agent mode
│   │   ├── types.ts                # ActionType, ActionLog, AgentConfig
│   │   ├── action-tracker.ts       # Append-only action log
│   │   ├── agent-tools.ts          # 39 Vercel AI SDK tools
│   │   ├── browser-service.ts      # Playwright browser manager
│   │   ├── browser-tools.ts        # 26 Playwright-based browser tools
│   │   ├── tool-executor.ts        # Staging overlay + implementations
│   │   ├── diff-view.ts            # Unified diff generation
│   │   ├── approval.ts             # Approval flow
│   │   ├── orchestrator.ts         # Full agent lifecycle
│   │   └── *.test.ts               # Browser & executor unit tests
│   ├── ask/                        # Ask mode (read-only Q&A)
│   │   └── orchestrator.ts
│   ├── plan/                       # Plan mode
│   │   ├── types.ts                # PlanStep, Plan interfaces
│   │   ├── planner.ts              # LLM-structured planning
│   │   ├── selection.ts            # Step selection UI
│   │   ├── web-tools.ts            # Firecrawl / fallback web tools
│   │   └── orchestrator.ts         # Plan → select → execute → approve
│   ├── mcp/                        # Model Context Protocol
│   │   ├── manager.ts              # MCP v2 client and server proxy manager
│   │   └── manager.test.ts         # MCP lifecycle & stdio server tests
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
├── session/                        # Session management
│   ├── index.ts                    # Re-exports
│   ├── store.ts                    # JSON file store (atomic writes)
│   ├── session-manager.ts          # Lifecycle & auto-resume
│   ├── session-context.ts          # Context summary for resumption
│   ├── session-tools.ts            # session_status, search, resume
│   ├── session-cache.ts            # In-memory cache (debounced writes)
│   ├── action-history.ts           # Persistent cross-session action log
│   └── project-context.ts          # Workspace ASTRA.md context loader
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

## Dependencies

### Runtime

| Package | Version | Purpose |
|---------|---------|---------|
| `ai` | ^6.0.209 | Vercel AI SDK core & `ToolLoopAgent` |
| `@ai-sdk/mcp` | ^2.0.0 | MCP client & stdio transport |
| `@ai-sdk/openai-compatible` | ^2.0.96 | Local OpenAI-compatible runtime provider adapter |
| `@modelcontextprotocol/sdk` | ^1.29.0 | Model Context Protocol SDK |
| `@openrouter/ai-sdk-provider` | ^2.9.0 | OpenRouter LLM provider |
| `@clack/prompts` | ^1.4.0 | Interactive terminal prompts |
| `@clack/core` | ^1.3.1 | Core terminal prompt primitives |
| `@mendable/firecrawl-js` | ^4.25.1 | Web search and crawling |
| `playwright` | ^1.61.1 | Browser automation engine |
| `commander` | ^15.0.0 | CLI argument parsing |
| `chalk` | ^5.6.2 | Terminal string styling |
| `figlet` | ^1.11.0 | ASCII art banner |
| `ink` | ^7.1.1 | Terminal React renderer dependency |
| `react` | ^19.2.8 | React runtime for Ink |
| `marked` | ^18.0.4 | Markdown parser |
| `marked-terminal` | ^7.3.0 | Markdown terminal renderer |
| `diff` | ^9.0.0 | Unified diff generation |
| `dotenv` | ^17.4.2 | `.env` file loading |
| `docx` | ^9.7.1 | Word document generation |
| `@types/marked-terminal` | ^6.1.1 | Type definitions for marked-terminal |
| `@types/node` | ^25.9.1 | Node.js type definitions |

### Dev

| Package | Version | Purpose |
|---------|---------|---------|
| `@types/bun` | latest | Bun type definitions |

### Peer

| Package | Version | Purpose |
|---------|---------|---------|
| `typescript` | ^5 | TypeScript compiler |

### Optional

| Package | Purpose |
|---------|---------|
| `keytar` | OS keychain access for sandbox credentials |

---

## Development

```bash
bun test              # Run all unit and smoke test suites
bun run typecheck     # Type-check with TypeScript (tsc --noEmit)
bun run build         # Bundle entrypoint into dist/
```

---

## Example Walkthroughs

The following prompts illustrate real-world usage patterns. Run `astra` (or `astra "<prompt>"` to skip the menu) and enter the goal as shown.

### 1 — Cross-file Bug Fixing

```
astra "There is a race condition in the session resumption logic. Read session/session-manager.ts and session/store.ts,
find all places where the session file is read without locking, and apply the minimal targeted fix across all files."
```

Astra will read the relevant files, locate the buggy code, apply surgical `replace_in_file` patches across multiple files, and present a per-file diff before asking for your approval.

### 2 — Web Scraping & Browser Automation

```
astra "Navigate to https://news.ycombinator.com, take a full-page screenshot, scrape the top 10 story titles and their
point counts from the front page, and write the results to reports/hn-top10.json."
```

Astra will launch its built-in Playwright browser, navigate the page, extract data via DOM selectors, stage the JSON file, and request approval before writing to disk.

### 3 — Multi-Agent Orchestration

```
astra "Run a full code quality pass on this project: spin up a Researcher to find all TODO/FIXME comments across the
codebase, an Implementer to resolve each one with minimal targeted edits, and a Reviewer to run the test suite and
check for regressions. Present a final summary."
```

Astra will design and execute a three-agent Sequential workflow. Each agent runs with role-scoped tool permissions, and all file mutations are batched into a single approval review.

---

## Roadmap

- [x] Streaming token output with real-time telemetry
- [x] Direct prompt argument (`astra "goal"`) & `--auto` / `--mode` flags
- [x] Layered JSON/JSONC configuration (`astra.json` / `astra.jsonc`)
- [x] Sandbox mode with secure credential storage & OpenRouter fallback
- [x] Session store cache with debounced writes & instant exit flush
- [x] Cross-platform installers
- [x] Skills system (5 built-in skills)
- [x] Centralised error logger
- [x] Sandbox remote server migration
- [x] Persistent action history (cross-session JSONL log)
- [x] First-class Local LLM support (Ollama, Unsloth, llama.cpp, LM Studio, vLLM & provider profiles)
- [x] Playwright browser automation (26 tools, with on-demand core browser access)
- [x] Model Context Protocol (MCP) integration
- [x] Workspace context via `ASTRA.md`
- [ ] Telegram mode
- [ ] Undo/redo support via action log replay
- [ ] Configurable tool allowlists per mode
- [ ] Per-mode model selection

---

## License

[MIT](LICENSE)

---

## Easter Eggs & Fun

### `astra play`

Launches a built-in arcade — a game selector with 6 retro-style browser mini-games served over a local HTTP server.

```bash
astra play
```

Available games: Retro Snake Classic · Neon Brick Breaker · Neon Pong · Neon Memory · Neon Tetris · Neon Rush.

Spawns a local server on port `4321` and opens your browser automatically.

---

<div align="center">

**Astra** — Your AI-native development companion.

Built with ❤️ using [Bun](https://bun.sh) · [OpenRouter](https://openrouter.ai) · [Vercel AI SDK](https://sdk.vercel.ai)

</div>
<div align="center">

<h1>✦ Astra</h1>

<p><strong>Secure, browser- &amp; document-aware AI coding agent for your terminal — local LLMs, cloud models, staging-first diffs, native Office/PDF editing, CDP browser automation, and MCP.</strong></p>

<p>
  <a href="https://www.npmjs.com/package/astrabot"><img src="https://img.shields.io/npm/v/astrabot?style=for-the-badge&logo=npm&logoColor=white&color=a78bfa&labelColor=111827" alt="npm version" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-34d399?style=for-the-badge&labelColor=111827" alt="MIT License" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-%3E%3D1.0.0-f472b6?style=for-the-badge&logo=bun&logoColor=white&labelColor=111827" alt="Bun Runtime" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5-38bdf8?style=for-the-badge&logo=typescript&logoColor=white&labelColor=111827" alt="TypeScript 5" /></a>
  <a href="https://sdk.vercel.ai"><img src="https://img.shields.io/badge/Vercel_AI_SDK-v6-f9fafb?style=for-the-badge&labelColor=111827" alt="Vercel AI SDK v6" /></a>
</p>

<p>
  <a href="#quick-start">Quick Start</a> •
  <a href="#local-llms">Local LLMs</a> •
  <a href="#interaction-modes">Modes</a> •
  <a href="#cli-reference">CLI Reference</a> •
  <a href="#configuration">Configuration</a> •
  <a href="DOCUMENTATION.md">Technical Docs</a> •
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

---

```text
$ astra "fix the session race condition and verify tests"

   Agent mode
   ℹ Using 'core' tool profile for local model (qwen3.5:9b)

  ➔ Executed: read_file — reading session/session-manager.ts (0.2s · ↑1420 ↓94 tokens)
  ➔ Executed: replace_in_file — modifying session/session-manager.ts (0.4s · ↑1890 ↓210 tokens)
  ➔ Executed: run_command — running "bun test" (1.8s · ↑2240 ↓165 tokens)

? Apply staged changes?
  > Approve and apply all
    Review one by one   (unified diff per file)
    Cancel              (discard overlay cleanly)
```

---

## Why Astra

| Capability | What You Get |
|---|---|
| **Staging-First Safety** | Every text edit, binary Office/PDF write (`binaryOverlay`), file delete, and queued command writes to an in-memory overlay (`ToolExecutor` + `ActionTracker`), while mutating `run_command` / `run_background_command` calls go through fail-closed `shell-policy.ts` approval before touching disk. |
| **Native Office & PDF Tools** | Create, inspect, read, and surgically edit **Word (`.docx`)**, **Excel (`.xlsx`)**, **PowerPoint (`.pptx`)**, and **PDF (`.pdf`)** purely in-memory via Bun-native JS engines — zero LibreOffice or Python required, reviewed through clean structural diff cards. |
| **Local-First & Cloud-Ready** | First-class support for **Ollama**, **Unsloth**, **llama.cpp**, **LM Studio**, and **vLLM** via `@ai-sdk/openai-compatible`, alongside **OpenRouter** and built-in **Sandbox Mode**. |
| **Bun-Native CDP Browser Control** | 26 built-in cross-platform browser automation tools (`chrome` / `msedge` / Chromium over WebSocket CDP) for navigation, DOM snapshots, clicking, typing, form fills, JS eval, and screenshots — auto-attached on demand even in lightweight local profiles. |
| **MCP + Skills Native** | Connects stdio MCP servers from `~/.astra/mcp.json` & `.astra/mcp-config.json`, loads workspace `ASTRA.md` rules automatically, and discovers `SKILL.md` skills across Astra, Cursor, and Claude directories. |
| **Local-First RAG & Durable Memory** | Unified `bun:sqlite` WAL database (`memory.db`) indexing code/docs into FTS5 + optional CPU-only embeddings (`search_workspace`), paired with secret-filtered persistent user memories (`recall_memory`, `save_memory`) and unbounded session history. |
| **Multi-Agent Teams** | Orchestrates 5 topologies (**Sequential**, **Parallel**, **Hierarchical**, **Collaborative**, **DAG**) across 6 built-in templates and per-agent model overrides. |
| **Dual TUI & Autonomous Goals** | Choose calm **`legacy`** interactive CLI (default) or **`--ui enhanced`** differential pure-TS TUI with anchored multi-line command box, scrollable `/` palette, in-TUI modals, continuous multi-turn session memory, and Antigravity-style SQLite checklists that auto-populate, pause (`[||]`), and auto-clear cleanly on completion. |
| **Snappy Streaming Terminal** | ANSI-safe live text & reasoning streaming (dual-channel `<think>` splitter + unclosed-response rescue + monotonic elapsed timers), token/s telemetry, loop detection, fast local session summaries, and instant exit cleanup. |

---

## Quick Start

> [!NOTE]
> Astra runs on **Bun (`>= 1.0.0`)** — npm/npx are used only for installation.

<table>
<tr>
<th>Install</th>
<th>Configure</th>
<th>Run</th>
</tr>
<tr>
<td>

```bash
# Global install
npm install -g astrabot

# Or one-line installer:
bash install/install.sh   # macOS/Linux
install\install.bat       # Windows
```

</td>
<td>

```bash
# Interactive setup wizard:
# Local LLM · OpenRouter · Sandbox
astra setup

# Or straight to local auto-discovery:
astra local setup
```

</td>
<td>

```bash
astra                       # Interactive menu
astra "fix bug in store.ts" # Agent Mode
astra -a "explain auth.ts"  # Auto Mode router
astra local status          # Diagnostics (or `astra doctor`)
```

</td>
</tr>
</table>

<details>
<summary>Alternative install methods (npx &amp; building from source)</summary>

```bash
# Zero-install via npx
npx astrabot setup
npx astrabot "explain how this repository works"

# From source
git clone https://github.com/OneDev-Harsh/astra-cli.git
cd astra-cli
bun install
bun run index.ts setup
```

</details>

---

## Local LLMs

Run Astra **100% locally and privately** with zero cloud API keys. `astra setup` (→ **Local LLM**) and `astra local` scan `127.0.0.1` presets in parallel (`<= 800ms`), detect auth requirements (`401`), list loaded models, verify Time-To-First-Token (`TTFT`), and save reusable profiles to `~/.astra/astra.json`.

| Backend | Default URL | Quick Start | Notes |
|---|---|---|---|
| **Ollama** | `http://127.0.0.1:11434/v1` | `ollama serve` | Auto-discovers `/api/tags` models |
| **Unsloth Studio / CLI** | `http://127.0.0.1:8888/v1` | `unsloth studio` | Detects Bearer auth & stores `ASTRA_LOCAL_API_KEY` in `.env` |
| **llama.cpp** | `http://127.0.0.1:9931/v1` | `llama-server -m model.gguf --jinja` | Probes `:9931` & `:8080`; pass `--jinja` for tool calling |
| **LM Studio** | `http://127.0.0.1:1234/v1` | *Local Server → Start* | Uses active OpenAI-compatible server model |
| **vLLM** | `http://127.0.0.1:8000/v1` | `vllm serve <model>` | Supports thinking flags & `extraBody` |
| **Custom Endpoint** | Any `/v1` URL | — | Normalizes base URLs cleanly; optional Bearer token |

### Smart Tool Profiles & Context Budgeting

Local endpoints default to `toolProfile: "core"` unless `contextWindow >= 32768` or `--tool-profile full` is set:
- Sends **14 essential coding tools** (plus connected MCP servers) instead of all 65+ schemas.
- Strips decorative borders and caps injected `ASTRA.md`/resumed session context (`1400` chars).
- Bounds oversized tool outputs (`4,500`–`10,000` chars) so multi-step edits fit comfortably inside small local contexts.
- **On-demand browser, document & UI tools**: Mentioning browser tasks (e.g. `"open example.com"`, `"click login"`, `"take a screenshot"`) attaches 10 essential CDP browser tools (`CORE_BROWSER_TOOL_NAMES`), and mentioning Office/PDF files attaches format-scoped native document tools (`detectRequestedDocumentFormats()`, 4 tools for a single format instead of all 10) automatically — without bloating coding-only runs.

> [!TIP]
> **Ollama on 8GB VRAM GPUs**: Ollama's `/v1/chat/completions` endpoint ignores per-request `num_ctx`. For smooth multi-step coding sessions, start Ollama with:
> ```powershell
> $env:OLLAMA_FLASH_ATTENTION="1"; $env:OLLAMA_KV_CACHE_TYPE="q8_0"; $env:OLLAMA_CONTEXT_LENGTH="16384"; ollama serve
> ```
> Check `ollama ps` to verify `100% GPU`, or pass `--no-think` (`thinking: "off"`) to skip `<think>` tokens per step.

### Profile Switching & Per-Run Overrides

```bash
astra profile list                         # View saved profiles & active provider
astra profile use local-ollama             # Switch to saved local profile
astra profile use openrouter               # Switch to OpenRouter (keeps local profiles)
astra --provider ollama --model qwen3.5:9b "add tests"
astra --no-think --tool-profile full "open localhost:3000"
```

---

## Interaction Modes

| Mode | Command | Mutates? | Step Cap | Purpose |
|---|---|:---:|:---:|---|
| **Agent** | `astra "..."` / `astra agent` | Staged | 50 | Autonomous multi-file edits, native Office/PDF creation & editing, shell policy execution, web search, and CDP browser automation |
| **Ask** | `astra ask "..."` | No *(optional `.md` export)* | 25 | Strictly read-only codebase & Office/PDF Q&A (`read_file`, `inspect_document`, `read_document`, `grep`, git read, web, skills) |
| **Plan** | `astra plan "..."` | Staged | 50 / step | Structured JSON planning (1–20 steps with complexity tags), selective execution, single batch review |
| **Multi-Agent** | `astra multi "..."` | Staged | Role-based | Orchestrates Sequential, Parallel, Hierarchical, Collaborative, or DAG agent teams |
| **Auto** | `astra -a "..."` / `astra auto` | Depends | Router | Fast-path intent + LLM classifier routing doc create/edit & browser tasks -> Agent, Q&A -> Ask |

---

## Document Creation & Editing (DOCX, XLSX, PPTX, PDF)

Astra natively creates, inspects, reads (paginated), and losslessly edits **Word (`.docx`)**, **Excel (`.xlsx`)**, **PowerPoint (`.pptx`)**, and **PDF (`.pdf`)** files using pure-JS/TS engines dynamically imported only on demand (`core/documents/`):

- **Word (`.docx`)**: Create reports with headings, tables, callouts, lists, headers/footers, and workspace images; surgically find/replace across split XML runs, insert after headings, edit table cells, and update metadata while preserving existing styles.
- **Excel (`.xlsx`)**: Build styled multi-sheet workbooks with formulas, number formats, frozen headers, auto-filters, and dropdown validation; edit cells, rows, sheets, and formulas in-place without disturbing existing tabs.
- **PowerPoint (`.pptx`)**: Generate themed 16:9 decks (`title`, `bullets`, `two_column`, `table`, `chart`, `metrics`, `quote`, `blank`) with speaker notes; surgically edit text, speaker notes, slide order, deletions, and appended slides while preserving slide masters and true `p:sldIdLst` ordering.
- **PDF (`.pdf`)**: Build structured multi-page PDFs purely via `pdf-lib` (or rich self-contained HTML via CDP `Page.printToPDF`); inspect outlines/forms via `unpdf`, merge/extract/reorder/rotate/delete pages, add watermarks/overlays, and fill or flatten AcroForm fields.

```bash
# Create & edit Office/PDF files through binary staging diff review
astra "Create a Q4 budget workbook at reports/budget.xlsx with formulas and a Summary sheet"
astra "Inspect decks/pitch.pptx, update Q3 to Q4 across all slides, and add speaker notes to slide 2"
astra ask "Summarize the key findings and form fields in specs/architecture.pdf"
```

---

## Staging & Approval Pipeline

No mutation ever hits disk unreviewed. File edits stay isolated in `ToolExecutor` until you confirm:

```text
  Text mutation (create_file / replace_in_file / ...)   OR   Binary doc (create_* / edit_*)
         │                                                           │
         ▼                                                           ▼
  [ Text Overlay (UTF-8) ]                                  [ Binary Overlay (Uint8Array) ]
  [ Path & Exclude Guard ]                                  [ 50MB + Zip-Bomb + Path Guard ]
         └──────────────────────────┬────────────────────────────────┘
                                    ▼
  [ ActionTracker & Review UI ] ──▶ Unified text diff OR structural binary summary card
         │                          Approve all · Review one by one · Cancel (discard all)
         ▼ (on approval)
  applyApprovedFromTracker() ──▶ Atomic disk writes + metadata-only history (~/.astra/history/actions.jsonl)

  (Plus `shell-policy.ts`: mutating/chained `run_command` & `run_background_command` require inline confirmation)
```

---

## CLI Reference

<details open>
<summary>Core commands, provider overrides &amp; utilities</summary>

```bash
# Execution & Modes
astra [options] [prompt...]        # Runs Agent Mode directly, or interactive menu when empty
astra -a, --auto [prompt...]       # Auto-route via Auto Mode intent classifier
astra -m, --mode <mode> [prompt..] # Run agent, ask, plan, multi, or auto explicitly
astra agent|ask|plan|multi|auto    # Mode subcommands

# Global Overrides (Highest Precedence)
--profile <name>                   # Activate a named profile from astra.json
--provider <provider>              # openrouter | sandbox | ollama | unsloth | llama-cpp | lmstudio | vllm | openai-compatible
--model <model>                    # Override model ID for this run
--base-url <url>                   # Override OpenAI-compatible local base URL
--no-think                         # Disable thinking/reasoning tokens on local models
--tool-profile <auto|core|full>    # Override tool registration scope
--shell-policy <ask|allow-readonly|allow-all>  # Shell execution confirmation policy
--ui <legacy|enhanced>             # Choose terminal UI mode (default: legacy; non-TTY stays legacy)

# Local LLMs & Profiles
astra local | astra local setup    # Streamlined local server auto-discovery & TTFT wizard
astra local status | astra doctor  # Active provider diagnostics & live local server check
astra local models                 # List models from active/detected local server(s)
astra profile list                 # Show saved profiles and active provider
astra profile use <name>           # Switch active profile (also accepts 'openrouter' / 'sandbox')
astra profile remove <name>        # Remove a profile from ~/.astra/astra.json

# Durable Memory & Workspace RAG Index
astra memory [list|add|search|forget|clear]  # Manage secret-filtered persistent user memories
astra index [path|status|rebuild|clear]      # Build & inspect on-device Hybrid RAG workspace index

# Setup, Sandbox & Utilities
astra --ui enhanced                # Launch anchored pure-TS Enhanced TUI with persistent goals & slash box
astra wakeup                       # Interactive ASCII banner & interrupted session resume check
astra setup                        # Top-level setup wizard (Local LLM / OpenRouter / Sandbox)
astra sandbox                      # Activate remote Sandbox Mode (`openrouter/free`, OS keychain/AES-256-GCM)
astra play                         # Launch 6 built-in retro browser arcade games on :4321
astra reset                        # Purge all stored ~/.astra config, sessions & credentials
```

</details>

<details>
<summary>Dual Terminal UI (<code>legacy</code> &amp; <code>enhanced</code>) &amp; Interactive Slash Commands</summary>

Astra supports two interactive terminal experiences selectable via `--ui legacy|enhanced`, `ASTRA_UI_MODE`, `astra.json` (`ui.mode`), or switched live with **`Tab`** / **`F2`** / **`/ui`**:

- **`legacy`** *(default)*: Classic scrollback + `@clack/prompts` workflow with **Slash Command** access from `astra wakeup` -> CLI Mode. Non-TTY / piped commands stay safely on `legacy`.
- **`enhanced`**: Flicker-free pure-TS differential renderer (`\x1b[?2026h`..`\x1b[?2026l`) featuring Astra's glittering-stars welcome banner, minimal Focus Rail (`GOALS` with progress-bar-free ASCII hierarchy `[x]` / spinner / `[||]` pause & active-centered overflow windowing + auto-clear on completion, `CONTEXT`, `ACTIVITY`; optional `metrics`/`sessionMeta`/`shortcuts` off unless enabled), monotonic `[thinking]` elapsed timers, in-TUI diff/shell approval modals, and an anchored multi-line prompt/command box (`Shift+Enter`, bracketed paste, trailing `\`, virtualized scrollable `/` command palette with `Up`/`Down`/`PageUp`/`PageDown`, `Esc`/`Ctrl+C` generation interrupt).

| Command | Action |
|---|---|
| `/ui [legacy\|enhanced\|sidebar\|banner\|widget\|density]` | Switch UI live or tune/persist layout widgets |
| `/goal` (`/goals`) `add\|step\|start\|done\|block\|rm\|clear\|history\|list` | Manage active SQLite checklist or view auto-cleared `/goals history` |
| `/mode <agent\|ask\|plan\|auto\|multi>` | Switch interaction mode in-place |
| `/profile [list\|use <name>]` · `/model [set <id>\|list]` | Inspect or switch saved profiles and active models |
| `/think <auto\|on\|off\|toggle>` · `/local` · `/sandbox` | Toggle reasoning display/kwargs or scan local LLM runtimes |
| `/memory` · `/index` · `/session [new\|resume <id>]` · `/diff` · `/status` | Query SQLite memories, RAG index, continuous multi-turn sessions, diff, or health |
| `/config` · `/setup` · `/clear` · `/help` · `/exit` | Reload config, suspend into setup wizard, clear view, help, or exit |

</details>

---

## Configuration

Astra merges **5 layered JSON/JSONC sources** (validated against [config/astra.schema.json](config/astra.schema.json)) while keeping secrets safely in `~/.astra/.env`:

1. Built-in `DEFAULT_CONFIG`
2. Global `~/.astra/astra.json` *(or `$ASTRA_CONFIG_DIR/astra.json`)*
3. Custom `$ASTRA_CONFIG` file path
4. Project `astra.json` or `astra.jsonc` *(walked up to nearest `.git` root)*
5. Inline `$ASTRA_CONFIG_CONTENT`

Provider resolution follows strict 5-tier precedence: **CLI flags** → **Shell env vars** → **Merged `astra.json`/`astra.jsonc`** → **Legacy `~/.astra/.env`** → **Defaults**. Config strings support `{env:VAR}` and `{file:path}` substitution (`ASTRA_LOCAL_API_KEY` stays out of `astra.json` as `"{env:ASTRA_LOCAL_API_KEY}"`).

```jsonc
// Example ~/.astra/astra.json
{
  "activeProfile": "local-ollama",
  "profiles": {
    "local-ollama": {
      "provider": "ollama",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "qwen3.5:9b",
      "timeoutMs": 120000,
      "thinking": "auto",
      "toolProfile": "auto"
    }
  }
}
```

<details>
<summary>Environment variables, retry tuning &amp; config file locations</summary>

#### Provider & Runtime Variables
| Variable | Purpose |
|---|---|
| `OPENROUTER_API_KEY` / `OPENROUTER_DEFAULT_MODEL` | OpenRouter Standard Mode API key & default model |
| `ASTRA_PROFILE` / `ASTRA_PROVIDER` / `ASTRA_MODEL` | Shell-level active profile, provider, or model overrides |
| `ASTRA_LOCAL_BASE_URL` / `ASTRA_LOCAL_MODEL` / `ASTRA_LOCAL_API_KEY` | Local endpoint URL, model ID, or Bearer token |
| `ASTRA_TOOL_PROFILE` | Force `auto`, `core`, or `full` toolset |
| `ASTRA_SANDBOX_ENABLED` | Enables Sandbox Mode (`openrouter/free` with OpenRouter fallback if tokens are missing) |
| `FIRECRAWL_API_KEY` | Enables Firecrawl for `web_search` / `web_crawl` (falls back to DuckDuckGo + `fetch()`) |
| `SKILLS_DIRS` | Semicolon-separated extra `SKILL.md` directories |
| `ASTRA_CONFIG_DIR` / `ASTRA_CONFIG` / `ASTRA_CONFIG_CONTENT` | Custom config home, overlay file path, or inline JSON/JSONC |
`ASTRA_UI_MODE` | Default UI mode override (`legacy` or `enhanced`) |

#### Retry Overrides
| Variable | Default | Description |
|---|---|---|
| `ASTRA_AGENT_RETRY_ENABLED` / `_MAX` / `_PROGRESS` | `true` / `3` / `true` | Automatic retry settings for Agent/Ask/Plan modes |
| `ASTRA_MULTI_RETRY_ENABLED` / `_MAX` / `_BACKOFF` | `true` / `2` / `2` | Retry settings for multi-agent steps |

#### Persistent Paths
| Path | Purpose |
|---|---|
| `~/.astra/.env` | Secrets (`OPENROUTER_API_KEY`, `ASTRA_LOCAL_API_KEY`, `FIRECRAWL_API_KEY`) |
| `~/.astra/astra.json` & `./astra.json[c]` | Global & workspace layered JSON/JSONC configuration |
| `~/.astra/mcp.json` & `.astra/mcp-config.json` | Global & project stdio MCP server definitions |
| `~/.astra/memory.db` & `~/.astra/history/actions.jsonl` | Unified SQLite WAL database (`sessions`, `session_turns`, `session_goals`, `session_goal_steps`, `file_chunks`, `user_memories`) + append-only action log |
| `~/.astra/.secure/sandbox.enc` | AES-256-GCM fallback sandbox credentials (when `keytar` OS keychain unavailable) |
| `~/.astra/logs/astra.log` | Rotating error logger (5 MiB max, 3 backups) |

</details>

---

## Multi-Agent, MCP & Skills

- **Multi-Agent Orchestration**: AI workflow designer chooses from 6 templates (*Code Review*, *Feature Development*, *Bug Fixing*, *Collaborative Research*, *Security Audit*, *Full-Stack Feature*) or builds a custom DAG/team across 5 roles (`researcher`, `implementer`, `reviewer`, `coordinator`, `custom`) with `Promise.allSettled` parallel batches and DAG failure propagation.
- **Model Context Protocol (MCP)**: Connects stdio MCP servers from `~/.astra/mcp.json` + `.astra/mcp-config.json` via `@ai-sdk/mcp` v2 with 60s tool timeouts and fast-fail error handling on missing binaries.
- **Skills & Workspace Memory**: Auto-loads [ASTRA.md](ASTRA.md) conventions when present and discovers `SKILL.md` skills from `.skills/`, `SKILLS_DIRS`, `~/.cursor/skills-cursor/`, and `~/.claude/skills/`.

---

## Tool Catalog (80+ Tools)

<details>
<summary>Inspect all built-in tools (File System, Documents, Memory/RAG, Shell, Git, UI, Web, Browser, Session &amp; MCP)</summary>

- **File System (13)**: `read_file`, `read_multiple_files`, `create_file`, `modify_file`, `replace_in_file` (`replaceAll`), `append_to_file`, `insert_at_line`, `delete_file`, `create_folder`, `list_files`, `search_files`, `grep`, `analyze_codebase`
- **Native Documents — DOCX, XLSX, PPTX, PDF (10)**: `inspect_document`, `read_document`, `create_word_doc`, `edit_word_doc`, `create_excel_workbook`, `edit_excel_workbook`, `create_presentation`, `edit_presentation`, `create_pdf_doc`, `edit_pdf_doc`
- **Hybrid RAG & User Memory (3)**: `search_workspace`, `recall_memory`, `save_memory` *(read-only Ask Mode omits `save_memory`)*
- **Shell & Testing (7)**: `run_command`, `run_background_command`, `execute_shell` (queued), `run_tests`, `run_test_file`, `lint_project`, `format_project`
- **Git & Project (7)**: `git_status`, `git_diff`, `git_log`, `read_package_json`, `detect_framework`, `query_global_design_system`, `fetch_premium_ui_component` (`shadcn/ui`)
- **Web, Planning, Goals, Staging, Skills & Session (13)**: `manage_goals` (declarative `sync` SQLite checklist), `web_search`, `web_crawl`, `fetch_url`, `create_plan`, `get_plan`, `show_pending_changes`, `discard_changes`, `list_skills`, `read_skill`, `session_status`, `session_search`, `session_resume_context`
- **Bun-Native CDP Browser Automation (26)**: `browser_navigate`, `browser_go_back`, `browser_go_forward`, `browser_reload`, `browser_snapshot`, `browser_get_text`, `browser_get_html`, `browser_click`, `browser_type`, `browser_press_key`, `browser_hover`, `browser_select`, `browser_checkbox`, `browser_fill_form`, `browser_wait`, `browser_wait_for_element`, `browser_wait_for_url`, `browser_scroll`, `browser_scroll_to_element`, `browser_take_screenshot`, `browser_evaluate`, `browser_new_tab`, `browser_switch_tab`, `browser_list_tabs`, `browser_set_viewport`, `browser_close`
- **MCP Management (4 + dynamic server tools)**: `list_mcp_servers`, `add_mcp_server`, `remove_mcp_server`, `invoke_mcp_tool`

</details>

---

## Example Walkthroughs

```bash
# 1. Surgical multi-file bug fix with diff review
astra "Find the race condition in session/session-manager.ts and session/store.ts and apply a minimal fix."

# 2. CDP browser automation (auto-attaches browser tools even on local core models)
astra "Navigate to https://news.ycombinator.com, screenshot the page, and save the top 10 stories to hn.json."

# 3. Coordinated multi-agent review pipeline
astra -m multi "Find all TODOs, resolve safe cleanups with minimal edits, and verify with bun test."
```

---

## Development & Architecture

```bash
bun test              # Run full unit & integration test suite
bun run typecheck     # Strict TypeScript check (`tsc --noEmit`)
bun run build         # Bundle entrypoint into dist/ (`--target bun --packages external`)
```

See [DOCUMENTATION.md](DOCUMENTATION.md) for deep module-by-module internals and data flow diagrams.

<details>
<summary>Project structure &amp; runtime dependencies</summary>

```text
astrabot/
├── index.ts                 # Commander CLI & preAction provider overrides
├── package.json             # Package metadata & scripts
├── ASTRA.md                 # Persistent workspace conventions
├── bin/astra                # Executable entrypoint (#!/usr/bin/env bun)
├── ai/                      # Registry, OpenRouter, Sandbox & Local OpenAI-compatible adapters
├── config/                  # 5-tier JSON/JSONC loader, {env:}/{file:} vars & schema validation
├── core/                    # Rotating logger, retry engine, document engines, Hybrid RAG & secret-safe memory
├── modes/                   # auto, agent (overlay, shell-policy, CDP browser, document, memory & goal tools), ask, plan, multi, mcp & setup
├── session/                 # SQLite WAL engine (`memory.db`, persistent goals), 3-tier context builder, action history & ASTRA.md loader
├── tui/                     # Dual TUI (`ui-adapter`, `legacy-adapter`, `enhanced/` differential shell, `commands/` slash registry, `spinner`, `wakeup`)
├── .skills/                 # Built-in SKILL.md playbooks
├── game/                    # 6 HTML canvas arcade mini-games (`astra play`)
└── tests/                   # CLI integration smoke tests
```

Core dependencies: `ai` (`^6.0.209`), `@openrouter/ai-sdk-provider`, `@ai-sdk/openai-compatible` (`^2.0.96`), `@ai-sdk/mcp`, `@modelcontextprotocol/sdk`, `@mendable/firecrawl-js`, `@clack/prompts`, `commander`, `chalk`, `figlet`, `marked`, `marked-terminal`, `diff`, `dotenv`, `docx`, `exceljs`, `pptxgenjs`, `pdf-lib`, `unpdf`, `jszip`, `fast-xml-parser`. Optional: `keytar`.

</details>

---

## Roadmap

- [x] First-class Local LLM support (Ollama, Unsloth, llama.cpp, LM Studio, vLLM, provider profiles & smart context budgeting)
- [x] Streaming token output, live telemetry & ANSI-safe terminal UI
- [x] Layered JSON/JSONC configuration (`astra.json` / `astra.jsonc`) & `{env:}` / `{file:}` substitution
- [x] Sandbox Mode (`openrouter/free`, OS keychain / AES-256-GCM & OpenRouter fallback)
- [x] Native Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`) & PDF (`.pdf`) creation, inspection & surgical editing
- [x] Bun-native CDP browser automation (26 tools, auto-attached on demand for local models)
- [x] Model Context Protocol (MCP v2) & Skills system
- [x] Persistent multi-turn sessions, cross-session SQLite/JSONL action history, Hybrid RAG (`search_workspace`), durable secret-filtered `user_memories`, Antigravity-style auto-clearing SQLite Goals, & workspace `ASTRA.md` context pipeline
- [x] Dual `legacy` / `enhanced` terminal UI with flickering-free diff renderer, monotonic `[thinking]` timers, and scrollable `/` command palette
- [ ] Telegram mode
- [ ] Undo/redo replay from `actions.jsonl`
- [ ] Per-mode tool allowlists & per-mode default model routing

---

<div align="center">

<p><a href="https://opensource.org/licenses/MIT">MIT License</a> · Built with <a href="https://bun.sh">Bun</a> · <a href="https://sdk.vercel.ai">Vercel AI SDK</a> · <a href="https://openrouter.ai">OpenRouter</a></p>

<p><em>Psst: run <code>astra play</code> for a built-in terminal-launched retro arcade (Snake, Brick Breaker, Pong, Memory, Tetris &amp; Neon Rush).</em></p>

</div>

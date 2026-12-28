# Changelog

All notable changes to **Astra** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added

- **Antigravity-Style Autonomous Goals Checklist (`session/db.ts`, `session/goals.ts`, `session/goal-coordinator.ts`, `modes/agent/goal-tools.ts`, `tui/enhanced/goals-widget.ts`)** — Added `session_goals` migration `v4` (`batch_id`, `archived_at`, `is_paused`, `idx_session_goals_active`), transactional `syncChecklist()`, `listActiveGoals()`, `listArchivedBatches()`, `areAllActiveGoalsCompleted()`, and `archiveActiveGoals()`. Upgraded `GoalLifecycleCoordinator` with scope-aware auto-population (scaling naturally from quick fixes to 15-step builds), live tool-hook advancement (`onToolStart`/`onToolEnd`), modal pause awareness (`[||]`), and `.unref()` settle-delayed auto-clear archiving; upgraded `manage_goals` with declarative `action="sync"`; removed all progress bars (`[####....]`), `%` chrome, and `X/Y` counters from `GOALS` and Tier-1 context in favor of calm per-row ASCII state indicators (`[x]`, `| / - \`, `[||]`, `[ ]`, `[!]`), active-centered overflow windowing (`^ N completed` / `v N more`), and `/goals history`.
- **Multi-Turn Conversational Memory, Robust Reasoning Splitter & Scrollable `/` Command Palette (`session/conversation-memory.ts`, `ai/providers/reasoning-parser.ts`, `tui/enhanced/stream-state.ts`, `tui/enhanced/command-palette.ts`)** — Added SQLite-backed `InteractiveSessionMemory` (`session_turns`, `working_state_json`, Tier-1 Active Session Working Set, 5-min short-window `isRelated()` follow-ups), dual-channel `IncrementalReasoningSplitter` with orphan `</think>` / unclosed-thinking fail-safe rescue and monotonic elapsed `[thinking]` timers, virtualized scrolling `/` palette (`Up`/`Down`/`PageUp`/`PageDown` + `#` scrollbar), and integrated E2E flow verification (`tui/enhanced/e2e-session-flow.test.ts`).
- **Persistent SQLite Session Goals (`session/db.ts`, `session/goals.ts`, `session/context-builder.ts`, `modes/agent/goal-tools.ts`)** — Added `session_goals` and `session_goal_steps` migration (`v2`) in `memory.db`, synchronous `GoalManager` (`goalManager`) with 1-based and nested (`2.1`) addressing, `onGoalsChanged` notifications, automatic open-goal carryover on session resume (`session-manager.ts`), compact Tier-1 context injection (`goalBudgetTokens = 250`) so open plans survive context compaction, and the single-tool `manage_goals` surface for Agent, Plan, and Multi-Agent modes (strictly excluded from Ask Mode and read-only multi-agent roles).
- **Dual Terminal UI (`legacy` & `enhanced`) Architecture (`config/`, `tui/ui-adapter.ts`, `tui/legacy-adapter.ts`, `tui/ui-manager.ts`, `tui/interactive-session.ts`)** — Added configurable `ui` settings (`mode`, `density`, `banner`, `sidebar`, `widgets` defaulting to calm minimal `goals`/`context`/`activity` only, `stream`) validated against `config/astra.schema.json`, `--ui <legacy|enhanced>` CLI option, `ASTRA_UI_MODE` override, decoupled `UiAdapter` / `LegacyUiAdapter` / `switchUi()` lifecycle preserving transcript/goals/usage carryover, and automatic fail-safe fallback to `legacy` in non-TTY / piped environments.
- **Pure-TypeScript Differential `enhanced` TUI & Anchored Multi-Line Command Box (`tui/enhanced/`)** — Implemented flicker-free differential row rendering (`renderer.ts`) with alternate screen, Synchronized Output (`\x1b[?2026h`..`\x1b[?2026l`), `33ms` dirty-coalescing timers (`.unref()`), signal/crash cursor & raw-mode restoration, `BannerBridge` reusing `tui/wakeup.ts` glittering stars inside the welcome frame, strict-ASCII Focus Rail & workspace layout (`layout.ts`, `text-utils.ts`), interactive in-TUI `ShellModalState` / `DiffModalState` review overlays (`modal.ts`), raw stdin `TerminalKeyParser` with bracketed paste & SGR wheel scrolling (`key-parser.ts`), multi-line `InputBox` with trailing-`\` continuation & slash autocomplete (`input-box.ts`), `EnhancedUiAdapter`, and `session-shell.ts` with `Esc`/`Ctrl+C` generation interrupt and live `Tab`/`F2`/`/ui` switching across all 5 orchestrators (`modes/stream-helpers.ts`, `agent`, `ask`, `plan`, `auto`, `multi`, `modes/cli.ts`, `tui/wakeup.ts`, `index.ts`).
- **Unified Slash Command Engine (`tui/commands/registry.ts`)** — Shared `/ui`, `/goal` (`/goals` / `/goals history`), `/mode`, `/profile`, `/model`, `/think`, `/status` (`/doctor`), `/memory`, `/index`, `/session`, `/diff`, `/config`, `/local`, `/sandbox`, `/setup` (suspended handoff), `/clear`, `/help`, `/exit` (`/quit`), plus CLI-only hints (`/reset`, `/play`) across both `enhanced` and `legacy` interactive sessions.
- **Verification Tests** — Added `session/goals.test.ts`, `session/goal-coordinator.test.ts`, `session/conversation-memory.test.ts`, `ai/providers/reasoning-parser.test.ts`, `tui/ui-adapter.test.ts`, `tui/enhanced/{text-utils,renderer,input-box,command-palette,thinking-state,goals-widget,e2e-session-flow}.test.ts`, and `tui/commands/registry.test.ts`.

---

## [0.2.2]

### Added

- **Unified SQLite WAL Memory & Session Engine (`session/db.ts`, `store.ts`, `action-history.ts`)** — Replaced legacy `sessions/index.json` + per-session action JSON files + linear `actions.jsonl` scans with a single Bun-native `bun:sqlite` WAL database (`<configDir>/memory.db`) using `porter unicode61` FTS5 tables (`sessions_fts`, `action_index`, `session_actions`). Preserves 100% of `session/` exports, performs automatic one-time non-destructive import of legacy `sessions/index.json`, `<id>.json`, and `history/actions.jsonl`, and removes the 100-session eviction ceiling while preserving fast synchronous `endSession()` completion.
- **On-Device Hybrid RAG Engine (`core/rag/`)** — Added workspace indexer & retriever (`scanner.ts`, `chunker.ts`, `embedder.ts`, `indexer.ts`, `retriever.ts`) combining FTS5 BM25 with optional local `Float32Array` vector cosine similarity via Reciprocal Rank Fusion (`RRF_K = 60`). Features unconditional fail-closed secret-file blocking, `.gitignore` + symlink-escape filtering, lazy `.docx`/`.xlsx`/`.pptx`/`.pdf` text extraction, CPU-only Ollama execution (`options: { num_gpu: 0 }`) to avoid GPU VRAM contention, and clean fallback to FTS5-only (`NoopEmbedder`) when embeddings are unconfigured or unreachable.
- **Secret-Hardened Durable User Memory & 3-Tier Context Pipeline (`core/memory/`, `session/context-builder.ts`)** — Added structured `user_memories` (`global` & `workspace` scopes, canonical-key conflict superseding, unified memory + session recall) guarded by deterministic secret detection (`secret-filter.ts` blocking API tokens, private keys, Bearer headers, DB URLs, and env assignments), plus fixed-budget Tier 1 startup assembly (`ASTRA.md` > pinned memories > resumed transcript), Tier 2 sliding-window compaction (`compactConversationWindow()` preserving AI SDK tool-call/result pairs), and Tier 3 retrieval hints.
- **Memory & Workspace Search Tools and CLI (`modes/agent/memory-tools.ts`, `index.ts`)** — Added compact tools `search_workspace`, `recall_memory`, and `save_memory` (retained in local `"core"` profiles; `save_memory` strictly excluded from Ask Mode and read-only multi-agent roles), `memory` & `rag` settings in `config/` and `config/astra.schema.json`, and new CLI commands `astra memory [list|add|search|forget|clear]` and `astra index [path|status|rebuild|clear]`.
- **Verification Tests (`167` tests across `38` suites)** — Added `session/db-migration.test.ts`, `core/rag/{scanner,chunker,embedder,rag-pipeline}.test.ts`, `core/memory/memory.test.ts`, `session/context-builder.test.ts`, `modes/agent/memory-tools.test.ts`, updated `modes/ask/read-only-tools.test.ts`, and expanded `tests/cli.test.ts`.

### Changed

- **Non-Cascading Session Updates & Windows Handle Cleanup (`session/db.ts`, `session/runtime-flags.ts`, `session/session-manager.ts`)** — Replaced `INSERT OR REPLACE INTO sessions` with `ON CONFLICT(id) DO UPDATE SET` so session updates preserve foreign-keyed `session_actions`; added WAL `TRUNCATE` checkpoints + `closeAllMemoryDbs()` on shutdown; replaced global `as any` auto-resume flags with typed `runtime-flags.ts` helpers; and resolved `endSession`/`endMultiSession` action history paths using each session's recorded `workspacePath`.

---

## [0.2.1]

### Added

- **Native Office & PDF Document Engines (`core/documents/`)** — Added pure-JS/TS in-memory creation, inspection, paginated reading, and lossless surgical editing for **Word (`.docx`)** (`docx` + `jszip` + `fast-xml-parser`), **Excel (`.xlsx`)** (`exceljs`), **PowerPoint (`.pptx`)** (`pptxgenjs` + `jszip` preserving `p:sldIdLst` slide ordering, slide layouts, notes parts, and rels), and **PDF (`.pdf`)** (`pdf-lib` + `unpdf` with optional CDP HTML-to-PDF rendering, AcroForm inspection/filling, merging, rotating, watermarking, and scanned-page detection).
- **Binary Staging Overlay & Structural Approval Cards (`modes/agent/tool-executor.ts`, `diff-view.ts`, `approval.ts`)** — Added an isolated `Uint8Array` `binaryOverlay` with 50 MB caps, workspace path validation, UTF-8 text-tool guards against binary Office/PDF paths, atomic temp-file writes on approval, lightweight SHA-256 + summary serialization in `actions.jsonl`, and readable `[CREATE]`/`[MODIFY]`/`[DELETE]` structural diff summary cards.
- **10 Compact Document Tools & Mode Isolation (`modes/agent/document-tools.ts`, `modes/stream-helpers.ts`)** — Added lazy-imported `inspect_document`, `read_document`, `create_word_doc`, `edit_word_doc`, `create_excel_workbook`, `edit_excel_workbook`, `create_presentation`, `edit_presentation`, `create_pdf_doc`, and `edit_pdf_doc` with on-demand `isDocumentRequest()` injection for local `core` profiles, strict read-only isolation in Ask Mode and read-only multi-agent roles, and `auto.ts` routing (`create`/`edit` -> Agent Mode, `summarize`/`inspect` -> Ask Mode).
- **Shell Execution Safety Policy (`modes/agent/shell-policy.ts`, `config/`, `index.ts`)** — Added fail-closed shell metacharacter detection (`&&`, `||`, `;`, `|`, redirection, `$()`, backticks, newlines, Windows unshielded quotes), catastrophic pattern blocking, strict read-only command allowlisting, 5-tier `safety.shellPolicy` (`"ask" | "allow-readonly" | "allow-all"`), `--shell-policy` / `ASTRA_SHELL_POLICY`, session command caching, and interactive `withSpinnerPaused()` approval prompts.
- **Expanded Test Coverage (`30` test suites / `138` tests)** — Added tests across `core/documents/` (`ooxml-utils`, `docx-engine`, `xlsx-engine`, `pptx-engine`, `pdf-engine`), `modes/agent/binary-staging.test.ts`, `modes/agent/document-tools.test.ts`, `modes/agent/shell-policy.test.ts`, `modes/agent/diff-and-approval.test.ts`, `modes/agent/cdp-browser.test.ts`, `modes/ask/read-only-tools.test.ts`, `modes/auto-and-plan.test.ts`, `ai/secure-storage.test.ts`, and `session/session.test.ts`.

### Changed

- **Dependency Pruning & Playwright Decoupling (`package.json`, `modes/agent/browser-service.ts`)** — Removed unused runtime packages (`ink`, `react`, `@clack/core`, `playwright`), moved type-only packages (`@types/node`, `@types/marked-terminal`) to `devDependencies`, and replaced the static `playwright` import in `browser-service.ts` with direct cross-platform Chromium/Chrome/Edge cache discovery (`CHROMIUM_PATH` / `CHROME_PATH` / `ms-playwright`).
- **Strict Dead-Code Checking (`tsconfig.json`)** — Enabled `"noUnusedLocals": true` and `"noUnusedParameters": true` across the codebase and eliminated dead imports/locals/methods cleanly.
- **Session Store Config Resolution (`session/store.ts`, `session/session-cache.ts`)** — Resolved `ASTRA_CONFIG_DIR` dynamically in `getStoreDir()` / `getIndexFile()` and invalidated stale cache instances when config directories change in-process.

### Fixed

- **GCM Auth Tag Verification (`ai/secure-storage.ts`)** — Enforced exact salt/IV/16-byte authTag length checks and explicit `authTagLength` in `decryptValue()`.
- **CDP Promise Timer Event Loop (`modes/agent/cdp-browser.ts`)** — Kept `Promise`-awaited connect/poll timers (`CdpConnection.connect`, `CdpPage.waitForTimeout`) ref'd so Bun's event loop wakes up deterministically without stalling.

---

## [0.2.0]

### Added

- **First-Class Local LLM Support & Provider Registry (`ai/providers/`)** — Added `@ai-sdk/openai-compatible@^2.0.96` (`ai-v6` line) and a unified Vercel AI SDK v6 provider registry (`ai/providers/registry.ts`, `openrouter.ts`, `sandbox.ts`, `local-openai.ts`, `presets.ts`, `local-discovery.ts`) supporting **Ollama**, **Unsloth Studio/CLI**, **llama.cpp (`llama-server`)**, **LM Studio**, **vLLM**, and arbitrary **OpenAI-compatible URLs**.
- **Streamlined Local LLM Setup (`modes/local-setup.ts`, `modes/setup.ts`, `modes/setup-state.ts`)** — Made `Local LLM` a top-level choice in `astra setup` (and standalone `astra local` / `astra local setup`) with parallel `<= 800ms` localhost auto-discovery, Ollama `/api/tags` fallback, conditional Bearer auth prompts stored safely as `ASTRA_LOCAL_API_KEY` (`"{env:ASTRA_LOCAL_API_KEY}"` in `astra.json`), one-tap model selection, smart defaults, live TTFT verification (`testLocalConnection()`), and non-destructive bidirectional provider switching (`Local` <-> `OpenRouter` <-> `Sandbox`).
- **Provider Profile & Local Diagnostic CLI (`index.ts`)** — Added `astra local setup|status|models`, `astra doctor`, `astra profile list|use|remove`, and global override flags (`--profile`, `--provider`, `--model`, `--base-url`, `--no-think`, `--tool-profile`).
- **Config Schema Extensions & Atomic Global Updates (`config/`)** — Added `provider`, `activeProfile`, `local`, and `profiles` fields to `AstraConfig` and `config/astra.schema.json`, added `updateGlobalConfig()` preserving existing keys and unexpanded `{env:...}` placeholders, and updated `validateConfig()` for bare/tagged local model names.
- **Reasoning, Core Context Budgeting & Structured Outputs (`ai/providers/local-openai.ts`, `modes/stream-helpers.ts`)** — Extracted `<think>` reasoning streams via `extractReasoningMiddleware` with `--no-think` / `thinking: "off"` request kwargs, added `writeReasoningChunk()` to `SpinnerContext` (`tui/spinner.ts`), added `wrapModelForStructuredOutput()` with `cleanLocalJsonOutput()` (`extractJsonMiddleware`) for `modes/plan/planner.ts`, scoped `"core"` local runs to 14 essential tools + bounded tool outputs (`4,500`–`10,000` chars) + compact `contextSummary`, suppressed noisy AI SDK stderr dumps (`onError: () => {}`), warned explicitly on `finishReason === "length"` and `tool-error` stream parts, converted HTTP `400` context-length overflow into `LocalProviderError` with remediation hints, and fixed non-nested ANSI formatting in `tui/wakeup.ts`.
- **On-Demand Browser Automation & Auto Routing (`modes/stream-helpers.ts`, `modes/agent/orchestrator.ts`, `modes/plan/orchestrator.ts`, `modes/auto.ts`)** — Added `isBrowserAutomationRequest()` (with source-filename exclusion), `CORE_BROWSER_TOOL_NAMES` (10 essential browser tools attached on demand in `"core"` local mode), explicit `BROWSER_AUTOMATION_INSTRUCTION` injection whenever browser tools are enabled, and `auto.ts` fast-path routing of browser action queries to Agent Mode.
- **Local Setup Handshake & Test Keepalive (`ai/providers/local-discovery.ts`, `modes/local-setup.ts`, `ai/providers/local-openai.test.ts`)** — Raised local handshake timeout to `45s` (`60s` setup warm-up) with `thinking: "off"` for quick 1-token checks, surfaced red spinner failures and deduplicated `Tip:` lines cleanly on connection failure, and fixed a timer-less slow-abort test hang under Bun.
- **Layered JSON/JSONC Configuration System (`config/`)** — Added merged configuration support (`astra.json` / `astra.jsonc`) with precedence (`defaults` < `~/.astra/astra.json` < `$ASTRA_CONFIG` < project config walked up to git root < `$ASTRA_CONFIG_CONTENT`), `{env:VAR}` and `{file:path}` variable substitution, JSON schema validation (`config/astra.schema.json`), `ASTRA_CONFIG_DIR` relocation support, and one-time `migrateLegacyEnv()`.
- **Expanded CLI Flags & Direct Mode Subcommands (`index.ts`, `modes/cli.ts`)** — Added `-a, --auto`, `-m, --mode <mode>`, and dedicated subcommands (`astra auto`, `astra agent`, `astra ask`, `astra plan`, `astra multi`) accepting optional `[prompt...]` arguments; restored Auto Mode in the interactive `modes/cli.ts` selector.
- **26 Native Playwright Browser Tools (`modes/agent/browser-tools.ts`)** — Expanded browser control with navigation history (`browser_go_back`, `browser_go_forward`, `browser_reload`), keyboard & interaction helpers (`browser_press_key`, `browser_hover`, `browser_select`, `browser_checkbox`, `browser_fill_form`), wait & scroll utilities (`browser_wait`, `browser_wait_for_element`, `browser_wait_for_url`, `browser_scroll`, `browser_scroll_to_element`), DOM HTML inspection (`browser_get_html`), viewport control (`browser_set_viewport`), and explicit tab/browser closure (`browser_close`).
- **UI Component & Design System Tools (`modes/agent/agent-tools.ts`)** — Added `query_global_design_system` and `fetch_premium_ui_component` (with automatic staging + approval hook on component installs).
- **Zero-Key Web Search & Crawl Fallbacks (`modes/plan/web-tools.ts`, `modes/agent/agent-tools.ts`)** — Added DuckDuckGo HTML fallback for `web_search` and direct HTTP `fetch()` extraction for `web_crawl` when `FIRECRAWL_API_KEY` is unset.
- **Comprehensive Unit Test Suites** — Added tests for `ai/ai.config.test.ts`, `ai/config-loader.test.ts`, `ai/providers/local-openai.test.ts`, `ai/providers/local-discovery.test.ts`, `ai/providers/registry.test.ts`, `config/loader.test.ts`, `config/schema.test.ts`, `config/variables.test.ts`, `core/retry/error-classifier.test.ts`, `modes/setup.test.ts`, `modes/agent/browser-tools.test.ts`, `modes/agent/tool-executor.test.ts`, `modes/mcp/manager.test.ts`, `modes/multi/multi-agent-orchestrator.test.ts`, and `tui/spinner.test.ts`.

### Changed

- **Direct Prompt Default Route (`index.ts`)** — `astra [prompt...]` now invokes Agent Mode directly by default; pass `--auto` / `-a` or `astra auto "..."` to route via Auto Mode intent classification (`modes/auto.ts` fast-path regex + LLM classifier).
- **Sandbox Model & Config Precedence (`ai/sandbox-config.ts`, `ai/config-loader.ts`)** — Updated `SANDBOX_MODEL` to `openrouter/free`; `getRetryConfig()` and `getMultiRetryConfig()` now enforce explicit `astra.json` > legacy `ASTRA_*` env vars > `DEFAULT_CONFIG`, and `saveConfig()` immediately synchronizes `process.env`.
- **Dynamic Config Directory Resolution** — `core/logger.ts`, `session/action-history.ts`, `session/store.ts`, and `modes/mcp/manager.ts` now resolve paths dynamically from `getConfigDir()` so `ASTRA_CONFIG_DIR` overrides apply everywhere.
- **Ask & Plan Mode Architecture (`modes/ask/orchestrator.ts`, `modes/plan/orchestrator.ts`)** — Restricted Ask Mode to a strictly read-only tool allowlist plus web and session tools (removing duplicate post-stream output), and restored Plan Mode's full structured flow (`generatePlan` -> `printPlan` -> `selectSteps` -> step execution -> approval) with full agent, web, session, browser, and MCP tools.
- **Package Scripts & Distribution (`package.json`)** — Added `typecheck` and `lint` (`tsc --noEmit`), updated `build` to `bun build ./index.ts --outdir dist --target bun --packages external` for Playwright compatibility, and included `config/` in published `files`.

### Fixed

- **Streaming Output & Spinner Corruption (`tui/spinner.ts`, `modes/agent/approval.ts`)** — Fixed terminal scroll/line corruption during streaming by preventing cursor save/restore and frame redraw collisions with `writeStreamChunk()`, implemented ANSI-safe column truncation without splitting escape codes or wide emoji glyphs, added nested pause tracking (`withSpinnerPaused`), and suppressed cursor/erase ANSI sequences in non-TTY streams.
- **60s+ Post-Response CLI Hang (`session/session-manager.ts`, `modes/mcp/manager.ts`, `modes/*/orchestrator.ts`)** — Replaced blocking end-of-session LLM summarization requests with fast local summaries, flushed session cache synchronously on exit (`flushSessionStore()`), unref'd the MCP health-check interval and cleared idle shutdown timers on empty client shutdowns, and ensured `BrowserService.getInstance().shutdown()` and `McpProxyManager.getInstance().shutdown()` run in `try/finally` blocks.
- **Sandbox Missing-Token Crash (`ai/ai.config.ts`, `modes/agent/orchestrator.ts`, `modes/ask/orchestrator.ts`, `modes/plan/orchestrator.ts`)** — Added graceful fallback to standard OpenRouter configuration (with one-time warning) when sandbox mode is enabled without stored sandbox tokens while `OPENROUTER_API_KEY` is configured, and caught model preload initialization errors cleanly without throwing an uncaught exception.
- **MCP Client v2 Compatibility & Stability (`modes/mcp/manager.ts`)** — Awaited async `createMCPClient()`, `client.tools()`, and `client.listTools()` calls, preserved `inputSchema`, merged global `~/.astra/mcp.json` and project `.astra/mcp-config.json`, fast-failed non-retryable spawn errors (`ENOENT`/`EACCES`), and wrapped MCP tool calls with a 60s execution timeout.
- **ToolExecutor & Browser Automation Reliability (`modes/agent/cdp-browser.ts`, `modes/agent/browser-service.ts`, `modes/agent/browser-tools.ts`, `modes/agent/tool-executor.ts`)** — Replaced Playwright's `--remote-debugging-pipe` child launcher (which stalled in Bun on Windows) with direct `--remote-debugging-port=0` browser spawning and a Bun-native WebSocket CDP driver (`CdpConnection` / `CdpPage` / `CdpLocator`), fixing `browser_navigate`, `contenteditable` typing in `robustType`, leaf-first `text=` matching, and unique/parent-anchored selectors in `browser_snapshot`; made `readFile()` / `readMultipleFiles()` overlay-aware, blocked `createFile()` duplicates already staged in the overlay, rebuilt staged overlay state on `discardStagedPath()`, guarded empty search strings + added `replaceAll` in `replaceInFile()`, fixed glob escaping and single-file filtering in `searchFiles()`, enforced excludes in `analyzeCodebase()`, allowed `.env.example` reads while keeping `.env*` blocked, added built-in `.skills/` to `skillRoots()`, enforced `allowShellExecution` and `"executed"` background status, confined screenshots via `resolveBrowserFilePath()`, escaped selector quotes in `parseSelector()`, validated keyboard combos in `validateKey()`, fixed tab cleanup/close listeners, and restricted `browser_evaluate` parenthesized retry to `SyntaxError`.
- **Multi-Agent Reliability (`modes/multi/workflow-builder.ts`, `modes/multi/multi-agent-orchestrator.ts`, `modes/multi/orchestrator.ts`)** — Preserved strategy config during workflow validation, fixed `"fail-at-end"` and DAG dependency failure propagation, switched parallel batches to `Promise.allSettled()` with per-agent timeouts, emitted numeric `duration` on `workflow:complete`, suppressed noisy console logs inside active spinners, and hardened JSON workflow extraction.
- **Retry, Storage & Test Fixes (`core/retry/`, `session/`, `ai/secure-storage.ts`, `tests/cli.test.ts`)** — Tightened HTTP status regex matching in `error-classifier.ts`, fixed custom classifier error messaging in `retry-engine.ts`, deduplicated `ActionHistoryManager` entries, fixed `keytar` optional dynamic import typing, and removed forced `process.exit(0)` from CLI smoke tests.

## [0.1.7] — 2026-07-13

### Added

- **Browser Automation via Playwright** — Integrated Playwright browser-automation capabilities. Added `modes/agent/browser-service.ts` and `modes/agent/browser-tools.ts` containing a set of 23 cross-platform browser automation tools (e.g. `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_take_screenshot`, etc.). Supports multiple tabs, key presses, element selection, viewport adjustments, and custom JS evaluation.
- **Model Context Protocol (MCP) Integration** — Integrated Model Context Protocol (MCP) client capabilities. Added `modes/mcp/manager.ts` allowing stdio-based MCP servers to register custom tools dynamically within the agent environment, with configurations read from `~/.astra/mcp.json` or `.astra/mcp-config.json`.
- **Persistent Workspace-Level Context** — Added `ProjectContextLoader` in `session/project-context.ts` to look for an optional `ASTRA.md` file in the workspace root. If found, it automatically injects workspace-specific conventions and guidelines into the system prompts of all active agents.
- **Persistent action history** — New `ActionHistoryManager` in `session/action-history.ts` that logs all approved/applied actions to a persistent global JSONL file at `~/.astra/history/actions.jsonl`. Each entry includes a UUID, session ID, workspace path, timestamp, and the full `ActionLog` record.
- **Cross-session action queries** — `ActionHistoryManager` exposes `getGlobalHistory(limit)` to retrieve recent actions across all sessions (newest first) and `searchHistoryByFile(targetPath)` to find all historical actions targeting a specific file path.
- **Automatic history sync on session end** — `endSession()` and `endMultiSession()` in `session/session-manager.ts` now automatically sync approved actions to the global history log upon completion.
- **Automatic history sync on apply** — `applyApprovedFromTracker()` in `modes/agent/tool-executor.ts` now records successfully applied actions to the global history in real-time, with graceful fallback when no session store is available.
- **Expanded Arcade Suite** — Integrated `Neon Rush` arcade game (`game/neon-rush.html`) into the standalone game selector (`astra play`).

### Changed

- **CLI Wakeup Screen and Interface Upgrades** — Completely redesigned the wakeup greeting animation and welcome screen CLI options in `tui/wakeup.ts`, and updated the setup wizard in `modes/setup.ts` and option routing in `modes/cli.ts`.
- **`applyApprovedFromTracker()` refactored** — Internal restructuring with clearly commented sections (folder ops, file ops, shell/tool ops) and a `successfullyAppliedActions` accumulator that feeds the history log after all operations complete.
- **`endMultiSession()` cleaned up** — Removed stale comment block, extracted `multiAgentApprovedActions` filter for clarity.

---

## [0.1.6] — 2026-07-04

### Added

- **Streaming output for Agent, Ask, and Plan modes** — All three modes now use `agent.stream()` with real-time text chunk display via a new `streamAgentCall()` helper. Chunks are rendered incrementally to the terminal using `ctx.writeStreamChunk()`, providing a responsive, no-wait output experience.
- **OpenRouter prompt caching** — `getAgentModel()` in `ai/ai.config.ts` now accepts an optional `sessionId` parameter and passes `X-OpenRouter-Cache: true` and `session_id` headers to the OpenRouter provider, enabling edge-cache hits and sticky-session prefix caching for improved latency on repeated prompts.
- **Session-aware model cache** — The model cache in `ai/ai.config.ts` now includes `sessionId` as part of the cache key, so models with different session contexts are correctly invalidated and reused.
- **Neon Memory & Neon Tetris** — Two new arcade games added to the `astra play` game selector, bringing the total to 5 mini-games.

### Changed

- **`getAgentModel()` signature updated** — Now accepts `sessionId?: string` to support prompt caching and sticky session routing. Cache invalidation logic updated accordingly.
- **Agent orchestrator streaming** — `modes/agent/orchestrator.ts` now uses `streamAgentCall()` with `onStepFinish` handler that logs tool calls with per-step duration and token counts.
- **Ask mode rewritten for streaming** — `modes/ask/orchestrator.ts` fully restructured to use `agent.stream()` with real-time chunk display and live token telemetry.
- **Plan mode rewritten for streaming** — `modes/plan/orchestrator.ts` fully restructured to use `agent.stream()` with real-time chunk display and live token telemetry.

---

## [0.1.5] — 2026-07-03

### Changed

- **Sandbox server migrated to remote** — Default sandbox server URL changed from `http://127.0.0.1:3000` (local) to `https://astra-server-oh6s.onrender.com` (remote Render deployment) across `ai/sandbox-config.ts` and `modes/setup.ts`.

### Documentation

- **README.md** — Comprehensive review and polish: fixed Ask mode mutation indicator, corrected Multi-Agent goal prompt text, added missing config file location (`~/.astra/logs/astra.log`), updated roadmap entries, corrected project structure tree.
- **CHANGELOG.md** — Reviewed and polished for consistency.
- **DOCUMENTATION.md** — Updated version header from `0.1.4` to `0.1.5`, fixed skills directory count from "three sources" to "four sources", aligned sandbox server URL references, added error logger documentation, updated project structure.

---

## [0.1.4] — 2026-07-02

### Removed

- **Bundled server** — The `server/` directory was removed. Sandbox mode's `activateSandbox()` still supports connecting to an external server, but Astra no longer ships one.
- **Build script updated** — Changed from building `server/server.ts` to building `index.ts`.
- Version bumped from `0.1.3` to `0.1.4`.

---

## [0.1.3] — 2026-07-01

### Added

- **Sandbox mode** — New `astra sandbox` command providing a secure execution environment with OS keychain credential storage (macOS Keychain, Windows Credential Vault, Linux Secret Service via `keytar`), AES-256-GCM encrypted file fallback, SHA-256 HMAC-signed server communication, API key validation, and in-memory key caching with 5-minute TTL.
- **Session store cache** — New in-memory cache layer for session reads/writes with 500ms debounced disk writes, LRU entry cache, and dirty tracking.
- **Cross-platform installers** — New `install/` directory with `install.sh` (Linux/macOS) and `install.bat` (Windows) handling Node.js, Bun, and `astrabot` installation with PATH configuration.
- **Skills system** — Five built-in skills (code-review, documentation, git-workflow, project-setup, test-runner) as `SKILL.md` files in `.skills/`, discoverable by agents via `list_skills` and `read_skill` tools.
- **Neon Memory & Neon Tetris** — Two new arcade games added to the `astra play` game selector.
- **`astra sandbox` command** — Registered as a new subcommand for sandbox mode activation.

### Changed

- **Direct prompt argument** — `astra "goal"` now auto-runs via the auto-router without showing the interactive menu.
- **Cosmic Drifter** — Added to the arcade game selector (existence-checked at runtime).

### Fixed

- Token streaming pipeline improvements.
- Minor bug fixes and polish.

---

## [0.1.2] — 2026-06-08

### Added

- **Streaming agent output** — All interaction modes migrated from `agent.generate()` to `agent.stream()` with real-time chunk display.
- **Token telemetry** — Live token counters (↑input / ↓output) during agent execution with velocity summary (tok/s) at completion.
- **Detailed step logging** — Tool calls logged with human-readable descriptions (e.g., `reading src/foo.ts`) including per-step duration and token counts.
- **Multi-agent streaming events** — New orchestrator event types: `agent:stream_start`, `agent:chunk`, `tool_executed`, `usage_updated`.
- **Neon Pong** — New arcade game built with HTML5 Canvas.
- Version bumped from `0.1.1` to `0.1.2`.

---

## [0.1.1] — 2026-06-07

### Added

- **Dynamic version in banner** — Wakeup banner now reads version from `package.json` at runtime.
- **npm binary entry point** — New `bin/astra` shebang file for global CLI installation.
- **CI pipeline** — GitHub Actions workflow running `bun install` → `bun test` on push/PR.
- **CLI smoke tests** — Integration tests for `--version`, `--help`, and command listing.
- **Agent identity prompts** — All multi-agent role system prompts and plan-mode planner prompt include identity preamble.
- **Telegram mode hidden** — Commented out in the wakeup mode selector (not yet implemented).

### Changed

- **Package rename** — `package.json` name changed from `astra` to `astrabot` (npm availability).
- **Build simplification** — Removed `tsc` compile step; Bun executes TypeScript directly.
- **README comprehensive rewrite** — Expanded from ~448 to ~981 lines with full installation, configuration, commands, tool reference, session management, multi-agent orchestration, retry system, project structure, and dependencies documentation.

### Fixed

- README Ask mode mutation indicator corrected.

---

## [0.1.0] — 2026-06-06

### Added

- **Five interaction modes** — Auto (intent classifier), Agent (autonomous coding), Ask (read-only Q&A), Plan (structured planning), Multi-Agent (orchestrated agent teams).
- **35+ agent tools** — Full filesystem access, shell execution, git integration, web research, project intelligence, staging, skills, and session tools.
- **Staging & approval pipeline** — All mutations staged in memory with per-file diff review before apply.
- **Session management** — Persistent sessions with LLM-generated summaries, auto-resume on interruption, 3-tier resume heuristics, and in-memory cache.
- **Multi-agent orchestration** — 5 strategies (Sequential, Parallel, Hierarchical, Collaborative, DAG), 5 agent roles, 6 workflow templates, fluent workflow builder with 10+ validation checks.
- **Retry system** — 7 error categories, 4 retry presets (aiCall, toolExecution, network, critical), exponential backoff with jitter.
- **Sandbox mode foundation** — Secure credential storage with OS keychain and encrypted fallback.
- **Arcade** — Retro Snake Classic and Neon Brick Breaker mini-games with local HTTP server.
- **`astra play` command** — Arcade game selector with auto-browser open.
- **`astra reset` command** — Full configuration purge with confirmation.
- **Breathing banner animation** — ASCII art banner with inhale/exhale brightness cycle and twinkling star field.
- **Animated spinner** — Metabolic rate engine with 4 rate states, mood-based shapes, and dynamic color gradients.
- **Setup wizard** — Interactive configuration for API keys, model selection, and skills directories.
- **Centralised error logger** — Rotating file output with in-memory ring buffer.
- **DOCUMENTATION.md** — Comprehensive technical documentation.
- **Project scaffolding** — Initial project structure with Bun, TypeScript, Commander, Vercel AI SDK, and OpenRouter.

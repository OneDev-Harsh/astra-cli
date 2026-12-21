# Astra Workspace Context (`ASTRA.md`)

This file is automatically loaded by `ProjectContextLoader` (`session/project-context.ts`) and injected into agent system prompts when running Astra inside this repository.

## Overview & Stack
- **Package**: `astrabot` (`astra` binary) — AI-native terminal pair programmer.
- **Runtime**: Bun (`>= 1.0.0`) executing TypeScript directly.
- **AI / SDKs**: Vercel AI SDK v6 (`ToolLoopAgent`), `@openrouter/ai-sdk-provider`, `@ai-sdk/openai-compatible@^2.0.96`, `@ai-sdk/mcp` v2, Playwright, `@clack/prompts`, Commander.

## TypeScript & Module Conventions
- `tsconfig.json` uses `"target": "ESNext"`, `"module": "Preserve"`, `"moduleResolution": "bundler"`, `"allowImportingTsExtensions": true`, `"verbatimModuleSyntax": true`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noFallthroughCasesInSwitch": true`, `"noImplicitOverride": true`.
- Use standard relative imports matching existing repository modules (e.g., `../config/index.ts`, `../../core/logger`), and use `import type` for type-only imports (`verbatimModuleSyntax`).
- Keep `@ai-sdk/openai-compatible` on the `^2.x` (`ai-v6`) line alongside `ai@^6.0.209`; `keytar` is optional and resolved dynamically in `ai/secure-storage.ts`.

## Architecture Boundaries
- `index.ts`: Commander CLI entry point — routes `astra [prompt...]`, global overrides (`--profile`, `--provider`, `--model`, `--base-url`, `--no-think`, `--tool-profile`), `--auto`/`-a`, `--mode`/`-m`, mode subcommands (`agent`, `ask`, `plan`, `multi`, `auto`), local/profile commands (`local`, `doctor`, `profile`), and utilities (`wakeup`, `setup`, `sandbox`, `play`, `reset`).
- `config/`: Layered JSON/JSONC configuration (`DEFAULT_CONFIG` < global `~/.astra/astra.json` < `$ASTRA_CONFIG` < project `astra.json`/`astra.jsonc` < `$ASTRA_CONFIG_CONTENT`), `{env:VAR}` / `{file:path}` substitution, atomic `updateGlobalConfig()`, schema validation (`provider`, `activeProfile`, `local`, `profiles`), and `migrateLegacyEnv()`. Always resolve paths via `getConfigDir()` (`ASTRA_CONFIG_DIR`).
- `ai/` & `ai/providers/`: Unified Vercel AI SDK v6 provider registry (`registry.ts`) supporting OpenRouter, Sandbox (with `OPENROUTER_API_KEY` fallback), and Local OpenAI-compatible runtimes (`local-openai.ts`, `presets.ts`, `local-discovery.ts`, `LocalProviderError`, `findLocalProviderError()`); secret-free `"{env:ASTRA_LOCAL_API_KEY}"` handling; `<configDir>/.env` loader (`config-loader.ts`) & credential storage (`secure-storage.ts`).
- `modes/`: Interaction modes (`cli.ts`, `auto.ts`, `local-setup.ts`, `setup-state.ts`, `setup.ts`, `stream-helpers.ts` with `filterToolsForProfile()`, `buildCompactContextSummary()`, `isBrowserAutomationRequest()`, and `finishReason: "length"` diagnostics), `agent/` (`ToolExecutor` staging overlay, `ActionTracker`, `agent-tools.ts`, `cdp-browser.ts`, `browser-service.ts`, `browser-tools.ts`, `approval.ts`, `diff-view.ts`, `orchestrator.ts`), `ask/` (strictly read-only allowlist), `plan/` (with `wrapModelForStructuredOutput`), `multi/` (`_getModelForAgent` routed via `getAgentModel`), and `mcp/` (`McpProxyManager`).
- `session/`: Atomic JSON session store, debounced cache (`flushSessionStore()`), session manager (fast local summaries in `endSession`/`endMultiSession`), `ActionHistoryManager` (`actions.jsonl`), and `ProjectContextLoader` (`ASTRA.md`).
- `core/`: Central rotating logger (`logs/astra.log`) and retry engine (`error-classifier.ts`, `retry-engine.ts`).
- `tui/`: ANSI-safe streaming spinner (`spinner.ts` with `withSpinnerPaused`), markdown terminal renderer (`terminal-md.ts`), and interactive banner (`wakeup.ts`).

## Engineering Invariants
1. **Staging-First Safety**: All file creations, edits, deletions, and queued shell commands must go through `ToolExecutor` + `ActionTracker` and require explicit approval via `runApprovalFlow()` before `applyApprovedFromTracker()` touches disk.
2. **Path & Exclude Protection**: Keep `resolveSafe()` / `resolveBrowserFilePath()` confined to the workspace root and keep `excludePatterns` enforced (`node_modules`, `.git`, `dist`, `build`, `.next`, `*.log`, `.env*` while permitting `.env.example`).
3. **Clean Exit & Event Loop Hygiene**: Always close `BrowserService.getInstance().shutdown()`, `McpProxyManager.getInstance().shutdown()`, and `flushSessionStore()` inside `try/finally` blocks on mode completion/abort. Any background interval/timer must call `.unref()`.
4. **Streaming Terminal Hygiene**: Do not write raw ANSI cursor sequences around streamed model chunks; route terminal progress through `SpinnerContext` (`writeStreamChunk`, `logStep`, `withSpinnerPaused`).
5. **Testing**: Add or update `*.test.ts` unit tests alongside behavioral changes.

## Verification Commands
Run these after modifying source files:
- Typecheck / Lint: `bun run typecheck` (or `./node_modules/.bin/tsc.exe --noEmit`)
- Tests: `bun test`
- Build bundle check: `bun run build`

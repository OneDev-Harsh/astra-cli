# Astra → OpenCode-Class Agentic CLI: Master Plan

> **Goal:** Evolve Astra (`astrabot`) from a prompt-driven mode-selector into a first-class
> agentic CLI comparable to OpenCode / Claude Code / Cursor CLI, without throwing away the
> parts that already work (staging/approval, multi-agent orchestration, Playwright, MCP, skills).

> **Method:** Incremental, phase-gated rewrites. Each phase is independently shippable and
> verifiable. No big-bang rewrite.

---

## 1. Where We Stand Today

### 1.1 What Already Works (keep & harden)

| Capability | Current State | Verdict |
|---|---|---|
| Staging + approval pipeline | In-memory overlay, per-file diffs, action tracker | ✅ Strong — keep, make it the permission engine's backend |
| Multi-agent orchestration | 5 strategies, 5 roles, 6 templates, message broker | ✅ Rare differentiator — keep |
| Playwright browser control | 23 tools, singleton browser service | ✅ Keep |
| MCP support | stdio servers, in-session management tools | ⚠️ Works but management is in-session only |
| Skills system | 5 built-in + Cursor/Claude/custom dirs | ⚠️ Good — add `.opencode/skills` dirs + `skill` permission |
| Session store | Debounced cache, auto-resume, LLM summaries | ⚠️ Good — add CLI management + stats + export |
| Retry engine / logger / loop detection | Mature | ✅ Keep |
| Streaming + token telemetry | Works | ✅ Keep, fold into TUI status bar |

### 1.2 The Core Gap

Astra is built around **@clack/prompts question flows** (`wakeup → pick mode → answer question →
approve → loop`). OpenCode-class tools are built around a **persistent, stateful TUI** where the
agent, mode, model, permissions, and files are live-editable mid-conversation. Almost every
feature below is downstream of that architectural decision.

### 1.3 Feature Parity Matrix

Legend: ✅ shipped · 🔶 partial / needs rework · ⬜ missing

| Feature | OpenCode | Astra | Notes |
|---|---|---|---|
| Persistent TUI with themes/keybinds | ✅ | 🔶 @clack prompts only | **Phase 1 — biggest single lever** |
| Primary/subagent model + `@` mention | ✅ | 🔶 fixed modes only | Phase 4 |
| Inline agent switch (Tab) / plan⇄build | ✅ | 🔶 separate modes | Phase 1/4 |
| JSON/JSONC merged config (global+project+env) | ✅ | ✅ `config/` (Phase 0 done) | done |
| `{env:}` / `{file:}` config substitution | ✅ | ✅ `config/variables.ts` | done |
| Multi-provider (models.dev, `auth login`) | ✅ | 🔶 OpenRouter only | Phase 2 |
| `models` listing / model switch mid-session | ✅ | 🔶 setup-wizard only | Phase 2 |
| Permission engine (allow/ask/deny + globs) | ✅ | 🔶 coarse role toggles | Phase 3 — backs all agents |
| Auto mode (`--auto`), once/always/reject | ✅ | ⬜ | Phase 3 |
| External directory + `.env` deny defaults | ✅ | 🔶 path-safety only | Phase 3 |
| `doom_loop` detection | ✅ | ✅ similar (loop warning) | keep, unify with permissions |
| Custom slash commands (`/cmd`, `$ARGUMENTS`) | ✅ | ⬜ | Phase 5 |
| Command palette (Ctrl+K / Ctrl+P) | ✅ | ⬜ | Phase 1 |
| AGENTS.md / rules globs / CLAUDE.md | ✅ | 🔶 ASTRA.md only | Phase 5 |
| LSP integration | ✅ | ⬜ | Phase 6 |
| Auto-format on edit | ✅ | 🔶 `format_project` tool only | Phase 6 |
| Snapshots + `/undo` `/redo` | ✅ | 🔶 action-log replay (roadmap) | Phase 7 |
| Context compaction (auto, prune) | ✅ | 🔶 transcript truncation only | Phase 7 |
| Share links | ✅ | ⬜ | Phase 8 |
| Headless server + HTTP API (`serve`) | ✅ | ⬜ | Phase 8 |
| Web UI / IDE extension / attach | ✅ | ⬜ | Phase 8 (stretch) |
| Plugins system | ✅ | ⬜ | Phase 9 |
| Rich CLI surface (session/stats/export/import) | ✅ | 🔶 bare | Phase 7/9 |
| GitHub/GitLab agents | ✅ | ⬜ | Phase 9 (stretch) |
| MCP CLI mgmt (`mcp add/list`, remote, OAuth) | ✅ | 🔶 in-session only | Phase 5 |

---

## 2. Target Architecture

```
astrabot/
├── index.ts                        # CLI entry (commander) — thin shell
├── config/                         # NEW: config system (Phase 0)
│   ├── types.ts                    #   Config schema (opencode.json-style)
│   ├── loader.ts                   #   merge global + project + env, precedence
│   ├── variables.ts                #   {env:} / {file:} substitution
│   └── schema.ts                   #   JSON schema for editor autocomplete
├── providers/                      # NEW: provider abstraction (Phase 2)
│   ├── types.ts                    #   ProviderConfig, ModelInfo, auth
│   ├── registry.ts                 #   provider list (models.dev-style)
│   ├── auth.ts                     #   auth login/list/logout, credential store
│   └── index.ts                    #   getModel(provider/model) -> AI SDK model
├── core/                           # keep: logger, retry, add permission engine
│   └── permissions/                # NEW: permission engine (Phase 3)
│       ├── types.ts                #   allow | ask | deny, pattern rules
│       ├── matcher.ts              #   glob matching (tool name, bash cmd, path)
│       ├── policy.ts               #   resolve(agent, tool, input) -> action
│       └── prompts.ts              #   once / always / reject UI
├── tui/                            # REWORK (Phase 1)
│   ├── index.tsx                   #   persistent TUI app (ink-style)
│   ├── components/                 #   chat pane, input, status bar, diff view
│   ├── keybinds.ts                 #   keybind map (defaults + user config)
│   ├── themes.ts                   #   theme registry
│   └── commands.ts                 #   slash-command palette
├── agents/                         # NEW: agent registry (Phase 4)
│   ├── registry.ts                 #   primary + subagent resolution
│   ├── builtin.ts                  #   build, plan, general, explore, scout
│   ├── loader.ts                   #   markdown/JSON agent files (.opencode/agents)
│   └── task-tool.ts                #   Task tool (subagent delegation)
├── commands/                       # NEW: slash command runner (Phase 5)
├── rules/                          # NEW: AGENTS.md / instructions loader (Phase 5)
├── lsp/                            # NEW (Phase 6)
├── formatter/                      # NEW (Phase 6)
├── snapshot/                       # NEW: undo/redo (Phase 7)
├── server/                         # NEW: headless HTTP API (Phase 8)
├── share/                          # NEW (Phase 8)
├── modes/                          # keep: agent/ask/plan/multi — refit onto config
├── session/                        # keep: store/cache/resume — add CLI mgmt
├── .skills/  ·  game/  ·  install/  ·  tests/
└── bin/astra
```

**Refit rule:** `modes/*`, `session/*`, `ai/*`, `core/*` stay. New subsystems are added
beside them. Every subsystem gets a public `index.ts` façade so the TUI and CLI stay decoupled.

---

## 3. Phases

### Phase 0 — Config System Foundation (est. 1 sprint)

The single source of truth everything else reads from.

- [x] `config/types.ts` — define `AstraConfig` schema: `model`, `small_model`, `provider`,
      `permission`, `agent`, `command`, `instructions`, `mcp`, `server`, `theme`, `keybinds`,
      `formatter`, `lsp`, `compaction`, `share`, `shell`, `autoupdate` (+ `retry`, `skillsDirs`
      for legacy migration).
- [x] `config/loader.ts` — precedence & merge:
      1. built-in defaults → 2. global `~/.astra/astra.json` → 3. env override
      (`ASTRA_CONFIG`) → 4. project `astra.json` (walk up to git root) → 5. inline
      (`ASTRA_CONFIG_CONTENT`). Deep-merge, later wins per key.
      Also: `astra.json`/`astra.jsonc` (JSONC = JSON with comments) support, `ASTRA_CONFIG_DIR`
      to relocate the global config dir, and `reloadConfig()`.
- [x] `config/variables.ts` — `{env:VAR}` and `{file:path}` substitution (resolve relative to
      config file dir; `~` expansion).
- [x] `config/schema.ts` + `config/astra.schema.json` — JSON schema for editor autocomplete;
      lightweight `validateConfig()` with actionable errors (no ajv dependency).
- [x] Migration shim: `migrateLegacyEnv()` reads legacy `~/.astra/.env` → emits `astra.json`
      with non-secret settings (`model`, `skillsDirs`, `retry`). Secrets (API keys) stay in
      `.env` and are never copied. One-time, idempotent.
- [x] Wiring: `getRetryConfig()`/`getMultiRetryConfig()` read merged config (env fallback);
      `getAgentModel()` falls back to `config.model` when `OPENROUTER_DEFAULT_MODEL` is unset.
- [x] Tests: `config/loader.test.ts`, `config/variables.test.ts`, `config/schema.test.ts`
      (37 tests, all passing).

**Implementation notes / deviations from plan:**
- Global config path is `~/.astra/astra.json` (not `~/.config/astra/`), to stay consistent with
  the existing `~/.astra` directory convention. Overridable via `ASTRA_CONFIG_DIR`.
- Arrays are **replaced** (not concatenated) by later config sources — predictable semantics.
- `{file:}` refs resolve relative to the config file that contains them (per-source).
- `config/index.ts` is the public façade (mirrors the existing `ai/index.ts` / `session/index.ts`
  pattern).

**Exit criteria (met):** `getConfig()` returns a validated, merged, immutable config; existing
env-var reads (`OPENROUTER_*`, `ASTRA_*`) route through it (retry + model).

---

### Phase 1 — Persistent TUI (the big one, est. 2–3 sprints)

Replace the `wakeup → select mode → prompt` flow with a stateful chat TUI. This is what makes
everything feel "OpenCode-like."

**Stack:** add `@clack/core` primitives OR adopt an Ink-style renderer (recommended: keep Bun
compatibility — `ink` works; fallback plan is raw ANSI + keypress parsing like the existing
`spinner.ts`). Full-screen raw-mode terminal session.

- [ ] `tui/index.tsx` — chat scrollback pane + bottom input line + status bar
      (agent · model · permission mode · token telemetry).
- [ ] Inline **agent switch** via Tab (Build ⇄ Plan equivalents) — reuse existing
      agent/plan orchestrators behind one interface; mutability determined by permissions
      (Phase 3), not by a separate code path.
- [ ] Slash-command palette (`Ctrl+P`): `/init`, `/undo`, `/redo`, `/share`, `/models`,
      `/agents`, `/new`, `/compact`, `/permissions`, custom commands (Phase 5).
- [ ] `@`-mention autocomplete for file references + subagents (Phase 4).
- [ ] Image drag-and-drop → base64 attachment (add `attachment.image` resize/normalize).
- [ ] Diff viewer pane: reuse `diff-view.ts`; arrow-key through hunks, `a`/`r` per hunk.
- [ ] Inline permission prompts (once/always/reject) — replaces pre-run "approve all" flow
      (Phase 3 hooks in).
- [ ] Themes + keybinds: `tui/themes.ts` + `tui/keybinds.ts`, configurable via `astra.json`
      `theme` / `keybinds`. Ship 2 themes (dark default + one light).
- [ ] Markdown rendering upgrade: reuse `terminal-md.ts`, add streaming cursor and clickable
      file paths (`file:line`).
- [ ] CLI flags: `--continue/-c`, `--session/-s`, `--fork`, `--prompt`, `--model/-m`,
      `--agent`, `--auto`, `--port/--hostname`.
- [ ] Tests: render smoke tests (mock keypresses), keybind resolution, palette filtering.

**Exit criteria:** `astra` opens a persistent full-screen TUI; a user can switch agent with Tab,
run `/init`, paste an image, and edit-approve hunks without ever leaving the session.

---

### Phase 2 — Provider Abstraction (est. 1 sprint)

Break the OpenRouter-only lock-in.

- [ ] `providers/types.ts` — `ProviderConfig { id, models, options: { baseURL, apiKey, timeout } }`.
- [ ] `providers/registry.ts` — built-in provider registry + JSON-over-HTTPS provider catalog
      (models.dev-style), cached to `~/.config/astra/models.json`; `ASTRA_MODELS_URL` override.
- [ ] `providers/auth.ts` — `astra auth login|list|logout [provider]`; credentials stored in
      `auth.json` (reuse `secure-storage.ts` for OS keychain where available). Read keys from
      env, `auth.json`, or provider `{env:}` config in precedence order.
- [ ] `providers/index.ts` — `getModel("provider/model", opts)` returns a Vercel AI SDK
      `LanguageModel`. Keep OpenRouter as default provider; sandbox mode becomes "a provider
      whose key comes from secure storage," not a special code path.
- [ ] `astra models [provider] [--refresh] [--verbose]` command.
- [ ] Session model switching: `/models` in TUI + `--model` flag.
- [ ] Tests: provider resolution, auth precedence, model listing with mocked catalog.

**Exit criteria:** a user can `astra auth login anthropic`, set `"model": "anthropic/..."` in
config, and run — zero Astra code changes per provider.

---

### Phase 3 — Permission Engine (est. 1 sprint)

Replace coarse role toggles with a real policy layer. **This is the foundation for both safety
and the agent system.**

- [ ] `core/permissions/types.ts` — `"allow" | "ask" | "deny"` + `permission: { tool: pattern→action }`.
- [ ] `core/permissions/matcher.ts` — wildcard glob matching (`*`, `?`) against: tool names,
      bash command strings, file paths, URL/query strings, subagent types, skill names.
- [ ] `core/permissions/policy.ts` — `resolve(agentId, tool, input)`. Last-match-wins, agent
      overrides global, `external_directory` auto-triggered for out-of-workspace paths.
- [ ] Defaults aligned to OpenCode: everything `allow` except `external_directory`=ask,
      `doom_loop`=ask, `.env*` read=deny (allow `.env.example`).
- [ ] Gate **every** tool in `agent-tools.ts` / `browser-tools.ts` / MCP tools through `policy`.
      Keep the staging overlay as the *apply* layer; permission `ask` produces the once/always/
      reject prompt; `deny` short-circuits.
- [ ] `--auto` mode: ask→allow unless explicitly denied. `astra run --auto`.
- [ ] Permissions surfacing in TUI status bar (`auto` indicator) + `/permissions` command.
- [ ] Migrate multi-agent roles to permission sets instead of hard-coded tool lists.
- [ ] Tests: matcher unit tests, resolution precedence, `.env` default, external_directory.

**Exit criteria:** one policy object fully determines tool availability for every agent;
existing agent/ask/plan/multi modes are re-expressed as `(agent, permission)` combos.

---

### Phase 4 — Agent System (est. 1–2 sprints)

User-definable primary + subagents, matching OpenCode's model.

- [ ] `agents/types.ts` — `AgentConfig { mode: primary|subagent|all, description, prompt,
      model, temperature, top_p, steps, permission, color, hidden, disable }`.
- [ ] Built-ins: **build** (primary, all perms), **plan** (primary, edit/bash=ask),
      **general/explore/scout** (subagents — scout clones deps into a managed cache).
- [ ] `agents/loader.ts` — load `.opencode/agents/*.md` (frontmatter) + `astra.json` `agent`
      blocks; merge project over global.
- [ ] Task tool (`task`) — primary agents delegate to subagents; respect `subagent_depth` and
      `permission.task` globs. Reuse existing multi-agent orchestrator machinery as the
      execution engine.
- [ ] `@`-mention in TUI input → subagent invocation; hidden subagents excluded from the menu.
- [ ] `astra agent create|list` commands (interactive generator).
- [ ] Title / summary / compaction hidden agents — wrap existing LLM-summary logic.
- [ ] Tests: loader frontmatter parsing, permission merge, subagent delegation via Task.

**Exit criteria:** `build`/`plan` Tab-switch is permission-driven; a user can drop a
`review.md` into `.opencode/agents/` and `@review` it in a session.

---

### Phase 5 — Commands, Rules, MCP CLI, Skills (est. 1 sprint)

- [ ] **Commands:** `astra.json` `command` blocks + `.opencode/commands/*.md`; `$ARGUMENTS`
      substitution; run via `/name args` in TUI and `astra run --command name`.
- [ ] **Rules:** load `AGENTS.md` (rename `ASTRA.md` support → also read AGENTS.md), plus
      `instructions: [globs]` from config, plus `.cursor/rules/*.md` and `CLAUDE.md` opt-in.
      Centralize in `rules/loader.ts`; inject into system prompt (reuse `project-context.ts`).
- [ ] **MCP CLI:** `astra mcp add|list|auth|logout|debug`; support remote (HTTP/SSE) servers and
      OAuth; move config from `.astra/mcp.json` into `astra.json` `mcp`.
- [ ] **Skills:** add `.opencode/skills/` and `~/.config/astra/skills/` to the lookup dirs;
      add `skill` permission; keep `SKILLS_DIRS`.
- [ ] **Shell config:** `shell` option (default auto-detect) used by both TUI and tool calls.
- [ ] Tests: command template expansion, rule glob loading, MCP remote connect (mock).

---

### Phase 6 — Code Intelligence (est. 1–2 sprints)

- [ ] **LSP:** optional per-language servers (`typescript`, `python`, `go`). `lsp` permission.
      Wire `hover`/`definition` results as tool output; feed diagnostics to the diff view.
      Recommend Bun-compatible clients or run via stdio like MCP.
- [ ] **Formatters:** `formatter` config (prettier + custom `command`+`extensions`); run after
      approved edits automatically; map existing `format_project` tool onto it.
- [ ] `detect_framework`/`read_package_json` keep working (already present).
- [ ] Tests: formatter invocation on edit (temp project), LSP tool contract with a stub server.

---

### Phase 7 — Context & Mutation Control (est. 1 sprint)

- [ ] **Compaction:** `compaction.auto` + `prune` + `reserved`; add a `compact` hidden agent
      that summarizes the transcript (reuse session-context); trigger at context threshold.
- [ ] **Snapshots / undo-redo:** track pre-edit file state (internal git repo or content-addressed
      store, configurable `snapshot: true|false`). `/undo` `/redo` revert changes and restore
      the prior prompt. Implement on top of existing `actions.jsonl` history.
- [ ] **Session CLI:** `astra session list|delete`, `astra stats [--days] [--models] [--tools]`,
      `astra export [id] [--sanitize]`, `astra import <file|url>`.
- [ ] Tests: compaction summary generation, snapshot round-trip, undo across multiple edits,
      export/import round-trip.

---

### Phase 8 — Server, Share, Web (est. 2 sprints, stretch)

- [ ] `server/` — headless HTTP API over the session store: create/list/send/resume sessions,
      SSE event stream, tool events. Reuse `session/*` and a thin agent adapter.
- [ ] `astra serve` (with `OPENCODE_SERVER_PASSWORD`-style basic auth), `astra web` (static
      client), `astra attach` (TUI to remote backend).
- [ ] Share: `/share` uploads a sanitized transcript → short link (`astra share`), config
      `share: manual|auto|disabled`.
- [ ] Tests: server API contract, auth, attach flow against a mock.

---

### Phase 9 — Plugins & Full CLI Surface (est. 1–2 sprints, stretch)

- [ ] **Plugins:** `.opencode/plugins/` + npm plugin loader; hook points: `tool.register`,
      `event.*` (session/step/tool), `permission.post`. Config `plugin: []`.
- [ ] Remaining CLI: `astra debug` (config/db/logs), `astra db`, `astra upgrade`,
      `astra uninstall`, `astra pr`.
- [ ] GitHub/GitLab agents (`astra github install|run`) — reuse multi-agent templates.
- [ ] Enterprise-ish: managed config directory, `disabled_providers`/`enabled_providers`,
      remote config via `.well-known/astra`.

---

## 4. Cross-Cutting Workstreams (start early, run continuously)

### 4.1 Testing & CI

Currently **one** test file for a 60+ tool system — unacceptable at this scope.

- [ ] Unit tests: config loader, permission matcher/policy, diff view, session store, snapshot.
- [ ] Integration tests: an end-to-end agent run against a **mock LLM** (deterministic tool-call
      script) asserting staging → approval → apply flow; a browser test with Playwright's
      bundled Chromium against a local fixture site.
- [ ] TUI tests: keypress-driven render tests (Phase 1).
- [ ] CI on GitHub Actions (Bun): `bun test`, `bun run lint`, `tsc --noEmit`.
- [ ] `ASTRA.md` says "run `bun run lint`" — add the lint script + eslint/prettier config if it
      doesn't exist.

### 4.2 Tool Consistency

- [ ] Align README tool counts ("35+" / "60+" inconsistency) with one generated tool manifest.
- [ ] Every tool gets: zod schema, permission key, docs entry, test.

### 4.3 Security Hardening

- [ ] Shell tool: command allowlist layer (beyond path checks) — e.g. block `rm -rf` outside
      workspace, `curl | sh`; recommend permission deny defaults for destructive prefixes.
- [ ] `run_command` currently sync with no policy — gate through Phase 3 engine.
- [ ] Sandbox: re-evaluate the hardcoded remote server + fixed model; document trust model or
      make the server URL/configurable provider.
- [ ] Secrets: ensure `.env`/`auth.json` never logged, never in diff output.

### 4.4 Performance & UX

- [ ] Warm-start server to avoid MCP cold boot on each `astra run` (Phase 8).
- [ ] File watcher for project changes → live session context (opt-in).
- [ ] Terminal title updates, mouse support, scroll acceleration (TUI polish).

---

## 5. Recommended Execution Order

| Order | Phase | Deliverable | Ships as |
|---|---|---|---|
| 1 | **0** | Config system | ✅ done (`config/`) |
| 2 | **3** | Permission engine | astra 0.3.0 |
| 3 | **2** | Multi-provider | astra 0.4.0 |
| 4 | **4** | Agent system | astra 0.5.0 |
| 5 | **1** | Persistent TUI | astra 0.6.0 |
| 6 | **5** | Commands/rules/MCP/skills | astra 0.7.0 |
| 7 | **6** | LSP + formatters | astra 0.8.0 |
| 8 | **7** | Compaction + undo + session CLI | astra 0.9.0 |
| 9 | **8** | Server/share/web | astra 1.0.0 |
| 10 | **9** | Plugins + full CLI | astra 1.x |

**Rationale for ordering:** Config (0) is the dependency of everything. Permissions (3) before
agents (4) so agents are *defined* by permissions, not hard-coded. Providers (2) early to kill
vendor lock. TUI (1) is the biggest risk, so it's delayed until the core layers it renders are
stable — it's also the visible payoff, so cap it tightly (3 sprints max). If time-boxed, do
0→3→4→1 and ship a compelling TUI with single-provider + agents; that alone matches the daily
developer experience of OpenCode for most users.

---

## 6. Risks & Mitigations

| Risk | Mitigation |
|---|---|
| TUI rewrite scope creep | Fixed time-box; ship a minimal but *persistent* chat TUI first, polish later |
| Ink/rendering incompatibility with Bun | Fallback: raw ANSI keypress loop (existing spinner code is proof-of-concept) |
| Permission engine breaking the approval flow | Keep staging overlay as apply-layer; add policy as a front gate behind a feature flag during Phase 3 |
| Multi-agent orchestration regressions | Refit onto permissions gradually; existing templates as golden integration tests |
| One maintainer, large surface | Strict phase gating, no parallel unlanded work, tests before merge |
| Sandbox remote server trust | Make server URL/model configurable in Phase 2; document trust boundary |

---

## 7. Definition of Done (project level)

- `astra` opens a persistent TUI with Tab agent-switch, `/` palette, `@` mentions, inline
  permission prompts, and themed output.
- Any `provider/model` string works via `astra auth login` + config, including local models.
- Permissions are granular, default-safe (`.env` denied, external dirs ask), and per-agent.
- Users can define agents, commands, and rules as plain files in the project or global config.
- Undo/redo works across sessions via snapshots; context auto-compacts.
- A headless server API exists and the TUI can attach to it.
- Test suite covers config, permissions, staging/approval, snapshot, and an end-to-end agent run.

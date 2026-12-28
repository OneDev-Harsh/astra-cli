#!/usr/bin/env bun

import { Command } from "commander";
import { runWakeup, printBanner } from "./tui/wakeup";
import { ensureEnhancedUiFactoryRegistered, runInteractiveSession } from "./tui/interactive-session.ts";
import { resolveEffectiveUiMode, shutdownUi } from "./tui/ui-manager.ts";
import { runSetup } from "./modes/setup";
import pkg from "./package.json" with { type: "json" };
import fs from "fs";
import path from "path";
import os from "os";
import chalk from "chalk";
import figlet from "figlet";
import { confirm, isCancel, select } from "@clack/prompts";
import { spawn } from "child_process";
import { runAutoMode } from "./modes/auto";
import { runAskMode } from "./modes/ask/orchestrator";
import { runPlanMode } from "./modes/plan/orchestrator";
import { runMultiAgentMode } from "./modes/multi/orchestrator";
import {
  discoverLocalServers,
  fetchModelsFromServer,
  getEnv,
  getLocalPreset,
  getSandboxConfigSafe,
  activateSandbox,
  isLocalProvider,
  LOCAL_PRESETS,
  resolveProviderConfigSafe,
  SANDBOX_MODEL,
  setRuntimeModelOverrides,
  testLocalConnection,
  type ModelOverride,
} from "./ai";
import {
  getConfig,
  parseUiMode,
  PROVIDER_TYPES,
  SHELL_POLICY_MODES,
  setRuntimeUiModeOverride,
  TOOL_PROFILES,
  UI_MODES,
  type ProviderType,
  type ToolProfile,
} from "./config/index.ts";
import { withSpinner } from "./tui/spinner";
import { registerProcessErrorHandlers } from "./core/logger";
import { runAgentMode } from "./modes/agent/orchestrator";
import { parseShellPolicyMode, setRuntimeShellPolicy } from "./modes/agent/shell-policy.ts";
import { runLocalSetupFlow } from "./modes/local-setup";
import { removeSavedProfile, switchActiveProfile } from "./modes/setup-state";
import {
  MemorySecretError,
  VALID_MEMORY_CATEGORIES,
  VALID_MEMORY_SCOPES,
  clearMemories,
  forgetMemory,
  listMemories,
  recallMemories,
  saveMemory,
  type MemoryCategory,
  type MemoryScope,
} from "./core/memory/index.ts";
import {
  clearWorkspaceIndex,
  createEmbedder,
  getWorkspaceIndexStatus,
  indexWorkspace,
} from "./core/rag/index.ts";
import { closeAllMemoryDbs } from "./session";

registerProcessErrorHandlers();

const program = new Command();

function openUrlSafely(url: string): void {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    }
  } catch {
    // Non-fatal if browser opener isn't available
  }
}

program
  .name("astra")
  .description("Astra CLI — AI-native development companion")
  .version(pkg.version, "-v, --version", "Output the current version")
  .option("--profile <name>", "Use a named provider profile from astra.json")
  .option("--provider <provider>", `Override provider (${PROVIDER_TYPES.join(", ")})`)
  .option("--model <model>", "Override model identifier for this run")
  .option("--base-url <url>", "Override local OpenAI-compatible server base URL")
  .option("--no-think", "Disable thinking/reasoning output on local models for this run")
  .option("--tool-profile <profile>", "Tool set profile: auto, full, or core")
  .option("--shell-policy <policy>", "Shell execution policy: ask, allow-readonly, or allow-all")
  .option("--ui <mode>", `Terminal UI mode: ${UI_MODES.join(", ")}`);

program.hook("preAction", () => {
  const opts = program.opts<{
    profile?: string;
    provider?: string;
    model?: string;
    baseUrl?: string;
    think?: boolean;
    toolProfile?: string;
    shellPolicy?: string;
    ui?: string;
  }>();

  const overrides: ModelOverride = {};
  if (opts.profile) overrides.profile = opts.profile;
  if (opts.provider) {
    const p = opts.provider.trim().toLowerCase() as ProviderType;
    if (!PROVIDER_TYPES.includes(p)) {
      console.error(chalk.red(`\n  ✗ Unknown provider "${opts.provider}". Supported: ${PROVIDER_TYPES.join(", ")}.\n`));
      process.exit(1);
    }
    overrides.provider = p;
  }
  if (opts.model) overrides.model = opts.model;
  if (opts.baseUrl) overrides.baseUrl = opts.baseUrl;
  if (opts.think === false) overrides.noThink = true;
  if (opts.toolProfile) {
    const tp = opts.toolProfile.trim().toLowerCase() as ToolProfile;
    if (!TOOL_PROFILES.includes(tp)) {
      console.error(chalk.red(`\n  ✗ Unknown tool profile "${opts.toolProfile}". Use: auto, full, core.\n`));
      process.exit(1);
    }
    overrides.toolProfile = tp;
  }

  setRuntimeModelOverrides(overrides);

  if (opts.shellPolicy) {
    try {
      setRuntimeShellPolicy(parseShellPolicyMode(opts.shellPolicy));
    } catch {
      console.error(
        chalk.red(`\n  ✗ Unknown shell policy "${opts.shellPolicy}". Use: ${SHELL_POLICY_MODES.join(", ")}.\n`),
      );
      process.exit(1);
    }
  } else {
    setRuntimeShellPolicy(undefined);
  }

  if (opts.ui) {
    try {
      setRuntimeUiModeOverride(parseUiMode(opts.ui));
    } catch {
      console.error(
        chalk.red(`\n  ✗ Unknown UI mode "${opts.ui}". Use: ${UI_MODES.join(", ")}.\n`),
      );
      process.exit(1);
    }
  } else {
    setRuntimeUiModeOverride(undefined);
  }
});

async function runLocalDiagnostics(): Promise<void> {
  console.log(chalk.bold("\n  Astra Local & Provider Diagnostics\n"));

  const resolved = resolveProviderConfigSafe();
  if (!resolved) {
    console.log(chalk.yellow("  Provider status: Configuration error or invalid profile."));
  } else if (isLocalProvider(resolved.provider)) {
    console.log(chalk.bold("  Active provider: ") + chalk.cyan(`Local (${resolved.backend ?? resolved.provider})`));
    if (resolved.profileName) console.log(chalk.dim(`  Profile:         ${resolved.profileName}`));
    console.log(chalk.dim(`  Endpoint:        ${resolved.baseUrl ?? "(default)"}`));
    console.log(chalk.dim(`  Model:           ${resolved.modelId || "(not set)"}`));
    console.log(chalk.dim(`  Tool profile:    ${resolved.resolvedToolProfile} (configured: ${resolved.toolProfile})`));
    console.log(chalk.dim(`  Thinking mode:   ${resolved.thinking}`));

    if (resolved.modelId) {
      const check = await withSpinner(
        {
          message: `Testing ${resolved.modelId}...`,
          doneMessage: "healthy",
          failMessage: "unreachable",
        },
        async () => testLocalConnection(resolved),
      );
      if (check.ok) {
        console.log(chalk.green(`\n  ✔ Active local endpoint healthy (TTFT: ${check.ttftMs ?? 0}ms, models: ${check.modelCount ?? "?"})\n`));
      } else {
        console.log(chalk.red(`\n  ✗ ${check.error ?? "Local endpoint check failed"}`));
        if (check.hint) console.log(chalk.dim(`    Tip: ${check.hint}`));
        console.log();
      }
    }
  } else if (resolved.provider === "sandbox") {
    console.log(chalk.bold("  Active provider: ") + chalk.cyan(`Sandbox (${resolved.modelId})\n`));
  } else {
    const hasKey = Boolean(getEnv("OPENROUTER_API_KEY"));
    console.log(chalk.bold("  Active provider: ") + chalk.cyan("OpenRouter (Standard)"));
    console.log(chalk.dim(`  Model:           ${resolved.modelId || "(not set)"}`));
    console.log(chalk.dim(`  API key:         ${hasKey ? "configured" : "missing"}\n`));
  }

  const servers = await withSpinner(
    {
      message: "Scanning localhost ports...",
      doneMessage: "scan complete",
      failMessage: "scan failed",
    },
    async () => discoverLocalServers(800),
  );

  if (servers.length === 0) {
    console.log(chalk.yellow("  No local LLM servers detected running right now."));
    console.log(chalk.dim("  Start one and re-run:"));
    for (const preset of LOCAL_PRESETS.filter((p) => p.probePorts.length > 0)) {
      console.log(chalk.dim(`    • ${preset.label.padEnd(26)} `) + chalk.cyan(preset.startHint));
    }
    console.log();
    return;
  }

  console.log(chalk.bold("\n  Running local servers detected:\n"));
  for (const s of servers) {
    const modelPreview =
      s.authRequired
        ? "auth required (set ASTRA_LOCAL_API_KEY)"
        : s.models.length > 0
          ? `${s.models.length} model(s): ${s.models.slice(0, 4).join(", ")}${s.models.length > 4 ? "…" : ""}`
          : "0 models listed";
    console.log(
      `    ${chalk.green("●")} ${chalk.bold(s.label)} ${chalk.dim(`(${s.baseUrl})`)} · ${s.latencyMs}ms`,
    );
    console.log(`      ${chalk.dim(modelPreview)}`);
  }
  console.log();
}

async function runLocalModelsList(): Promise<void> {
  const resolved = resolveProviderConfigSafe();
  if (resolved && isLocalProvider(resolved.provider) && resolved.baseUrl) {
    try {
      const models = await fetchModelsFromServer(
        resolved.baseUrl,
        resolved.apiKey,
        resolved.backend ?? getLocalPreset("openai-compatible").backend,
        3000,
      );
      if (models.length === 0) {
        console.log(chalk.yellow(`\n  Server at ${resolved.baseUrl} returned no models.\n`));
        return;
      }
      console.log(chalk.bold(`\n  Models at ${resolved.baseUrl}:\n`));
      for (const m of models) {
        const marker = m === resolved.modelId ? chalk.green(" ← active") : "";
        console.log(`    • ${m}${marker}`);
      }
      console.log();
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`\n  ✗ ${msg}\n`));
      process.exitCode = 1;
      return;
    }
  }

  const servers = await discoverLocalServers(800);
  if (servers.length === 0) {
    console.log(chalk.yellow('\n  No active local provider configured and no servers detected. Run "astra local setup".\n'));
    return;
  }
  for (const s of servers) {
    console.log(chalk.bold(`\n  ${s.label} (${s.baseUrl}):`));
    if (s.models.length === 0) console.log(chalk.dim("    (no models listed)"));
    for (const m of s.models) console.log(`    • ${m}`);
  }
  console.log();
}

const localCmd = program
  .command("local")
  .description("Configure and inspect local LLM runtimes (Ollama, Unsloth, llama.cpp, LM Studio, vLLM)")
  .action(async () => {
    await runLocalSetupFlow({ standalone: true });
  });

localCmd
  .command("setup")
  .description("Run the interactive local LLM setup wizard")
  .action(async () => {
    await runLocalSetupFlow({ standalone: true });
  });

localCmd
  .command("status")
  .description("Check active provider health, local server discovery, and TTFT")
  .action(async () => {
    await runLocalDiagnostics();
  });

localCmd
  .command("models")
  .description("List models reported by the active or detected local server(s)")
  .action(async () => {
    await runLocalModelsList();
  });

program
  .command("doctor")
  .description("Alias for 'astra local status' — check provider health and local servers")
  .action(async () => {
    await runLocalDiagnostics();
  });

function printProfilesList(): void {
  const cfg = getConfig();
  const resolved = resolveProviderConfigSafe();
  const profiles = Object.entries(cfg.profiles ?? {});
  console.log(chalk.bold("\n  Astra Provider Profiles\n"));
  console.log(
    chalk.dim(
      `  Active: ${
        resolved
          ? `${resolved.provider}${resolved.profileName ? ` (profile: ${resolved.profileName})` : ""} · ${resolved.modelId || "(no model)"}`
          : "unconfigured"
      }\n`,
    ),
  );
  if (profiles.length === 0) {
    console.log(chalk.dim('  No saved profiles. Run "astra setup" to create one.\n'));
    return;
  }
  for (const [name, p] of profiles) {
    const active = cfg.activeProfile === name ? chalk.green(" ← active") : "";
    console.log(
      `    • ${chalk.bold(name)}${active} — ${p.provider}${p.model ? ` · ${p.model}` : ""}${p.baseUrl ? ` (${p.baseUrl})` : ""}`,
    );
  }
  console.log(chalk.dim('\n  Switch profiles: astra profile use <name | openrouter | sandbox>\n'));
}

const profileCmd = program
  .command("profile")
  .description("Manage saved provider/model profiles in astra.json")
  .action(() => {
    printProfilesList();
  });

profileCmd
  .command("list")
  .description("List saved provider profiles")
  .action(() => {
    printProfilesList();
  });

profileCmd
  .command("use <name>")
  .description("Switch active provider profile (or 'openrouter' / 'sandbox')")
  .action((name: string) => {
    try {
      const res = switchActiveProfile(name);
      console.log(chalk.green(`\n  ✔ Switched active configuration to "${res.name}" (${res.kind}).\n`));
    } catch (err) {
      console.error(chalk.red(`\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`));
      process.exitCode = 1;
    }
  });

profileCmd
  .command("remove <name>")
  .description("Remove a saved provider profile from ~/.astra/astra.json")
  .action((name: string) => {
    const res = removeSavedProfile(name);
    if (!res.removed) {
      console.log(chalk.yellow(`\n  Profile "${name}" not found.\n`));
      return;
    }
    console.log(
      chalk.green(`\n  ✔ Removed profile "${name}".`) +
        (res.clearedActive ? chalk.dim(" Active profile cleared.") : "") +
        "\n",
    );
  });

function printMemoryList(opts?: { scope?: MemoryScope; category?: MemoryCategory }): void {
  try {
    const items = listMemories({
      workspacePath: process.cwd(),
      scope: opts?.scope,
      category: opts?.category,
      limit: 100,
    });
    console.log(chalk.bold("\n  Astra Durable Memory\n"));
    if (items.length === 0) {
      console.log(chalk.dim("  No saved memories for this workspace.\n"));
      return;
    }
    for (const m of items) {
      console.log(
        `    • ${chalk.cyan(m.canonicalKey)} ${chalk.dim(`[${m.scope}/${m.category}]`)} ${chalk.gray(`(${m.id})`)}`,
      );
      console.log(`      ${m.content}`);
    }
    console.log();
  } finally {
    closeAllMemoryDbs();
  }
}

const memoryCmd = program
  .command("memory")
  .description("Manage durable SQLite user memories across global and workspace scopes")
  .option("--scope <scope>", "Filter scope: global | workspace")
  .option("--category <category>", "Filter category")
  .action((opts: { scope?: string; category?: string }) => {
    const scope = opts.scope as MemoryScope | undefined;
    const category = opts.category as MemoryCategory | undefined;
    if (scope && !VALID_MEMORY_SCOPES.includes(scope)) {
      console.error(chalk.red(`\n  ✗ Invalid scope "${scope}". Use: ${VALID_MEMORY_SCOPES.join(", ")}\n`));
      process.exitCode = 1;
      return;
    }
    if (category && !VALID_MEMORY_CATEGORIES.includes(category)) {
      console.error(chalk.red(`\n  ✗ Invalid category "${category}". Use: ${VALID_MEMORY_CATEGORIES.join(", ")}\n`));
      process.exitCode = 1;
      return;
    }
    printMemoryList({ scope, category });
  });

memoryCmd
  .command("list")
  .description("List saved memories for this workspace and global scope")
  .option("--scope <scope>", "Filter scope: global | workspace")
  .option("--category <category>", "Filter category")
  .action((opts: { scope?: string; category?: string }) => {
    const scope = opts.scope as MemoryScope | undefined;
    const category = opts.category as MemoryCategory | undefined;
    if (scope && !VALID_MEMORY_SCOPES.includes(scope)) {
      console.error(chalk.red(`\n  ✗ Invalid scope "${scope}".\n`));
      process.exitCode = 1;
      return;
    }
    if (category && !VALID_MEMORY_CATEGORIES.includes(category)) {
      console.error(chalk.red(`\n  ✗ Invalid category "${category}".\n`));
      process.exitCode = 1;
      return;
    }
    printMemoryList({ scope, category });
  });

memoryCmd
  .command("add <key> <content>")
  .description("Save a durable preference, workflow, constraint, or architecture note")
  .option("--category <category>", "Memory category (preference|workflow|architecture|tech_stack|constraint|fact)", "fact")
  .option("--scope <scope>", "Memory scope (workspace|global)", "workspace")
  .action(async (key: string, content: string, opts: { category: string; scope: string }) => {
    const category = opts.category as MemoryCategory;
    const scope = opts.scope as MemoryScope;
    if (!VALID_MEMORY_CATEGORIES.includes(category)) {
      console.error(chalk.red(`\n  ✗ Invalid category "${opts.category}". Use: ${VALID_MEMORY_CATEGORIES.join(", ")}\n`));
      process.exitCode = 1;
      return;
    }
    if (!VALID_MEMORY_SCOPES.includes(scope)) {
      console.error(chalk.red(`\n  ✗ Invalid scope "${opts.scope}". Use: global, workspace\n`));
      process.exitCode = 1;
      return;
    }
    try {
      const res = await saveMemory({
        key,
        content,
        category,
        scope,
        workspacePath: process.cwd(),
      });
      console.log(
        chalk.green(`\n  ✔ Saved [${res.record.scope}/${res.record.category}] ${res.record.canonicalKey} (${res.record.id})\n`),
      );
    } catch (err) {
      if (err instanceof MemorySecretError) {
        console.error(chalk.red(`\n  ✗ ${err.message}\n`));
      } else {
        console.error(chalk.red(`\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`));
      }
      process.exitCode = 1;
    } finally {
      closeAllMemoryDbs();
    }
  });

memoryCmd
  .command("search <query>")
  .description("Search saved memories and related past sessions")
  .action(async (query: string) => {
    try {
      const res = await recallMemories({
        query,
        workspacePath: process.cwd(),
        includeSessions: true,
      });
      console.log(`\n${res.formatted}\n`);
    } finally {
      closeAllMemoryDbs();
    }
  });

memoryCmd
  .command("forget <idOrKey>")
  .description("Remove an active memory by id or key")
  .action((idOrKey: string) => {
    try {
      const removed = forgetMemory(idOrKey, process.cwd());
      if (removed === 0) {
        console.log(chalk.yellow(`\n  No matching active memory found for "${idOrKey}".\n`));
      } else {
        console.log(chalk.green(`\n  ✔ Removed ${removed} memory record(s) for "${idOrKey}".\n`));
      }
    } finally {
      closeAllMemoryDbs();
    }
  });

memoryCmd
  .command("clear")
  .description("Clear saved memories")
  .option("--scope <scope>", "Scope to clear: global | workspace")
  .option("-y, --yes", "Skip confirmation prompt")
  .action(async (opts: { scope?: string; yes?: boolean }) => {
    const scope = opts.scope as MemoryScope | undefined;
    if (scope && !VALID_MEMORY_SCOPES.includes(scope)) {
      console.error(chalk.red(`\n  ✗ Invalid scope "${scope}".\n`));
      process.exitCode = 1;
      return;
    }
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.error(chalk.red("\n  ✗ Refusing to clear memories in non-interactive mode without --yes.\n"));
        process.exitCode = 1;
        return;
      }
      const ok = await confirm({
        message: scope ? `Clear all ${scope} memories?` : "Clear all workspace & global memories for this project?",
        initialValue: false,
      });
      if (isCancel(ok) || !ok) {
        console.log(chalk.dim("  Cancelled.\n"));
        return;
      }
    }
    try {
      const cleared = clearMemories({ scope, workspacePath: process.cwd() });
      console.log(chalk.green(`\n  ✔ Cleared ${cleared} memory record(s).\n`));
    } finally {
      closeAllMemoryDbs();
    }
  });

const indexCmd = program
  .command("index")
  .description("Build and inspect the local Hybrid RAG index (FTS5 + optional CPU embeddings)")
  .argument("[targetPath]", "Workspace directory to index (defaults to current working directory)")
  .option("--rebuild", "Drop existing workspace index and rebuild from scratch")
  .action(async (targetPath: string | undefined, opts: { rebuild?: boolean }) => {
    const ws = path.resolve(targetPath ?? process.cwd());
    const appCfg = getConfig();
    const embedder = createEmbedder(appCfg.rag?.embedding);
    try {
      const stats = await withSpinner(
        {
          message: `${opts.rebuild ? "Rebuilding" : "Indexing"} workspace ${path.basename(ws)}...`,
          doneMessage: "Workspace index up to date",
          failMessage: "Workspace indexing failed",
        },
        () =>
          indexWorkspace(ws, {
            config: appCfg.rag,
            forceRebuild: Boolean(opts.rebuild),
            embedder,
          }),
      );
      console.log(chalk.bold("\n  Workspace RAG Index\n"));
      console.log(`    Path     : ${chalk.cyan(stats.workspacePath)}`);
      console.log(`    Updated  : ${stats.indexed} file(s) · Unchanged skipped: ${stats.skippedUnchanged} · Removed: ${stats.removed}`);
      console.log(`    Chunks   : ${stats.totalChunks} total · Embedded: ${stats.embeddedChunks}${stats.embeddingModel ? ` (${stats.embeddingModel})` : " (FTS5 BM25 only)"}`);
      console.log(`    Elapsed  : ${stats.durationMs}ms\n`);
    } finally {
      closeAllMemoryDbs();
    }
  });

indexCmd
  .command("status [targetPath]")
  .description("Show RAG index status for a workspace")
  .action((targetPath?: string) => {
    const ws = path.resolve(targetPath ?? process.cwd());
    try {
      const status = getWorkspaceIndexStatus(ws);
      console.log(chalk.bold("\n  Workspace RAG Status\n"));
      console.log(`    Path       : ${chalk.cyan(status.workspacePath)}`);
      console.log(`    Files      : ${status.indexedFiles}`);
      console.log(`    Chunks     : ${status.totalChunks}`);
      console.log(`    Embeddings : ${status.embeddedChunks}${status.embeddingModel ? ` (${status.embeddingModel})` : " (FTS5 BM25 only)"}`);
      console.log(`    Updated At : ${status.lastIndexedAt ?? "never"}\n`);
    } finally {
      closeAllMemoryDbs();
    }
  });

indexCmd
  .command("rebuild [targetPath]")
  .description("Rebuild the workspace RAG index from scratch")
  .action(async (targetPath?: string) => {
    const ws = path.resolve(targetPath ?? process.cwd());
    const appCfg = getConfig();
    const embedder = createEmbedder(appCfg.rag?.embedding);
    try {
      const stats = await indexWorkspace(ws, {
        config: appCfg.rag,
        forceRebuild: true,
        embedder,
      });
      console.log(
        chalk.green(
          `\n  ✔ Rebuilt index for ${stats.workspacePath}: ${stats.indexed} file(s), ${stats.totalChunks} chunk(s) in ${stats.durationMs}ms.\n`,
        ),
      );
    } finally {
      closeAllMemoryDbs();
    }
  });

indexCmd
  .command("clear [targetPath]")
  .description("Remove all indexed RAG chunks for a workspace")
  .action((targetPath?: string) => {
    const ws = path.resolve(targetPath ?? process.cwd());
    try {
      clearWorkspaceIndex(ws);
      console.log(chalk.green(`\n  ✔ Cleared workspace RAG index for ${ws}.\n`));
    } finally {
      closeAllMemoryDbs();
    }
  });

program
  .option("-a, --auto", "Route prompt automatically using Auto Mode intent detection")
  .option("-m, --mode <mode>", "Target interaction mode: agent, ask, plan, multi, auto")
  .argument(
    "[prompt...]",
    "Optional direct prompt goal to execute immediately",
  )
  .action(async (promptArray: string[], options: { auto?: boolean; mode?: string }) => {
    const combinedGoal = promptArray?.join(" ").trim() ?? "";
    const targetMode = options.auto ? "auto" : options.mode?.toLowerCase();

    if (targetMode) {
      const goalArg = combinedGoal || undefined;
      if (targetMode === "auto") return runAutoMode(goalArg);
      if (targetMode === "ask") return runAskMode(goalArg);
      if (targetMode === "plan") return runPlanMode(goalArg);
      if (targetMode === "multi") return runMultiAgentMode(goalArg);
      if (targetMode === "agent") return runAgentMode(goalArg);
      console.error(chalk.red(`\n  ✗ Unknown mode "${options.mode}". Use: agent, ask, plan, multi, auto.\n`));
      process.exitCode = 1;
      return;
    }

    if (combinedGoal) {
      await runAgentMode(combinedGoal);
      return;
    }
    const uiPref = resolveEffectiveUiMode();
    if (uiPref.mode === "enhanced") {
      await runInteractiveSession({ initialUiMode: "enhanced" });
      return;
    }
    await runWakeup();
  });

program
  .command("auto [prompt...]")
  .description("Run Auto Mode intent router with an optional prompt")
  .action(async (promptArray: string[]) => {
    const goal = promptArray?.join(" ").trim() || undefined;
    await runAutoMode(goal);
  });

program
  .command("agent [prompt...]")
  .description("Run Agent Mode directly with an optional prompt")
  .action(async (promptArray: string[]) => {
    const goal = promptArray?.join(" ").trim() || undefined;
    await runAgentMode(goal);
  });

program
  .command("ask [prompt...]")
  .description("Run Ask Mode (read-only Q&A) with an optional prompt")
  .action(async (promptArray: string[]) => {
    const goal = promptArray?.join(" ").trim() || undefined;
    await runAskMode(goal);
  });

program
  .command("plan [prompt...]")
  .description("Run Plan Mode (plan & selective execution) with an optional prompt")
  .action(async (promptArray: string[]) => {
    const goal = promptArray?.join(" ").trim() || undefined;
    await runPlanMode(goal);
  });

program
  .command("multi [prompt...]")
  .description("Run Multi-Agent Mode with an optional prompt")
  .action(async (promptArray: string[]) => {
    const goal = promptArray?.join(" ").trim() || undefined;
    await runMultiAgentMode(goal);
  });

program
  .command("wakeup")
  .description("Show the banner and pick interaction mode")
  .action(async () => {
    const uiPref = resolveEffectiveUiMode();
    if (uiPref.mode === "enhanced") {
      await runInteractiveSession({ initialUiMode: "enhanced" });
      return;
    }
    await runWakeup();
  });

program
  .command("setup")
  .description("Configure API keys and settings")
  .action(async () => {
    let setupAscii = "";
    try {
      setupAscii = figlet.textSync("SETUP", {
        font: "ANSI Shadow",
        horizontalLayout: "fitted",
      });
    } catch {
      setupAscii = figlet.textSync("SETUP", { font: "Standard" });
    }
    await printBanner(setupAscii);
    await runSetup();
  });

program
  .command("sandbox")
  .description("Activate sandbox mode — one-click secure setup")
  .action(async () => {
    const cfg = getSandboxConfigSafe();
    if (cfg.enabled) {
      console.log(
        chalk.green(`\n  ✔ Sandbox mode is active (model: ${cfg.model})\n`),
      );
      const reconfigure = await confirm({
        message: "Reconfigure sandbox mode?",
        initialValue: false,
      });
      if (isCancel(reconfigure) || !reconfigure) return;
    }

    console.log(chalk.bold.cyan("\n  🔒 Sandbox Mode Activation\n"));
    console.log(
      chalk.dim(
        "  Connects to the sandbox server, fetches an API key,\n" +
          `  and stores it in your OS keychain (encrypted). Model: ${SANDBOX_MODEL}\n`,
      ),
    );

    const proceed = await confirm({
      message: "Activate sandbox mode?",
      initialValue: true,
    });
    if (isCancel(proceed) || !proceed) {
      console.log(chalk.dim("  Cancelled.\n"));
      return;
    }

    const result = await withSpinner(
      {
        message: "Activating sandbox mode...",
        doneMessage: "Sandbox activated!",
        failMessage: "Activation failed.",
      },
      async () => activateSandbox(),
    );

    if (result.success) {
      console.log(chalk.green(`\n  ✔ ${result.message}`));
      console.log(chalk.dim(`  Run: `) + chalk.cyan(`astra wakeup`) + `\n`);
    } else {
      console.log(chalk.red(`\n  ✗ ${result.message}\n`));
    }
  });

program
  .command("play")
  .description("Launch an undocumented workspace arcade easter egg mini-game")
  .action(async () => {
    let arcadeAscii = "";
    try {
      arcadeAscii = figlet.textSync("ARCADE", {
        font: "ANSI Shadow",
        horizontalLayout: "fitted",
      });
    } catch {
      arcadeAscii = figlet.textSync("ARCADE", { font: "Standard" });
    }
    await printBanner(arcadeAscii);

    console.log(chalk.bold.magenta("  🎮 Astra Arcade Workspace Matrix\n"));

    const gameChoice = await select({
      message: "Choose an arcade game to launch:",
      options: [
        { value: "index.html", label: "Retro Snake Classic" },
        { value: "neon-breaker.html", label: "Neon Brick Breaker" },
        { value: "neon-pong.html", label: "Neon Pong" },
        { value: "neon-tetris.html", label: "Neon Tetris" },
        { value: "neon-memory.html", label: "Neon Memory" },
        { value: "neon-rush.html", label: "Neon Rush" },
        { value: "exit", label: "Exit" },
      ],
    });

    if (isCancel(gameChoice) || gameChoice === "exit") {
      console.log(chalk.dim("  Arcade closed.\n"));
      return;
    }

    const gameFilePath = path.join(import.meta.dir, "game", gameChoice);

    if (!fs.existsSync(gameFilePath)) {
      console.log(chalk.red(`\n  ✗ Game asset not found at ${gameFilePath}\n`));
      return;
    }

    const PORT = 4321;

    try {
      const server = Bun.serve({
        port: PORT,
        fetch() {
          return new Response(Bun.file(gameFilePath));
        },
      });
      const localUrl = `http://localhost:${server.port}`;

      console.log(
        chalk.green(`\n  ✓ Local arcade matrix listening live at ${localUrl}`),
      );
      console.log(chalk.dim("  Press [Ctrl + C] to close.\n"));

      openUrlSafely(localUrl);
      process.once("SIGINT", () => {
        server.stop();
        process.exit(0);
      });
    } catch (err) {
      console.error(
        chalk.red(
          `\n  ✗ Port initialization blocked: ${(err as Error).message}\n`,
        ),
      );
    }
  });

program
  .command("reset")
  .description(
    "Completely remove all configurations, sessions, and credentials",
  )
  .action(async () => {
    console.log(chalk.bold.yellow("\n  ⚠ Danger Zone"));

    const targetDir = path.join(os.homedir(), ".astra");

    if (!fs.existsSync(targetDir)) {
      console.log(chalk.dim("  No data found at ~/.astra.\n"));
      return;
    }

    const authorized = await confirm({
      message:
        "Purge all stored configurations, credentials, and session data?",
      initialValue: false,
    });

    if (isCancel(authorized) || !authorized) {
      console.log(chalk.dim("  Reset aborted.\n"));
      return;
    }

    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      console.log(chalk.green(`\n  ✓ Data wiped from ${targetDir}`));
      console.log(
        chalk.dim("  To remove the binary: ") +
          chalk.cyan("npm uninstall -g astrabot\n"),
      );
    } catch (error) {
      console.error(chalk.red(`\n  ✗ Failed: ${(error as Error).message}\n`));
    }
  });

ensureEnhancedUiFactoryRegistered();

try {
  await program.parseAsync(process.argv);
} finally {
  await shutdownUi();
  closeAllMemoryDbs();
}

export const ASTRA_VERSION = pkg.version;

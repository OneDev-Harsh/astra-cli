import path from "node:path";
import {
  clearModelCache,
  discoverLocalServers,
  getEnv,
  getRuntimeModelOverrides,
  isLocalProvider,
  isSandboxEnabled,
  resolveProviderConfigSafe,
  setRuntimeModelOverrides,
} from "../../ai/index.ts";
import {
  getConfig,
  reloadConfig,
  updateGlobalConfig,
  type ResolvedUiConfig,
  type UiMode,
  type UiWidgetsConfig,
} from "../../config/index.ts";
import {
  MemorySecretError,
  VALID_MEMORY_CATEGORIES,
  forgetMemory,
  listMemories,
  recallMemories,
  saveMemory,
  type MemoryCategory,
} from "../../core/memory/index.ts";
import { getWorkspaceIndexStatus, indexWorkspace } from "../../core/rag/index.ts";
import { runSetup } from "../../modes/setup.ts";
import { InteractiveSessionMemory } from "../../session/conversation-memory.ts";
import { formatGoalStatusIcon, goalManager } from "../../session/goals.ts";
import { getSession, listSessions } from "../../session/store.ts";
import type { SlashCommandDef } from "../enhanced/command-palette.ts";
import type { InteractionModeName, UiAdapter } from "../ui-adapter.ts";

export type SlashCandidate = SlashCommandDef;

export type CommandScope = "INLINE_BOX" | "SUSPEND_HANDOFF" | "CLI_ONLY";

export interface SlashCommandContext {
  workspacePath: string;
  sessionId?: string;
  conversation?: InteractiveSessionMemory;
  onSessionChanged?: (next: InteractiveSessionMemory) => void;
  mode: InteractionModeName;
  setMode: (mode: InteractionModeName) => void;
  uiAdapter: UiAdapter;
  switchUi: (target?: UiMode) => Promise<void>;
  toggleSidebar?: () => boolean;
  setSidebarCollapsed?: (collapsed: boolean) => void;
  toggleReasoning?: () => boolean;
  updateUiConfig?: (mutator: (prev: ResolvedUiConfig) => ResolvedUiConfig) => ResolvedUiConfig;
  clearStream?: () => void;
  requestExit?: () => void;
  suspendForExternal?: <T>(fn: () => Promise<T>) => Promise<T>;
  emit: (level: "info" | "warn" | "error" | "success", message: string) => void;
}

export interface SlashCommandResult {
  handled: boolean;
  ok: boolean;
  message: string;
  shouldExit?: boolean;
}

export interface SlashCommandSpec {
  name: string;
  aliases?: string[];
  usage: string;
  description: string;
  acceptsArgs?: boolean;
  requiresArgs?: boolean;
  scope: CommandScope;
  execute: (args: string, ctx: SlashCommandContext) => Promise<SlashCommandResult>;
}

const VALID_MODES: readonly InteractionModeName[] = ["agent", "ask", "plan", "auto", "multi"];
const VALID_WIDGETS: readonly (keyof UiWidgetsConfig)[] = [
  "goals",
  "context",
  "activity",
  "metrics",
  "sessionMeta",
  "shortcuts",
];

function okResult(message: string, ctx: SlashCommandContext, shouldExit = false): SlashCommandResult {
  if (message) ctx.emit("info", message);
  return { handled: true, ok: true, message, shouldExit };
}

function successResult(message: string, ctx: SlashCommandContext): SlashCommandResult {
  if (message) ctx.emit("success", message);
  return { handled: true, ok: true, message };
}

function errResult(message: string, ctx: SlashCommandContext): SlashCommandResult {
  if (message) ctx.emit("error", message);
  return { handled: true, ok: false, message };
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return tokens;
}

function formatGoalsListing(sessionId: string): string {
  const snap = goalManager.listActiveGoals(sessionId);
  if (snap.goals.length === 0) {
    return "No active goals in this session. Use /goal add <title> or start a task.";
  }
  const lines: string[] = ["Active Goals:"];
  snap.goals.forEach((g, idx) => {
    lines.push(`  ${formatGoalStatusIcon(g.status)} ${idx + 1}. ${g.title}`);
    g.steps.forEach((s, si) => {
      lines.push(`      ${formatGoalStatusIcon(s.status)} ${idx + 1}.${si + 1} ${s.title}`);
    });
  });
  return lines.join("\n");
}

function formatArchivedGoalsListing(sessionId: string): string {
  const batches = goalManager.listArchivedBatches(sessionId, 10);
  if (batches.length === 0) {
    return "No archived goal batches in this session yet.";
  }
  const lines: string[] = ["Archived Goal Batches:"];
  batches.forEach((batch, bi) => {
    const stamp = batch.archivedAt.replace("T", " ").slice(0, 19);
    lines.push(`  Batch ${bi + 1} (${stamp}):`);
    for (const g of batch.goals) {
      lines.push(`    ${formatGoalStatusIcon(g.status)} ${g.title}`);
    }
  });
  return lines.join("\n");
}

const SLASH_COMMANDS: SlashCommandSpec[] = [
  {
    name: "/help",
    aliases: ["/?"],
    usage: "/help",
    description: "List slash commands and keybindings",
    acceptsArgs: false,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      const lines = ["Slash Commands:"];
      for (const spec of SLASH_COMMANDS) {
        if (spec.scope === "CLI_ONLY") continue;
        lines.push(`  ${spec.usage.padEnd(28)} ${spec.description}`);
      }
      lines.push("Shortcuts: [Tab] switch legacy/enhanced  [Ctrl+B] sidebar  [Ctrl+T] thinking");
      return okResult(lines.join("\n"), ctx);
    },
  },
  {
    name: "/ui",
    usage: "/ui [legacy|enhanced|sidebar|banner|widget|density]",
    description: "Switch legacy/enhanced UI or tune widgets",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const tokens = tokenizeArgs(rawArgs);
      const sub = tokens[0]?.toLowerCase();

      if (!sub || sub === "toggle") {
        const next: UiMode = ctx.uiAdapter.mode === "enhanced" ? "legacy" : "enhanced";
        await ctx.switchUi(next);
        return successResult(`Switched UI to '${next}'.`, ctx);
      }

      if (sub === "legacy" || sub === "enhanced") {
        await ctx.switchUi(sub);
        return successResult(`Switched UI to '${sub}'.`, ctx);
      }

      if (sub === "sidebar") {
        const arg = tokens[1]?.toLowerCase();
        if (!arg || arg === "toggle") {
          const shown = ctx.toggleSidebar ? ctx.toggleSidebar() : true;
          return okResult(`Sidebar ${shown ? "shown" : "hidden"}.`, ctx);
        }
        if (arg === "on" || arg === "off") {
          const enabled = arg === "on";
          ctx.setSidebarCollapsed?.(!enabled);
          ctx.updateUiConfig?.((c) => ({ ...c, sidebar: { ...c.sidebar, enabled } }));
          updateGlobalConfig((cfg) => ({
            ...cfg,
            ui: { ...cfg.ui, sidebar: { ...cfg.ui?.sidebar, enabled } },
          }));
          return successResult(`Sidebar ${arg} saved.`, ctx);
        }
        if (arg === "left" || arg === "right") {
          ctx.updateUiConfig?.((c) => ({ ...c, sidebar: { ...c.sidebar, position: arg } }));
          updateGlobalConfig((cfg) => ({
            ...cfg,
            ui: { ...cfg.ui, sidebar: { ...cfg.ui?.sidebar, position: arg } },
          }));
          return successResult(`Sidebar moved to ${arg}.`, ctx);
        }
        return errResult("Usage: /ui sidebar [on|off|left|right|toggle]", ctx);
      }

      if (sub === "banner") {
        const arg = tokens[1]?.toLowerCase();
        if (arg === "hidden" || arg === "off" || arg === "on" || arg === "full") {
          const show = arg === "on" || arg === "full";
          ctx.updateUiConfig?.((c) => ({ ...c, banner: { ...c.banner, show } }));
          updateGlobalConfig((cfg) => ({
            ...cfg,
            ui: { ...cfg.ui, banner: { ...cfg.ui?.banner, show } },
          }));
          return successResult(`Banner display set to ${show ? "shown" : "hidden"}.`, ctx);
        }
        if (arg === "left" || arg === "center") {
          ctx.updateUiConfig?.((c) => ({ ...c, banner: { ...c.banner, align: arg } }));
          updateGlobalConfig((cfg) => ({
            ...cfg,
            ui: { ...cfg.ui, banner: { ...cfg.ui?.banner, align: arg } },
          }));
          return successResult(`Banner alignment set to '${arg}'.`, ctx);
        }
        return errResult("Usage: /ui banner [full|hidden|left|center]", ctx);
      }

      if (sub === "widget") {
        const rawWidget = tokens[1];
        const toggleArg = tokens[2]?.toLowerCase();
        const widget = VALID_WIDGETS.find((w) => w.toLowerCase() === rawWidget?.toLowerCase());
        if (!widget || (toggleArg !== "on" && toggleArg !== "off")) {
          return errResult(`Usage: /ui widget <${VALID_WIDGETS.join("|")}> <on|off>`, ctx);
        }
        const enabled = toggleArg === "on";
        ctx.updateUiConfig?.((c) => ({
          ...c,
          widgets: { ...c.widgets, [widget]: enabled },
        }));
        updateGlobalConfig((cfg) => ({
          ...cfg,
          ui: { ...cfg.ui, widgets: { ...cfg.ui?.widgets, [widget]: enabled } },
        }));
        return successResult(`Widget '${widget}' ${toggleArg}.`, ctx);
      }

      if (sub === "density") {
        const d = tokens[1]?.toLowerCase();
        if (d !== "comfortable" && d !== "compact") {
          return errResult("Usage: /ui density <comfortable|compact>", ctx);
        }
        ctx.updateUiConfig?.((c) => ({ ...c, density: d }));
        updateGlobalConfig((cfg) => ({ ...cfg, ui: { ...cfg.ui, density: d } }));
        return successResult(`UI density set to '${d}'.`, ctx);
      }

      return errResult("Unknown /ui subcommand. Try /ui enhanced, /ui legacy, or /help.", ctx);
    },
  },
  {
    name: "/goal",
    aliases: ["/goals"],
    usage: "/goal [add|step|start|done|block|rm|clear|history|list]",
    description: "Manage, view history, or list active session goals",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      if (!ctx.sessionId) {
        return errResult("No active session ID; start or resume a session first.", ctx);
      }
      const trimmed = rawArgs.trim();
      if (!trimmed || trimmed === "list") {
        return okResult(formatGoalsListing(ctx.sessionId), ctx);
      }
      if (trimmed === "history") {
        return okResult(formatArchivedGoalsListing(ctx.sessionId), ctx);
      }

      const spaceIdx = trimmed.indexOf(" ");
      const verb = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = (spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1)).trim();

      try {
        if (verb === "add") {
          if (!rest) return errResult("Usage: /goal add <title>", ctx);
          const created = goalManager.createGoal(ctx.sessionId, ctx.workspacePath, rest);
          return successResult(`Added goal: ${created.title}`, ctx);
        }
        if (verb === "step") {
          const sp = rest.indexOf(" ");
          if (sp === -1) return errResult("Usage: /goal step <goal#> <step title>", ctx);
          const target = rest.slice(0, sp).trim();
          const title = rest.slice(sp + 1).trim();
          const step = goalManager.addStep(target, title, ctx.sessionId);
          return successResult(`Added step to goal ${target}: ${step.title}`, ctx);
        }
        if (verb === "start" || verb === "done" || verb === "complete" || verb === "block") {
          if (!rest) return errResult(`Usage: /goal ${verb} <index|id>`, ctx);
          const status =
            verb === "start" ? "active" : verb === "block" ? "blocked" : "completed";
          goalManager.setGoalStatus(rest, ctx.sessionId, status);
          return successResult(`Updated goal '${rest}' -> ${status}.`, ctx);
        }
        if (verb === "rm" || verb === "remove") {
          if (!rest) return errResult("Usage: /goal rm <index|id>", ctx);
          const removed = goalManager.removeGoal(rest, ctx.sessionId);
          return removed
            ? successResult(`Removed goal '${rest}'.`, ctx)
            : errResult(`Goal '${rest}' not found.`, ctx);
        }
        if (verb === "clear") {
          const count = goalManager.clearCompletedGoals(ctx.sessionId);
          return successResult(`Cleared ${count} completed/cancelled goals.`, ctx);
        }
      } catch (err) {
        return errResult(err instanceof Error ? err.message : String(err), ctx);
      }

      return errResult("Usage: /goal [add|step|start|done|block|rm|clear|history|list]", ctx);
    },
  },
  {
    name: "/mode",
    usage: "/mode <agent|ask|plan|auto|multi>",
    description: "Switch active Astra interaction mode",
    acceptsArgs: true,
    requiresArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const next = rawArgs.trim().toLowerCase() as InteractionModeName;
      if (!next) {
        return okResult(`Current mode: ${ctx.mode} (available: ${VALID_MODES.join(", ")})`, ctx);
      }
      if (!VALID_MODES.includes(next)) {
        return errResult(`Invalid mode '${next}'. Choose: ${VALID_MODES.join(", ")}`, ctx);
      }
      ctx.setMode(next);
      ctx.uiAdapter.setMode(next);
      return successResult(`Mode switched to '${next}'.`, ctx);
    },
  },
  {
    name: "/profile",
    usage: "/profile [list|use <name>]",
    description: "Inspect or activate a named provider profile",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const tokens = tokenizeArgs(rawArgs);
      const sub = tokens[0]?.toLowerCase() ?? "list";
      const cfg = getConfig();
      const profiles = cfg.profiles ?? {};

      if (sub === "list") {
        const names = Object.keys(profiles);
        if (names.length === 0) {
          return okResult("No profiles saved in astra.json. Run /setup to create one.", ctx);
        }
        const rows = names.map((name) => {
          const mark = cfg.activeProfile === name ? "[*]" : "[ ]";
          const p = profiles[name]!;
          return `  ${mark} ${name} (${p.provider ?? "custom"} / ${p.model ?? "default"})`;
        });
        return okResult(["Saved Profiles:", ...rows].join("\n"), ctx);
      }

      if (sub === "use" && tokens[1]) {
        const target = tokens[1];
        if (!profiles[target]) {
          return errResult(`Profile '${target}' not found.`, ctx);
        }
        updateGlobalConfig((prev) => ({ ...prev, activeProfile: target }));
        clearModelCache();
        const resolved = resolveProviderConfigSafe();
        if (resolved) {
          ctx.uiAdapter.setModelInfo({
            provider: isLocalProvider(resolved.provider)
              ? resolved.backend ?? resolved.provider
              : resolved.provider,
            modelId: resolved.modelId,
            backend: resolved.backend,
            profileName: resolved.profileName,
            contextWindow: resolved.contextWindow,
            toolProfile: resolved.resolvedToolProfile,
          });
        }
        return successResult(`Activated profile '${target}'.`, ctx);
      }

      return errResult("Usage: /profile [list | use <name>]", ctx);
    },
  },
  {
    name: "/model",
    usage: "/model [set <id>|list]",
    description: "Inspect or override the active model ID",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const tokens = tokenizeArgs(rawArgs);
      const resolved = resolveProviderConfigSafe();
      const sub = tokens[0]?.toLowerCase();

      if (!sub) {
        if (!resolved) return okResult("No model configured. Run /setup.", ctx);
        return okResult(
          `Active model: ${resolved.modelId} (provider: ${resolved.backend ?? resolved.provider}, tools: ${resolved.resolvedToolProfile})`,
          ctx,
        );
      }

      if (sub === "list") {
        const servers = await discoverLocalServers(700);
        const reachable = servers.filter((s) => s.reachable);
        if (reachable.length === 0) {
          return okResult(
            `Current model: ${resolved?.modelId ?? "(unset)"}. No running local model servers found.`,
            ctx,
          );
        }
        const lines = ["Reachable Local Models:"];
        for (const srv of reachable) {
          lines.push(`  ${srv.label} (${srv.baseUrl}): ${srv.models.join(", ") || "(auth required)"}`);
        }
        return okResult(lines.join("\n"), ctx);
      }

      const nextModel = sub === "set" ? tokens[1] : tokens[0];
      if (!nextModel) {
        return errResult("Usage: /model [set <modelId> | list]", ctx);
      }

      const cur = getRuntimeModelOverrides();
      setRuntimeModelOverrides({ ...cur, model: nextModel });
      clearModelCache();
      const updated = resolveProviderConfigSafe();
      if (updated) {
        ctx.uiAdapter.setModelInfo({
          provider: isLocalProvider(updated.provider)
            ? updated.backend ?? updated.provider
            : updated.provider,
          modelId: nextModel,
          backend: updated.backend,
          profileName: updated.profileName,
          contextWindow: updated.contextWindow,
          toolProfile: updated.resolvedToolProfile,
        });
      }
      return successResult(`Runtime model set to '${nextModel}'.`, ctx);
    },
  },
  {
    name: "/think",
    usage: "/think <auto|on|off|toggle>",
    description: "Set model thinking mode or toggle thinking panel",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const arg = rawArgs.trim().toLowerCase();
      if (arg === "toggle" || !arg) {
        const expanded = ctx.toggleReasoning ? ctx.toggleReasoning() : false;
        return okResult(`Thinking blocks ${expanded ? "expanded" : "collapsed"}.`, ctx);
      }
      if (arg === "auto" || arg === "on" || arg === "off") {
        const cur = getRuntimeModelOverrides();
        setRuntimeModelOverrides({ ...cur, thinking: arg });
        clearModelCache();
        return successResult(`Thinking mode set to '${arg}' for this session.`, ctx);
      }
      return errResult("Usage: /think <auto|on|off|toggle>", ctx);
    },
  },
  {
    name: "/status",
    aliases: ["/doctor"],
    usage: "/status",
    description: "Show runtime health, provider, RAG index, and goals",
    acceptsArgs: false,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      const cfg = getConfig();
      const resolved = resolveProviderConfigSafe();
      const idx = getWorkspaceIndexStatus(ctx.workspacePath);
      const memCount = listMemories({ workspacePath: ctx.workspacePath, limit: 200 }).length;
      const goalSnap = ctx.sessionId
        ? goalManager.listActiveGoals(ctx.sessionId)
        : { completed: 0, total: 0, goals: [] };

      const lines = [
        "Astra Status:",
        `  Mode        : ${ctx.mode} | UI: ${ctx.uiAdapter.mode}`,
        `  Provider    : ${resolved ? `${resolved.backend ?? resolved.provider} / ${resolved.modelId}` : "unconfigured"}`,
        `  ShellPolicy : ${cfg.safety?.shellPolicy ?? "ask"}`,
        `  Goals       : ${goalSnap.goals.length} active (${goalSnap.completed} done)`,
        `  RAG Index   : ${idx.indexedFiles} files (${idx.totalChunks} chunks)`,
        `  Memories    : ${memCount} active`,
        `  OpenRouter  : ${getEnv("OPENROUTER_API_KEY") ? "configured" : "not set"}`,
      ];
      return okResult(lines.join("\n"), ctx);
    },
  },
  {
    name: "/memory",
    usage: "/memory [list|recall <q>|add <cat> <key> <text>|forget <id>]",
    description: "Manage persistent SQLite user memories",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const trimmed = rawArgs.trim();
      const tokens = tokenizeArgs(trimmed);
      const sub = tokens[0]?.toLowerCase() ?? "list";

      if (sub === "list") {
        const items = listMemories({ workspacePath: ctx.workspacePath, limit: 15 });
        if (items.length === 0) {
          return okResult("No saved user memories yet.", ctx);
        }
        const rows = items.map((m) => `  [${m.category}] ${m.canonicalKey}: ${m.content}`);
        return okResult(["Active User Memories:", ...rows].join("\n"), ctx);
      }

      if (sub === "recall") {
        const q = trimmed.slice("recall".length).trim();
        const res = await recallMemories({ query: q, workspacePath: ctx.workspacePath, limit: 8 });
        if (res.memories.length === 0) {
          return okResult("No matching memories found.", ctx);
        }
        const rows = res.memories.map(
          (h) => `  [${h.record.category}] ${h.record.canonicalKey}: ${h.record.content}`,
        );
        return okResult(["Recalled Memories:", ...rows].join("\n"), ctx);
      }

      if (sub === "add") {
        const categoryRaw = tokens[1] as MemoryCategory | undefined;
        const key = tokens[2];
        const content = tokens.slice(3).join(" ");
        if (!categoryRaw || !key || !content || !VALID_MEMORY_CATEGORIES.includes(categoryRaw)) {
          return errResult(
            `Usage: /memory add <${VALID_MEMORY_CATEGORIES.join("|")}> <key> <content>`,
            ctx,
          );
        }
        try {
          const saved = await saveMemory({
            category: categoryRaw,
            key,
            content,
            scope: "workspace",
            workspacePath: ctx.workspacePath,
            sourceSessionId: ctx.sessionId,
          });
          return successResult(`Saved memory '${saved.record.canonicalKey}'.`, ctx);
        } catch (err) {
          if (err instanceof MemorySecretError) {
            return errResult(`Blocked secret content: ${err.message}`, ctx);
          }
          return errResult(err instanceof Error ? err.message : String(err), ctx);
        }
      }

      if (sub === "forget" && tokens[1]) {
        const removed = forgetMemory(tokens[1], ctx.workspacePath);
        return removed > 0
          ? successResult(`Forgot ${removed} memory entry(s).`, ctx)
          : errResult(`Memory '${tokens[1]}' not found.`, ctx);
      }

      return errResult("Usage: /memory [list|recall <q>|add <cat> <key> <text>|forget <id>]", ctx);
    },
  },
  {
    name: "/index",
    usage: "/index [status|rebuild]",
    description: "Inspect or rebuild workspace hybrid RAG index",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const sub = rawArgs.trim().toLowerCase() || "status";
      if (sub === "status") {
        const st = getWorkspaceIndexStatus(ctx.workspacePath);
        return okResult(
          `Workspace Index (${st.workspacePath}): ${st.indexedFiles} files, ${st.totalChunks} chunks, ${st.embeddedChunks} vectors.`,
          ctx,
        );
      }
      if (sub === "rebuild" || sub === "sync") {
        const stats = await indexWorkspace(ctx.workspacePath, { forceRebuild: sub === "rebuild" });
        return successResult(
          `Indexed ${stats.indexed} files (${stats.totalChunks} chunks) in ${stats.durationMs}ms.`,
          ctx,
        );
      }
      return errResult("Usage: /index [status|rebuild|sync]", ctx);
    },
  },
  {
    name: "/session",
    usage: "/session [list|show [id]|new|resume <id>]",
    description: "List, inspect, start, or resume sessions",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const tokens = tokenizeArgs(rawArgs);
      const sub = tokens[0]?.toLowerCase() ?? "list";
      if (sub === "list") {
        const sessions = listSessions(ctx.workspacePath, 8);
        if (sessions.length === 0) {
          return okResult("No recorded sessions for this workspace.", ctx);
        }
        const rows = sessions.map(
          (s) => `  [${s.status}] ${s.id.slice(0, 14)} (${s.mode}) - ${s.lastGoal || s.summary}`,
        );
        return okResult(["Recent Sessions:", ...rows].join("\n"), ctx);
      }
      if (sub === "show") {
        const targetId = tokens[1] ?? ctx.sessionId;
        if (!targetId) return errResult("Usage: /session show <id>", ctx);
        const s = getSession(targetId);
        if (!s) return errResult(`Session '${targetId}' not found.`, ctx);
        return okResult(
          `Session ${s.id} | status=${s.status} | mode=${s.mode} | goals=${s.allGoals.length} | summary=${s.summary || "(none)"}`,
          ctx,
        );
      }
      if (sub === "new") {
        const nextMem = InteractiveSessionMemory.startFreshBranch(
          ctx.conversation,
          ctx.workspacePath,
          ctx.mode,
          false,
        );
        ctx.sessionId = nextMem.getSessionId();
        ctx.conversation = nextMem;
        ctx.uiAdapter.setSessionId(nextMem.getSessionId());
        ctx.onSessionChanged?.(nextMem);
        return successResult(`Started new session '${nextMem.getSessionId()}'.`, ctx);
      }
      if (sub === "resume" && tokens[1]) {
        const targetId = tokens[1].trim();
        const loaded = InteractiveSessionMemory.loadExisting(targetId, ctx.mode);
        if (!loaded) {
          return errResult(`Session '${targetId}' not found.`, ctx);
        }
        ctx.sessionId = loaded.getSessionId();
        ctx.conversation = loaded;
        ctx.uiAdapter.setSessionId(loaded.getSessionId());
        ctx.onSessionChanged?.(loaded);
        return successResult(
          `Resumed session '${loaded.getSessionId()}' (${loaded.getTurns().length} turn(s)).`,
          ctx,
        );
      }
      return errResult("Usage: /session [list|show [id]|new|resume <id>]", ctx);
    },
  },
  {
    name: "/diff",
    usage: "/diff",
    description: "Show git working tree status and diff summary",
    acceptsArgs: false,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      const proc = Bun.spawnSync(["git", "status", "-sb"], {
        cwd: path.resolve(ctx.workspacePath),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        const errText = Buffer.from(proc.stderr).toString("utf8").trim();
        return okResult(errText || "Not a git repository or git unavailable.", ctx);
      }
      const statProc = Bun.spawnSync(["git", "diff", "--stat"], {
        cwd: path.resolve(ctx.workspacePath),
        stdout: "pipe",
        stderr: "pipe",
      });
      const statusOut = Buffer.from(proc.stdout).toString("utf8").trim();
      const statOut = Buffer.from(statProc.stdout).toString("utf8").trim();
      return okResult(
        [statusOut, statOut ? `Diff stat:\n${statOut}` : "Clean working tree."].join("\n"),
        ctx,
      );
    },
  },
  {
    name: "/config",
    usage: "/config [reload]",
    description: "Show merged configuration summary or reload disk files",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (rawArgs, ctx) => {
      const sub = rawArgs.trim().toLowerCase();
      const cfg = sub === "reload" ? reloadConfig() : getConfig();
      const lines = [
        sub === "reload" ? "Reloaded configuration:" : "Active Configuration:",
        `  ui.mode        : ${cfg.ui?.mode ?? "legacy"}`,
        `  provider       : ${cfg.provider ?? (isSandboxEnabled() ? "sandbox" : "openrouter")}`,
        `  activeProfile  : ${cfg.activeProfile ?? "(none)"}`,
        `  safety.shell   : ${cfg.safety?.shellPolicy ?? "ask"}`,
        `  rag.enabled    : ${String(cfg.rag?.enabled ?? true)}`,
      ];
      return okResult(lines.join("\n"), ctx);
    },
  },
  {
    name: "/local",
    usage: "/local [scan]",
    description: "Scan localhost for running Ollama/Unsloth/LM Studio/vLLM servers",
    acceptsArgs: true,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      const servers = await discoverLocalServers(750);
      const reachable = servers.filter((s) => s.reachable);
      if (reachable.length === 0) {
        return okResult("No local LLM servers reachable on localhost.", ctx);
      }
      const lines = ["Reachable Local LLM Servers:"];
      for (const s of reachable) {
        lines.push(
          `  [ok] ${s.label} (${s.baseUrl}, ${s.latencyMs}ms) models: ${s.models.slice(0, 5).join(", ") || "(auth required)"}`,
        );
      }
      return okResult(lines.join("\n"), ctx);
    },
  },
  {
    name: "/sandbox",
    usage: "/sandbox",
    description: "Show Astra Sandbox status",
    acceptsArgs: false,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      return okResult(
        `Sandbox Mode: ${isSandboxEnabled() ? "ENABLED" : "disabled"}. Run /setup to configure or switch providers.`,
        ctx,
      );
    },
  },
  {
    name: "/setup",
    usage: "/setup",
    description: "Run interactive setup wizard cleanly (suspends UI)",
    acceptsArgs: false,
    scope: "SUSPEND_HANDOFF",
    execute: async (_args, ctx) => {
      const runner = ctx.suspendForExternal ?? ((fn) => ctx.uiAdapter.suspendForExternalPrompt(fn));
      await runner(async () => {
        await runSetup();
      });
      reloadConfig();
      clearModelCache();
      const resolved = resolveProviderConfigSafe();
      if (resolved) {
        ctx.uiAdapter.setModelInfo({
          provider: isLocalProvider(resolved.provider)
            ? resolved.backend ?? resolved.provider
            : resolved.provider,
          modelId: resolved.modelId,
          backend: resolved.backend,
          profileName: resolved.profileName,
          contextWindow: resolved.contextWindow,
          toolProfile: resolved.resolvedToolProfile,
        });
      }
      return successResult("Setup completed cleanly.", ctx);
    },
  },
  {
    name: "/clear",
    aliases: ["/cls"],
    usage: "/clear",
    description: "Clear visible terminal stream (keeps goals/DB intact)",
    acceptsArgs: false,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      ctx.clearStream?.();
      return successResult("Stream cleared.", ctx);
    },
  },
  {
    name: "/exit",
    aliases: ["/quit", "/q"],
    usage: "/exit",
    description: "Exit interactive session cleanly",
    acceptsArgs: false,
    scope: "INLINE_BOX",
    execute: async (_args, ctx) => {
      ctx.requestExit?.();
      return okResult("Exiting Astra...", ctx, true);
    },
  },
  {
    name: "/reset",
    usage: "/reset",
    description: "CLI-only global config reset",
    acceptsArgs: false,
    scope: "CLI_ONLY",
    execute: async (_args, ctx) => {
      return errResult(
        "Resetting global credentials is CLI-only. Exit Astra and run: astra reset",
        ctx,
      );
    },
  },
  {
    name: "/play",
    usage: "/play",
    description: "CLI-only built-in arcade",
    acceptsArgs: false,
    scope: "CLI_ONLY",
    execute: async (_args, ctx) => {
      return errResult("Launch the built-in arcade directly from your shell: astra play", ctx);
    },
  },
];

const COMMAND_LOOKUP = new Map<string, SlashCommandSpec>();
for (const spec of SLASH_COMMANDS) {
  COMMAND_LOOKUP.set(spec.name, spec);
  if (spec.aliases) {
    for (const alias of spec.aliases) {
      COMMAND_LOOKUP.set(alias, spec);
    }
  }
}

export function getRegisteredSlashCommands(): readonly SlashCommandSpec[] {
  return SLASH_COMMANDS;
}

export function matchSlashCommands(prefix: string): SlashCandidate[] {
  const clean = prefix.trim().toLowerCase();
  if (!clean.startsWith("/")) return [];

  const query = clean.slice(1);
  const prefixHits: SlashCandidate[] = [];
  const substringHits: SlashCandidate[] = [];

  for (const spec of SLASH_COMMANDS) {
    if (spec.scope === "CLI_ONLY" && clean === "/") continue;
    const hitPrefix =
      spec.name.startsWith(clean) || (spec.aliases?.some((a) => a.startsWith(clean)) ?? false);
    const candidate: SlashCandidate = {
      command: spec.name,
      description: spec.description,
      acceptsArgs: spec.acceptsArgs,
      requiresArgs: spec.requiresArgs,
    };

    if (hitPrefix) {
      prefixHits.push(candidate);
      continue;
    }

    if (query.length > 0) {
      const hay = `${spec.name} ${spec.aliases?.join(" ") ?? ""} ${spec.description}`.toLowerCase();
      if (hay.includes(query)) {
        substringHits.push(candidate);
      }
    }
  }
  return [...prefixHits, ...substringHits];
}

export async function executeSlashCommand(
  input: string,
  ctx: SlashCommandContext,
): Promise<SlashCommandResult> {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return { handled: false, ok: false, message: "" };
  }

  const spaceIdx = trimmed.indexOf(" ");
  const cmdName = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rawArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  const spec = COMMAND_LOOKUP.get(cmdName);
  if (!spec) {
    return errResult(`Unknown command '${cmdName}'. Type /help for available commands.`, ctx);
  }

  return spec.execute(rawArgs, ctx);
}

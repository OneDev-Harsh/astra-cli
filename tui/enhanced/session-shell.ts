import type { UiMode } from "../../config/index.ts";
import { listMemories } from "../../core/memory/index.ts";
import { getWorkspaceIndexStatus } from "../../core/rag/index.ts";
import { InteractiveSessionMemory } from "../../session/conversation-memory.ts";
import { consumePendingResumeSessionId } from "../../session/runtime-flags.ts";
import { listSessions } from "../../session/store.ts";
import { executeSlashCommand, matchSlashCommands, type SlashCommandContext } from "../commands/registry.ts";
import type { InteractionModeName, ModeExecutionOptions, UiSessionCarryover } from "../ui-adapter.ts";
import { detectCurrentUiModelInfo, switchUi } from "../ui-manager.ts";
import { EnhancedUiAdapter, type ModalKeyInput } from "./enhanced-adapter.ts";
import { InputBox } from "./input-box.ts";
import { TerminalKeyParser, type KeyEvent } from "./key-parser.ts";

export interface ModeRunners {
  agent: (goal?: string, opts?: ModeExecutionOptions) => Promise<void>;
  ask: (goal?: string, opts?: ModeExecutionOptions) => Promise<void>;
  plan: (goal?: string, opts?: ModeExecutionOptions) => Promise<void>;
  auto: (goal?: string, opts?: ModeExecutionOptions) => Promise<void>;
  multi: (goal?: string, opts?: ModeExecutionOptions) => Promise<void>;
}

export interface EnhancedShellOptions {
  initialMode?: InteractionModeName;
  carryover?: UiSessionCarryover;
  runners: ModeRunners;
}

export interface EnhancedShellResult {
  exitReason: "exit" | "switch-legacy";
  mode: InteractionModeName;
  carryover: UiSessionCarryover;
}

function keyEventToModalInput(ev: KeyEvent): ModalKeyInput | null {
  switch (ev.type) {
    case "up":
      return { name: "up" };
    case "down":
      return { name: "down" };
    case "pageup":
      return { name: "pageup" };
    case "pagedown":
      return { name: "pagedown" };
    case "enter":
      return { name: "enter" };
    case "escape":
      return { name: "escape" };
    case "char":
      if (ev.char === " ") return { name: "space" };
      return { name: "char", char: ev.char };
    default:
      return null;
  }
}

function seedPromptHistory(workspacePath: string): string[] {
  try {
    const sessions = listSessions(workspacePath, 5);
    const collected: string[] = [];
    for (const s of [...sessions].reverse()) {
      for (const g of s.allGoals) {
        if (g.trim()) collected.push(g.trim());
      }
    }
    return collected.slice(-50);
  } catch {
    return [];
  }
}

/**
 * Interactive raw-TTY shell for `enhanced` mode: owns the anchored multi-line
 * command box, slash command dispatcher, scroll/modal key handling, and cleanly
 * yields/restores control for external wizards or legacy fallback.
 */
export async function runEnhancedInteractiveShell(
  options: EnhancedShellOptions,
): Promise<EnhancedShellResult> {
  const workspacePath = process.cwd();
  let currentMode: InteractionModeName = options.carryover?.mode ?? options.initialMode ?? "agent";

  const initialRes = await switchUi("enhanced", { carryover: options.carryover });
  if (initialRes.mode !== "enhanced" || !(initialRes.adapter instanceof EnhancedUiAdapter)) {
    return {
      exitReason: "switch-legacy",
      mode: currentMode,
      carryover: initialRes.adapter.getCarryover(),
    };
  }

  const adapter = initialRes.adapter;
  adapter.setMode(currentMode);
  adapter.setModelInfo(detectCurrentUiModelInfo());

  const ownedLocally = !options.carryover?.conversation;
  let conversation: InteractiveSessionMemory =
    options.carryover?.conversation ??
    InteractiveSessionMemory.startOrResume({
      workspacePath,
      mode: currentMode,
      resumeSessionId: options.carryover?.sessionId ?? consumePendingResumeSessionId(),
    });
  let activeSessionId: string = conversation.getSessionId();
  adapter.setConversation(conversation);

  try {
    const idx = getWorkspaceIndexStatus(workspacePath);
    const mems = listMemories({ workspacePath, limit: 200 });
    adapter.setCounts(idx.indexedFiles, mems.length);
  } catch {
    // Non-fatal if DB unavailable yet
  }

  const inputBox = new InputBox({
    commandProvider: matchSlashCommands,
    initialHistory: seedPromptHistory(workspacePath),
    terminalRows: process.stdout.rows || 24,
  });
  const parser = new TerminalKeyParser();

  let exitReason: "exit" | "switch-legacy" | null = null;
  let activeAbort: AbortController | null = null;
  const taskState: { inFlight: Promise<void> | null } = { inFlight: null };
  let lastEmptyCtrlCAt = 0;
  let rawSuspended = false;
  let resolveLoop: ((res: EnhancedShellResult) => void) | null = null;

  const ensureSessionId = (): string => activeSessionId;

  const syncInputToAdapter = (): void => {
    inputBox.setViewportRows(process.stdout.rows || 24);
    const snap = inputBox.getSnapshot();
    adapter.setInputSnapshot(
      snap.lines,
      snap.cursorRow,
      snap.cursorCol,
      snap.autocomplete,
      snap.palette,
    );
  };

  const finishLoop = (reason: "exit" | "switch-legacy"): void => {
    if (exitReason) return;
    exitReason = reason;
    if (activeAbort) {
      activeAbort.abort();
    }
    if (reason === "exit" && ownedLocally) {
      conversation.finish("completed");
    }
    adapter.setConversation(conversation);
    resolveLoop?.({
      exitReason: reason,
      mode: currentMode,
      carryover: adapter.getCarryover(),
    });
  };

  const runSuspended = async <T>(fn: () => Promise<T>): Promise<T> => {
    rawSuspended = true;
    process.stdin.off("data", onStdinData);
    try {
      return await adapter.suspendForExternalPrompt(fn);
    } finally {
      rawSuspended = false;
      if (!exitReason) {
        process.stdin.resume();
        process.stdin.on("data", onStdinData);
        syncInputToAdapter();
        adapter.paintNow();
      }
    }
  };

  const dispatchSubmission = async (submittedText: string): Promise<void> => {
    if (submittedText.startsWith("/")) {
      const sid = ensureSessionId();
      const slashCtx: SlashCommandContext = {
        workspacePath,
        sessionId: sid,
        conversation,
        onSessionChanged: (next) => {
          conversation = next;
          activeSessionId = next.getSessionId();
          adapter.setConversation(next);
        },
        mode: currentMode,
        setMode: (nextMode) => {
          currentMode = nextMode;
          conversation.setMode(nextMode);
          adapter.setMode(nextMode);
        },
        uiAdapter: adapter,
        switchUi: async (target?: UiMode) => {
          if (target === "legacy") {
            finishLoop("switch-legacy");
          }
        },
        toggleSidebar: () => adapter.toggleSidebar(),
        setSidebarCollapsed: (collapsed) => {
          const isCollapsed = adapter.getStateSnapshot().sidebarCollapsed;
          if (isCollapsed !== collapsed) {
            adapter.toggleSidebar();
          }
        },
        toggleReasoning: () => adapter.toggleReasoning(),
        updateUiConfig: (mut) => adapter.updateUiConfig(mut),
        clearStream: () => adapter.clearEntries(),
        requestExit: () => finishLoop("exit"),
        suspendForExternal: runSuspended,
        emit: (level, message) => {
          for (const line of message.split("\n")) {
            adapter.onNotice(level, line);
          }
        },
      };

      const cmdRes = await executeSlashCommand(submittedText, slashCtx);
      if (cmdRes.shouldExit) {
        finishLoop("exit");
      }
      return;
    }

    if (activeAbort) {
      adapter.onNotice("warn", "Agent is already running. Press Esc or Ctrl+C to interrupt.");
      return;
    }

    const controller = new AbortController();
    activeAbort = controller;

    try {
      const runOpts: ModeExecutionOptions = {
        ui: adapter,
        abortSignal: controller.signal,
        resumeSessionId: activeSessionId,
        conversation,
      };
      await options.runners[currentMode](submittedText, runOpts);
      activeSessionId = conversation.getSessionId();
      adapter.setConversation(conversation);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted) {
        adapter.onNotice("warn", "Execution interrupted.");
      } else {
        adapter.onNotice("error", msg);
      }
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
      adapter.onAssistantDone();
      syncInputToAdapter();
      adapter.paintNow();
    }
  };

  const onStdinData = (chunk: Buffer | string): void => {
    if (exitReason || rawSuspended) return;

    const events = parser.feed(chunk);
    for (const ev of events) {
      if (exitReason || rawSuspended) break;

      if (adapter.hasActiveModal()) {
        if (ev.type === "ctrl" && ev.key === "c") {
          finishLoop("exit");
          break;
        }
        const modalKey = keyEventToModalInput(ev);
        if (modalKey) {
          adapter.handleModalKey(modalKey);
        }
        continue;
      }

      const action = inputBox.handleKey(ev, { isBusy: activeAbort !== null });
      switch (action.type) {
        case "changed":
          lastEmptyCtrlCAt = 0;
          syncInputToAdapter();
          break;
        case "scroll":
          adapter.scrollStream(action.delta);
          break;
        case "toggle-sidebar":
          adapter.toggleSidebar();
          break;
        case "toggle-reasoning":
          adapter.toggleReasoning();
          break;
        case "clear-screen":
          adapter.clearEntries();
          break;
        case "switch-ui":
          finishLoop("switch-legacy");
          break;
        case "interrupt":
          if (activeAbort) {
            activeAbort.abort();
            adapter.onNotice("warn", "Stopping current generation...");
          }
          break;
        case "exit-request": {
          if (!inputBox.isEmpty()) {
            inputBox.clear();
            syncInputToAdapter();
            adapter.onNotice("info", "Input cleared. Press Ctrl+C again to exit.");
            lastEmptyCtrlCAt = Date.now();
          } else {
            const now = Date.now();
            if (now - lastEmptyCtrlCAt < 1800) {
              finishLoop("exit");
            } else {
              lastEmptyCtrlCAt = now;
              adapter.onNotice("info", "Press Ctrl+C again or type /exit to quit.");
            }
          }
          break;
        }
        case "submit": {
          lastEmptyCtrlCAt = 0;
          syncInputToAdapter();
          taskState.inFlight = dispatchSubmission(action.text).finally(() => {
            taskState.inFlight = null;
          });
          break;
        }
        case "none":
        default:
          break;
      }
    }
  };

  syncInputToAdapter();
  adapter.paintNow();

  process.stdin.resume();
  process.stdin.on("data", onStdinData);

  try {
    return await new Promise<EnhancedShellResult>((resolve) => {
      resolveLoop = resolve;
    });
  } finally {
    process.stdin.off("data", onStdinData);
    try {
      process.stdin.pause();
    } catch {
      // ignore on closed stream
    }
    if (taskState.inFlight) {
      await Promise.race([
        taskState.inFlight.catch(() => {}),
        new Promise<void>((r) => {
          const t = setTimeout(r, 250);
          t.unref?.();
        }),
      ]);
    }
  }
}

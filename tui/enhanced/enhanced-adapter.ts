import { resolveUiConfig, type ResolvedUiConfig } from "../../config/index.ts";
import type { ShellApprovalDecision, ShellApprovalRequest } from "../../modes/agent/types.ts";
import type { InteractiveSessionMemory } from "../../session/conversation-memory.ts";
import { goalManager, type GoalSnapshot } from "../../session/goals.ts";
import type { SpinnerContext, SpinnerOptions } from "../spinner.ts";
import type {
  DiffApprovalSummary,
  InteractionModeName,
  ToolEndEvent,
  ToolStartEvent,
  UiAdapter,
  UiModelInfo,
  UiSessionCarryover,
  UsageUpdateEvent,
} from "../ui-adapter.ts";
import { BannerBridge } from "./banner-bridge.ts";
import type { CommandPaletteSnapshot } from "./command-palette.ts";
import {
  composeEnhancedFrame,
  type AutocompleteItem,
  type EnhancedLayoutState,
  type StreamEntry,
} from "./layout.ts";
import {
  applyDiffModalDecisions,
  createDiffModalState,
  rejectAllDiffModal,
  type ActiveModalState,
} from "./modal.ts";
import {
  DifferentialRenderer,
  ProcessTerminalWriter,
  type TerminalWriter,
} from "./renderer.ts";
import { stripEmojis } from "./text-utils.ts";

const MAX_STREAM_ENTRIES = 500;
const MAX_CARRYOVER_ITEMS = 40;

export interface EnhancedAdapterOptions {
  writer?: TerminalWriter;
  enterAltScreenOnMount?: boolean;
  attachCrashGuard?: boolean;
  config?: ResolvedUiConfig;
  nowMs?: () => number;
}

export interface ModalKeyInput {
  name:
    | "up"
    | "down"
    | "pageup"
    | "pagedown"
    | "space"
    | "enter"
    | "escape"
    | "char";
  char?: string;
}

function emptyGoalSnapshot(sessionId = ""): GoalSnapshot {
  return { sessionId, goals: [], completed: 0, total: 0, percent: 0 };
}

export class EnhancedUiAdapter implements UiAdapter {
  readonly mode = "enhanced" as const;

  private readonly writer: TerminalWriter;
  private readonly renderer: DifferentialRenderer;
  private readonly bannerBridge: BannerBridge;
  private readonly enterAltOnMount: boolean;
  private readonly attachCrashGuard: boolean;
  private readonly nowMs: () => number;

  private mounted = false;
  private state: EnhancedLayoutState;
  private conversation?: InteractiveSessionMemory;
  private assistantStreamingOpen = false;
  private reasoningStreamingOpen = false;
  private currentStepIndex = 0;
  private thinkingCounter = 0;
  private runningToolIds = new Set<string>();
  private toolStartTimes = new Map<string, number>();
  private knownCompletedGoalIds = new Set<string>();
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private milestoneTimer: ReturnType<typeof setTimeout> | null = null;
  private modalQueue: Array<() => ActiveModalState | null> = [];
  private renderCount = 0;

  constructor(options?: EnhancedAdapterOptions) {
    this.writer = options?.writer ?? new ProcessTerminalWriter();
    this.renderer = new DifferentialRenderer(this.writer);
    this.bannerBridge = new BannerBridge();
    this.enterAltOnMount = options?.enterAltScreenOnMount ?? true;
    this.attachCrashGuard = options?.attachCrashGuard ?? true;
    this.nowMs = options?.nowMs ?? (() => performance.now());

    const config = options?.config ?? resolveUiConfig("enhanced");
    this.state = {
      config,
      mode: "agent",
      modelInfo: { provider: "unconfigured", modelId: "(not set)" },
      hasSubmittedFirstPrompt: false,
      bannerLines: [],
      entries: [],
      reasoningExpanded: false,
      scrollOffsetFromBottom: 0,
      spinnerFrameIndex: 0,
      isBusy: false,
      goals: emptyGoalSnapshot(),
      usage: { inputTokens: 0, outputTokens: 0 },
      sidebarCollapsed: !config.widgets.goals && !config.widgets.context && !config.widgets.activity,
      inputLines: [""],
      cursorRow: 0,
      cursorCol: 0,
      autocomplete: [],
      activeModal: null,
    };
  }

  getRenderer(): DifferentialRenderer {
    return this.renderer;
  }

  getStateSnapshot(): Readonly<EnhancedLayoutState> {
    return this.state;
  }

  getPaintCount(): number {
    return this.renderCount;
  }

  async mount(carryover?: UiSessionCarryover): Promise<void> {
    if (this.mounted) return;
    this.mounted = true;
    this.state.config = resolveUiConfig("enhanced");

    if (carryover) {
      this.state.mode = carryover.mode;
      this.state.sessionId = carryover.sessionId;
      this.conversation = carryover.conversation;
      if (carryover.modelInfo) {
        this.state.modelInfo = { ...carryover.modelInfo };
      }
      this.state.usage = { ...carryover.usage };
      if (carryover.goals) {
        this.state.goals = carryover.goals;
        this.seedKnownCompletedGoals(carryover.goals);
      }
      this.state.entries = carryover.transcript.slice(-MAX_CARRYOVER_ITEMS).map((t) => ({
        kind: t.role,
        level: t.level,
        text: t.role === "notice" ? stripEmojis(t.text) : t.text,
        timestamp: t.timestamp,
      }));
      if (this.state.entries.length > 0) {
        this.state.hasSubmittedFirstPrompt = true;
      }
    }

    if (this.state.sessionId && !carryover?.goals) {
      try {
        const snap = goalManager.listSessionGoals(this.state.sessionId);
        this.state.goals = snap;
        this.seedKnownCompletedGoals(snap);
      } catch {
        // Store optional before session starts
      }
    }

    if (this.enterAltOnMount) {
      this.renderer.enterAltScreen(() => {
        this.refreshBannerLines();
        this.paintNow();
      });
      if (this.attachCrashGuard) {
        this.renderer.attachCrashExitGuard();
      }
    }

    this.refreshBannerLines();
    if (
      this.state.config.banner.show &&
      (!this.state.hasSubmittedFirstPrompt || !this.state.config.banner.collapseOnFirstPrompt)
    ) {
      this.bannerBridge.startGlitter(this.state.config.banner.glitter, () => {
        if (
          !this.mounted ||
          !this.state.config.banner.show ||
          (this.state.hasSubmittedFirstPrompt && this.state.config.banner.collapseOnFirstPrompt)
        ) {
          this.bannerBridge.stop();
          return;
        }
        this.refreshBannerLines();
        this.schedulePaint();
      });
    }

    this.syncSpinnerTimer();
    this.paintNow();
  }

  async unmount(): Promise<void> {
    if (!this.mounted) return;
    this.mounted = false;
    this.stopSpinnerTimer();
    this.bannerBridge.stop();

    if (this.milestoneTimer) {
      clearTimeout(this.milestoneTimer);
      this.milestoneTimer = null;
    }

    // Fail-closed cleanup for any awaiting interactive modals
    this.closePendingModalsFailClosed();

    if (this.enterAltOnMount) {
      this.renderer.exitAltScreen();
    }
  }

  isMounted(): boolean {
    return this.mounted;
  }

  getCarryover(): UiSessionCarryover {
    let goals = this.state.goals;
    if (this.state.sessionId) {
      try {
        goals = goalManager.listSessionGoals(this.state.sessionId);
      } catch {
        // Keep last cached snapshot
      }
    }

    const transcript: UiSessionCarryover["transcript"] = [];
    for (const entry of this.state.entries) {
      if (entry.kind === "user" || entry.kind === "assistant" || entry.kind === "notice") {
        transcript.push({
          role: entry.kind,
          text: entry.text,
          level: entry.level,
          timestamp: entry.timestamp,
        });
      }
    }

    return {
      sessionId: this.state.sessionId,
      mode: this.state.mode,
      modelInfo: { ...this.state.modelInfo },
      usage: { ...this.state.usage },
      transcript: transcript.slice(-MAX_CARRYOVER_ITEMS),
      goals,
      conversation: this.conversation,
    };
  }

  async suspendForExternalPrompt<T>(fn: () => Promise<T>): Promise<T> {
    this.stopSpinnerTimer();
    this.bannerBridge.stop();
    try {
      return await this.renderer.suspendForExternal(fn, () => {
        this.refreshBannerLines();
        this.paintNow();
      });
    } finally {
      if (this.mounted) {
        this.refreshBannerLines();
        this.syncSpinnerTimer();
        this.paintNow();
      }
    }
  }

  setMode(mode: InteractionModeName): void {
    this.state.mode = mode;
    this.schedulePaint();
  }

  setSessionId(sessionId: string): void {
    this.state.sessionId = sessionId;
    try {
      const snap = goalManager.listSessionGoals(sessionId);
      this.state.goals = snap;
      this.seedKnownCompletedGoals(snap);
    } catch {
      this.state.goals = emptyGoalSnapshot(sessionId);
    }
    this.schedulePaint();
  }

  setConversation(conversation: InteractiveSessionMemory | undefined): void {
    this.conversation = conversation;
    if (conversation) {
      this.setSessionId(conversation.getSessionId());
    }
  }

  setModelInfo(info: UiModelInfo): void {
    this.state.modelInfo = { ...info };
    this.schedulePaint();
  }

  setCounts(indexedFilesCount?: number, memoryCount?: number): void {
    if (indexedFilesCount !== undefined) this.state.indexedFilesCount = indexedFilesCount;
    if (memoryCount !== undefined) this.state.memoryCount = memoryCount;
    this.schedulePaint();
  }

  setInputSnapshot(
    inputLines: string[],
    cursorRow: number,
    cursorCol: number,
    autocomplete: AutocompleteItem[] = [],
    palette?: CommandPaletteSnapshot,
  ): void {
    this.state.inputLines = inputLines.length > 0 ? inputLines : [""];
    this.state.cursorRow = cursorRow;
    this.state.cursorCol = cursorCol;
    this.state.autocomplete = autocomplete;
    this.state.palette = palette;
    this.schedulePaint();
  }

  scrollStream(deltaRows: number): void {
    this.state.scrollOffsetFromBottom = Math.max(0, this.state.scrollOffsetFromBottom + deltaRows);
    this.schedulePaint();
  }

  resetScroll(): void {
    if (this.state.scrollOffsetFromBottom !== 0) {
      this.state.scrollOffsetFromBottom = 0;
      this.schedulePaint();
    }
  }

  toggleSidebar(): boolean {
    this.state.sidebarCollapsed = !this.state.sidebarCollapsed;
    this.paintNow();
    return !this.state.sidebarCollapsed;
  }

  toggleReasoning(): boolean {
    this.state.reasoningExpanded = !this.state.reasoningExpanded;
    for (const entry of this.state.entries) {
      if (entry.kind === "reasoning") {
        entry.expanded = this.state.reasoningExpanded;
      }
    }
    this.paintNow();
    return this.state.reasoningExpanded;
  }

  updateUiConfig(mutator: (prev: ResolvedUiConfig) => ResolvedUiConfig): ResolvedUiConfig {
    this.state.config = mutator(this.state.config);
    this.refreshBannerLines();
    const shouldHideBanner =
      !this.state.config.banner.show ||
      (this.state.hasSubmittedFirstPrompt && this.state.config.banner.collapseOnFirstPrompt);
    if (shouldHideBanner) {
      this.bannerBridge.stop();
    } else if (this.mounted) {
      this.bannerBridge.startGlitter(this.state.config.banner.glitter, () => {
        if (
          !this.mounted ||
          !this.state.config.banner.show ||
          (this.state.hasSubmittedFirstPrompt && this.state.config.banner.collapseOnFirstPrompt)
        ) {
          this.bannerBridge.stop();
          return;
        }
        this.refreshBannerLines();
        this.schedulePaint();
      });
    }
    this.paintNow();
    return this.state.config;
  }

  clearEntries(): void {
    this.state.entries = [];
    this.state.scrollOffsetFromBottom = 0;
    this.assistantStreamingOpen = false;
    this.reasoningStreamingOpen = false;
    this.paintNow();
  }

  private closeOpenThinking(): void {
    if (!this.reasoningStreamingOpen) return;
    this.reasoningStreamingOpen = false;
    const closedAt = this.nowMs();
    for (let i = this.state.entries.length - 1; i >= 0; i--) {
      const entry = this.state.entries[i];
      if (entry && entry.kind === "reasoning") {
        if (entry.endedAtMs === null || entry.endedAtMs === undefined) {
          entry.endedAtMs = closedAt;
          entry.durationMs = Math.max(0, closedAt - (entry.startedAtMs ?? entry.timestamp));
        }
        break;
      }
    }
  }

  onUserMessage(text: string): void {
    this.closeOpenThinking();
    this.state.hasSubmittedFirstPrompt = true;
    this.bannerBridge.stop();
    this.assistantStreamingOpen = false;
    this.currentStepIndex = 0;
    this.state.scrollOffsetFromBottom = 0;
    this.pushEntry({ kind: "user", text, timestamp: Date.now() });
    this.paintNow();
  }

  onReasoningDelta(chunk: string): void {
    if (!chunk) return;
    if (!this.reasoningStreamingOpen) {
      const startedAt = this.nowMs();
      this.pushEntry({
        kind: "reasoning",
        id: `think_${this.thinkingCounter++}`,
        stepIndex: this.currentStepIndex,
        text: chunk,
        startedAtMs: startedAt,
        endedAtMs: null,
        expanded:
          this.state.config.stream.showThinking === "expanded" ||
          this.state.reasoningExpanded,
        timestamp: Date.now(),
      });
      this.reasoningStreamingOpen = true;
      this.syncSpinnerTimer();
    } else {
      const last = this.state.entries[this.state.entries.length - 1];
      if (last && last.kind === "reasoning") {
        last.text += chunk;
      } else {
        const startedAt = this.nowMs();
        this.pushEntry({
          kind: "reasoning",
          id: `think_${this.thinkingCounter++}`,
          stepIndex: this.currentStepIndex,
          text: chunk,
          startedAtMs: startedAt,
          endedAtMs: null,
          expanded:
            this.state.config.stream.showThinking === "expanded" ||
            this.state.reasoningExpanded,
          timestamp: Date.now(),
        });
      }
    }
    this.schedulePaint();
  }

  onTextDelta(chunk: string): void {
    if (!chunk) return;
    this.closeOpenThinking();
    if (!this.assistantStreamingOpen) {
      this.pushEntry({ kind: "assistant", text: chunk, timestamp: Date.now() });
      this.assistantStreamingOpen = true;
    } else {
      const last = this.state.entries[this.state.entries.length - 1];
      if (last && last.kind === "assistant") {
        last.text += chunk;
      } else {
        this.pushEntry({ kind: "assistant", text: chunk, timestamp: Date.now() });
      }
    }
    this.syncSpinnerTimer();
    this.schedulePaint();
  }

  onReplaceAssistantWithReasoning(reasoningPrefix: string): void {
    if (this.assistantStreamingOpen) {
      const last = this.state.entries[this.state.entries.length - 1];
      if (last && last.kind === "assistant") {
        this.state.entries.pop();
      }
      this.assistantStreamingOpen = false;
    }
    const now = this.nowMs();
    if (reasoningPrefix.trim()) {
      this.pushEntry({
        kind: "reasoning",
        id: `think_${this.thinkingCounter++}`,
        stepIndex: this.currentStepIndex,
        text: reasoningPrefix,
        startedAtMs: now,
        endedAtMs: now,
        durationMs: 0,
        expanded:
          this.state.config.stream.showThinking === "expanded" ||
          this.state.reasoningExpanded,
        timestamp: Date.now(),
      });
    }
    this.schedulePaint();
  }

  onPromoteReasoningFallback(promotedText: string, remainingReasoning?: string): void {
    this.closeOpenThinking();
    const last = this.state.entries[this.state.entries.length - 1];
    if (last && last.kind === "reasoning") {
      if (!remainingReasoning || !remainingReasoning.trim()) {
        this.state.entries.pop();
      } else {
        last.text = remainingReasoning.trim();
      }
    }
    if (promotedText.trim()) {
      this.assistantStreamingOpen = false;
      this.onTextDelta(promotedText);
    }
    this.syncSpinnerTimer();
    this.paintNow();
  }

  onAssistantDone(_summary?: { finishReason?: string }): void {
    this.closeOpenThinking();
    this.assistantStreamingOpen = false;
    this.state.isBusy = false;
    this.state.activeActivityLabel = undefined;
    this.syncSpinnerTimer();
    this.paintNow();
  }

  onToolStart(event: ToolStartEvent): void {
    this.closeOpenThinking();
    this.assistantStreamingOpen = false;
    this.currentStepIndex++;
    this.runningToolIds.add(event.id);
    this.toolStartTimes.set(event.id, Date.now());
    const cleanLabel = stripEmojis(event.label) || event.name;
    this.state.activeActivityLabel = cleanLabel;
    this.pushEntry({
      kind: "tool",
      id: event.id,
      text: cleanLabel,
      status: "running",
      timestamp: Date.now(),
    });
    this.syncSpinnerTimer();
    this.schedulePaint();
  }

  onToolEnd(event: ToolEndEvent): void {
    this.runningToolIds.delete(event.id);
    const startedAt = this.toolStartTimes.get(event.id);
    this.toolStartTimes.delete(event.id);
    const durationMs =
      event.durationMs > 0
        ? event.durationMs
        : startedAt !== undefined
          ? Math.max(1, Date.now() - startedAt)
          : 0;

    for (let i = this.state.entries.length - 1; i >= 0; i--) {
      const entry = this.state.entries[i];
      if (entry && entry.kind === "tool" && entry.id === event.id) {
        entry.status = event.ok ? "ok" : "error";
        entry.durationMs = durationMs;
        if (event.summary) {
          const cleanSummary = stripEmojis(event.summary);
          if (cleanSummary) {
            entry.text = `${entry.text} - ${cleanSummary}`;
          }
        }
        break;
      }
    }

    if (this.runningToolIds.size === 0 && !this.state.isBusy) {
      this.state.activeActivityLabel = undefined;
    }
    this.syncSpinnerTimer();
    this.schedulePaint();
  }

  onUsageUpdate(usage: UsageUpdateEvent): void {
    this.state.usage = {
      ...this.state.usage,
      ...usage,
    };
    this.schedulePaint();
  }

  onNotice(level: "info" | "warn" | "error" | "success", message: string): void {
    const clean = stripEmojis(message);
    if (!clean) return;
    this.pushEntry({
      kind: "notice",
      level,
      text: clean,
      timestamp: Date.now(),
    });
    this.schedulePaint();
  }

  onGoalsUpdated(snapshot: GoalSnapshot): void {
    this.state.goals = snapshot;

    if (snapshot.goals.length === 0) {
      this.knownCompletedGoalIds.clear();
      this.state.recentlyCompletedGoalId = undefined;
      if (this.milestoneTimer) {
        clearTimeout(this.milestoneTimer);
        this.milestoneTimer = null;
      }
      this.syncSpinnerTimer();
      this.schedulePaint();
      return;
    }

    let latestCompletedId: string | undefined;
    for (const g of snapshot.goals) {
      if (g.status === "completed" && !this.knownCompletedGoalIds.has(g.id)) {
        this.knownCompletedGoalIds.add(g.id);
        latestCompletedId = g.id;
      } else if (g.status !== "completed" && this.knownCompletedGoalIds.has(g.id)) {
        this.knownCompletedGoalIds.delete(g.id);
      }
    }

    if (latestCompletedId && this.state.hasSubmittedFirstPrompt) {
      this.state.recentlyCompletedGoalId = latestCompletedId;
      if (this.milestoneTimer) {
        clearTimeout(this.milestoneTimer);
      }
      this.milestoneTimer = setTimeout(() => {
        this.milestoneTimer = null;
        this.state.recentlyCompletedGoalId = undefined;
        if (this.mounted) this.schedulePaint();
      }, 900);
      this.milestoneTimer.unref?.();
    }

    this.syncSpinnerTimer();
    this.schedulePaint();
  }

  async runSpinnerTask<T>(
    opts: SpinnerOptions,
    work: (ctx: SpinnerContext) => Promise<T>,
  ): Promise<T> {
    const prevBusy = this.state.isBusy;
    const prevLabel = this.state.activeActivityLabel;
    this.state.isBusy = true;
    this.state.activeActivityLabel = stripEmojis(opts.message) || "Working...";
    this.syncSpinnerTimer();
    this.schedulePaint();

    let lastInputTokens = this.state.usage.inputTokens;
    let lastOutputTokens = this.state.usage.outputTokens;
    const startedMs = Date.now();

    const ctx: SpinnerContext = {
      updateMessage: (msg: string) => {
        this.state.activeActivityLabel = stripEmojis(msg) || "Working...";
        this.schedulePaint();
      },
      updateMetric: (metric: string) => {
        const clean = stripEmojis(metric);
        if (clean) {
          this.state.activeActivityLabel = clean;
          this.schedulePaint();
        }
      },
      incrementOutputChunk: () => {
        // Streaming text/metrics already flow through onTextDelta / updateTokens
      },
      writeStreamChunk: (chunk: string) => {
        this.onTextDelta(chunk);
      },
      writeReasoningChunk: (chunk: string) => {
        this.onReasoningDelta(chunk);
      },
      updateTokens: (usage) => {
        lastInputTokens = usage.inputTokens ?? lastInputTokens;
        lastOutputTokens = usage.outputTokens ?? lastOutputTokens;
        const elapsedSec = Math.max(0.05, (Date.now() - startedMs) / 1000);
        const total = lastInputTokens + lastOutputTokens;
        const velocity = total > 0 ? Math.round(total / elapsedSec) : undefined;
        this.onUsageUpdate({
          inputTokens: lastInputTokens,
          outputTokens: lastOutputTokens,
          contextWindow: this.state.modelInfo.contextWindow,
          tokensPerSec: velocity,
        });
      },
      logStep: (text: string) => {
        const clean = stripEmojis(text);
        if (clean) {
          this.pushEntry({
            kind: "notice",
            level: "info",
            text: clean,
            timestamp: Date.now(),
          });
          this.schedulePaint();
        }
      },
    };

    try {
      const result = await work(ctx);
      if (opts.doneMessage) {
        this.onNotice("success", `${stripEmojis(opts.message)} - ${stripEmojis(opts.doneMessage)}`);
      }
      return result;
    } catch (err) {
      const failText = opts.failMessage
        ? `${stripEmojis(opts.message)} - ${stripEmojis(opts.failMessage)}`
        : `${stripEmojis(opts.message)} failed`;
      this.onNotice("error", failText);
      throw err;
    } finally {
      this.closeOpenThinking();
      this.assistantStreamingOpen = false;
      this.state.isBusy = prevBusy;
      this.state.activeActivityLabel = prevLabel;
      this.syncSpinnerTimer();
      this.paintNow();
    }
  }

  async requestShellApproval(req: ShellApprovalRequest): Promise<ShellApprovalDecision> {
    if (!this.mounted || !this.writer.isTTY) {
      return "deny";
    }
    return new Promise<ShellApprovalDecision>((resolve) => {
      this.enqueueModal(() => ({
        kind: "shell",
        req,
        selectedIndex: 0,
        resolve: (decision: ShellApprovalDecision) => {
          resolve(decision);
        },
      }));
    });
  }

  async requestDiffApproval(summary: DiffApprovalSummary): Promise<boolean> {
    if (!this.mounted || !this.writer.isTTY) {
      const pathSet = summary.paths ? new Set(summary.paths) : null;
      for (const action of summary.tracker.getPendingMutations()) {
        if (!pathSet || pathSet.has(action.path)) {
          summary.tracker.updateStatus(action.id, "rejected", false);
        }
      }
      return false;
    }

    return new Promise<boolean>((resolve) => {
      let created = false;
      this.enqueueModal(() => {
        const modal = createDiffModalState(
          summary.tracker,
          (approvedAny: boolean) => {
            resolve(approvedAny);
          },
          { paths: summary.paths, title: summary.title ? stripEmojis(summary.title) : undefined },
        );
        created = modal !== null;
        return modal;
      });
      if (!this.state.activeModal && !created && this.modalQueue.length === 0) {
        resolve(false);
      }
    });
  }

  hasActiveModal(): boolean {
    return this.state.activeModal !== null;
  }

  /**
   * Handles keyboard events while a modal overlay is open. Returns `true` if consumed.
   */
  handleModalKey(key: ModalKeyInput): boolean {
    const modal = this.state.activeModal;
    if (!modal) return false;

    if (modal.kind === "shell") {
      if (key.name === "up") {
        modal.selectedIndex = (modal.selectedIndex + 2) % 3;
        this.paintNow();
        return true;
      }
      if (key.name === "down") {
        modal.selectedIndex = (modal.selectedIndex + 1) % 3;
        this.paintNow();
        return true;
      }
      if (key.name === "escape") {
        this.closeActiveModalAndResolveShell(modal, "deny");
        return true;
      }
      if (key.name === "enter") {
        const choices: ShellApprovalDecision[] = ["allow_once", "allow_session", "deny"];
        const chosen = choices[modal.selectedIndex] ?? "deny";
        this.closeActiveModalAndResolveShell(modal, chosen);
        return true;
      }
      if (key.name === "char" && key.char) {
        const ch = key.char.toLowerCase();
        if (ch === "1" || ch === "y") {
          this.closeActiveModalAndResolveShell(modal, "allow_once");
          return true;
        }
        if (ch === "2" || ch === "a") {
          this.closeActiveModalAndResolveShell(modal, "allow_session");
          return true;
        }
        if (ch === "3" || ch === "n") {
          this.closeActiveModalAndResolveShell(modal, "deny");
          return true;
        }
        if (ch === "k") {
          modal.selectedIndex = (modal.selectedIndex + 2) % 3;
          this.paintNow();
          return true;
        }
        if (ch === "j") {
          modal.selectedIndex = (modal.selectedIndex + 1) % 3;
          this.paintNow();
          return true;
        }
      }
      return true;
    }

    // Diff Modal
    if (key.name === "up" || (key.name === "char" && key.char?.toLowerCase() === "k")) {
      modal.selectedIndex = Math.max(0, modal.selectedIndex - 1);
      modal.diffScrollOffset = 0;
      this.paintNow();
      return true;
    }
    if (key.name === "down" || (key.name === "char" && key.char?.toLowerCase() === "j")) {
      modal.selectedIndex = Math.min(Math.max(0, modal.items.length - 1), modal.selectedIndex + 1);
      modal.diffScrollOffset = 0;
      this.paintNow();
      return true;
    }
    if (key.name === "pageup") {
      modal.diffScrollOffset = Math.max(0, modal.diffScrollOffset - 5);
      this.paintNow();
      return true;
    }
    if (key.name === "pagedown") {
      modal.diffScrollOffset += 5;
      this.paintNow();
      return true;
    }
    if (key.name === "space") {
      const current = modal.items[modal.selectedIndex];
      if (current) {
        current.approved = !current.approved;
        this.paintNow();
      }
      return true;
    }
    if (key.name === "char" && key.char) {
      const ch = key.char.toLowerCase();
      if (ch === "a") {
        const allApproved = modal.items.every((item) => item.approved);
        for (const item of modal.items) {
          item.approved = !allApproved;
        }
        this.paintNow();
        return true;
      }
      if (ch === "y") {
        for (const item of modal.items) {
          item.approved = true;
        }
        const approvedAny = applyDiffModalDecisions(modal);
        this.state.activeModal = null;
        modal.resolve(approvedAny);
        this.pumpModalQueue();
        this.paintNow();
        return true;
      }
      if (ch === "n" || ch === "q") {
        rejectAllDiffModal(modal);
        this.state.activeModal = null;
        modal.resolve(false);
        this.pumpModalQueue();
        this.paintNow();
        return true;
      }
    }
    if (key.name === "enter") {
      const approvedAny = applyDiffModalDecisions(modal);
      this.state.activeModal = null;
      modal.resolve(approvedAny);
      this.pumpModalQueue();
      this.paintNow();
      return true;
    }
    if (key.name === "escape") {
      rejectAllDiffModal(modal);
      this.state.activeModal = null;
      modal.resolve(false);
      this.pumpModalQueue();
      this.paintNow();
      return true;
    }
    return true;
  }

  paintNow(): void {
    if (!this.mounted) return;
    const cols = this.writer.getColumns();
    const rows = this.writer.getRows();
    const frame = composeEnhancedFrame(this.state, cols, rows, this.nowMs());
    this.renderer.paintNow(frame.lines, frame.cursor);
    this.renderCount++;
  }

  schedulePaint(): void {
    if (!this.mounted) return;
    this.renderer.schedulePaint(() => {
      const cols = this.writer.getColumns();
      const rows = this.writer.getRows();
      const frame = composeEnhancedFrame(this.state, cols, rows, this.nowMs());
      this.renderCount++;
      return frame;
    });
  }

  private pushEntry(entry: StreamEntry): void {
    this.state.entries.push(entry);
    if (this.state.entries.length > MAX_STREAM_ENTRIES) {
      this.state.entries.splice(0, this.state.entries.length - MAX_STREAM_ENTRIES);
    }
  }

  private seedKnownCompletedGoals(snapshot: GoalSnapshot): void {
    this.knownCompletedGoalIds.clear();
    for (const g of snapshot.goals) {
      if (g.status === "completed") {
        this.knownCompletedGoalIds.add(g.id);
      }
    }
  }

  private refreshBannerLines(): void {
    const shouldHideBanner =
      !this.state.config.banner.show ||
      (this.state.hasSubmittedFirstPrompt && this.state.config.banner.collapseOnFirstPrompt);
    if (shouldHideBanner) {
      this.state.bannerLines = [];
      return;
    }
    const cols = this.writer.getColumns();
    this.state.bannerLines = this.bannerBridge.renderLines({
      align: this.state.config.banner.align,
      glitter: this.state.config.banner.glitter,
      viewportCols: cols,
    });
  }

  private syncSpinnerTimer(): void {
    const hasActiveGoal = this.state.goals.goals.some((g) => g.status === "active");
    const shouldAnimate =
      this.mounted &&
      (this.reasoningStreamingOpen ||
        this.state.isBusy ||
        this.runningToolIds.size > 0 ||
        hasActiveGoal);

    if (shouldAnimate && !this.spinnerTimer) {
      this.spinnerTimer = setInterval(() => {
        if (!this.mounted) return;
        this.state.spinnerFrameIndex = (this.state.spinnerFrameIndex + 1) % 4;
        this.schedulePaint();
      }, 120);
      this.spinnerTimer.unref?.();
    } else if (!shouldAnimate && this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private stopSpinnerTimer(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private enqueueModal(factory: () => ActiveModalState | null): void {
    if (!this.state.activeModal) {
      const created = factory();
      if (created) {
        this.state.activeModal = created;
        this.paintNow();
      }
      return;
    }
    this.modalQueue.push(factory);
  }

  private pumpModalQueue(): void {
    while (this.modalQueue.length > 0 && !this.state.activeModal) {
      const nextFactory = this.modalQueue.shift();
      if (!nextFactory) break;
      const created = nextFactory();
      if (created) {
        this.state.activeModal = created;
        break;
      }
    }
  }

  private closeActiveModalAndResolveShell(
    modal: Extract<ActiveModalState, { kind: "shell" }>,
    decision: ShellApprovalDecision,
  ): void {
    this.state.activeModal = null;
    modal.resolve(decision);
    this.pumpModalQueue();
    this.paintNow();
  }

  private closePendingModalsFailClosed(): void {
    if (this.state.activeModal) {
      const m = this.state.activeModal;
      this.state.activeModal = null;
      if (m.kind === "shell") {
        m.resolve("deny");
      } else {
        rejectAllDiffModal(m);
        m.resolve(false);
      }
    }
    while (this.modalQueue.length > 0) {
      const factory = this.modalQueue.shift();
      const m = factory?.();
      if (!m) continue;
      if (m.kind === "shell") {
        m.resolve("deny");
      } else {
        rejectAllDiffModal(m);
        m.resolve(false);
      }
    }
  }
}

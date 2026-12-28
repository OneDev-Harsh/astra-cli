import chalk from "chalk";
import { createInteractiveShellApprover, runApprovalFlow } from "../modes/agent/approval.ts";
import type { InteractiveSessionMemory } from "../session/conversation-memory.ts";
import { goalManager, type GoalSnapshot } from "../session/goals.ts";
import { withSpinner, withSpinnerPaused, type SpinnerContext, type SpinnerOptions } from "./spinner.ts";
import type {
  DiffApprovalSummary,
  InteractionModeName,
  ToolEndEvent,
  ToolStartEvent,
  UiAdapter,
  UiModelInfo,
  UiSessionCarryover,
  UsageUpdateEvent,
} from "./ui-adapter.ts";

const MAX_CARRYOVER_ITEMS = 40;

export class LegacyUiAdapter implements UiAdapter {
  readonly mode = "legacy" as const;
  private mounted = false;
  private activeMode: InteractionModeName = "agent";
  private sessionId?: string;
  private conversation?: InteractiveSessionMemory;
  private modelInfo?: UiModelInfo;
  private usage: UsageUpdateEvent = { inputTokens: 0, outputTokens: 0 };
  private transcript: UiSessionCarryover["transcript"] = [];
  private goals?: GoalSnapshot;
  private assistantBuffer = "";
  private activeSpinnerCtx: SpinnerContext | null = null;
  private readonly shellApprover = createInteractiveShellApprover();

  async mount(carryover?: UiSessionCarryover): Promise<void> {
    this.mounted = true;
    if (carryover) {
      this.activeMode = carryover.mode;
      this.sessionId = carryover.sessionId;
      this.conversation = carryover.conversation;
      this.modelInfo = carryover.modelInfo;
      this.usage = { ...carryover.usage };
      this.transcript = carryover.transcript.slice(-MAX_CARRYOVER_ITEMS);
      this.goals = carryover.goals;
    }
  }

  async unmount(): Promise<void> {
    this.mounted = false;
    this.activeSpinnerCtx = null;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  getCarryover(): UiSessionCarryover {
    let goals = this.goals;
    if (this.sessionId) {
      try {
        goals = goalManager.listSessionGoals(this.sessionId);
      } catch {
        // Fallback to cached goals if store is unavailable
      }
    }
    return {
      sessionId: this.sessionId,
      mode: this.activeMode,
      modelInfo: this.modelInfo,
      usage: { ...this.usage },
      transcript: [...this.transcript],
      goals,
      conversation: this.conversation,
    };
  }

  async suspendForExternalPrompt<T>(fn: () => Promise<T>): Promise<T> {
    return withSpinnerPaused(fn);
  }

  setMode(mode: InteractionModeName): void {
    this.activeMode = mode;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  setConversation(conversation: InteractiveSessionMemory | undefined): void {
    this.conversation = conversation;
    if (conversation) this.sessionId = conversation.getSessionId();
  }

  setModelInfo(info: UiModelInfo): void {
    this.modelInfo = info;
  }

  private pushTranscript(item: UiSessionCarryover["transcript"][number]): void {
    this.transcript.push(item);
    if (this.transcript.length > MAX_CARRYOVER_ITEMS) {
      this.transcript.splice(0, this.transcript.length - MAX_CARRYOVER_ITEMS);
    }
  }

  onUserMessage(text: string): void {
    this.pushTranscript({ role: "user", text, timestamp: Date.now() });
  }

  onReasoningDelta(_chunk: string): void {
    // Streamed directly through SpinnerContext during legacy agent runs
  }

  onTextDelta(chunk: string): void {
    this.assistantBuffer += chunk;
  }

  onAssistantDone(_summary?: { finishReason?: string }): void {
    if (this.assistantBuffer.trim()) {
      this.pushTranscript({
        role: "assistant",
        text: this.assistantBuffer.trimEnd(),
        timestamp: Date.now(),
      });
    }
    this.assistantBuffer = "";
  }

  onToolStart(_event: ToolStartEvent): void {
    // Tool step logs emitted via onStepFinish in legacy mode
  }

  onToolEnd(_event: ToolEndEvent): void {
    // Tool completion logged cleanly in legacy mode
  }

  onUsageUpdate(usage: UsageUpdateEvent): void {
    this.usage = { ...usage };
  }

  onNotice(level: "info" | "warn" | "error" | "success", message: string): void {
    this.pushTranscript({ role: "notice", level, text: message, timestamp: Date.now() });
    const colored =
      level === "error"
        ? chalk.red(`  ✗ ${message}`)
        : level === "warn"
          ? chalk.yellow(`  ! ${message}`)
          : level === "success"
            ? chalk.green(`  ✓ ${message}`)
            : chalk.dim(`  ${message}`);
    if (this.activeSpinnerCtx) {
      this.activeSpinnerCtx.logStep(colored);
    } else {
      console.log(colored);
    }
  }

  onGoalsUpdated(snapshot: GoalSnapshot): void {
    this.goals = snapshot;
  }

  async runSpinnerTask<T>(
    opts: SpinnerOptions,
    work: (ctx: SpinnerContext) => Promise<T>,
  ): Promise<T> {
    this.assistantBuffer = "";
    return withSpinner(opts, async (ctx) => {
      this.activeSpinnerCtx = ctx;
      try {
        return await work(ctx);
      } finally {
        this.activeSpinnerCtx = null;
      }
    });
  }

  async requestShellApproval(req: Parameters<UiAdapter["requestShellApproval"]>[0]) {
    return this.shellApprover(req);
  }

  async requestDiffApproval(summary: DiffApprovalSummary): Promise<boolean> {
    return runApprovalFlow(summary.tracker, {
      paths: summary.paths,
      skipBatchPrompt: summary.skipBatchPrompt,
    });
  }
}

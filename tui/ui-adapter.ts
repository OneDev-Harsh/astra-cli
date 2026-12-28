import type { UiMode } from "../config/index.ts";
import type { ActionTracker } from "../modes/agent/action-tracker.ts";
import type {
  ActionLog,
  ShellApprovalDecision,
  ShellApprovalRequest,
} from "../modes/agent/types.ts";
import type { InteractiveSessionMemory } from "../session/conversation-memory.ts";
import type { GoalSnapshot } from "../session/goals.ts";
import type { SpinnerContext, SpinnerOptions } from "./spinner.ts";

export type InteractionModeName = "agent" | "ask" | "plan" | "multi" | "auto";

export interface ModeExecutionOptions {
  ui?: UiAdapter;
  abortSignal?: AbortSignal;
  resumeSessionId?: string;
  conversation?: InteractiveSessionMemory;
  goalSettleMs?: number;
}

export interface UiModelInfo {
  provider: string;
  modelId: string;
  backend?: string;
  profileName?: string;
  contextWindow?: number;
  toolProfile?: string;
}

export interface ToolStartEvent {
  id: string;
  name: string;
  label: string;
}

export interface ToolEndEvent {
  id: string;
  name: string;
  ok: boolean;
  durationMs: number;
  summary?: string;
  diffPreview?: string;
}

export interface UsageUpdateEvent {
  inputTokens: number;
  outputTokens: number;
  contextWindow?: number;
  tokensPerSec?: number;
}

export interface DiffApprovalSummary {
  tracker: ActionTracker;
  pending: ActionLog[];
  paths?: string[];
  skipBatchPrompt?: boolean;
  title?: string;
}

export interface UiTranscriptItem {
  role: "user" | "assistant" | "notice";
  text: string;
  level?: "info" | "warn" | "error" | "success";
  timestamp: number;
}

export interface UiSessionCarryover {
  sessionId?: string;
  mode: InteractionModeName;
  modelInfo?: UiModelInfo;
  usage: UsageUpdateEvent;
  transcript: UiTranscriptItem[];
  goals?: GoalSnapshot;
  conversation?: InteractiveSessionMemory;
}

export interface UiAdapter {
  readonly mode: UiMode;
  mount(carryover?: UiSessionCarryover): Promise<void>;
  unmount(): Promise<void>;
  isMounted(): boolean;
  getCarryover(): UiSessionCarryover;
  suspendForExternalPrompt<T>(fn: () => Promise<T>): Promise<T>;
  setMode(mode: InteractionModeName): void;
  setSessionId(sessionId: string): void;
  setConversation?(conversation: InteractiveSessionMemory | undefined): void;
  setModelInfo(info: UiModelInfo): void;
  onUserMessage(text: string): void;
  onReasoningDelta(chunk: string): void;
  onTextDelta(chunk: string): void;
  onReplaceAssistantWithReasoning?(reasoningPrefix: string): void;
  onPromoteReasoningFallback?(promotedText: string, remainingReasoning?: string): void;
  onAssistantDone(summary?: { finishReason?: string }): void;
  onToolStart(event: ToolStartEvent): void;
  onToolEnd(event: ToolEndEvent): void;
  onUsageUpdate(usage: UsageUpdateEvent): void;
  onNotice(level: "info" | "warn" | "error" | "success", message: string): void;
  onGoalsUpdated(snapshot: GoalSnapshot): void;
  runSpinnerTask<T>(opts: SpinnerOptions, work: (ctx: SpinnerContext) => Promise<T>): Promise<T>;
  requestShellApproval(req: ShellApprovalRequest): Promise<ShellApprovalDecision>;
  requestDiffApproval(summary: DiffApprovalSummary): Promise<boolean>;
}

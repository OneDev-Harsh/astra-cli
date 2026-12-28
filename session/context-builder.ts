import { getPinnedMemories, type UserMemoryRecord } from "../core/memory/memory-manager.ts";
import { loadWorkingSetBlockFromDb } from "./conversation-memory.ts";
import { formatGoalsContextBlock, goalManager, type GoalSnapshot } from "./goals.ts";
import { buildContextSummary } from "./session-context.ts";
import type { SessionEntry } from "./store.ts";

const CHARS_PER_TOKEN = 4;

export interface SessionStartupContextOptions {
  sessionId?: string;
  workspacePath: string;
  projectContext?: string | null;
  resumedSession?: SessionEntry | null;
  /** Optional Active Session Working Set block injected into Tier 1. */
  workingSetBlock?: string | null;
  /** Hard token budget dedicated to the active working set block. */
  workingSetBudgetTokens?: number;
  /** Maximum total token budget across Tier 1 blocks (ASTRA.md + goals + working set + user_memories + session handoff). */
  tokenBudget?: number;
  /** Hard token budget dedicated to durable persistent session goals. */
  goalBudgetTokens?: number;
  /** Hard token budget dedicated to pinned durable memories. */
  memoryBudgetTokens?: number;
  /** Override for deterministic testing or disabling goal injection. */
  includeGoals?: boolean;
  /** Override for deterministic testing or disabling memory injection. */
  includeMemories?: boolean;
}

export interface CompactWindowOptions {
  /** Number of trailing non-system messages preserved verbatim. */
  keepLastMessages?: number;
  /** Trigger threshold (in message count) before compacting older turns. */
  compactThresholdMessages?: number;
  /** Trigger threshold (in estimated tokens) before compacting older turns. */
  compactThresholdTokens?: number;
}

export interface RetrievalHintOptions {
  hasRag?: boolean;
  hasMemory?: boolean;
  isReadOnly?: boolean;
}

function estimateStringTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN));
}

function clipToTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(64, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 24).trimEnd()}\n...(trimmed to budget)`;
}

function formatMemoryBlock(memories: UserMemoryRecord[], budgetTokens: number): string {
  if (memories.length === 0 || budgetTokens < 40) return "";
  const lines: string[] = ["<user_memory>"];
  let usedChars = lines[0]!.length + "</user_memory>".length + 2;
  const maxChars = budgetTokens * CHARS_PER_TOKEN;

  for (const m of memories) {
    const line = `- [${m.scope}/${m.category}] ${m.canonicalKey}: ${m.content}`;
    if (usedChars + line.length + 1 > maxChars) break;
    lines.push(line);
    usedChars += line.length + 1;
  }

  if (lines.length === 1) return "";
  lines.push("</user_memory>");
  return lines.join("\n");
}

/**
 * Tier 1: Assemble fixed-budget startup prompt context cleanly:
 *   Priority 1: `ASTRA.md` project instructions
 *   Priority 2: Persistent session goals from SQLite (`<= 250` tokens max)
 *   Priority 3: Top pinned `user_memories` (default ~350 tokens max)
 *   Priority 4: Previous/resumed session handoff window
 */
export function buildSessionStartupContext(options: SessionStartupContextOptions): string {
  const totalBudget = Math.max(200, options.tokenBudget ?? 2000);
  const goalBudget = Math.min(options.goalBudgetTokens ?? 250, Math.floor(totalBudget * 0.3));
  const memoryBudget = Math.min(options.memoryBudgetTokens ?? 350, Math.floor(totalBudget * 0.35));

  const sections: string[] = [];
  let remainingTokens = totalBudget;

  if (options.projectContext?.trim()) {
    const projectCap = Math.min(Math.floor(totalBudget * 0.5), remainingTokens);
    const trimmedProject = clipToTokens(options.projectContext.trim(), projectCap);
    sections.push(trimmedProject);
    remainingTokens = Math.max(0, remainingTokens - estimateStringTokens(trimmedProject));
  }

  if (options.includeGoals !== false && options.sessionId && remainingTokens >= 40) {
    let snap: GoalSnapshot | null = null;
    try {
      snap = goalManager.listActiveGoals(options.sessionId);
    } catch {
      snap = null;
    }
    if (snap && snap.goals.length > 0) {
      const goalsBlock = formatGoalsContextBlock(snap, Math.min(goalBudget, remainingTokens));
      if (goalsBlock) {
        sections.push(goalsBlock);
        remainingTokens = Math.max(0, remainingTokens - estimateStringTokens(goalsBlock));
      }
    }
  }

  const workingSetBudget = Math.min(options.workingSetBudgetTokens ?? 150, remainingTokens);
  if (workingSetBudget >= 40) {
    const rawWorkingSet =
      options.workingSetBlock !== undefined
        ? options.workingSetBlock
        : options.sessionId
          ? loadWorkingSetBlockFromDb(options.sessionId, workingSetBudget)
          : "";
    if (rawWorkingSet && rawWorkingSet.trim()) {
      const trimmedWs = clipToTokens(rawWorkingSet.trim(), workingSetBudget);
      sections.push(trimmedWs);
      remainingTokens = Math.max(0, remainingTokens - estimateStringTokens(trimmedWs));
    }
  }

  if (options.includeMemories !== false && remainingTokens >= 60) {
    let pinned: UserMemoryRecord[] = [];
    try {
      pinned = getPinnedMemories(options.workspacePath, 12);
    } catch {
      pinned = [];
    }
    const memBlock = formatMemoryBlock(pinned, Math.min(memoryBudget, remainingTokens));
    if (memBlock) {
      sections.push(memBlock);
      remainingTokens = Math.max(0, remainingTokens - estimateStringTokens(memBlock));
    }
  }

  if (options.resumedSession && remainingTokens >= 80) {
    const rawSessionBlock = buildContextSummary(options.resumedSession, { transcriptTurns: 12 });
    const trimmedSession = clipToTokens(rawSessionBlock, remainingTokens);
    if (trimmedSession) {
      sections.push(trimmedSession);
    }
  }

  return sections.join("\n\n");
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part && typeof part === "object") {
        const p = part as { type?: string; text?: string; toolName?: string };
        if (p.type === "text" && typeof p.text === "string") {
          parts.push(p.text);
        } else if (p.type === "tool-call" && p.toolName) {
          parts.push(`[tool-call:${p.toolName}]`);
        } else if (p.type === "tool-result" && p.toolName) {
          parts.push(`[tool-result:${p.toolName}]`);
        }
      }
    }
    return parts.join(" ");
  }
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content).slice(0, 300);
    } catch {
      return "";
    }
  }
  return "";
}

function messageHasToolResult(msg: { role: string; content: unknown }): boolean {
  if (msg.role === "tool") return true;
  if (Array.isArray(msg.content)) {
    return msg.content.some(
      (p) => p && typeof p === "object" && (p as { type?: string }).type === "tool-result",
    );
  }
  return false;
}

function summarizeEvictedMessages(evicted: readonly { role: string; content: unknown }[]): string {
  const userGoals: string[] = [];
  const toolNotes: string[] = [];
  const filePaths = new Set<string>();
  const pathRegex = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z]{1,8}/g;

  for (const m of evicted) {
    const text = extractMessageText(m.content).trim();
    if (!text) continue;

    let pm: RegExpExecArray | null;
    pathRegex.lastIndex = 0;
    while ((pm = pathRegex.exec(text)) !== null) {
      if (filePaths.size < 10) filePaths.add(pm[0]);
    }

    if (m.role === "user") {
      const snippet = text.replace(/\s+/g, " ").slice(0, 120);
      if (!userGoals.includes(snippet) && userGoals.length < 4) {
        userGoals.push(snippet);
      }
    } else if (m.role === "assistant" || m.role === "tool") {
      const toolTagMatch = text.match(/\[tool-(?:call|result):([a-zA-Z0-9_-]+)\]/g);
      if (toolTagMatch) {
        for (const t of toolTagMatch) {
          if (!toolNotes.includes(t) && toolNotes.length < 8) {
            toolNotes.push(t);
          }
        }
      }
    }
  }

  const lines: string[] = [
    `<session_working_state compacted_messages="${evicted.length}">`,
  ];
  if (userGoals.length > 0) {
    lines.push(`Earlier requests: ${userGoals.join(" | ")}`);
  }
  if (filePaths.size > 0) {
    lines.push(`Files referenced: ${[...filePaths].join(", ")}`);
  }
  if (toolNotes.length > 0) {
    lines.push(`Tools used: ${toolNotes.join(" ")}`);
  }
  lines.push("</session_working_state>");
  return lines.join("\n");
}

/**
 * Tier 2: Sliding-window compaction keeping recent turns verbatim while rolling older turns
 * into a deterministic `<session_working_state>` recap without splitting AI SDK tool-call/result pairs.
 */
export function compactConversationWindow<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  options?: CompactWindowOptions,
): T[] {
  if (messages.length === 0) return [];

  const keepLast = Math.max(2, options?.keepLastMessages ?? 10);
  const thresholdMsgs = Math.max(keepLast + 2, options?.compactThresholdMessages ?? keepLast + 4);
  const thresholdTokens = options?.compactThresholdTokens ?? 6000;

  let estTokens = 0;
  for (const m of messages) {
    estTokens += estimateStringTokens(extractMessageText(m.content));
  }

  if (messages.length <= thresholdMsgs && estTokens <= thresholdTokens) {
    return [...messages];
  }

  const headSystem: T[] = [];
  let startIdx = 0;
  while (startIdx < messages.length && messages[startIdx]!.role === "system") {
    const sysMsg = messages[startIdx]!;
    // Replace any previous compacted working-state recap rather than nesting duplicates
    const txt = extractMessageText(sysMsg.content);
    if (!txt.includes("<session_working_state")) {
      headSystem.push(sysMsg);
    }
    startIdx++;
  }

  const nonSystemCount = messages.length - startIdx;
  if (nonSystemCount <= keepLast) {
    return [...messages];
  }

  let cutIndex = messages.length - keepLast;
  // Never start the verbatim tail with an orphaned tool-result message
  while (cutIndex > startIdx && messageHasToolResult(messages[cutIndex]!)) {
    cutIndex--;
  }

  if (cutIndex <= startIdx) {
    return [...messages];
  }

  const evicted = messages.slice(startIdx, cutIndex);
  const tail = messages.slice(cutIndex);
  const summaryText = summarizeEvictedMessages(evicted);

  const summaryMessage = {
    role: "system",
    content: summaryText,
  } as unknown as T;

  return [...headSystem, summaryMessage, ...tail];
}

/**
 * Tier 3: Compact retrieval-first guidance appended to system instructions (~40 tokens).
 */
export function buildRetrievalHint(options?: RetrievalHintOptions): string {
  const hasRag = options?.hasRag ?? true;
  const hasMemory = options?.hasMemory ?? true;
  if (!hasRag && !hasMemory) return "";

  const lines: string[] = [];
  if (hasRag) {
    lines.push(
      "- Use `search_workspace` first for conceptual queries or cross-file symbol discovery before broad multi-file reads.",
    );
  }
  if (hasMemory) {
    lines.push(
      options?.isReadOnly
        ? "- Use `recall_memory` to check user preferences, prior architectural decisions, or past sessions."
        : "- Use `recall_memory` for past decisions/preferences; use `save_memory` ONLY for durable user preferences, architecture constraints, or workflows (never secrets).",
    );
  }
  return `\nWorkspace & Memory Tools:\n${lines.join("\n")}`;
}

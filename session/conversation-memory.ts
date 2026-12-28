import path from "node:path";
import type { ActionLog } from "../modes/agent/types.ts";
import { ActionHistoryManager } from "./action-history.ts";
import { compactConversationWindow } from "./context-builder.ts";
import { getMemoryDb } from "./db.ts";
import { goalManager } from "./goals.ts";
import {
  createSession,
  flushSessionStore,
  getSession,
  updateSession,
  type SessionMode,
  type SessionStatus,
  type TranscriptMessage,
} from "./store.ts";

export type ArtifactActionType = "created" | "modified" | "read" | "deleted";

export interface WorkingArtifact {
  path: string;
  action: ArtifactActionType;
  turnNumber: number;
  summary?: string;
}

export interface SessionWorkingState {
  recentArtifacts: WorkingArtifact[];
  lastUserIntent: string;
  lastAssistantSummary: string;
  activeMode: SessionMode;
  turnCount: number;
}

export interface ConversationTurn {
  turnNumber: number;
  mode: SessionMode;
  userPrompt: string;
  artifactTrace: string;
  assistantResponse: string;
  timestamp: string;
}

export interface ChatTurnMessage {
  role: "user" | "assistant";
  content: string;
}

interface TurnRow {
  turn_number: number;
  mode: string;
  user_prompt: string;
  artifact_trace: string;
  assistant_response: string;
  created_at: string;
}

const MAX_WORKING_ARTIFACTS = 12;
const CHARS_PER_TOKEN = 4;

const ACTION_PRIORITY: Record<ArtifactActionType, number> = {
  created: 4,
  modified: 3,
  deleted: 2,
  read: 1,
};

function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .trim();
}

function summarizeAssistantForWorkingSet(text: string): string {
  const clean = stripThinkBlocks(text).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > 140 ? `${clean.slice(0, 137).trimEnd()}...` : clean;
}

function mapActionLogToArtifactAction(action: ActionLog): ArtifactActionType | null {
  switch (action.type) {
    case "file_create":
      return "created";
    case "file_modify":
      return "modified";
    case "file_delete":
      return "deleted";
    case "code_analysis":
      return "read";
    default:
      return null;
  }
}

export function extractArtifactTrace(
  actions: readonly ActionLog[],
  turnNumber: number,
): { traceText: string; artifacts: WorkingArtifact[] } {
  const ignoredPaths = new Set(["web", "shell", "skills", "plan", "memory", "goals"]);
  const byPath = new Map<string, WorkingArtifact>();

  for (const act of actions) {
    if (act.status === "rejected") continue;
    const mapped = mapActionLogToArtifactAction(act);
    if (!mapped) continue;
    const p = (act.path ?? "").trim();
    if (!p || ignoredPaths.has(p)) continue;

    // For mutations, only record approved actions (or executed binary/tool reads)
    if (
      (mapped === "created" || mapped === "modified" || mapped === "deleted") &&
      act.status !== "approved"
    ) {
      continue;
    }

    const prev = byPath.get(p);
    if (!prev || ACTION_PRIORITY[mapped] >= ACTION_PRIORITY[prev.action]) {
      byPath.set(p, {
        path: p,
        action: mapped,
        turnNumber,
        summary: act.details?.binarySummary,
      });
    }
  }

  const artifacts = [...byPath.values()];
  if (artifacts.length === 0) {
    return { traceText: "", artifacts: [] };
  }

  const parts = artifacts
    .slice(0, 8)
    .map((a) => `${a.action} ${a.path}${a.summary ? ` (${a.summary})` : ""}`);
  if (artifacts.length > 8) {
    parts.push(`+${artifacts.length - 8} more`);
  }
  return {
    traceText: `[Session Actions: ${parts.join("; ")}]`,
    artifacts,
  };
}

function defaultWorkingState(mode: SessionMode): SessionWorkingState {
  return {
    recentArtifacts: [],
    lastUserIntent: "",
    lastAssistantSummary: "",
    activeMode: mode,
    turnCount: 0,
  };
}

export function formatWorkingSetBlock(
  state: Readonly<SessionWorkingState>,
  maxTokens = 150,
): string {
  if (state.recentArtifacts.length === 0 && !state.lastAssistantSummary && !state.lastUserIntent) {
    return "";
  }

  const maxChars = Math.max(180, maxTokens * CHARS_PER_TOKEN);
  const lines: string[] = ["## Active Session Working Set"];

  for (const art of state.recentArtifacts.slice(0, 6)) {
    const line = `- Recently ${art.action}: ${art.path} (turn ${art.turnNumber})`;
    if (lines.join("\n").length + line.length + 120 > maxChars) break;
    lines.push(line);
  }

  if (state.lastAssistantSummary) {
    const line = `- Last completed turn: ${state.lastAssistantSummary}`;
    if (lines.join("\n").length + line.length + 120 <= maxChars) {
      lines.push(line);
    }
  } else if (state.lastUserIntent) {
    const snippet = state.lastUserIntent.replace(/\s+/g, " ").slice(0, 100);
    const line = `- Last request: ${snippet}`;
    if (lines.join("\n").length + line.length + 120 <= maxChars) {
      lines.push(line);
    }
  }

  const guidance =
    'Resolve pronouns and follow-up requests ("it", "that file", "the theme", "make it brighter") against these active artifacts and recent turns first.';
  if (lines.join("\n").length + guidance.length + 2 <= maxChars) {
    lines.push(guidance);
  }

  return lines.length > 1 ? lines.join("\n") : "";
}

/**
 * Loads the persisted WorkingState block from SQLite for a given session ID.
 * Returns "" cleanly if absent or unavailable.
 */
export function loadWorkingSetBlockFromDb(sessionId: string, maxTokens = 150): string {
  try {
    const db = getMemoryDb();
    const row = db
      .query<{ working_state_json: string; mode: string }, [string]>(
        `SELECT working_state_json, mode FROM sessions WHERE id = ?`,
      )
      .get(sessionId);
    if (!row || !row.working_state_json || row.working_state_json === "{}") return "";
    const parsed = JSON.parse(row.working_state_json) as SessionWorkingState;
    return formatWorkingSetBlock(parsed, maxTokens);
  } catch {
    return "";
  }
}

/**
 * Continuous per-interactive-session conversation controller backed by `bun:sqlite` WAL (`memory.db`).
 * Owns one `activeSessionId` across multi-turn prompts, mode shifts, UI switches, and resumes.
 */
export class InteractiveSessionMemory {
  private sessionId: string;
  private readonly workspacePath: string;
  private activeMode: SessionMode;
  private turns: ConversationTurn[] = [];
  private workingState: SessionWorkingState;
  private finishedStatus: SessionStatus = "active";

  private constructor(
    sessionId: string,
    workspacePath: string,
    mode: SessionMode,
    turns: ConversationTurn[],
    workingState: SessionWorkingState,
  ) {
    this.sessionId = sessionId;
    this.workspacePath = path.resolve(workspacePath);
    this.activeMode = mode;
    this.turns = turns;
    this.workingState = workingState;
  }

  static startOrResume(opts: {
    workspacePath: string;
    mode: SessionMode;
    resumeSessionId?: string;
    goal?: string;
  }): InteractiveSessionMemory {
    const resolvedWs = path.resolve(opts.workspacePath);
    if (opts.resumeSessionId) {
      const loaded = InteractiveSessionMemory.loadExisting(opts.resumeSessionId, opts.mode);
      if (loaded) {
        updateSession(loaded.sessionId, { status: "active", mode: opts.mode });
        return loaded;
      }
    }

    const created = createSession({
      workspacePath: resolvedWs,
      mode: opts.mode,
      goal: opts.goal?.trim() || "Interactive session",
    });

    const mem = new InteractiveSessionMemory(
      created.id,
      resolvedWs,
      opts.mode,
      [],
      defaultWorkingState(opts.mode),
    );
    mem.persistWorkingState();
    return mem;
  }

  static loadExisting(
    sessionId: string,
    overrideMode?: SessionMode,
  ): InteractiveSessionMemory | null {
    const existing = getSession(sessionId);
    if (!existing) return null;

    const db = getMemoryDb();
    const mode = overrideMode ?? existing.mode;
    const turnRows = db
      .query<TurnRow, [string]>(
        `SELECT turn_number, mode, user_prompt, artifact_trace, assistant_response, created_at
         FROM session_turns WHERE session_id = ? ORDER BY turn_number ASC, id ASC`,
      )
      .all(sessionId);

    const turns: ConversationTurn[] = [];
    if (turnRows.length > 0) {
      for (const r of turnRows) {
        turns.push({
          turnNumber: r.turn_number,
          mode: (r.mode as SessionMode) || mode,
          userPrompt: r.user_prompt,
          artifactTrace: r.artifact_trace ?? "",
          assistantResponse: r.assistant_response ?? "",
          timestamp: r.created_at,
        });
      }
    } else if (existing.transcript.length > 0) {
      // Backfill paired turns cleanly from legacy transcript_json
      let pendingUser: TranscriptMessage | null = null;
      let idx = 1;
      for (const msg of existing.transcript) {
        if (msg.role === "user") {
          if (pendingUser) {
            turns.push({
              turnNumber: idx++,
              mode,
              userPrompt: pendingUser.content,
              artifactTrace: "",
              assistantResponse: "",
              timestamp: pendingUser.timestamp,
            });
          }
          pendingUser = msg;
        } else if (msg.role === "agent" && pendingUser) {
          turns.push({
            turnNumber: idx++,
            mode,
            userPrompt: pendingUser.content,
            artifactTrace: "",
            assistantResponse: msg.content,
            timestamp: msg.timestamp,
          });
          pendingUser = null;
        }
      }
      if (pendingUser) {
        turns.push({
          turnNumber: idx++,
          mode,
          userPrompt: pendingUser.content,
          artifactTrace: "",
          assistantResponse: existing.lastAgentResponse ?? "",
          timestamp: pendingUser.timestamp,
        });
      }
    }

    let workingState = defaultWorkingState(mode);
    const wsRow = db
      .query<{ working_state_json: string }, [string]>(
        `SELECT working_state_json FROM sessions WHERE id = ?`,
      )
      .get(sessionId);
    if (wsRow?.working_state_json && wsRow.working_state_json !== "{}") {
      try {
        const parsed = JSON.parse(wsRow.working_state_json) as Partial<SessionWorkingState>;
        workingState = {
          recentArtifacts: Array.isArray(parsed.recentArtifacts) ? parsed.recentArtifacts : [],
          lastUserIntent: parsed.lastUserIntent ?? existing.lastGoal ?? "",
          lastAssistantSummary:
            parsed.lastAssistantSummary ??
            summarizeAssistantForWorkingSet(existing.lastAgentResponse ?? ""),
          activeMode: parsed.activeMode ?? mode,
          turnCount: parsed.turnCount ?? turns.length,
        };
      } catch {
        // Keep defaults
      }
    } else if (existing.touchedFiles.length > 0 || turns.length > 0) {
      workingState = {
        recentArtifacts: existing.touchedFiles.slice(0, MAX_WORKING_ARTIFACTS).map((p) => ({
          path: p,
          action: "modified" as const,
          turnNumber: Math.max(1, turns.length),
        })),
        lastUserIntent: existing.lastGoal ?? "",
        lastAssistantSummary: summarizeAssistantForWorkingSet(existing.lastAgentResponse ?? ""),
        activeMode: mode,
        turnCount: turns.length,
      };
    }

    return new InteractiveSessionMemory(sessionId, existing.workspacePath, mode, turns, workingState);
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  getMode(): SessionMode {
    return this.activeMode;
  }

  setMode(mode: SessionMode): void {
    this.activeMode = mode;
    this.workingState.activeMode = mode;
    updateSession(this.sessionId, { mode });
    this.persistWorkingState();
  }

  getTurns(): readonly ConversationTurn[] {
    return this.turns;
  }

  getWorkingState(): Readonly<SessionWorkingState> {
    return this.workingState;
  }

  recordArtifact(filePath: string, action: ArtifactActionType, summary?: string): void {
    const cleanPath = filePath.trim();
    if (!cleanPath) return;
    this.mergeArtifacts([
      {
        path: cleanPath,
        action,
        turnNumber: Math.max(1, this.workingState.turnCount || this.turns.length + 1),
        summary,
      },
    ]);
    this.persistWorkingState();
  }

  async recordTurn(input: {
    userPrompt: string;
    assistantResponse: string;
    mode?: SessionMode;
    actions?: readonly ActionLog[];
    extraArtifacts?: readonly WorkingArtifact[];
  }): Promise<ConversationTurn> {
    const mode = input.mode ?? this.activeMode;
    this.activeMode = mode;
    const nextTurnNumber =
      this.turns.length > 0 ? this.turns[this.turns.length - 1]!.turnNumber + 1 : 1;

    const cleanUser = input.userPrompt.trim();
    const cleanAssistant = stripThinkBlocks(input.assistantResponse) || "(done)";
    const { traceText, artifacts } = extractArtifactTrace(input.actions ?? [], nextTurnNumber);

    const combinedArtifacts = [...artifacts];
    if (input.extraArtifacts) {
      for (const ea of input.extraArtifacts) {
        if (!combinedArtifacts.some((a) => a.path === ea.path)) {
          combinedArtifacts.push({ ...ea, turnNumber: nextTurnNumber });
        }
      }
    }

    const nowIso = new Date().toISOString();
    const turn: ConversationTurn = {
      turnNumber: nextTurnNumber,
      mode,
      userPrompt: cleanUser,
      artifactTrace: traceText,
      assistantResponse: cleanAssistant,
      timestamp: nowIso,
    };
    this.turns.push(turn);

    if (combinedArtifacts.length > 0) {
      this.mergeArtifacts(combinedArtifacts);
    }

    this.workingState.activeMode = mode;
    this.workingState.lastUserIntent = cleanUser;
    this.workingState.lastAssistantSummary = summarizeAssistantForWorkingSet(
      traceText ? `${traceText} ${cleanAssistant}` : cleanAssistant,
    );
    this.workingState.turnCount = nextTurnNumber;

    const db = getMemoryDb();
    const existing = getSession(this.sessionId);
    const allActions = input.actions ?? [];
    const approvedActionsList = allActions.filter((a) => a.status === "approved");
    const rejectedCount = allActions.filter((a) => a.status === "rejected").length;

    const tx = db.transaction(() => {
      db.query(
        `INSERT INTO session_turns (
          session_id, turn_number, mode, user_prompt, artifact_trace, assistant_response, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(this.sessionId, nextTurnNumber, mode, cleanUser, traceText, cleanAssistant, nowIso);
    });
    tx();

    if (approvedActionsList.length > 0) {
      await ActionHistoryManager.recordGlobalActions(
        this.sessionId,
        this.workspacePath,
        approvedActionsList,
      );
    }

    const mergedTouched = [...new Set([
      ...(existing?.touchedFiles ?? []),
      ...combinedArtifacts.map((a) => a.path),
    ])];
    const transcriptAppend: TranscriptMessage[] = [
      { role: "user", content: cleanUser, timestamp: nowIso },
      {
        role: "agent",
        content: traceText ? `${traceText}\n${cleanAssistant}` : cleanAssistant,
        timestamp: nowIso,
      },
    ];
    const allGoals = [...(existing?.allGoals ?? [])].filter((g) => g !== "Interactive session");
    if (cleanUser && !allGoals.includes(cleanUser)) {
      allGoals.push(cleanUser);
    }

    updateSession(
      this.sessionId,
      {
        mode,
        status: "active",
        lastGoal: cleanUser,
        allGoals,
        touchedFiles: mergedTouched,
        appliedActions: (existing?.appliedActions ?? 0) + approvedActionsList.length,
        rejectedActions: (existing?.rejectedActions ?? 0) + rejectedCount,
        summary: this.workingState.lastAssistantSummary || "Interactive session active.",
        lastAgentResponse: cleanAssistant.slice(0, 2000),
        transcript: transcriptAppend,
      },
      allActions.length > 0 ? allActions : undefined,
    );

    this.persistWorkingState();
    flushSessionStore();
    return turn;
  }

  buildWorkingSetBlock(maxTokens = 150): string {
    return formatWorkingSetBlock(this.workingState, maxTokens);
  }

  buildPromptContext(
    currentUserPrompt: string,
    options?: { contextWindow?: number },
  ): { messages: ChatTurnMessage[]; compactedSummary: string | null } {
    const raw: Array<{ role: "user" | "assistant" | "system"; content: string }> = [];

    for (const t of this.turns) {
      if (t.userPrompt) {
        raw.push({ role: "user", content: t.userPrompt });
      }
      const assistantContent = t.artifactTrace
        ? `${t.artifactTrace}\n${t.assistantResponse}`
        : t.assistantResponse;
      if (assistantContent.trim()) {
        raw.push({ role: "assistant", content: assistantContent });
      }
    }

    raw.push({ role: "user", content: currentUserPrompt });

    const ctxWin = options?.contextWindow ?? 32768;
    const keepTurns = ctxWin <= 8192 ? 6 : ctxWin <= 16384 ? 10 : 14;
    const keepLastMessages = keepTurns * 2 + 1;
    const compactThresholdTokens = Math.max(2400, Math.floor(ctxWin * 0.45));

    const compacted = compactConversationWindow(raw, {
      keepLastMessages,
      compactThresholdMessages: keepLastMessages + 2,
      compactThresholdTokens,
    });

    let compactedSummary: string | null = null;
    const messages: ChatTurnMessage[] = [];
    for (const m of compacted) {
      if (m.role === "system") {
        compactedSummary = compactedSummary ? `${compactedSummary}\n${m.content}` : m.content;
      } else {
        messages.push({ role: m.role, content: m.content });
      }
    }

    return { messages, compactedSummary };
  }

  finish(status: "completed" | "interrupted" = "completed"): void {
    this.finishedStatus = status;
    updateSession(this.sessionId, { status });
    this.persistWorkingState();
    flushSessionStore();
  }

  getStatus(): SessionStatus {
    return this.finishedStatus;
  }

  /**
   * Starts a fresh continuous session within the workspace (used by `/session new`),
   * optionally carrying forward open goals if requested.
   */
  static startFreshBranch(
    prev: InteractiveSessionMemory | undefined,
    workspacePath: string,
    mode: SessionMode,
    carryGoals = false,
  ): InteractiveSessionMemory {
    if (prev) {
      prev.finish("completed");
    }
    const next = InteractiveSessionMemory.startOrResume({ workspacePath, mode });
    if (prev && carryGoals) {
      goalManager.carryForwardOpenGoals(prev.getSessionId(), next.getSessionId(), workspacePath);
    }
    return next;
  }

  private mergeArtifacts(incoming: readonly WorkingArtifact[]): void {
    const map = new Map<string, WorkingArtifact>();
    // Incoming items come first so most-recent-first order is updated naturally
    for (const art of incoming) {
      map.set(art.path, art);
    }
    for (const prev of this.workingState.recentArtifacts) {
      if (!map.has(prev.path)) {
        map.set(prev.path, prev);
      }
    }
    this.workingState.recentArtifacts = [...map.values()].slice(0, MAX_WORKING_ARTIFACTS);
  }

  private persistWorkingState(): void {
    try {
      const db = getMemoryDb();
      db.query(`UPDATE sessions SET working_state_json = ? WHERE id = ?`).run(
        JSON.stringify(this.workingState),
        this.sessionId,
      );
    } catch {
      // Non-fatal if DB temporarily unavailable in teardown
    }
  }
}

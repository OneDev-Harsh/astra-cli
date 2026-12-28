import path from "node:path";
import {
  goalManager,
  sanitizeChecklistTitle,
  type ChecklistSyncItem,
  type GoalSnapshot,
  type SessionGoal,
} from "./goals.ts";
import type { SessionMode } from "./store.ts";

export interface ExtractedGoalSeed {
  title: string;
  steps: string[];
}

export interface TurnOutcomeInput {
  ok: boolean;
  aborted?: boolean;
  errorNote?: string;
  hasAssistantOutput?: boolean;
}

export interface GoalCoordinatorOptions {
  /** Hold duration after all items complete before auto-archiving (default 1800ms). */
  settleMs?: number;
  /** Optional provider returning recently touched workspace file paths (most recent first). */
  getRecentFiles?: () => string[];
  /** Called whenever checklist updates (including delayed auto-clear archive). */
  onChange?: (snapshot: GoalSnapshot) => void;
}

const DEFAULT_SETTLE_MS = 1800;
const MAX_SYNTHESIZED_ITEMS = 15;
const sessionSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function disposeAllGoalSettleTimers(): void {
  for (const timer of sessionSettleTimers.values()) {
    clearTimeout(timer);
  }
  sessionSettleTimers.clear();
}

const TRIVIAL_CHATTER_RE =
  /^(?:hi+|hello+|hey+|yo+|sup|hii+|thanks?(?:\s+you)?|ty|thx|ok(?:ay)?|k|cool|nice|great|awesome|sure|yes|no|yep|nope|bye+|good(?:\s+(?:morning|afternoon|evening|night))?|help|ping|test)[.!?,\s]*$/i;

const INSPECTION_TOOL_NAMES = new Set([
  "read_file",
  "read_multiple_files",
  "list_files",
  "search_files",
  "grep",
  "analyze_codebase",
  "search_workspace",
  "recall_memory",
  "inspect_document",
  "read_document",
  "git_status",
  "git_diff",
  "git_log",
  "read_package_json",
  "detect_framework",
]);

const MUTATION_TOOL_NAMES = new Set([
  "create_file",
  "modify_file",
  "replace_in_file",
  "append_to_file",
  "insert_at_line",
  "delete_file",
  "create_folder",
  "write_file",
  "create_word_doc",
  "edit_word_doc",
  "create_excel_workbook",
  "edit_excel_workbook",
  "create_presentation",
  "edit_presentation",
  "create_pdf_doc",
  "edit_pdf_doc",
]);

const VERIFICATION_TOOL_NAMES = new Set([
  "run_tests",
  "run_test_file",
  "lint_project",
  "format_project",
  "run_command",
  "run_background_command",
]);

function shortenLabel(text: string, maxLen: number): string {
  return sanitizeChecklistTitle(text, maxLen);
}

function capitalizeLeadingVerb(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function stripPromptBoilerplate(raw: string): string {
  return raw
    .trim()
    .replace(
      /^(?:please\s+|could\s+you\s+|can\s+you\s+|would\s+you\s+|help\s+me\s+|i\s+want\s+you\s+to\s+|kindly\s+|also\s+|now\s+)/i,
      "",
    )
    .trim();
}

function extractTargetFile(prompt: string, recentFiles?: readonly string[]): string | undefined {
  const fileMatch = /([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})\b/.exec(prompt);
  if (fileMatch?.[1]) {
    return path.posix.basename(fileMatch[1].replace(/\\/g, "/"));
  }
  if (recentFiles && recentFiles.length > 0 && recentFiles[0]) {
    return path.posix.basename(recentFiles[0].replace(/\\/g, "/"));
  }
  return undefined;
}

function extractToolTargetPath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  const candidate = rec["path"] ?? rec["filePath"] ?? rec["filename"] ?? rec["target"];
  if (typeof candidate === "string" && candidate.trim()) {
    return path.posix.basename(candidate.trim().replace(/\\/g, "/"));
  }
  return undefined;
}

function splitCompoundClauses(singleLine: string): string[] {
  return singleLine
    .split(
      /\s*(?:;\s*|\band\s+then\s+|\bthen\s+|,\s*(?:then\s+)?|\band\s+(?=(?:add|also|write|update|verify|run|fix|create|test|refactor|deploy|check|style|build|remove|implement|inspect|sync|document|clean)\b))\s*/i,
    )
    .map((p) =>
      p
        .trim()
        .replace(/^(?:also\s+|then\s+|now\s+)/i, "")
        .trim(),
    )
    .filter((p) => p.length >= 4);
}

/**
 * Legacy-compatible deterministic single-task parser retained for existing callers.
 */
export function extractGoalSeed(rawPrompt: string): ExtractedGoalSeed | null {
  const trimmed = rawPrompt.trim();
  if (!trimmed || trimmed.startsWith("/")) return null;
  if (TRIVIAL_CHATTER_RE.test(trimmed)) return null;

  const cleaned = stripPromptBoilerplate(trimmed);
  if (!cleaned || TRIVIAL_CHATTER_RE.test(cleaned)) return null;

  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const listItems: string[] = [];
  for (const line of lines) {
    const m = /^(?:\d+[.)]\s*|[-*•]\s+)(.+)$/.exec(line);
    if (m?.[1]) {
      listItems.push(shortenLabel(capitalizeLeadingVerb(m[1]), 48));
    }
  }
  if (listItems.length >= 2) {
    const firstNonList = lines.find((l) => !/^(?:\d+[.)]\s*|[-*•]\s+)/.test(l));
    const title = shortenLabel(capitalizeLeadingVerb(firstNonList ?? listItems[0]!), 52);
    return { title, steps: listItems.slice(0, MAX_SYNTHESIZED_ITEMS) };
  }

  const singleLine = lines.join(" ");
  const compoundParts = splitCompoundClauses(singleLine);
  if (compoundParts.length >= 2) {
    const steps = compoundParts
      .slice(0, MAX_SYNTHESIZED_ITEMS)
      .map((p) => shortenLabel(capitalizeLeadingVerb(p), 48));
    const title = shortenLabel(capitalizeLeadingVerb(singleLine), 52);
    return { title, steps };
  }

  const title = shortenLabel(capitalizeLeadingVerb(singleLine), 52);
  return title ? { title, steps: [] } : null;
}

function summarizeCreationTarget(cleanedPrompt: string, explicitFile?: string): string {
  if (explicitFile) return explicitFile;
  if (/\bhtml\b/i.test(cleanedPrompt)) return "index.html";
  if (/\bcss\b/i.test(cleanedPrompt)) return "styles.css";
  const withoutVerb = cleanedPrompt
    .replace(/^(?:make|create|build|generate|write|draft|scaffold)\s+(?:a|an|the|new)?\s*/i, "")
    .trim();
  return withoutVerb || "target output";
}

function synthesizeFreshSteps(
  rawPrompt: string,
  recentFiles?: readonly string[],
): ChecklistSyncItem[] {
  const cleaned = stripPromptBoilerplate(rawPrompt);
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // 1. Explicit numbered/bulleted lists -> extract every distinct step cleanly
  const listItems: string[] = [];
  for (const line of lines) {
    const m = /^(?:\d+[.)]\s*|[-*•]\s+)(.+)$/.exec(line);
    if (m?.[1]) {
      const label = shortenLabel(capitalizeLeadingVerb(m[1]), 58);
      if (label) listItems.push(label);
    }
  }
  if (listItems.length >= 2) {
    return listItems.slice(0, MAX_SYNTHESIZED_ITEMS).map((title, idx) => ({
      title,
      status: idx === 0 ? "active" : "pending",
    }));
  }

  // 2. Multi-clause compound prompt -> extract each distinct clause (up to 15)
  const singleLine = lines.join(" ");
  const compound = splitCompoundClauses(singleLine);
  if (compound.length >= 2) {
    return compound.slice(0, MAX_SYNTHESIZED_ITEMS).map((part, idx) => ({
      title: shortenLabel(capitalizeLeadingVerb(part), 58),
      status: idx === 0 ? "active" : "pending",
    }));
  }

  const targetFile = extractTargetFile(singleLine, recentFiles);

  // 3. Quick single-step tweak -> concise 2-step checklist (no filler bloat)
  if (/^(?:fix\s+(?:a\s+|the\s+)?typo|rename\b|update\s+comment|adjust\s+comment)/i.test(singleLine)) {
    const editLabel = targetFile
      ? shortenLabel(`Update ${targetFile}`, 58)
      : shortenLabel(capitalizeLeadingVerb(singleLine), 58);
    return [
      { title: editLabel, status: "active" },
      { title: "Verify change", status: "pending" },
    ];
  }

  // 4. Creation task ("make an html file", "create report.docx", ...)
  if (/^(?:make|create|build|generate|write|draft|scaffold)\b/i.test(singleLine)) {
    const explicitFileMatch = /([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,8})\b/.exec(singleLine)?.[1];
    const target = summarizeCreationTarget(
      singleLine,
      explicitFileMatch ? path.posix.basename(explicitFileMatch.replace(/\\/g, "/")) : undefined,
    );
    const hasStructWord = /\b(?:file|page|layout|structure|script|component|doc|report|sheet|deck)\b/i.test(
      singleLine,
    );
    const createTitle = shortenLabel(
      hasStructWord && /\.(?:html|css|ts|js|json|md|docx|xlsx|pptx|pdf)$/i.test(target)
        ? `Create ${target} structure`
        : `Create ${target}`,
      58,
    );
    return [
      { title: createTitle, status: "active" },
      { title: "Verify output and summarize", status: "pending" },
    ];
  }

  // 5. Bugfix / debug / test / audit tasks
  if (/^(?:fix|debug|resolve|repair|patch|audit|review|check|test)\b/i.test(singleLine)) {
    const inspectTarget = targetFile ? `Inspect ${targetFile}` : "Inspect relevant code";
    const actionLabel = /^(?:audit|review)\b/i.test(singleLine)
      ? "Review and address findings"
      : "Apply fix";
    return [
      { title: shortenLabel(inspectTarget, 58), status: "active" },
      { title: actionLabel, status: "pending" },
      { title: "Run tests and verify", status: "pending" },
    ];
  }

  // 6. Modification / theme / refactor tasks ("change the theme to bright colors", etc.)
  if (/^(?:change|update|modify|refactor|convert|improve|style|restyle|add)\b/i.test(singleLine)) {
    const inspectLabel = targetFile ? `Inspect ${targetFile}` : "Inspect relevant files";
    const applyPhrase = singleLine
      .replace(/^(?:change|update|modify)\s+(?:the\s+)?/i, "Apply ")
      .replace(/\s+to\s+/i, " ");
    const applyLabel = shortenLabel(capitalizeLeadingVerb(applyPhrase), 58);
    const verifyLabel = /\b(?:theme|color|css|style|ui|layout)\b/i.test(singleLine)
      ? "Verify updated styles"
      : "Verify changes";
    return [
      { title: shortenLabel(inspectLabel, 58), status: "active" },
      { title: applyLabel, status: "pending" },
      { title: verifyLabel, status: "pending" },
    ];
  }

  // 7. Generic substantive fallback (never copy-pastes gigantic prompt verbatim)
  const subject = shortenLabel(capitalizeLeadingVerb(singleLine), 42);
  return [
    { title: shortenLabel(`Analyze ${subject}`, 58), status: "active" },
    { title: "Implement and verify changes", status: "pending" },
  ];
}

/**
 * Scope-aware initial checklist synthesizer supporting both fresh task breakdown
 * and live adaptation of existing unfinished checklists when follow-up requirements arrive.
 */
export function synthesizeInitialChecklist(
  rawPrompt: string,
  existingActiveGoals: readonly SessionGoal[] = [],
  recentFiles: readonly string[] = [],
): ChecklistSyncItem[] {
  const trimmed = rawPrompt.trim();
  if (!trimmed || trimmed.startsWith("/")) return [];
  if (TRIVIAL_CHATTER_RE.test(trimmed)) return [];

  const cleaned = stripPromptBoilerplate(trimmed);
  if (!cleaned || TRIVIAL_CHATTER_RE.test(cleaned)) return [];

  const openExisting = existingActiveGoals.filter(
    (g) => g.status !== "completed" && g.status !== "cancelled",
  );

  if (openExisting.length === 0) {
    return synthesizeFreshSteps(trimmed, recentFiles);
  }

  // Dynamic follow-up adaptation against unfinished checklist items
  let adapted: ChecklistSyncItem[] = existingActiveGoals
    .filter((g) => g.status !== "cancelled")
    .map((g) => ({
      title: g.title,
      status: g.status as ChecklistSyncItem["status"],
    }));

  // Handle explicit cancellation/skipping of obsolete pending steps
  const skipTestRe = /\b(?:skip|drop|remove|ignore|forget|without)\s+(?:running\s+)?(?:the\s+)?(tests?|docs?|documentation|lint)/i;
  const skipMatch = skipTestRe.exec(cleaned);
  if (skipMatch?.[1]) {
    const keyword = skipMatch[1].toLowerCase().replace(/s$/, "");
    adapted = adapted.filter(
      (item) =>
        item.status === "completed" ||
        !item.title.toLowerCase().includes(keyword),
    );
  }

  // Remove the skipped phrase before extracting added requirement clauses
  const cleanedWithoutSkip = cleaned
    .replace(skipTestRe, "")
    .replace(/^\s*(?:and|then|instead)\s+/i, "")
    .trim();

  if (cleanedWithoutSkip.length >= 4) {
    const clauses = splitCompoundClauses(cleanedWithoutSkip);
    const additions = (clauses.length > 0 ? clauses : [cleanedWithoutSkip])
      .map((c) => shortenLabel(capitalizeLeadingVerb(c), 58))
      .filter(Boolean);

    const existingKeys = new Set(adapted.map((a) => a.title.toLowerCase()));
    for (const addTitle of additions) {
      if (adapted.length >= MAX_SYNTHESIZED_ITEMS) break;
      if (!existingKeys.has(addTitle.toLowerCase())) {
        existingKeys.add(addTitle.toLowerCase());
        adapted.push({ title: addTitle, status: "pending" });
      }
    }
  }

  // Ensure strictly one active item if any non-completed items remain
  const hasRunning = adapted.some((a) => a.status === "active" || a.status === "paused");
  if (!hasRunning) {
    const firstOpen = adapted.find((a) => a.status === "pending" || a.status === "blocked");
    if (firstOpen) firstOpen.status = "active";
  }

  return adapted;
}

/**
 * Antigravity-style autonomous checklist coordinator bound to `activeSessionId`.
 * Drives immediate scope-aware seeding, tool-execution advancement, LLM declarative takeover,
 * modal approval pause awareness (`[||]`), and settle-delayed auto-clear archiving in SQLite.
 */
export class GoalLifecycleCoordinator {
  private readonly sessionId: string;
  private readonly workspaceRoot: string;
  private readonly settleMs: number;
  private readonly getRecentFiles?: () => string[];
  private readonly onChange?: (snapshot: GoalSnapshot) => void;

  private turnOwnership: "none" | "auto" | "agent" = "none";
  private inTurn = false;
  private isPaused = false;
  private userRejectedChanges = false;
  private unresolvedToolFailure = false;
  private verifiedSuccessTools = 0;
  private autoClearTimer: ReturnType<typeof setTimeout> | null = null;
  private recentTouchPaths: string[] = [];

  constructor(sessionId: string, workspaceRoot: string, options?: GoalCoordinatorOptions) {
    this.sessionId = sessionId;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.settleMs = options?.settleMs ?? DEFAULT_SETTLE_MS;
    this.getRecentFiles = options?.getRecentFiles;
    this.onChange = options?.onChange;
  }

  hasPendingAutoGoal(): boolean {
    return this.turnOwnership === "auto";
  }

  markLlmTouched(): void {
    this.turnOwnership = "agent";
  }

  cancelAutoClearTimer(): void {
    if (this.autoClearTimer) {
      clearTimeout(this.autoClearTimer);
      this.autoClearTimer = null;
    }
    const existing = sessionSettleTimers.get(this.sessionId);
    if (existing) {
      clearTimeout(existing);
      sessionSettleTimers.delete(this.sessionId);
    }
  }

  dispose(): void {
    this.cancelAutoClearTimer();
  }

  private emitAndReturn(snap: GoalSnapshot): GoalSnapshot {
    this.onChange?.(snap);
    return snap;
  }

  onTurnStart(prompt: string, mode: SessionMode): GoalSnapshot {
    this.cancelAutoClearTimer();

    // Synchronously flush any settled all-completed batch before starting the next request
    if (goalManager.areAllActiveGoalsCompleted(this.sessionId)) {
      goalManager.archiveActiveGoals(this.sessionId);
    }

    this.turnOwnership = "none";
    this.inTurn = true;
    this.isPaused = false;
    this.userRejectedChanges = false;
    this.unresolvedToolFailure = false;
    this.verifiedSuccessTools = 0;
    this.recentTouchPaths = [...(this.getRecentFiles?.() ?? [])];

    if (mode === "ask") {
      this.inTurn = false;
      return goalManager.listActiveGoals(this.sessionId);
    }

    const current = goalManager.listActiveGoals(this.sessionId);
    const synthesized = synthesizeInitialChecklist(
      prompt,
      current.goals,
      this.recentTouchPaths,
    );

    if (synthesized.length === 0) {
      return current;
    }

    this.turnOwnership = "auto";
    const snap = goalManager.syncChecklist(this.sessionId, this.workspaceRoot, synthesized, {
      source: "auto",
    });
    return this.emitAndReturn(snap);
  }

  syncFromAgent(items: readonly ChecklistSyncItem[]): GoalSnapshot {
    this.cancelAutoClearTimer();
    this.turnOwnership = "agent";
    const snap = goalManager.syncChecklist(this.sessionId, this.workspaceRoot, items, {
      source: "agent",
    });
    return this.emitAndReturn(snap);
  }

  upgradeAutoGoalToLlmPlan(items: string[]): GoalSnapshot {
    this.cancelAutoClearTimer();
    this.turnOwnership = "agent";
    const syncItems: ChecklistSyncItem[] = items
      .map((t) => t.trim())
      .filter(Boolean)
      .map((title, idx) => ({
        title,
        status: idx === 0 ? "active" : "pending",
      }));
    if (syncItems.length === 0) {
      return goalManager.listActiveGoals(this.sessionId);
    }
    const snap = goalManager.syncChecklist(this.sessionId, this.workspaceRoot, syncItems, {
      source: "agent",
    });
    return this.emitAndReturn(snap);
  }

  onToolStart(toolName: string, args?: unknown): GoalSnapshot | null {
    const fileTarget = extractToolTargetPath(args);
    if (fileTarget) {
      this.recentTouchPaths = [
        fileTarget,
        ...this.recentTouchPaths.filter((p) => p !== fileTarget),
      ].slice(0, 6);
    }

    if (toolName === "manage_goals") {
      return null;
    }
    if (this.turnOwnership !== "auto") {
      return null;
    }

    const current = goalManager.listActiveGoals(this.sessionId).goals;
    if (current.length === 0) return null;

    const items: ChecklistSyncItem[] = current
      .filter((g) => g.status !== "cancelled")
      .map((g) => ({
        title: g.title,
        status: (g.status === "paused" ? "active" : g.status) as ChecklistSyncItem["status"],
      }));

    if (INSPECTION_TOOL_NAMES.has(toolName)) {
      let inspectIdx = items.findIndex((i) =>
        /^(?:inspect|analyze|read|review|audit)\b/i.test(i.title),
      );
      if (inspectIdx === -1) {
        inspectIdx = items.findIndex((i) => i.status === "active" || i.status === "pending");
      }
      if (inspectIdx !== -1) {
        const cur = items[inspectIdx]!;
        if (fileTarget && /\b(?:relevant\s+code|relevant\s+files)\b/i.test(cur.title)) {
          cur.title = shortenLabel(`Inspect ${fileTarget}`, 58);
        }
        if (cur.status === "pending") {
          for (const item of items) {
            if (item.status === "active") item.status = "pending";
          }
          cur.status = "active";
        }
      }
    } else if (MUTATION_TOOL_NAMES.has(toolName)) {
      const verifyRe = /\b(?:test|tests|verify|check|lint|summarize)\b/i;
      const inspectRe = /^(?:inspect|analyze|read|review|audit)\b/i;

      for (const it of items) {
        if (inspectRe.test(it.title) && it.status !== "completed" && it.status !== "blocked") {
          it.status = "completed";
        }
      }

      let implIdx = items.findIndex(
        (it) =>
          (it.status === "active" || it.status === "pending") &&
          !inspectRe.test(it.title) &&
          !verifyRe.test(it.title),
      );
      if (implIdx === -1) {
        implIdx = items.findIndex(
          (it) =>
            !inspectRe.test(it.title) &&
            !verifyRe.test(it.title) &&
            it.status !== "blocked",
        );
      }
      if (implIdx === -1) {
        const verifyIdx = items.findIndex((it) => verifyRe.test(it.title));
        const newItem: ChecklistSyncItem = {
          title: fileTarget ? shortenLabel(`Update ${fileTarget}`, 58) : "Apply code changes",
          status: "active",
        };
        if (verifyIdx !== -1) {
          items.splice(verifyIdx, 0, newItem);
          implIdx = verifyIdx;
        } else {
          items.push(newItem);
          implIdx = items.length - 1;
        }
      }

      for (let i = 0; i < items.length; i++) {
        if (i === implIdx) {
          const targetItem = items[i]!;
          if (
            fileTarget &&
            /^(?:apply\s+(?:fix|code\s+changes|changes)|implement\b)/i.test(targetItem.title) &&
            !targetItem.title.toLowerCase().includes(fileTarget.toLowerCase())
          ) {
            targetItem.title = shortenLabel(`Update ${fileTarget}`, 58);
          }
          targetItem.status = "active";
        } else if (items[i]!.status === "active") {
          items[i]!.status = i < implIdx ? "completed" : "pending";
        }
      }
    } else if (VERIFICATION_TOOL_NAMES.has(toolName)) {
      const verifyIdx = items.findIndex((it) =>
        /\b(?:test|tests|verify|check|lint|summarize)\b/i.test(it.title),
      );
      for (let i = 0; i < items.length; i++) {
        if (i !== verifyIdx && items[i]!.status !== "completed" && items[i]!.status !== "blocked") {
          items[i]!.status = "completed";
        }
      }
      if (verifyIdx !== -1) {
        items[verifyIdx]!.status = "active";
      } else {
        items.push({ title: "Run tests and verify", status: "active" });
      }
    } else {
      return null;
    }

    const snap = goalManager.syncChecklist(this.sessionId, this.workspaceRoot, items, {
      source: "auto",
    });
    return this.emitAndReturn(snap);
  }

  onToolEnd(toolName: string, ok: boolean): void {
    this.onToolResult(toolName, ok);
  }

  onToolResult(_toolName: string, ok: boolean): void {
    if (ok) {
      this.verifiedSuccessTools++;
      this.unresolvedToolFailure = false;
    } else {
      this.unresolvedToolFailure = true;
    }
  }

  onApprovalPaused(paused: boolean, rejectedAll = false): GoalSnapshot {
    this.isPaused = paused;
    if (paused) {
      this.cancelAutoClearTimer();
    }
    const snap = goalManager.listActiveGoals(this.sessionId);
    const target = snap.goals.find((g) => g.status === "active" || g.status === "paused");
    if (!target) {
      return snap;
    }

    if (paused) {
      const updated = goalManager.setGoalStatus(target.id, this.sessionId, "paused");
      return this.emitAndReturn(updated);
    }

    if (rejectedAll) {
      this.userRejectedChanges = true;
      const updated = goalManager.setGoalStatus(
        target.id,
        this.sessionId,
        "blocked",
        "Staged changes rejected by user",
      );
      return this.emitAndReturn(updated);
    }

    const updated = goalManager.setGoalStatus(target.id, this.sessionId, "active");
    return this.emitAndReturn(updated);
  }

  onTurnError(errorNote?: string): GoalSnapshot {
    this.inTurn = false;
    this.isPaused = false;
    this.cancelAutoClearTimer();

    const currentSnap = goalManager.listActiveGoals(this.sessionId);
    const target = currentSnap.goals.find((g) => g.status === "active" || g.status === "paused");
    if (target) {
      const updated = goalManager.setGoalStatus(
        target.id,
        this.sessionId,
        "blocked",
        errorNote?.slice(0, 160),
      );
      return this.emitAndReturn(updated);
    }
    return this.emitAndReturn(currentSnap);
  }

  onTurnAbort(): GoalSnapshot {
    this.inTurn = false;
    this.isPaused = false;
    this.cancelAutoClearTimer();

    const currentSnap = goalManager.listActiveGoals(this.sessionId);
    const paused = currentSnap.goals.filter((g) => g.status === "paused");
    for (const g of paused) {
      goalManager.setGoalStatus(g.id, this.sessionId, "active");
    }
    return this.emitAndReturn(goalManager.listActiveGoals(this.sessionId));
  }

  onTurnComplete(outcome: TurnOutcomeInput): GoalSnapshot {
    this.inTurn = false;

    if (outcome.aborted) {
      return this.onTurnAbort();
    }

    if (!outcome.ok || this.userRejectedChanges) {
      return this.onTurnError(
        outcome.errorNote ?? (this.userRejectedChanges ? "Staged changes rejected" : undefined),
      );
    }

    if (this.unresolvedToolFailure) {
      return this.onTurnError(outcome.errorNote ?? "Tool execution failed");
    }

    const snap = goalManager.listActiveGoals(this.sessionId);

    // Complete any parent goal whose nested legacy steps are all completed
    for (const g of snap.goals) {
      if (
        (g.status === "active" || g.status === "paused" || g.status === "pending") &&
        g.steps.length > 0 &&
        g.steps.every((s) => s.status === "completed")
      ) {
        goalManager.setGoalStatus(g.id, this.sessionId, "completed");
      }
    }

    if (this.turnOwnership === "auto") {
      if (outcome.hasAssistantOutput || this.verifiedSuccessTools > 0) {
        const items: ChecklistSyncItem[] = goalManager
          .listActiveGoals(this.sessionId)
          .goals.filter((g) => g.status !== "cancelled")
          .map((g) => ({
            title: g.title,
            status: g.status === "blocked" ? "blocked" : "completed",
          }));
        if (items.length > 0) {
          goalManager.syncChecklist(this.sessionId, this.workspaceRoot, items, {
            source: "auto",
          });
        }
      }
    } else if (this.turnOwnership === "agent") {
      const current = goalManager.listActiveGoals(this.sessionId).goals;
      const pendingCount = current.filter((g) => g.status === "pending").length;
      const blockedCount = current.filter((g) => g.status === "blocked").length;
      const running = current.filter((g) => g.status === "active" || g.status === "paused");

      if (
        pendingCount === 0 &&
        blockedCount === 0 &&
        running.length === 1 &&
        (outcome.hasAssistantOutput || this.verifiedSuccessTools > 0)
      ) {
        goalManager.setGoalStatus(running[0]!.id, this.sessionId, "completed");
      }
    }

    const finalSnap = this.emitAndReturn(goalManager.listActiveGoals(this.sessionId));

    if (!this.isPaused && goalManager.areAllActiveGoalsCompleted(this.sessionId)) {
      this.scheduleAutoClear();
    }

    return finalSnap;
  }

  private scheduleAutoClear(): void {
    this.cancelAutoClearTimer();
    const delayMs = Math.max(0, this.settleMs);
    const timer = setTimeout(() => {
      if (this.autoClearTimer === timer) {
        this.autoClearTimer = null;
      }
      if (sessionSettleTimers.get(this.sessionId) === timer) {
        sessionSettleTimers.delete(this.sessionId);
      }
      if (this.inTurn || this.isPaused) return;
      if (!goalManager.areAllActiveGoalsCompleted(this.sessionId)) return;
      const changes = goalManager.archiveActiveGoals(this.sessionId);
      if (changes > 0) {
        this.onChange?.(goalManager.listActiveGoals(this.sessionId));
      }
    }, delayMs);
    timer.unref?.();
    this.autoClearTimer = timer;
    sessionSettleTimers.set(this.sessionId, timer);
  }
}

import path from "node:path";
import { getMemoryDb } from "./db.ts";

export type GoalStatus =
  | "pending"
  | "active"
  | "paused"
  | "completed"
  | "blocked"
  | "cancelled";
export type ChecklistSyncStatus = "pending" | "active" | "paused" | "completed" | "blocked";
export type GoalSource = "user" | "auto" | "agent";

export const VALID_GOAL_STATUSES: readonly GoalStatus[] = [
  "pending",
  "active",
  "paused",
  "completed",
  "blocked",
  "cancelled",
];

export interface SessionGoalStep {
  id: string;
  goalId: string;
  title: string;
  status: GoalStatus;
  source?: GoalSource;
  orderIndex: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface SessionGoal {
  id: string;
  sessionId: string;
  workspaceRoot: string;
  title: string;
  details?: string;
  status: GoalStatus;
  source?: GoalSource;
  batchId?: string;
  archivedAt?: string;
  orderIndex: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  steps: SessionGoalStep[];
}

export interface ChecklistSyncItem {
  title: string;
  status: ChecklistSyncStatus;
}

export interface ArchivedGoalBatch {
  batchId: string;
  archivedAt: string;
  completedAt?: string;
  goals: SessionGoal[];
}

export interface GoalSnapshot {
  sessionId: string;
  goals: SessionGoal[];
  completed: number;
  total: number;
  percent: number;
}

export type GoalsChangedListener = (snapshot: GoalSnapshot) => void;

type DbGoalStatus = Exclude<GoalStatus, "paused">;

interface GoalRow {
  id: string;
  session_id: string;
  workspace_root: string;
  title: string;
  details: string | null;
  status: DbGoalStatus;
  source?: GoalSource | null;
  batch_id?: string | null;
  archived_at?: string | null;
  is_paused?: number | null;
  order_index: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface StepRow {
  id: string;
  goal_id: string;
  title: string;
  status: DbGoalStatus;
  source?: GoalSource | null;
  order_index: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function generateId(prefix: "goal" | "step" | "batch"): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${ts}_${rand}`;
}

function stripEmojisLocal(raw: string): string {
  return raw.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "");
}

export function sanitizeChecklistTitle(raw: string, maxLen = 64): string {
  const stripped = stripEmojisLocal(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  if (stripped.length <= maxLen) return stripped;
  const slice = stripped.slice(0, Math.max(4, maxLen - 3));
  const lastSpace = slice.lastIndexOf(" ");
  return `${(lastSpace > maxLen * 0.5 ? slice.slice(0, lastSpace) : slice).trimEnd()}...`;
}

function mapStatusToDb(status: GoalStatus): { dbStatus: DbGoalStatus; isPaused: number } {
  if (status === "paused") {
    return { dbStatus: "active", isPaused: 1 };
  }
  return { dbStatus: status, isPaused: 0 };
}

function mapDbRowToStatus(rowStatus: DbGoalStatus, isPaused?: number | null): GoalStatus {
  if (rowStatus === "active" && isPaused === 1) {
    return "paused";
  }
  return rowStatus;
}

export function formatGoalStatusIcon(status: GoalStatus): string {
  switch (status) {
    case "completed":
      return "[x]";
    case "active":
      return "[>]";
    case "paused":
      return "[||]";
    case "blocked":
      return "[!]";
    case "cancelled":
      return "[-]";
    case "pending":
    default:
      return "[ ]";
  }
}

function computeProgress(goals: readonly SessionGoal[]): {
  completed: number;
  total: number;
  percent: number;
} {
  const activeSet = goals.filter((g) => g.status !== "cancelled");
  const total = activeSet.length;
  const completed = activeSet.filter((g) => g.status === "completed").length;
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
  return { completed, total, percent };
}

function rowsToSessionGoals(goalRows: GoalRow[], stepRows: StepRow[]): SessionGoal[] {
  const stepsByGoal = new Map<string, SessionGoalStep[]>();
  for (const sr of stepRows) {
    const list = stepsByGoal.get(sr.goal_id) ?? [];
    list.push({
      id: sr.id,
      goalId: sr.goal_id,
      title: sr.title,
      status: sr.status,
      orderIndex: sr.order_index,
      createdAt: sr.created_at,
      updatedAt: sr.updated_at,
      completedAt: sr.completed_at ?? undefined,
    });
    stepsByGoal.set(sr.goal_id, list);
  }

  return goalRows.map((gr) => ({
    id: gr.id,
    sessionId: gr.session_id,
    workspaceRoot: gr.workspace_root,
    title: gr.title,
    details: gr.details ?? undefined,
    status: mapDbRowToStatus(gr.status, gr.is_paused),
    source: (gr.source as GoalSource | null) ?? "user",
    batchId: gr.batch_id ?? undefined,
    archivedAt: gr.archived_at ?? undefined,
    orderIndex: gr.order_index,
    createdAt: gr.created_at,
    updatedAt: gr.updated_at,
    completedAt: gr.completed_at ?? undefined,
    steps: stepsByGoal.get(gr.id) ?? [],
  }));
}

function loadGoalSnapshotInternal(
  sessionId: string,
  opts?: { includeArchived?: boolean },
): GoalSnapshot {
  const db = getMemoryDb();
  const archiveFilter = opts?.includeArchived ? "" : "AND archived_at IS NULL";
  const goalRows = db
    .query<GoalRow, [string]>(
      `SELECT * FROM session_goals
       WHERE session_id = ? ${archiveFilter}
       ORDER BY order_index ASC, created_at ASC`,
    )
    .all(sessionId);

  let stepRows: StepRow[] = [];
  if (goalRows.length > 0) {
    const stepArchiveFilter = opts?.includeArchived ? "" : "AND g.archived_at IS NULL";
    stepRows = db
      .query<StepRow, [string]>(
        `SELECT s.*
         FROM session_goal_steps s
         JOIN session_goals g ON g.id = s.goal_id
         WHERE g.session_id = ? ${stepArchiveFilter}
         ORDER BY s.order_index ASC, s.created_at ASC`,
      )
      .all(sessionId);
  }

  const goals = rowsToSessionGoals(goalRows, stepRows);
  return {
    sessionId,
    goals,
    ...computeProgress(goals),
  };
}

export class GoalManager {
  private readonly listeners = new Set<GoalsChangedListener>();

  onGoalsChanged(listener: GoalsChangedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(sessionId: string): GoalSnapshot {
    const snapshot = loadGoalSnapshotInternal(sessionId);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures
      }
    }
    return snapshot;
  }

  listSessionGoals(sessionId: string): GoalSnapshot {
    return loadGoalSnapshotInternal(sessionId);
  }

  listActiveGoals(sessionId: string): GoalSnapshot {
    return loadGoalSnapshotInternal(sessionId);
  }

  listArchivedBatches(sessionId: string, limit = 10): ArchivedGoalBatch[] {
    const db = getMemoryDb();
    const goalRows = db
      .query<GoalRow, [string]>(
        `SELECT * FROM session_goals
         WHERE session_id = ? AND archived_at IS NOT NULL
         ORDER BY archived_at DESC, order_index ASC, created_at ASC`,
      )
      .all(sessionId);

    if (goalRows.length === 0) return [];

    const stepRows = db
      .query<StepRow, [string]>(
        `SELECT s.*
         FROM session_goal_steps s
         JOIN session_goals g ON g.id = s.goal_id
         WHERE g.session_id = ? AND g.archived_at IS NOT NULL
         ORDER BY s.order_index ASC, s.created_at ASC`,
      )
      .all(sessionId);

    const goals = rowsToSessionGoals(goalRows, stepRows);
    const byBatch = new Map<string, ArchivedGoalBatch>();

    for (const g of goals) {
      const archivedAt = g.archivedAt ?? g.updatedAt;
      const key = g.batchId ?? archivedAt;
      const existing = byBatch.get(key);
      if (existing) {
        existing.goals.push(g);
        if (g.completedAt && (!existing.completedAt || g.completedAt > existing.completedAt)) {
          existing.completedAt = g.completedAt;
        }
      } else {
        byBatch.set(key, {
          batchId: key,
          archivedAt,
          completedAt: g.completedAt,
          goals: [g],
        });
      }
    }

    const batches = [...byBatch.values()];
    batches.sort((a, b) => (b.archivedAt > a.archivedAt ? 1 : b.archivedAt < a.archivedAt ? -1 : 0));
    for (const batch of batches) {
      batch.goals.sort((a, b) => a.orderIndex - b.orderIndex);
    }
    return batches.slice(0, Math.max(1, limit));
  }

  createGoal(
    sessionId: string,
    workspaceRoot: string,
    title: string,
    opts?: {
      details?: string;
      steps?: string[];
      status?: GoalStatus;
      source?: GoalSource;
      batchId?: string;
    },
  ): SessionGoal {
    const cleanTitle = stripEmojisLocal(title).replace(/[\r\n\t]+/g, " ").trim();
    if (!cleanTitle) {
      throw new Error("Goal title cannot be empty.");
    }
    const status: GoalStatus = opts?.status ?? "pending";
    if (!VALID_GOAL_STATUSES.includes(status)) {
      throw new Error(`Invalid goal status "${String(status)}".`);
    }

    const db = getMemoryDb();
    const nowIso = new Date().toISOString();
    const goalId = generateId("goal");
    const resolvedWs = path.resolve(workspaceRoot);
    const { dbStatus, isPaused } = mapStatusToDb(status);

    const tx = db.transaction(() => {
      const orderRow = db
        .query<{ next_idx: number }, [string]>(
          `SELECT COALESCE(MAX(order_index), -1) + 1 AS next_idx
           FROM session_goals WHERE session_id = ? AND archived_at IS NULL`,
        )
        .get(sessionId);
      const orderIndex = orderRow?.next_idx ?? 0;
      const completedAt = status === "completed" ? nowIso : null;
      const source: GoalSource = opts?.source ?? "user";

      db.query(
        `INSERT INTO session_goals (
          id, session_id, workspace_root, title, details, status, source,
          batch_id, archived_at, is_paused, order_index, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      ).run(
        goalId,
        sessionId,
        resolvedWs,
        cleanTitle,
        opts?.details?.trim() || null,
        dbStatus,
        source,
        opts?.batchId ?? null,
        isPaused,
        orderIndex,
        nowIso,
        nowIso,
        completedAt,
      );

      if (opts?.steps && opts.steps.length > 0) {
        const stmt = db.query(
          `INSERT INTO session_goal_steps (
            id, goal_id, title, status, order_index, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, 'pending', ?, ?, ?, NULL)`,
        );
        let stepIdx = 0;
        for (const rawStep of opts.steps) {
          const st = rawStep.trim();
          if (!st) continue;
          stmt.run(generateId("step"), goalId, st, stepIdx++, nowIso, nowIso);
        }
      }
    });

    tx();
    const snapshot = this.emit(sessionId);
    return snapshot.goals.find((g) => g.id === goalId)!;
  }

  /**
   * Transactionally synchronizes the session's active unarchived checklist with
   * a declarative ordered list of items. Preserves `source = 'user'` goals by
   * default (unless `includeUserGoals: true` or matched by title) and enforces
   * strictly at most one `'active'`/`'paused'` item at a time.
   */
  syncChecklist(
    sessionId: string,
    workspaceRoot: string,
    items: readonly ChecklistSyncItem[],
    opts?: {
      source?: GoalSource;
      batchId?: string;
      includeUserGoals?: boolean;
    },
  ): GoalSnapshot {
    const normalized: ChecklistSyncItem[] = [];
    const seenTitles = new Set<string>();
    let hasRunning = false;

    for (const raw of items) {
      const title = sanitizeChecklistTitle(raw.title, 64);
      if (!title) continue;
      const key = title.toLowerCase();
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);

      let nextStatus: ChecklistSyncStatus = raw.status;
      if (
        nextStatus !== "pending" &&
        nextStatus !== "active" &&
        nextStatus !== "paused" &&
        nextStatus !== "completed" &&
        nextStatus !== "blocked"
      ) {
        nextStatus = "pending";
      }

      if (nextStatus === "active" || nextStatus === "paused") {
        if (hasRunning) {
          nextStatus = "pending";
        } else {
          hasRunning = true;
        }
      }

      normalized.push({ title, status: nextStatus });
    }

    if (normalized.length === 0) {
      return this.listActiveGoals(sessionId);
    }

    const db = getMemoryDb();
    const resolvedWs = path.resolve(workspaceRoot);
    const nowIso = new Date().toISOString();
    const incomingSource: GoalSource = opts?.source ?? "auto";

    const tx = db.transaction(() => {
      const existingRows = db
        .query<GoalRow, [string]>(
          `SELECT * FROM session_goals
           WHERE session_id = ? AND archived_at IS NULL
           ORDER BY order_index ASC, created_at ASC`,
        )
        .all(sessionId);

      const existingBatchId = existingRows.find((r) => Boolean(r.batch_id))?.batch_id ?? undefined;
      const batchId = opts?.batchId ?? existingBatchId ?? generateId("batch");

      const matchedExistingByTitle = new Map<string, GoalRow>();
      for (const row of existingRows) {
        const key = sanitizeChecklistTitle(row.title, 64).toLowerCase();
        if (!matchedExistingByTitle.has(key)) {
          matchedExistingByTitle.set(key, row);
        }
      }

      const incomingTitleKeys = new Set(normalized.map((i) => i.title.toLowerCase()));
      const preservedUserRows = opts?.includeUserGoals
        ? []
        : existingRows.filter(
            (r) =>
              (r.source ?? "user") === "user" &&
              !incomingTitleKeys.has(sanitizeChecklistTitle(r.title, 64).toLowerCase()),
          );

      // Keep single-active invariant globally across preserved user goals + incoming items
      const incomingHasRunning = normalized.some(
        (i) => i.status === "active" || i.status === "paused",
      );

      const retainedIds = new Set<string>();
      let orderIdx = 0;

      // 1. Place preserved user goals cleanly first with updated order index
      for (const uRow of preservedUserRows) {
        retainedIds.add(uRow.id);
        let uStatus = uRow.status;
        let uPaused = uRow.is_paused ?? 0;
        if (incomingHasRunning && uStatus === "active") {
          uStatus = "pending";
          uPaused = 0;
        }
        db.query(
          `UPDATE session_goals
           SET order_index = ?, status = ?, is_paused = ?, batch_id = COALESCE(batch_id, ?)
           WHERE id = ?`,
        ).run(orderIdx++, uStatus, uPaused, batchId, uRow.id);
      }

      // 2. Upsert incoming declarative checklist rows, preserving IDs on title matches
      for (const item of normalized) {
        const key = item.title.toLowerCase();
        const prior = matchedExistingByTitle.get(key);
        const { dbStatus, isPaused } = mapStatusToDb(item.status);
        const completedAt =
          item.status === "completed" ? prior?.completed_at ?? nowIso : null;

        if (prior && !retainedIds.has(prior.id)) {
          retainedIds.add(prior.id);
          const nextSource: GoalSource =
            prior.source === "user" && !opts?.includeUserGoals ? "user" : incomingSource;
          db.query(
            `UPDATE session_goals
             SET workspace_root = ?, title = ?, status = ?, is_paused = ?,
                 source = ?, batch_id = ?, order_index = ?, updated_at = ?, completed_at = ?
             WHERE id = ?`,
          ).run(
            resolvedWs,
            item.title,
            dbStatus,
            isPaused,
            nextSource,
            batchId,
            orderIdx++,
            nowIso,
            completedAt,
            prior.id,
          );
        } else {
          const newId = generateId("goal");
          retainedIds.add(newId);
          db.query(
            `INSERT INTO session_goals (
              id, session_id, workspace_root, title, details, status, source,
              batch_id, archived_at, is_paused, order_index, created_at, updated_at, completed_at
            ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
          ).run(
            newId,
            sessionId,
            resolvedWs,
            item.title,
            dbStatus,
            incomingSource,
            batchId,
            isPaused,
            orderIdx++,
            nowIso,
            nowIso,
            completedAt,
          );
        }
      }

      // 3. Remove obsolete unpreserved active rows
      for (const oldRow of existingRows) {
        if (!retainedIds.has(oldRow.id)) {
          db.query(`DELETE FROM session_goals WHERE id = ?`).run(oldRow.id);
        }
      }
    });

    tx();
    return this.emit(sessionId);
  }

  areAllActiveGoalsCompleted(sessionId: string): boolean {
    const snap = loadGoalSnapshotInternal(sessionId);
    const activeSet = snap.goals.filter((g) => g.status !== "cancelled");
    return activeSet.length > 0 && activeSet.every((g) => g.status === "completed");
  }

  archiveActiveGoals(sessionId: string): number {
    const db = getMemoryDb();
    const nowIso = new Date().toISOString();
    const fallbackBatch = generateId("batch");
    let changes = 0;

    const tx = db.transaction(() => {
      const res = db
        .query(
          `UPDATE session_goals
           SET archived_at = ?,
               batch_id = COALESCE(batch_id, ?),
               is_paused = 0,
               updated_at = ?
           WHERE session_id = ? AND archived_at IS NULL`,
        )
        .run(nowIso, fallbackBatch, nowIso, sessionId);
      changes = res.changes;
    });

    tx();
    if (changes > 0) {
      this.emit(sessionId);
    }
    return changes;
  }

  addStep(goalIdOrIndex: string | number, title: string, sessionId?: string): SessionGoalStep {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new Error("Step title cannot be empty.");
    }

    const db = getMemoryDb();
    const targetGoal = this.resolveGoal(goalIdOrIndex, sessionId);
    if (!targetGoal) {
      throw new Error(`Goal "${String(goalIdOrIndex)}" not found.`);
    }

    const nowIso = new Date().toISOString();
    const stepId = generateId("step");
    let orderIndex = 0;

    const tx = db.transaction(() => {
      const orderRow = db
        .query<{ next_idx: number }, [string]>(
          `SELECT COALESCE(MAX(order_index), -1) + 1 AS next_idx
           FROM session_goal_steps WHERE goal_id = ?`,
        )
        .get(targetGoal.id);
      orderIndex = orderRow?.next_idx ?? 0;

      db.query(
        `INSERT INTO session_goal_steps (
          id, goal_id, title, status, order_index, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, ?, NULL)`,
      ).run(stepId, targetGoal.id, cleanTitle, orderIndex, nowIso, nowIso);

      db.query(`UPDATE session_goals SET updated_at = ? WHERE id = ?`).run(nowIso, targetGoal.id);
    });

    tx();
    const snapshot = this.emit(targetGoal.sessionId);
    const updatedGoal = snapshot.goals.find((g) => g.id === targetGoal.id)!;
    return updatedGoal.steps.find((s) => s.id === stepId)!;
  }

  private resolveGoal(idOrIndex: string | number, sessionId?: string): SessionGoal | undefined {
    const db = getMemoryDb();
    if (typeof idOrIndex === "string") {
      const trimmed = idOrIndex.trim();
      const row = sessionId
        ? db
            .query<GoalRow, [string, string]>(
              `SELECT * FROM session_goals
               WHERE id = ? AND session_id = ? AND archived_at IS NULL`,
            )
            .get(trimmed, sessionId)
        : db.query<GoalRow, [string]>(`SELECT * FROM session_goals WHERE id = ?`).get(trimmed);
      if (row) {
        const snap = loadGoalSnapshotInternal(row.session_id, {
          includeArchived: Boolean(row.archived_at),
        });
        return snap.goals.find((g) => g.id === row.id);
      }
    }

    if (!sessionId) return undefined;
    const rawNum = typeof idOrIndex === "number" ? idOrIndex : Number(String(idOrIndex).trim());
    if (Number.isInteger(rawNum) && rawNum >= 1) {
      const snap = loadGoalSnapshotInternal(sessionId);
      return snap.goals[rawNum - 1];
    }

    return undefined;
  }

  setGoalStatus(
    idOrIndex: string | number,
    sessionId: string,
    status: GoalStatus,
    note?: string,
  ): GoalSnapshot {
    if (!VALID_GOAL_STATUSES.includes(status)) {
      throw new Error(`Invalid goal status "${String(status)}".`);
    }

    const rawStr = String(idOrIndex).trim();
    if (/^\d+\.\d+$/.test(rawStr) || rawStr.startsWith("step_")) {
      return this.setStepStatus(rawStr, sessionId, status);
    }

    const targetGoal = this.resolveGoal(idOrIndex, sessionId);
    if (!targetGoal) {
      throw new Error(`Goal "${rawStr}" not found in active session.`);
    }

    const db = getMemoryDb();
    const nowIso = new Date().toISOString();
    const { dbStatus, isPaused } = mapStatusToDb(status);
    const completedAt = status === "completed" ? nowIso : null;
    const nextDetails =
      note && note.trim()
        ? targetGoal.details
          ? `${targetGoal.details}\n${note.trim()}`
          : note.trim()
        : targetGoal.details ?? null;

    const tx = db.transaction(() => {
      db.query(
        `UPDATE session_goals
         SET status = ?, is_paused = ?, details = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      ).run(dbStatus, isPaused, nextDetails, nowIso, completedAt, targetGoal.id);
    });
    tx();

    return this.emit(sessionId);
  }

  setStepStatus(stepIdOrPath: string, sessionId: string, status: GoalStatus): GoalSnapshot {
    if (!VALID_GOAL_STATUSES.includes(status)) {
      throw new Error(`Invalid step status "${String(status)}".`);
    }

    const target = stepIdOrPath.trim();
    const snap = loadGoalSnapshotInternal(sessionId);
    let stepId: string | undefined;

    const pathMatch = /^(\d+)\.(\d+)$/.exec(target);
    if (pathMatch?.[1] && pathMatch[2]) {
      const gIdx = Number(pathMatch[1]) - 1;
      const sIdx = Number(pathMatch[2]) - 1;
      stepId = snap.goals[gIdx]?.steps[sIdx]?.id;
    } else {
      for (const g of snap.goals) {
        const hit = g.steps.find((s) => s.id === target);
        if (hit) {
          stepId = hit.id;
          break;
        }
      }
    }

    if (!stepId) {
      throw new Error(`Goal step "${stepIdOrPath}" not found in active session.`);
    }

    const db = getMemoryDb();
    const nowIso = new Date().toISOString();
    const { dbStatus } = mapStatusToDb(status);
    const completedAt = status === "completed" ? nowIso : null;

    const tx = db.transaction(() => {
      db.query(
        `UPDATE session_goal_steps
         SET status = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      ).run(dbStatus, nowIso, completedAt, stepId);

      db.query(
        `UPDATE session_goals
         SET updated_at = ?
         WHERE id = (SELECT goal_id FROM session_goal_steps WHERE id = ?)`,
      ).run(nowIso, stepId);
    });
    tx();

    return this.emit(sessionId);
  }

  setPlanGoals(
    sessionId: string,
    workspaceRoot: string,
    items: string[],
    source: GoalSource = "agent",
  ): GoalSnapshot {
    const cleanItems = items.map((i) => i.trim()).filter(Boolean);
    if (cleanItems.length === 0) {
      throw new Error("Plan requires at least one non-empty goal item.");
    }

    const db = getMemoryDb();
    const resolvedWs = path.resolve(workspaceRoot);
    const nowIso = new Date().toISOString();

    const tx = db.transaction(() => {
      const existing = loadGoalSnapshotInternal(sessionId).goals;
      const existingTitles = new Map(existing.map((g) => [g.title.toLowerCase(), g]));
      let nextOrder = existing.length > 0 ? Math.max(...existing.map((g) => g.orderIndex)) + 1 : 0;
      let hasActive = existing.some((g) => g.status === "active" || g.status === "paused");

      const insertStmt = db.query(
        `INSERT INTO session_goals (
          id, session_id, workspace_root, title, details, status, source,
          batch_id, archived_at, is_paused, order_index, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, NULL, 0, ?, ?, ?, NULL)`,
      );

      for (const title of cleanItems) {
        if (existingTitles.has(title.toLowerCase())) continue;
        const status: DbGoalStatus = !hasActive ? "active" : "pending";
        hasActive = true;
        insertStmt.run(
          generateId("goal"),
          sessionId,
          resolvedWs,
          title,
          status,
          source,
          nextOrder++,
          nowIso,
          nowIso,
        );
      }
    });

    tx();
    return this.emit(sessionId);
  }

  /**
   * Atomically replaces an auto-seeded placeholder checklist/goal with structured LLM goals
   * while preserving user-created and previously completed goals.
   */
  replaceAutoGoalWithPlan(
    sessionId: string,
    workspaceRoot: string,
    autoGoalId: string,
    items: string[],
    source: GoalSource = "agent",
  ): GoalSnapshot {
    const cleanItems = items.map((i) => i.trim()).filter(Boolean);
    if (cleanItems.length === 0) {
      throw new Error("Plan requires at least one non-empty goal item.");
    }

    const db = getMemoryDb();
    const resolvedWs = path.resolve(workspaceRoot);
    const nowIso = new Date().toISOString();

    const tx = db.transaction(() => {
      db.query(
        `DELETE FROM session_goals
         WHERE id = ? AND session_id = ? AND source = 'auto' AND archived_at IS NULL`,
      ).run(autoGoalId, sessionId);

      const existing = loadGoalSnapshotInternal(sessionId).goals;
      const existingTitles = new Map(existing.map((g) => [g.title.toLowerCase(), g]));
      let nextOrder = existing.length > 0 ? Math.max(...existing.map((g) => g.orderIndex)) + 1 : 0;
      let hasActive = existing.some((g) => g.status === "active" || g.status === "paused");

      const insertStmt = db.query(
        `INSERT INTO session_goals (
          id, session_id, workspace_root, title, details, status, source,
          batch_id, archived_at, is_paused, order_index, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, NULL, 0, ?, ?, ?, NULL)`,
      );

      for (const title of cleanItems) {
        if (existingTitles.has(title.toLowerCase())) continue;
        const status: DbGoalStatus = !hasActive ? "active" : "pending";
        hasActive = true;
        insertStmt.run(
          generateId("goal"),
          sessionId,
          resolvedWs,
          title,
          status,
          source,
          nextOrder++,
          nowIso,
          nowIso,
        );
      }
    });

    tx();
    return this.emit(sessionId);
  }

  removeGoal(idOrIndex: string | number, sessionId: string): boolean {
    const targetGoal = this.resolveGoal(idOrIndex, sessionId);
    if (!targetGoal) return false;

    const db = getMemoryDb();
    const tx = db.transaction(() => {
      db.query(`DELETE FROM session_goals WHERE id = ?`).run(targetGoal.id);
    });
    tx();
    this.emit(sessionId);
    return true;
  }

  clearCompletedGoals(sessionId: string): number {
    const db = getMemoryDb();
    let changes = 0;
    const tx = db.transaction(() => {
      const res = db
        .query(
          `DELETE FROM session_goals
           WHERE session_id = ? AND archived_at IS NULL AND status IN ('completed', 'cancelled')`,
        )
        .run(sessionId);
      changes = res.changes;
    });
    tx();
    if (changes > 0) this.emit(sessionId);
    return changes;
  }

  carryForwardOpenGoals(
    fromSessionId: string,
    toSessionId: string,
    workspaceRoot: string,
  ): number {
    if (fromSessionId === toSessionId) return 0;

    const source = loadGoalSnapshotInternal(fromSessionId);
    const openGoals = source.goals.filter(
      (g) =>
        g.status === "pending" ||
        g.status === "active" ||
        g.status === "paused" ||
        g.status === "blocked",
    );
    if (openGoals.length === 0) return 0;

    const db = getMemoryDb();
    const resolvedWs = path.resolve(workspaceRoot);
    const nowIso = new Date().toISOString();
    let copied = 0;

    const tx = db.transaction(() => {
      const destExisting = loadGoalSnapshotInternal(toSessionId).goals;
      const destTitleKeys = new Set(destExisting.map((g) => g.title.toLowerCase()));
      let nextOrder =
        destExisting.length > 0 ? Math.max(...destExisting.map((g) => g.orderIndex)) + 1 : 0;

      const insertGoal = db.query(
        `INSERT INTO session_goals (
          id, session_id, workspace_root, title, details, status, source,
          batch_id, archived_at, is_paused, order_index, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      );
      const insertStep = db.query(
        `INSERT INTO session_goal_steps (
          id, goal_id, title, status, order_index, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const g of openGoals) {
        if (destTitleKeys.has(g.title.toLowerCase())) continue;
        const newGoalId = generateId("goal");
        const { dbStatus, isPaused } = mapStatusToDb(g.status);
        insertGoal.run(
          newGoalId,
          toSessionId,
          resolvedWs,
          g.title,
          g.details ?? null,
          dbStatus,
          g.source ?? "user",
          g.batchId ?? null,
          isPaused,
          nextOrder++,
          nowIso,
          nowIso,
          g.completedAt ?? null,
        );

        for (let i = 0; i < g.steps.length; i++) {
          const st = g.steps[i]!;
          const stMapped = mapStatusToDb(st.status);
          insertStep.run(
            generateId("step"),
            newGoalId,
            st.title,
            stMapped.dbStatus,
            i,
            nowIso,
            nowIso,
            st.completedAt ?? null,
          );
        }
        copied++;
      }
    });

    tx();
    if (copied > 0) this.emit(toSessionId);
    return copied;
  }
}

export const goalManager = new GoalManager();

export function formatGoalsContextBlock(snapshot: GoalSnapshot, maxTokens = 250): string {
  const activeGoals = snapshot.goals.filter((g) => !g.archivedAt && g.status !== "cancelled");
  if (activeGoals.length === 0 || maxTokens < 30) return "";
  const maxChars = maxTokens * 4;

  const header = "## Active Goals (Durable State - Survives Compaction)";
  const completedRows = activeGoals.filter((g) => g.status === "completed");
  const openRows = activeGoals.filter((g) => g.status !== "completed");

  // Keep all open items plus recent completed items when list grows large or nears char budget
  const RECENT_COMPLETED_KEEP = 3;
  let visibleGoals = activeGoals.map((g, idx) => ({ goal: g, num: idx + 1 }));
  let hiddenCompleted = 0;

  if (completedRows.length > RECENT_COMPLETED_KEEP && openRows.length > 0) {
    const keepCompletedIds = new Set(completedRows.slice(-RECENT_COMPLETED_KEEP).map((g) => g.id));
    hiddenCompleted = completedRows.length - keepCompletedIds.size;
    visibleGoals = visibleGoals.filter(
      ({ goal }) => goal.status !== "completed" || keepCompletedIds.has(goal.id),
    );
  }

  const buildLines = (
    items: typeof visibleGoals,
    omittedCompleted: number,
  ): { lines: string[]; overflowed: boolean } => {
    const out: string[] = [header];
    let usedChars = header.length + 1;
    let overflowed = false;

    if (omittedCompleted > 0) {
      const summaryLine = `... (${omittedCompleted} earlier steps completed)`;
      out.push(summaryLine);
      usedChars += summaryLine.length + 1;
    }

    for (const { goal: g, num } of items) {
      const gLine = `${formatGoalStatusIcon(g.status)} ${num}. ${g.title}`;
      if (usedChars + gLine.length + 1 > maxChars) {
        overflowed = true;
        break;
      }
      out.push(gLine);
      usedChars += gLine.length + 1;

      for (let si = 0; si < g.steps.length; si++) {
        const st = g.steps[si]!;
        const sLine = `    ${formatGoalStatusIcon(st.status)} ${num}.${si + 1} ${st.title}`;
        if (usedChars + sLine.length + 1 > maxChars) {
          overflowed = true;
          break;
        }
        out.push(sLine);
        usedChars += sLine.length + 1;
      }
      if (overflowed) break;
    }
    return { lines: out, overflowed };
  };

  let attempt = buildLines(visibleGoals, hiddenCompleted);
  while (attempt.overflowed && visibleGoals.some((e) => e.goal.status === "completed")) {
    const firstCompletedIdx = visibleGoals.findIndex((e) => e.goal.status === "completed");
    if (firstCompletedIdx === -1) break;
    visibleGoals.splice(firstCompletedIdx, 1);
    hiddenCompleted++;
    attempt = buildLines(visibleGoals, hiddenCompleted);
  }

  if (attempt.overflowed) {
    const moreLine = "... (additional goals persisted in SQLite)";
    if (attempt.lines.join("\n").length + moreLine.length + 1 <= maxChars) {
      attempt.lines.push(moreLine);
    }
  }

  return attempt.lines.join("\n");
}

import chalk from "chalk";
import type { GoalSnapshot, GoalStatus } from "../../session/goals.ts";
import {
  makeAsciiBox,
  stripEmojis,
  truncateToWidth,
  wrapPlainLines,
} from "./text-utils.ts";

const ASCII_SPINNER = ["|", "/", "-", "\\"];

const GW = {
  border: chalk.hex("#4b5563"),
  dim: chalk.hex("#6b7280"),
  subtle: chalk.hex("#d1d5db"),
  bright: chalk.bold.hex("#f3f4f6"),
  cyan: chalk.hex("#38bdf8"),
  amber: chalk.hex("#fbbf24"),
  red: chalk.hex("#f87171"),
};

export interface GoalsWidgetOptions {
  goals: GoalSnapshot;
  width: number;
  maxBodyLines: number;
  spinnerFrameIndex: number;
  approvalPaused?: boolean;
}

interface RenderedChecklistRow {
  status: GoalStatus;
  lines: string[];
}

function formatRowLines(
  rawTitle: string,
  status: GoalStatus,
  indentLevel: 0 | 1,
  innerWidth: number,
  spinChar: string,
  approvalPaused: boolean,
): RenderedChecklistRow {
  const effectiveStatus: GoalStatus =
    status === "active" && approvalPaused ? "paused" : status;
  const cleanTitle = stripEmojis(rawTitle).replace(/\s+/g, " ").trim() || "(untitled)";

  const outerPad = indentLevel === 1 ? "   " : " ";
  const iconColWidth = 5; // "[x]  ", "[/]  ", "[||] ", "[ ]  ", "[!]  "
  const prefixWidth = outerPad.length + iconColWidth;
  const textWidth = Math.max(8, innerWidth - prefixWidth - 1);
  const hangingIndent = " ".repeat(prefixWidth);

  const wrapped = wrapPlainLines(cleanTitle, textWidth);
  let line1 = wrapped[0] ?? cleanTitle;
  let line2 = wrapped.length > 1 ? wrapped.slice(1).join(" ") : undefined;
  if (line2 && line2.length > textWidth) {
    line2 = truncateToWidth(line2, textWidth, "...");
  } else if (wrapped.length === 1 && line1.length > textWidth) {
    line1 = truncateToWidth(line1, textWidth, "...");
  }

  let styledIcon: string;
  let styleText: (s: string) => string;

  switch (effectiveStatus) {
    case "completed":
      styledIcon = GW.dim("[x]  ");
      styleText = GW.dim;
      break;
    case "paused":
      styledIcon = GW.amber("[||] ");
      styleText = GW.bright;
      break;
    case "active":
      styledIcon = `${GW.cyan(`[${spinChar}]`)}  `;
      styleText = GW.bright;
      break;
    case "blocked":
      styledIcon = GW.red("[!]  ");
      styleText = GW.amber;
      break;
    case "cancelled":
      styledIcon = GW.dim("[-]  ");
      styleText = GW.dim;
      break;
    case "pending":
    default:
      styledIcon = GW.dim("[ ]  ");
      styleText = GW.subtle;
      break;
  }

  const outLines: string[] = [`${outerPad}${styledIcon}${styleText(line1)}`];
  if (line2) {
    outLines.push(`${hangingIndent}${styleText(line2)}`);
  }

  return { status: effectiveStatus, lines: outLines };
}

function findAnchorIndex(items: readonly RenderedChecklistRow[]): number {
  const runningIdx = items.findIndex((i) => i.status === "active" || i.status === "paused");
  if (runningIdx !== -1) return runningIdx;
  const blockedIdx = items.findIndex((i) => i.status === "blocked");
  if (blockedIdx !== -1) return blockedIdx;
  const pendingIdx = items.findIndex((i) => i.status === "pending");
  if (pendingIdx !== -1) return pendingIdx;
  return Math.max(0, items.length - 1);
}

/**
 * Render the body rows of the `GOALS` panel in strict Antigravity-style ASCII hierarchy:
 * - Zero progress bars (`[####....]`), zero percentages (`%`), zero `X/Y` fractions
 * - Calm 1-line `No active goals` when empty/auto-cleared
 * - Dynamic active-centered windowing when long checklists exceed `maxBodyLines`
 */
export function renderGoalsBodyLines(options: {
  goals: GoalSnapshot;
  innerWidth: number;
  maxBodyLines: number;
  spinnerFrameIndex: number;
  approvalPaused?: boolean;
}): string[] {
  const { goals, innerWidth, maxBodyLines, spinnerFrameIndex, approvalPaused = false } = options;
  const spinChar = ASCII_SPINNER[spinnerFrameIndex % ASCII_SPINNER.length] ?? "|";

  const activeItems = goals.goals.filter((g) => !g.archivedAt && g.status !== "cancelled");
  if (activeItems.length === 0) {
    return [truncateToWidth(GW.dim(" No active goals"), innerWidth)];
  }

  const rows: RenderedChecklistRow[] = [];
  for (const g of activeItems) {
    rows.push(formatRowLines(g.title, g.status, 0, innerWidth, spinChar, approvalPaused));
    for (const st of g.steps) {
      if (st.status === "cancelled") continue;
      rows.push(formatRowLines(st.title, st.status, 1, innerWidth, spinChar, approvalPaused));
    }
  }

  const budget = Math.max(2, maxBodyLines);
  const totalLines = rows.reduce((sum, r) => sum + r.lines.length, 0);
  if (totalLines <= budget) {
    return rows.flatMap((r) => r.lines);
  }

  // Active-centered windowing when list exceeds sidebar height budget
  const anchorIdx = findAnchorIndex(rows);
  let start = anchorIdx;
  let end = anchorIdx + 1;
  let bodyLineSum = rows[anchorIdx]!.lines.length;

  const fitsWindow = (s: number, e: number, sum: number): boolean => {
    const topHint = s > 0 ? 1 : 0;
    const botHint = e < rows.length ? 1 : 0;
    return sum + topHint + botHint <= budget;
  };

  // Reserve space cleanly if initial anchor + both hints exceed minimal 2-row budget
  const aboveTarget = budget <= 5 ? 1 : budget <= 8 ? 2 : 3;

  // 1. Seed context rows immediately above anchor
  let aboveAdded = 0;
  while (start > 0 && aboveAdded < aboveTarget) {
    const cand = rows[start - 1]!;
    const nextStart = start - 1;
    const nextSum = bodyLineSum + cand.lines.length;
    if (!fitsWindow(nextStart, end, nextSum)) break;
    start = nextStart;
    bodyLineSum = nextSum;
    aboveAdded++;
  }

  // 2. Expand downward below anchor cleanly
  while (end < rows.length) {
    const cand = rows[end]!;
    const nextEnd = end + 1;
    const nextSum = bodyLineSum + cand.lines.length;
    if (!fitsWindow(start, nextEnd, nextSum)) break;
    end = nextEnd;
    bodyLineSum = nextSum;
  }

  // 3. Use any remaining budget to pull in additional context above anchor
  while (start > 0) {
    const cand = rows[start - 1]!;
    const nextStart = start - 1;
    const nextSum = bodyLineSum + cand.lines.length;
    if (!fitsWindow(nextStart, end, nextSum)) break;
    start = nextStart;
    bodyLineSum = nextSum;
  }

  const out: string[] = [];
  if (start > 0) {
    const hiddenAbove = rows.slice(0, start);
    const allCompletedAbove = hiddenAbove.every((r) => r.status === "completed");
    const topText = allCompletedAbove ? `     ^ ${start} completed` : `     ^ ${start} above`;
    out.push(truncateToWidth(GW.dim(topText), innerWidth, "..."));
  }

  for (let i = start; i < end; i++) {
    out.push(...rows[i]!.lines);
  }

  if (end < rows.length) {
    const remaining = rows.length - end;
    out.push(truncateToWidth(GW.dim(`     v ${remaining} more`), innerWidth, "..."));
  }

  return out.slice(0, budget);
}

/**
 * Build the bordered ASCII `GOALS` sidebar card (zero progress bars, zero percentages).
 */
export function renderGoalsCard(options: GoalsWidgetOptions): string[] {
  const innerWidth = Math.max(10, options.width - 2);
  const body = renderGoalsBodyLines({
    goals: options.goals,
    innerWidth,
    maxBodyLines: options.maxBodyLines,
    spinnerFrameIndex: options.spinnerFrameIndex,
    approvalPaused: options.approvalPaused,
  });

  return makeAsciiBox("GOALS", body, options.width, {
    borderFn: GW.border,
  });
}

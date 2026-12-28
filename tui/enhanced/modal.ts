import chalk from "chalk";
import type { ActionTracker } from "../../modes/agent/action-tracker.ts";
import { groupPending, type ReviewGroup } from "../../modes/agent/approval.ts";
import type { ShellApprovalDecision, ShellApprovalRequest } from "../../modes/agent/types.ts";
import { padToWidth, truncateToWidth, visibleWidth, wrapPlainLines } from "./text-utils.ts";

export interface ShellModalState {
  kind: "shell";
  req: ShellApprovalRequest;
  selectedIndex: number; // 0 = allow_once, 1 = allow_session, 2 = deny
  resolve: (decision: ShellApprovalDecision) => void;
}

export interface DiffModalItem {
  group: ReviewGroup;
  approved: boolean;
}

export interface DiffModalState {
  kind: "diff";
  title: string;
  tracker: ActionTracker;
  items: DiffModalItem[];
  selectedIndex: number;
  diffScrollOffset: number;
  resolve: (approvedAny: boolean) => void;
}

export type ActiveModalState = ShellModalState | DiffModalState;

const C = {
  border: chalk.hex("#6b7280"),
  warn: chalk.bold.hex("#fbbf24"),
  title: chalk.bold.hex("#a78bfa"),
  text: chalk.hex("#f3f4f6"),
  dim: chalk.hex("#9ca3af"),
  ok: chalk.bold.hex("#34d399"),
  bad: chalk.bold.hex("#f87171"),
  diffAdd: chalk.hex("#34d399"),
  diffDel: chalk.hex("#f87171"),
  diffHdr: chalk.hex("#38bdf8"),
};

export function createDiffModalState(
  tracker: ActionTracker,
  resolve: (approvedAny: boolean) => void,
  options?: { paths?: string[]; title?: string },
): DiffModalState | null {
  const pathSet = options?.paths ? new Set(options.paths) : null;
  const pending = pathSet
    ? tracker.getPendingMutations().filter((a) => pathSet.has(a.path))
    : tracker.getPendingMutations();

  if (pending.length === 0) return null;

  const groups = groupPending(pending);
  return {
    kind: "diff",
    title: options?.title ?? `STAGED CHANGES (${groups.length})`,
    tracker,
    items: groups.map((group) => ({ group, approved: true })),
    selectedIndex: 0,
    diffScrollOffset: 0,
    resolve,
  };
}

export function applyDiffModalDecisions(modal: DiffModalState): boolean {
  let anyApproved = false;
  for (const item of modal.items) {
    const status = item.approved ? "approved" : "rejected";
    if (item.approved) anyApproved = true;
    for (const id of item.group.actionIds) {
      modal.tracker.updateStatus(id, status, item.approved);
    }
  }
  return anyApproved;
}

export function rejectAllDiffModal(modal: DiffModalState): void {
  for (const item of modal.items) {
    for (const id of item.group.actionIds) {
      modal.tracker.updateStatus(id, "rejected", false);
    }
  }
}

export function renderModalLines(modal: ActiveModalState, maxWidth: number, maxHeight: number): string[] {
  const width = Math.max(44, Math.min(maxWidth - 4, modal.kind === "diff" ? 96 : 78));
  const innerWidth = width - 2;
  const body: string[] = [];

  if (modal.kind === "shell") {
    const kindLabel = modal.req.isBackground ? "BACKGROUND SHELL COMMAND" : "SHELL COMMAND APPROVAL";
    body.push(` ${C.warn(kindLabel)}`);
    body.push("");
    for (const line of wrapPlainLines(`Command: ${modal.req.command}`, innerWidth - 2)) {
      body.push(` ${C.text(line)}`);
    }
    for (const line of wrapPlainLines(`CWD: ${modal.req.cwd}`, innerWidth - 2)) {
      body.push(` ${C.dim(line)}`);
    }
    for (const line of wrapPlainLines(`Reason: ${modal.req.reason}`, innerWidth - 2)) {
      body.push(` ${C.dim(line)}`);
    }
    body.push("");

    const choices = [
      "Allow once",
      "Allow exact command for this session",
      "Deny (keep running)",
    ];
    choices.forEach((label, idx) => {
      const sel = modal.selectedIndex === idx;
      const icon = sel ? C.title("[>]") : C.dim("[ ]");
      body.push(` ${icon} ${sel ? C.text(label) : C.dim(label)}`);
    });
    body.push("");
    body.push(` ${C.dim("[Up/Down] select  [Enter] confirm  [Esc] deny")}`);
  } else {
    body.push(` ${C.title(modal.title)}`);
    body.push(` ${C.dim("[Up/Down] item  [Space] toggle  [a] toggle all  [PgUp/PgDn] scroll  [Enter] apply  [Esc] cancel")}`);
    body.push(C.border("─".repeat(innerWidth)));

    const maxItemRows = Math.min(modal.items.length, Math.max(3, Math.floor(maxHeight * 0.28)));
    for (let i = 0; i < maxItemRows; i++) {
      const item = modal.items[i]!;
      const cursor = i === modal.selectedIndex ? C.title(">") : " ";
      const box = item.approved ? C.ok("[X]") : C.bad("[ ]");
      const label = truncateToWidth(item.group.label, innerWidth - 8, "...");
      body.push(` ${cursor} ${box} ${i === modal.selectedIndex ? C.text(label) : C.dim(label)}`);
    }
    if (modal.items.length > maxItemRows) {
      body.push(` ${C.dim(`... (${modal.items.length - maxItemRows} more staged items)`)}`);
    }

    body.push(C.border("─".repeat(innerWidth)));
    const activeItem = modal.items[modal.selectedIndex];
    const patchText = activeItem?.group.patch ?? "(no preview available)";
    const wrappedPatch: string[] = [];
    for (const rawLine of patchText.split(/\r?\n/)) {
      for (const wl of wrapPlainLines(rawLine, innerWidth - 2)) {
        if (wl.startsWith("+") && !wl.startsWith("+++")) wrappedPatch.push(C.diffAdd(wl));
        else if (wl.startsWith("-") && !wl.startsWith("---")) wrappedPatch.push(C.diffDel(wl));
        else if (wl.startsWith("@@")) wrappedPatch.push(C.diffHdr(wl));
        else wrappedPatch.push(C.text(wl));
      }
    }

    const previewHeight = Math.max(4, maxHeight - body.length - 5);
    const maxScroll = Math.max(0, wrappedPatch.length - previewHeight);
    modal.diffScrollOffset = Math.max(0, Math.min(modal.diffScrollOffset, maxScroll));
    const slice = wrappedPatch.slice(modal.diffScrollOffset, modal.diffScrollOffset + previewHeight);
    for (const pLine of slice) {
      body.push(` ${pLine}`);
    }
  }

  const out: string[] = [];
  out.push(`${C.border("┌")}${C.border("─".repeat(innerWidth))}${C.border("┐")}`);
  for (const line of body) {
    out.push(`${C.border("│")}${padToWidth(line, innerWidth)}${C.border("│")}`);
  }
  out.push(`${C.border("└")}${C.border("─".repeat(innerWidth))}${C.border("┘")}`);
  return out;
}

export function compositeModalOverFrame(
  baseLines: string[],
  cols: number,
  rows: number,
  modalLines: string[],
): string[] {
  const result = [...baseLines];
  const modalHeight = Math.min(rows - 2, modalLines.length);
  const startRow = Math.max(1, Math.floor((rows - modalHeight) / 2));

  for (let i = 0; i < modalHeight; i++) {
    const r = startRow + i;
    if (r >= 0 && r < rows) {
      const mLine = modalLines[i]!;
      const mWidth = visibleWidth(mLine);
      const leftPad = Math.max(0, Math.floor((cols - mWidth) / 2));
      result[r] = padToWidth(`${" ".repeat(leftPad)}${mLine}`, cols);
    }
  }
  return result;
}

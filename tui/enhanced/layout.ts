import chalk from "chalk";
import type { ResolvedUiConfig } from "../../config/index.ts";
import type { GoalSnapshot } from "../../session/goals.ts";
import type { InteractionModeName, UiModelInfo, UsageUpdateEvent } from "../ui-adapter.ts";
import {
  renderCommandPaletteLines,
  type CommandPaletteSnapshot,
} from "./command-palette.ts";
import { renderGoalsCard } from "./goals-widget.ts";
import { compositeModalOverFrame, renderModalLines, type ActiveModalState } from "./modal.ts";
import { formatThinkingDurationSec, getThinkingDurationMs } from "./stream-state.ts";
import {
  makeAsciiBox,
  padToWidth,
  truncateToWidth,
  visibleWidth,
  wrapPlainLines,
} from "./text-utils.ts";

export interface StreamEntry {
  kind: "user" | "assistant" | "reasoning" | "tool" | "notice" | "milestone";
  id?: string;
  text: string;
  status?: "running" | "ok" | "error";
  durationMs?: number;
  startedAtMs?: number;
  endedAtMs?: number | null;
  stepIndex?: number;
  expanded?: boolean;
  level?: "info" | "warn" | "error" | "success";
  timestamp: number;
}

export interface AutocompleteItem {
  command: string;
  description: string;
  selected?: boolean;
}

export interface EnhancedLayoutState {
  config: ResolvedUiConfig;
  mode: InteractionModeName;
  modelInfo: UiModelInfo;
  sessionId?: string;
  hasSubmittedFirstPrompt: boolean;
  bannerLines: string[];
  entries: StreamEntry[];
  reasoningExpanded: boolean;
  scrollOffsetFromBottom: number;
  spinnerFrameIndex: number;
  isBusy: boolean;
  activeActivityLabel?: string;
  recentlyCompletedGoalId?: string;
  goals: GoalSnapshot;
  usage: UsageUpdateEvent;
  indexedFilesCount?: number;
  memoryCount?: number;
  sidebarCollapsed: boolean;
  inputLines: string[];
  cursorRow: number;
  cursorCol: number;
  autocomplete: AutocompleteItem[];
  palette?: CommandPaletteSnapshot;
  activeModal: ActiveModalState | null;
}

export interface ComposedFrame {
  lines: string[];
  cursor: { row: number; col: number } | null;
}

const ASCII_SPINNER = ["|", "/", "-", "\\"];

const C = {
  border: chalk.hex("#4b5563"),
  brand: chalk.bold.hex("#a78bfa"),
  text: chalk.hex("#f3f4f6"),
  dim: chalk.hex("#6b7280"),
  cyan: chalk.hex("#38bdf8"),
  amber: chalk.hex("#fbbf24"),
  red: chalk.hex("#f87171"),
  green: chalk.hex("#34d399"),
  bold: chalk.bold,
};

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function renderProgressBar(ratio: number, barWidth: number): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const bar = `[${"#".repeat(filled)}${".".repeat(empty)}]`;
  if (clamped >= 0.85) return C.red(bar);
  if (clamped >= 0.65) return C.amber(bar);
  return C.cyan(bar);
}

function formatTs(ts: number, show: boolean): string {
  if (!show) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return C.dim(`[${hh}:${mm}:${ss}] `);
}

function buildStreamContentLines(
  state: EnhancedLayoutState,
  streamInnerWidth: number,
  nowMs: number,
): string[] {
  const lines: string[] = [];
  const compact = state.config.density === "compact";
  const spinChar = ASCII_SPINNER[state.spinnerFrameIndex % ASCII_SPINNER.length] ?? "|";

  if (
    state.config.banner.show &&
    (!state.hasSubmittedFirstPrompt || !state.config.banner.collapseOnFirstPrompt)
  ) {
    for (const bl of state.bannerLines) {
      lines.push(truncateToWidth(bl, streamInnerWidth));
    }
    if (!compact) lines.push("");
  }

  for (const entry of state.entries) {
    const tsPrefix = formatTs(entry.timestamp, state.config.stream.timestamps);

    if (entry.kind === "user") {
      const wrapped = wrapPlainLines(entry.text, Math.max(10, streamInnerWidth - 4));
      wrapped.forEach((wl, idx) => {
        lines.push(`${tsPrefix}${idx === 0 ? C.brand("> ") : "  "}${C.bold(C.text(wl))}`);
      });
      if (!compact) lines.push("");
      continue;
    }

    if (entry.kind === "reasoning") {
      const mode = state.config.stream.showThinking;
      if (mode === "hidden") continue;
      const expanded = entry.expanded ?? (mode === "expanded" || state.reasoningExpanded);
      const startedAt = entry.startedAtMs ?? entry.timestamp;
      const endedAt =
        entry.endedAtMs !== undefined
          ? entry.endedAtMs
          : entry.durationMs !== undefined
            ? startedAt + entry.durationMs
            : startedAt;
      const secs = formatThinkingDurationSec(
        getThinkingDurationMs({ startedAtMs: startedAt, endedAtMs: endedAt }, nowMs),
      );
      if (!expanded) {
        const liveSuffix = entry.endedAtMs === null ? "..." : "";
        lines.push(`  ${C.dim(`[thinking] ${secs}${liveSuffix} (press Ctrl+T to expand)`)}`);
      } else {
        const wrapped = wrapPlainLines(entry.text, Math.max(10, streamInnerWidth - 6));
        lines.push(`  ${C.dim(`[thinking] ${secs}`)}`);
        for (const wl of wrapped) {
          lines.push(`    ${C.dim(wl)}`);
        }
      }
      continue;
    }

    if (entry.kind === "tool") {
      const mode = state.config.stream.showToolOutput;
      if (mode === "minimal" && entry.status === "ok") continue;
      const icon =
        entry.status === "running"
          ? C.cyan(`[${spinChar}]`)
          : entry.status === "error"
            ? C.red("[!]")
            : C.green("[ok]");
      const timing =
        entry.durationMs !== undefined && entry.status !== "running"
          ? C.dim(` (${entry.durationMs}ms)`)
          : "";
      const summary = entry.status !== "running" && entry.durationMs !== undefined ? "" : "";
      const main = truncateToWidth(`  ${tsPrefix}${icon} ${entry.text}${timing}${summary}`, streamInnerWidth);
      lines.push(main);
      continue;
    }

    if (entry.kind === "milestone") {
      lines.push(`  ${C.green(`[*] ${truncateToWidth(entry.text, streamInnerWidth - 8)}`)}`);
      continue;
    }

    if (entry.kind === "notice") {
      const tag =
        entry.level === "error"
          ? C.red("[!] ")
          : entry.level === "warn"
            ? C.amber("[!] ")
            : entry.level === "success"
              ? C.green("[ok] ")
              : C.dim("[-] ");
      for (const wl of wrapPlainLines(entry.text, Math.max(10, streamInnerWidth - 7))) {
        lines.push(`  ${tag}${entry.level === "error" ? C.red(wl) : C.dim(wl)}`);
      }
      continue;
    }

    // Assistant markdown-safe plain wrapped output
    const wrapped = wrapPlainLines(entry.text, Math.max(10, streamInnerWidth - 4));
    for (const wl of wrapped) {
      lines.push(`  ${tsPrefix}${C.text(wl)}`);
    }
    if (!compact) lines.push("");
  }

  return lines;
}

function buildSidebarLines(state: EnhancedLayoutState, width: number, maxHeight: number): string[] {
  const out: string[] = [];
  const spinChar = ASCII_SPINNER[state.spinnerFrameIndex % ASCII_SPINNER.length] ?? "|";
  const innerW = Math.max(10, width - 2);
  const w = state.config.widgets;

  // Build lower-priority widgets first so GOALS never pushes CONTEXT off-screen
  const trailingCards: string[][] = [];

  if (w.context) {
    const used = state.usage.inputTokens + state.usage.outputTokens;
    const cap = state.usage.contextWindow ?? 64_000;
    const ratio = cap > 0 ? used / cap : 0;
    const pct = Math.min(100, Math.round(ratio * 100));
    const barW = Math.max(6, Math.min(14, innerW - 8));
    const cBody = [
      ` ${renderProgressBar(ratio, barW)} ${C.dim(`${pct}%`)}`,
      ` ${C.dim(`${formatTokenCount(used)} / ${formatTokenCount(cap)} tok`)}`,
      ` ${C.dim(`mode: ${state.mode}`)}`,
    ];
    trailingCards.push(makeAsciiBox("CONTEXT", cBody, width, { borderFn: C.border }));
  }

  if (w.activity) {
    const statusText = state.isBusy
      ? `${C.cyan(`[${spinChar}]`)} ${truncateToWidth(state.activeActivityLabel ?? "working...", innerW - 6)}`
      : `${C.dim("[-] idle")}`;
    trailingCards.push(makeAsciiBox("ACTIVITY", [` ${statusText}`], width, { borderFn: C.border }));
  }

  if (w.metrics) {
    const tokRate =
      state.usage.tokensPerSec !== undefined ? `${state.usage.tokensPerSec.toFixed(1)} tok/s` : "-- tok/s";
    const mBody = [
      ` ${C.dim(`in ${formatTokenCount(state.usage.inputTokens)} | out ${formatTokenCount(state.usage.outputTokens)}`)}`,
      ` ${C.dim(`speed: ${tokRate}`)}`,
    ];
    trailingCards.push(makeAsciiBox("METRICS", mBody, width, { borderFn: C.border }));
  }

  if (w.sessionMeta) {
    const sid = state.sessionId ? truncateToWidth(state.sessionId, innerW - 6) : "none";
    const sBody = [
      ` ${C.dim(`sid: ${sid}`)}`,
      ` ${C.dim(`rag: ${state.indexedFilesCount ?? 0} | mem: ${state.memoryCount ?? 0}`)}`,
    ];
    trailingCards.push(makeAsciiBox("SESSION", sBody, width, { borderFn: C.border }));
  }

  if (w.shortcuts) {
    const kBody = [
      ` ${C.dim("Tab: legacy/enhanced")}`,
      ` ${C.dim("Ctrl+B: toggle sidebar")}`,
      ` ${C.dim("Ctrl+T: toggle thinking")}`,
      ` ${C.dim("Esc: stop  | /: cmds")}`,
    ];
    trailingCards.push(makeAsciiBox("KEYS", kBody, width, { borderFn: C.border }));
  }

  // Fit as many trailing widgets cleanly as possible while keeping min space for GOALS (3..6 rows)
  const fittedTrailing: string[][] = [];
  let trailingHeight = 0;
  const minGoalsReserved = w.goals ? (state.goals.goals.length === 0 ? 3 : 7) : 0;
  for (const card of trailingCards) {
    const gap = fittedTrailing.length > 0 || w.goals ? 1 : 0;
    const nextHeight = trailingHeight + card.length + gap;
    if (nextHeight + minGoalsReserved <= maxHeight || fittedTrailing.length === 0) {
      if (maxHeight - nextHeight >= 3 || fittedTrailing.length === 0) {
        fittedTrailing.push(card);
        trailingHeight = nextHeight;
      }
    }
  }

  // 1. GOALS (default ON — Antigravity-style checklist with zero progress bars or percentages)
  if (w.goals && out.length + 3 <= maxHeight) {
    const goalsBorderRows = 2;
    const maxGoalsBodyLines = Math.max(
      1,
      maxHeight - trailingHeight - goalsBorderRows,
    );
    const goalBox = renderGoalsCard({
      goals: state.goals,
      width,
      maxBodyLines: maxGoalsBodyLines,
      spinnerFrameIndex: state.spinnerFrameIndex,
      approvalPaused: state.activeModal !== null,
    });
    out.push(...goalBox);
    if (fittedTrailing.length > 0 && out.length < maxHeight) {
      out.push("");
    }
  }

  for (let i = 0; i < fittedTrailing.length; i++) {
    const card = fittedTrailing[i]!;
    if (out.length + card.length > maxHeight && i > 0) break;
    out.push(...card);
    if (i < fittedTrailing.length - 1 && out.length < maxHeight) {
      out.push("");
    }
  }

  return out.slice(0, maxHeight);
}

/**
 * Pure frame composer for the minimal, ASCII-only `enhanced` UI.
 */
export function composeEnhancedFrame(
  state: EnhancedLayoutState,
  cols: number,
  rows: number,
  nowMs: number = performance.now(),
): ComposedFrame {
  const safeCols = Math.max(40, cols);
  const safeRows = Math.max(12, rows);

  // Top Header Row (1 line)
  const modelTag = truncateToWidth(state.modelInfo.modelId || state.modelInfo.provider, 28, "...");
  const headerLeft = ` ASTRA | ${state.mode} | ${modelTag}`;
  const headerRight = state.isBusy ? "[working] [enhanced] " : "[enhanced] ";
  const fillCount = Math.max(2, safeCols - 4 - visibleWidth(headerLeft) - visibleWidth(headerRight));
  const topLine = truncateToWidth(
    `${C.border("┌─")}${C.brand(headerLeft)} ${C.border("─".repeat(fillCount))}${C.dim(headerRight)}${C.border("─┐")}`,
    safeCols,
  );

  // Compute palette box lines up front so workspaceHeight accounts for exact footer/scrollbar rows
  const boxWidth = safeCols - 4;
  let paletteBoxLines: string[] = [];
  if (state.palette?.open && state.palette.matches.length > 0) {
    paletteBoxLines = renderCommandPaletteLines(state.palette, boxWidth);
  } else if (state.autocomplete.length > 0) {
    const shown = state.autocomplete.slice(0, 6);
    const acLines = shown.map((item) => {
      const prefix = item.selected ? C.brand(" > ") : "   ";
      const cmd = padToWidth(item.command, 20);
      return `${prefix}${item.selected ? C.bold(C.cyan(cmd)) : C.cyan(cmd)} ${C.dim(truncateToWidth(item.description, Math.max(10, boxWidth - 28)))}`;
    });
    paletteBoxLines = makeAsciiBox("COMMANDS", acLines, boxWidth, { borderFn: C.cyan });
  }

  // Input box + optional slash autocomplete height calculations
  const visibleInputRows = Math.max(1, Math.min(6, state.inputLines.length));
  const autocompleteRows = paletteBoxLines.length;
  const footerHeight = 2;
  const promptBoxHeight = visibleInputRows + 2; // top border + lines + bottom border
  const bottomBlockHeight = 1 + autocompleteRows + promptBoxHeight + footerHeight;
  const workspaceHeight = Math.max(3, safeRows - 1 - bottomBlockHeight);

  // Focus rail visibility
  const showSidebar =
    state.config.sidebar.enabled &&
    !state.sidebarCollapsed &&
    safeCols >= state.config.sidebar.minTerminalCols;
  const sidebarWidth = showSidebar
    ? Math.max(20, Math.min(44, safeCols - 27, Math.round((safeCols * state.config.sidebar.widthPercent) / 100)))
    : 0;
  const streamInnerWidth = showSidebar ? Math.max(20, safeCols - sidebarWidth - 7) : safeCols - 4;

  // Build stream & apply smart auto-follow / scroll offset
  const rawStreamLines = buildStreamContentLines(state, streamInnerWidth, nowMs);
  const totalStream = rawStreamLines.length;
  const clampedScroll = Math.max(0, Math.min(state.scrollOffsetFromBottom, Math.max(0, totalStream - workspaceHeight)));
  const startIdx = Math.max(0, totalStream - workspaceHeight - clampedScroll);
  const visibleStream = rawStreamLines.slice(startIdx, startIdx + workspaceHeight);

  while (visibleStream.length < workspaceHeight) {
    visibleStream.unshift("");
  }
  if (clampedScroll > 0 && visibleStream.length > 0) {
    const pill = C.cyan("[v New output - End]");
    const baseLast = truncateToWidth(visibleStream[visibleStream.length - 1] ?? "", Math.max(0, streamInnerWidth - 22));
    visibleStream[visibleStream.length - 1] = `${padToWidth(baseLast, Math.max(0, streamInnerWidth - visibleWidth(pill)))}${pill}`;
  }

  const sidebarLines = showSidebar ? buildSidebarLines(state, sidebarWidth, workspaceHeight) : [];

  const frameLines: string[] = [topLine];

  for (let r = 0; r < workspaceHeight; r++) {
    const sLine = padToWidth(` ${visibleStream[r] ?? ""}`, streamInnerWidth + 2);
    if (!showSidebar) {
      frameLines.push(`${C.border("│")}${sLine}${C.border("│")}`);
    } else {
      const sbLine = padToWidth(sidebarLines[r] ?? "", sidebarWidth);
      if (state.config.sidebar.position === "left") {
        frameLines.push(`${C.border("│")} ${sbLine} ${C.border("│")}${sLine}${C.border("│")}`);
      } else {
        frameLines.push(`${C.border("│")}${sLine}${C.border("│")} ${sbLine} ${C.border("│")}`);
      }
    }
  }

  // Divider between workspace and bottom command dock
  if (showSidebar) {
    const leftDivLen =
      state.config.sidebar.position === "left" ? sidebarWidth + 2 : streamInnerWidth + 2;
    const rightDivLen =
      state.config.sidebar.position === "left" ? streamInnerWidth + 2 : sidebarWidth + 2;
    frameLines.push(
      `${C.border("├")}${C.border("─".repeat(leftDivLen))}${C.border("┴")}${C.border("─".repeat(rightDivLen))}${C.border("┤")}`,
    );
  } else {
    frameLines.push(`${C.border("├")}${C.border("─".repeat(safeCols - 2))}${C.border("┤")}`);
  }

  // Optional virtualized slash palette popup right above prompt box
  for (const l of paletteBoxLines) {
    frameLines.push(`${C.border("│")} ${padToWidth(l, boxWidth)} ${C.border("│")}`);
  }

  // Anchored multi-line Prompt / Command Box
  const promptTitle = state.isBusy
    ? "WORKING (Esc/Ctrl+C to interrupt)"
    : "PROMPT / COMMAND (type / for commands)";
  const inputInnerW = Math.max(10, boxWidth - 2);
  const viewTop = Math.max(0, state.cursorRow - visibleInputRows + 1);
  const shownInput: string[] = [];
  for (let i = 0; i < visibleInputRows; i++) {
    const lineText = state.inputLines[viewTop + i] ?? "";
    const prefix = viewTop + i === 0 ? C.brand(" > ") : "   ";
    const textBudget = Math.max(4, inputInnerW - 4);
    const sliced = truncateToWidth(lineText, textBudget);
    shownInput.push(`${prefix}${C.text(sliced)}`);
  }

  const promptBoxStartRow = frameLines.length;
  const pBox = makeAsciiBox(promptTitle, shownInput, boxWidth, {
    borderFn: state.isBusy ? C.amber : C.border,
  });
  for (const l of pBox) {
    frameLines.push(`${C.border("│")} ${padToWidth(l, boxWidth)} ${C.border("│")}`);
  }

  // Footer keybind hint line + bottom border
  const footerHint = truncateToWidth(
    " [Enter] send  [Shift+Enter] newline  [Tab] legacy/enhanced  [Ctrl+B] sidebar  [/] cmd",
    safeCols - 2,
  );
  frameLines.push(`${C.border("│")}${padToWidth(C.dim(footerHint), safeCols - 2)}${C.border("│")}`);
  frameLines.push(`${C.border("└")}${C.border("─".repeat(safeCols - 2))}${C.border("┘")}`);

  while (frameLines.length < safeRows) {
    frameLines.push(" ".repeat(safeCols));
  }

  let cursor: { row: number; col: number } | null = null;
  if (!state.activeModal) {
    const relInputRow = Math.max(0, Math.min(visibleInputRows - 1, state.cursorRow - viewTop));
    const textBeforeCursor = (state.inputLines[state.cursorRow] ?? "").slice(0, state.cursorCol);
    const cursorRow = promptBoxStartRow + 1 + relInputRow;
    const cursorCol = Math.min(safeCols - 4, 6 + visibleWidth(textBeforeCursor));
    cursor = { row: cursorRow, col: cursorCol };
  }

  const finalLines = state.activeModal
    ? compositeModalOverFrame(
        frameLines.slice(0, safeRows),
        safeCols,
        safeRows,
        renderModalLines(state.activeModal, safeCols, safeRows),
      )
    : frameLines.slice(0, safeRows);

  return { lines: finalLines, cursor };
}

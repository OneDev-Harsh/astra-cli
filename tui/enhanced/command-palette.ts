import chalk from "chalk";
import { makeAsciiBox, padToWidth, truncateToWidth } from "./text-utils.ts";

export interface SlashCommandDef {
  command: string;
  description: string;
  acceptsArgs?: boolean;
  requiresArgs?: boolean;
}

export interface CommandPaletteSnapshot {
  open: boolean;
  query: string;
  matches: SlashCommandDef[];
  selectedIndex: number;
  scrollOffset: number;
  visibleRows: number;
}

const C = {
  border: chalk.hex("#38bdf8"),
  brand: chalk.bold.hex("#a78bfa"),
  cmdSelected: chalk.bold.hex("#38bdf8"),
  cmd: chalk.hex("#38bdf8"),
  desc: chalk.hex("#6b7280"),
  descSelected: chalk.hex("#e5e7eb"),
  barTrack: chalk.hex("#374151"),
  barThumb: chalk.hex("#a78bfa"),
};

export function computePaletteVisibleRows(terminalRows = 24): number {
  return Math.max(4, Math.min(8, terminalRows - 12));
}

/**
 * Stateful, virtualized scrolling slash-command palette supporting smooth
 * Up/Down/PageUp/PageDown scrolling, wrap-around navigation, and dynamic resize.
 */
export class CommandPaletteState {
  open = false;
  query = "";
  matches: SlashCommandDef[] = [];
  selectedIndex = 0;
  scrollOffset = 0;
  visibleRows: number;
  private dismissedForInput: string | null = null;
  private readonly provider: (prefix: string) => SlashCommandDef[];

  constructor(provider: (prefix: string) => SlashCommandDef[], terminalRows = 24) {
    this.provider = provider;
    this.visibleRows = computePaletteVisibleRows(terminalRows);
  }

  setTerminalRows(terminalRows: number): void {
    this.visibleRows = computePaletteVisibleRows(terminalRows);
    this.clampWindow();
  }

  updateFromLines(lines: readonly string[], terminalRows?: number): void {
    if (terminalRows !== undefined) {
      this.visibleRows = computePaletteVisibleRows(terminalRows);
    }

    if (lines.length !== 1) {
      this.close();
      return;
    }

    const line = lines[0] ?? "";
    if (!line.startsWith("/") || line.includes(" ")) {
      this.dismissedForInput = null;
      this.close();
      return;
    }

    if (this.dismissedForInput !== null && this.dismissedForInput === line) {
      this.open = false;
      return;
    }
    this.dismissedForInput = null;

    const nextQuery = line.slice(1).toLowerCase();
    const nextMatches = this.provider(line);
    const queryChanged = nextQuery !== this.query;

    this.query = nextQuery;
    this.matches = nextMatches;
    this.open = nextMatches.length > 0;

    if (!this.open) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }

    if (queryChanged || this.selectedIndex >= this.matches.length) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
    }
    this.clampWindow();
  }

  dismiss(currentLine: string): void {
    this.dismissedForInput = currentLine;
    this.open = false;
  }

  close(): void {
    this.open = false;
    this.query = "";
    this.matches = [];
    this.selectedIndex = 0;
    this.scrollOffset = 0;
  }

  moveStep(delta: -1 | 1): void {
    if (!this.open || this.matches.length === 0) return;
    const len = this.matches.length;
    this.selectedIndex = (this.selectedIndex + delta + len) % len;
    this.clampWindow();
  }

  movePage(direction: -1 | 1): void {
    if (!this.open || this.matches.length === 0) return;
    const jump = Math.max(1, this.visibleRows - 1);
    const next = this.selectedIndex + direction * jump;
    this.selectedIndex = Math.max(0, Math.min(this.matches.length - 1, next));
    this.clampWindow();
  }

  getSelected(): SlashCommandDef | null {
    if (!this.open || this.matches.length === 0) return null;
    return this.matches[this.selectedIndex] ?? this.matches[0] ?? null;
  }

  getSnapshot(): CommandPaletteSnapshot {
    return {
      open: this.open,
      query: this.query,
      matches: [...this.matches],
      selectedIndex: this.selectedIndex,
      scrollOffset: this.scrollOffset,
      visibleRows: this.visibleRows,
    };
  }

  private clampWindow(): void {
    const total = this.matches.length;
    if (total === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }
    this.selectedIndex = Math.max(0, Math.min(total - 1, this.selectedIndex));

    const maxOffset = Math.max(0, total - this.visibleRows);
    this.scrollOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset));

    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + this.visibleRows) {
      this.scrollOffset = this.selectedIndex - this.visibleRows + 1;
    }
  }
}

/**
 * Renders the virtualized slash command palette cleanly in pure ASCII (zero emojis),
 * including live `(index/total)` title indicator, vertical `#`/`|` scrollbar, and `^`/`v` hints.
 */
export function renderCommandPaletteLines(
  palette: CommandPaletteSnapshot,
  boxWidth: number,
): string[] {
  if (!palette.open || palette.matches.length === 0) return [];

  const total = palette.matches.length;
  const windowSize = Math.max(1, Math.min(palette.visibleRows, total));
  const maxOffset = Math.max(0, total - windowSize);
  const offset = Math.max(0, Math.min(maxOffset, palette.scrollOffset));
  const visible = palette.matches.slice(offset, offset + windowSize);
  const hasScroll = total > windowSize;
  const innerW = Math.max(12, boxWidth - 2);

  // Scrollbar geometry across `windowSize` rows
  let thumbStart = 0;
  let thumbLen = windowSize;
  if (hasScroll) {
    thumbLen = Math.max(1, Math.round((windowSize / total) * windowSize));
    const trackRange = Math.max(1, windowSize - thumbLen);
    thumbStart = maxOffset > 0 ? Math.round((offset / maxOffset) * trackRange) : 0;
  }

  const bodyLines: string[] = [];
  const cmdColW = Math.min(20, Math.max(10, Math.floor(innerW * 0.28)));
  const contentW = hasScroll ? innerW - 2 : innerW;

  for (let r = 0; r < visible.length; r++) {
    const absIdx = offset + r;
    const item = visible[r]!;
    const isSel = absIdx === palette.selectedIndex;
    const prefix = isSel ? C.brand(" > ") : "   ";
    const cmdText = padToWidth(item.command, cmdColW);
    const cmdStyled = isSel ? C.cmdSelected(cmdText) : C.cmd(cmdText);
    const descBudget = Math.max(6, contentW - 4 - cmdColW);
    const descRaw = truncateToWidth(item.description, descBudget, "...");
    const descStyled = isSel ? C.descSelected(descRaw) : C.desc(descRaw);
    const rowBody = padToWidth(`${prefix}${cmdStyled} ${descStyled}`, contentW);

    if (hasScroll) {
      const inThumb = r >= thumbStart && r < thumbStart + thumbLen;
      const barChar = inThumb ? C.barThumb("#") : C.barTrack("|");
      bodyLines.push(`${rowBody} ${barChar}`);
    } else {
      bodyLines.push(rowBody);
    }
  }

  const above = offset;
  const below = Math.max(0, total - (offset + visible.length));
  const hintParts: string[] = [];
  if (above > 0) hintParts.push(`^ ${above} more`);
  if (below > 0) hintParts.push(`v ${below} more`);

  if (hintParts.length > 0) {
    const footer = ` [Up/Down] scroll  [Tab] complete  [Enter] run   ${hintParts.join(" | ")}`;
    bodyLines.push(C.desc(truncateToWidth(footer, innerW)));
  }

  const title = `COMMANDS (${palette.selectedIndex + 1}/${total})`;
  return makeAsciiBox(title, bodyLines, boxWidth, { borderFn: C.border });
}

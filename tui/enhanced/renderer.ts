import { truncateToWidth } from "./text-utils.ts";

export interface TerminalWriter {
  write(chunk: string): void;
  getColumns(): number;
  getRows(): number;
  readonly isTTY: boolean;
  setRawMode?(enabled: boolean): void;
}

export class ProcessTerminalWriter implements TerminalWriter {
  get isTTY(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  write(chunk: string): void {
    process.stdout.write(chunk);
  }

  getColumns(): number {
    return Math.max(40, process.stdout.columns || 80);
  }

  getRows(): number {
    return Math.max(12, process.stdout.rows || 24);
  }

  setRawMode(enabled: boolean): void {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      process.stdin.setRawMode(enabled);
    }
  }
}

export interface FramePaintStats {
  totalPaints: number;
  dirtyRowsWritten: number;
  skippedNoOpPaints: number;
}

export const ALT_SCREEN_ENTER =
  "\u001B[?1049h\u001B[?25l\u001B[?2004h\u001B[?1000h\u001B[?1006h";
export const ALT_SCREEN_EXIT =
  "\u001B[?1000l\u001B[?1006l\u001B[?2004l\u001B[?25h\u001B[?1049l";

const SYNC_BEGIN = "\u001B[?2026h";
const SYNC_END = "\u001B[?2026l";

/**
 * Flicker-free differential terminal painter with atomic synchronized output framing,
 * 30 FPS dirty coalescing, and signal-safe alternate-screen teardown.
 */
export class DifferentialRenderer {
  private prevLines: string[] = [];
  private lastCols = 0;
  private lastRows = 0;
  private lastCursor: { row: number; col: number } | null = null;
  private altActive = false;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFrameProvider: (() => { lines: string[]; cursor: { row: number; col: number } | null }) | null =
    null;

  private readonly writer: TerminalWriter;
  private resizeListener: (() => void) | null = null;
  private sigIntListener: (() => void) | null = null;
  private sigTermListener: (() => void) | null = null;
  private exitListener: (() => void) | null = null;
  private uncaughtListener: ((err: Error) => void) | null = null;

  public stats: FramePaintStats = {
    totalPaints: 0,
    dirtyRowsWritten: 0,
    skippedNoOpPaints: 0,
  };

  constructor(writer: TerminalWriter = new ProcessTerminalWriter()) {
    this.writer = writer;
  }

  get isAltScreenActive(): boolean {
    return this.altActive;
  }

  enterAltScreen(onResize?: () => void): void {
    if (this.altActive) return;
    this.altActive = true;
    this.prevLines = [];
    this.lastCols = 0;
    this.lastRows = 0;
    this.lastCursor = null;

    try {
      this.writer.setRawMode?.(true);
    } catch {
      // ignore non-raw streams
    }
    this.writer.write(ALT_SCREEN_ENTER);

    this.resizeListener = () => {
      this.invalidateAll();
      onResize?.();
    };
    process.stdout?.on?.("resize", this.resizeListener);

    const safeRestore = () => {
      this.exitAltScreen();
    };
    this.exitListener = safeRestore;
    this.sigIntListener = safeRestore;
    this.sigTermListener = safeRestore;
    this.uncaughtListener = (err: Error) => {
      safeRestore();
      throw err;
    };

    process.once("exit", this.exitListener);
    process.once("SIGTERM", this.sigTermListener);
  }

  attachCrashExitGuard(): void {
    if (this.uncaughtListener && !process.listeners("uncaughtException").includes(this.uncaughtListener)) {
      process.once("uncaughtException", this.uncaughtListener);
    }
  }

  detachCrashExitGuard(): void {
    if (this.uncaughtListener) {
      process.off("uncaughtException", this.uncaughtListener);
    }
  }

  exitAltScreen(): void {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.pendingFrameProvider = null;

    if (this.resizeListener) {
      process.stdout?.off?.("resize", this.resizeListener);
      this.resizeListener = null;
    }
    if (this.exitListener) {
      process.off("exit", this.exitListener);
      this.exitListener = null;
    }
    if (this.sigIntListener) {
      process.off("SIGINT", this.sigIntListener);
      this.sigIntListener = null;
    }
    if (this.sigTermListener) {
      process.off("SIGTERM", this.sigTermListener);
      this.sigTermListener = null;
    }
    this.detachCrashExitGuard();

    if (!this.altActive) return;
    this.altActive = false;

    try {
      this.writer.write(ALT_SCREEN_EXIT);
    } catch {
      // ignore closed stdout on teardown
    }
    try {
      this.writer.setRawMode?.(false);
    } catch {
      // ignore raw mode restore failures
    }
  }

  async suspendForExternal<T>(fn: () => Promise<T>, onResume?: () => void): Promise<T> {
    const wasActive = this.altActive;
    if (wasActive) {
      this.exitAltScreen();
    }
    try {
      return await fn();
    } finally {
      if (wasActive) {
        this.enterAltScreen(onResume);
        this.invalidateAll();
      }
    }
  }

  invalidateAll(): void {
    this.prevLines = [];
    this.lastCols = 0;
    this.lastRows = 0;
    this.lastCursor = null;
  }

  paintNow(lines: string[], cursor: { row: number; col: number } | null = null): void {
    const cols = this.writer.getColumns();
    const rows = this.writer.getRows();

    const resized = cols !== this.lastCols || rows !== this.lastRows;
    if (resized) {
      this.prevLines = [];
      this.lastCols = cols;
      this.lastRows = rows;
    }

    const normalized: string[] = Array.from({ length: rows }, (_, i) =>
      truncateToWidth(lines[i] ?? "", cols),
    );

    const changedIndices: number[] = [];
    for (let r = 0; r < rows; r++) {
      if (normalized[r] !== this.prevLines[r]) {
        changedIndices.push(r);
      }
    }

    const cursorChanged =
      (cursor?.row ?? -1) !== (this.lastCursor?.row ?? -1) ||
      (cursor?.col ?? -1) !== (this.lastCursor?.col ?? -1);

    if (changedIndices.length === 0 && !cursorChanged) {
      this.stats.skippedNoOpPaints++;
      return;
    }

    const chunks: string[] = [SYNC_BEGIN, "\u001B[?25l"];
    for (const rowIdx of changedIndices) {
      chunks.push(`\u001B[${rowIdx + 1};1H\u001B[2K${normalized[rowIdx]!}`);
    }

    if (cursor) {
      const clampedRow = Math.max(0, Math.min(rows - 1, cursor.row));
      const clampedCol = Math.max(0, Math.min(cols - 1, cursor.col));
      chunks.push(`\u001B[${clampedRow + 1};${clampedCol + 1}H\u001B[?25h`);
    }

    chunks.push(SYNC_END);
    this.writer.write(chunks.join(""));

    this.prevLines = normalized;
    this.lastCursor = cursor ? { ...cursor } : null;
    this.stats.totalPaints++;
    this.stats.dirtyRowsWritten += changedIndices.length;
  }

  /**
   * Coalesces rapid streaming updates into <= 30 FPS frames (~33ms) with zero idle CPU usage.
   */
  schedulePaint(
    frameProvider: () => { lines: string[]; cursor: { row: number; col: number } | null },
  ): void {
    this.pendingFrameProvider = frameProvider;
    if (this.renderTimer) return;

    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      const provider = this.pendingFrameProvider;
      this.pendingFrameProvider = null;
      if (!provider || !this.altActive) return;
      const { lines, cursor } = provider();
      this.paintNow(lines, cursor);
    }, 33);
    this.renderTimer.unref?.();
  }
}

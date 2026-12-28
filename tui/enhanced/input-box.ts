import {
  CommandPaletteState,
  type CommandPaletteSnapshot,
  type SlashCommandDef,
} from "./command-palette.ts";
import type { KeyEvent } from "./key-parser.ts";
import type { AutocompleteItem } from "./layout.ts";

export type SlashCandidate = SlashCommandDef;

export type InputKeyAction =
  | { type: "none" }
  | { type: "changed" }
  | { type: "submit"; text: string }
  | { type: "interrupt" }
  | { type: "exit-request" }
  | { type: "scroll"; delta: number }
  | { type: "toggle-sidebar" }
  | { type: "toggle-reasoning" }
  | { type: "switch-ui" }
  | { type: "clear-screen" };

const MAX_HISTORY = 100;

/**
 * Pure multi-line prompt & command editor backing the anchored bottom box,
 * owning strict focus priority between the virtualized slash command palette
 * and multi-line editing / prompt history.
 */
export class InputBox {
  private lines: string[] = [""];
  private cursorRow = 0;
  private cursorCol = 0;
  private history: string[] = [];
  private historyCursor = -1;
  private draftBeforeHistory = "";
  private readonly palette: CommandPaletteState;

  constructor(options?: {
    commandProvider?: (prefix: string) => SlashCandidate[];
    initialHistory?: string[];
    terminalRows?: number;
  }) {
    this.palette = new CommandPaletteState(
      options?.commandProvider ?? (() => []),
      options?.terminalRows ?? 24,
    );
    if (options?.initialHistory) {
      for (const h of options.initialHistory.slice(-MAX_HISTORY)) {
        const clean = h.trim();
        if (clean) this.history.push(clean);
      }
    }
  }

  setViewportRows(terminalRows: number): void {
    this.palette.setTerminalRows(terminalRows);
  }

  getPaletteSnapshot(): CommandPaletteSnapshot {
    return this.palette.getSnapshot();
  }

  getText(): string {
    return this.lines.join("\n");
  }

  setText(text: string): void {
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const split = normalized.split("\n");
    this.lines = split.length > 0 ? split : [""];
    this.cursorRow = this.lines.length - 1;
    this.cursorCol = (this.lines[this.cursorRow] ?? "").length;
    this.historyCursor = -1;
    this.refreshAutocomplete();
  }

  clear(): void {
    this.lines = [""];
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.historyCursor = -1;
    this.draftBeforeHistory = "";
    this.palette.close();
  }

  isEmpty(): boolean {
    return this.lines.length === 1 && (this.lines[0] ?? "") === "";
  }

  getSnapshot(): {
    lines: string[];
    cursorRow: number;
    cursorCol: number;
    autocomplete: AutocompleteItem[];
    palette: CommandPaletteSnapshot;
  } {
    const pal = this.palette.getSnapshot();
    const visibleSlice = pal.open
      ? pal.matches.slice(pal.scrollOffset, pal.scrollOffset + pal.visibleRows)
      : [];
    const autocomplete: AutocompleteItem[] = visibleSlice.map((item, idx) => ({
      command: item.command,
      description: item.description,
      selected: pal.scrollOffset + idx === pal.selectedIndex,
    }));
    return {
      lines: [...this.lines],
      cursorRow: this.cursorRow,
      cursorCol: this.cursorCol,
      autocomplete,
      palette: pal,
    };
  }

  pushHistory(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > MAX_HISTORY) {
        this.history.splice(0, this.history.length - MAX_HISTORY);
      }
    }
    this.historyCursor = -1;
  }

  insertText(text: string): void {
    const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!clean) return;
    const parts = clean.split("\n");
    const curLine = this.lines[this.cursorRow] ?? "";
    const before = curLine.slice(0, this.cursorCol);
    const after = curLine.slice(this.cursorCol);

    if (parts.length === 1) {
      this.lines[this.cursorRow] = `${before}${parts[0]!}${after}`;
      this.cursorCol += parts[0]!.length;
    } else {
      const nextRows: string[] = [
        `${before}${parts[0]!}`,
        ...parts.slice(1, -1),
        `${parts[parts.length - 1]!}${after}`,
      ];
      this.lines.splice(this.cursorRow, 1, ...nextRows);
      this.cursorRow += parts.length - 1;
      this.cursorCol = parts[parts.length - 1]!.length;
    }
    this.historyCursor = -1;
    this.refreshAutocomplete();
  }

  insertNewline(): void {
    this.insertText("\n");
  }

  backspace(): void {
    const curLine = this.lines[this.cursorRow] ?? "";
    if (this.cursorCol > 0) {
      this.lines[this.cursorRow] =
        curLine.slice(0, this.cursorCol - 1) + curLine.slice(this.cursorCol);
      this.cursorCol--;
    } else if (this.cursorRow > 0) {
      const prev = this.lines[this.cursorRow - 1] ?? "";
      this.lines.splice(this.cursorRow - 1, 2, `${prev}${curLine}`);
      this.cursorRow--;
      this.cursorCol = prev.length;
    }
    this.refreshAutocomplete();
  }

  deleteChar(): void {
    const curLine = this.lines[this.cursorRow] ?? "";
    if (this.cursorCol < curLine.length) {
      this.lines[this.cursorRow] =
        curLine.slice(0, this.cursorCol) + curLine.slice(this.cursorCol + 1);
    } else if (this.cursorRow < this.lines.length - 1) {
      const next = this.lines[this.cursorRow + 1] ?? "";
      this.lines.splice(this.cursorRow, 2, `${curLine}${next}`);
    }
    this.refreshAutocomplete();
  }

  deleteWordBack(): void {
    const curLine = this.lines[this.cursorRow] ?? "";
    if (this.cursorCol === 0) {
      this.backspace();
      return;
    }
    let idx = this.cursorCol;
    while (idx > 0 && /\s/.test(curLine[idx - 1] ?? "")) idx--;
    while (idx > 0 && !/\s/.test(curLine[idx - 1] ?? "")) idx--;
    this.lines[this.cursorRow] = curLine.slice(0, idx) + curLine.slice(this.cursorCol);
    this.cursorCol = idx;
    this.refreshAutocomplete();
  }

  clearLine(): void {
    this.lines[this.cursorRow] = "";
    this.cursorCol = 0;
    this.refreshAutocomplete();
  }

  moveLeft(): void {
    if (this.cursorCol > 0) {
      this.cursorCol--;
    } else if (this.cursorRow > 0) {
      this.cursorRow--;
      this.cursorCol = (this.lines[this.cursorRow] ?? "").length;
    }
  }

  moveRight(): void {
    const curLen = (this.lines[this.cursorRow] ?? "").length;
    if (this.cursorCol < curLen) {
      this.cursorCol++;
    } else if (this.cursorRow < this.lines.length - 1) {
      this.cursorRow++;
      this.cursorCol = 0;
    }
  }

  moveHome(): void {
    this.cursorCol = 0;
  }

  moveEnd(): void {
    this.cursorCol = (this.lines[this.cursorRow] ?? "").length;
  }

  moveUp(): void {
    if (this.palette.open) {
      this.palette.moveStep(-1);
      return;
    }
    if (this.cursorRow > 0) {
      this.cursorRow--;
      this.cursorCol = Math.min(this.cursorCol, (this.lines[this.cursorRow] ?? "").length);
      return;
    }
    this.navigateHistory(-1);
  }

  moveDown(): void {
    if (this.palette.open) {
      this.palette.moveStep(1);
      return;
    }
    if (this.cursorRow < this.lines.length - 1) {
      this.cursorRow++;
      this.cursorCol = Math.min(this.cursorCol, (this.lines[this.cursorRow] ?? "").length);
      return;
    }
    this.navigateHistory(1);
  }

  applyAutocomplete(): boolean {
    const item = this.palette.getSelected();
    if (!item) return false;
    const suffix = item.acceptsArgs ? " " : "";
    this.lines = [`${item.command}${suffix}`];
    this.cursorRow = 0;
    this.cursorCol = this.lines[0]!.length;
    this.refreshAutocomplete();
    return true;
  }

  handleKey(event: KeyEvent, options?: { isBusy?: boolean }): InputKeyAction {
    // Priority: always handle global Ctrl shortcuts cleanly
    if (event.type === "ctrl") {
      switch (event.key) {
        case "c":
          return options?.isBusy ? { type: "interrupt" } : { type: "exit-request" };
        case "a":
          this.moveHome();
          return { type: "changed" };
        case "e":
          this.moveEnd();
          return { type: "changed" };
        case "w":
          this.deleteWordBack();
          return { type: "changed" };
        case "u":
          this.clearLine();
          return { type: "changed" };
        case "b":
          return { type: "toggle-sidebar" };
        case "t":
          return { type: "toggle-reasoning" };
        case "l":
          return { type: "clear-screen" };
        case "p":
          if (this.palette.open) {
            this.palette.moveStep(-1);
            return { type: "changed" };
          }
          this.navigateHistory(-1);
          return { type: "changed" };
        case "n":
          if (this.palette.open) {
            this.palette.moveStep(1);
            return { type: "changed" };
          }
          this.navigateHistory(1);
          return { type: "changed" };
        default:
          return { type: "none" };
      }
    }

    if (event.type === "escape") {
      if (this.palette.open) {
        this.palette.dismiss(this.getText());
        return { type: "changed" };
      }
      if (options?.isBusy) {
        return { type: "interrupt" };
      }
      return { type: "none" };
    }

    if (event.type === "f2") {
      return { type: "switch-ui" };
    }

    if (event.type === "wheel") {
      return { type: "scroll", delta: event.direction === "up" ? 3 : -3 };
    }

    // Open Slash Command Palette Focus Priority (intercepts Up/Down/PageUp/PageDown/Tab/Enter)
    if (this.palette.open) {
      if (event.type === "up") {
        this.palette.moveStep(-1);
        return { type: "changed" };
      }
      if (event.type === "down") {
        this.palette.moveStep(1);
        return { type: "changed" };
      }
      if (event.type === "pageup") {
        this.palette.movePage(-1);
        return { type: "changed" };
      }
      if (event.type === "pagedown") {
        this.palette.movePage(1);
        return { type: "changed" };
      }
      if (event.type === "tab") {
        this.applyAutocomplete();
        return { type: "changed" };
      }
      if (event.type === "enter") {
        const selected = this.palette.getSelected();
        if (selected) {
          if (selected.requiresArgs) {
            this.applyAutocomplete();
            return { type: "changed" };
          }
          this.pushHistory(selected.command);
          this.clear();
          return { type: "submit", text: selected.command };
        }
      }
    }

    if (event.type === "pageup") {
      return { type: "scroll", delta: 8 };
    }
    if (event.type === "pagedown") {
      return { type: "scroll", delta: -8 };
    }

    if (event.type === "tab") {
      if (this.isEmpty()) {
        return { type: "switch-ui" };
      }
      this.insertText("  ");
      return { type: "changed" };
    }

    if (event.type === "backtab") {
      return { type: "switch-ui" };
    }

    if (event.type === "paste") {
      this.insertText(event.text);
      return { type: "changed" };
    }

    if (event.type === "shift-enter" || event.type === "alt-enter") {
      this.insertNewline();
      return { type: "changed" };
    }

    if (event.type === "enter") {
      const curLine = this.lines[this.cursorRow] ?? "";
      // Trailing backslash continues multi-line prompt without submitting
      if (
        this.cursorRow === this.lines.length - 1 &&
        this.cursorCol === curLine.length &&
        curLine.endsWith("\\") &&
        !curLine.endsWith("\\\\")
      ) {
        this.lines[this.cursorRow] = curLine.slice(0, -1);
        this.cursorCol = this.lines[this.cursorRow]!.length;
        this.insertNewline();
        return { type: "changed" };
      }

      const trimmed = this.getText().trim();
      if (!trimmed) {
        return { type: "none" };
      }
      this.pushHistory(trimmed);
      this.clear();
      return { type: "submit", text: trimmed };
    }

    switch (event.type) {
      case "char":
        this.insertText(event.char);
        return { type: "changed" };
      case "backspace":
        this.backspace();
        return { type: "changed" };
      case "delete":
        this.deleteChar();
        return { type: "changed" };
      case "left":
        this.moveLeft();
        return { type: "changed" };
      case "right":
        this.moveRight();
        return { type: "changed" };
      case "up":
        this.moveUp();
        return { type: "changed" };
      case "down":
        this.moveDown();
        return { type: "changed" };
      case "home":
        this.moveHome();
        return { type: "changed" };
      case "end":
        this.moveEnd();
        return { type: "changed" };
      default:
        return { type: "none" };
    }
  }

  private navigateHistory(direction: -1 | 1): void {
    if (this.history.length === 0) return;

    if (direction === -1) {
      if (this.historyCursor === -1) {
        this.draftBeforeHistory = this.getText();
        this.historyCursor = this.history.length - 1;
      } else if (this.historyCursor > 0) {
        this.historyCursor--;
      }
      const next = this.history[this.historyCursor];
      if (next !== undefined) {
        this.applyHistoryText(next);
      }
      return;
    }

    if (this.historyCursor === -1) return;
    if (this.historyCursor < this.history.length - 1) {
      this.historyCursor++;
      const next = this.history[this.historyCursor];
      if (next !== undefined) {
        this.applyHistoryText(next);
      }
    } else {
      this.historyCursor = -1;
      this.applyHistoryText(this.draftBeforeHistory);
    }
  }

  private applyHistoryText(text: string): void {
    const split = text.split("\n");
    this.lines = split.length > 0 ? split : [""];
    this.cursorRow = this.lines.length - 1;
    this.cursorCol = (this.lines[this.cursorRow] ?? "").length;
    this.refreshAutocomplete();
  }

  private refreshAutocomplete(): void {
    this.palette.updateFromLines(this.lines);
  }
}

export type KeyEvent =
  | { type: "char"; char: string }
  | { type: "paste"; text: string }
  | { type: "enter" }
  | { type: "shift-enter" }
  | { type: "alt-enter" }
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "home" }
  | { type: "end" }
  | { type: "pageup" }
  | { type: "pagedown" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "tab" }
  | { type: "backtab" }
  | { type: "escape" }
  | { type: "f2" }
  | { type: "ctrl"; key: string }
  | { type: "wheel"; direction: "up" | "down" };

const PASTE_START = "\u001B[200~";
const PASTE_END = "\u001B[201~";

/**
 * Stateful ANSI/UTF-8 raw-stdin key parser with bracketed paste and SGR mouse wheel support.
 */
export class TerminalKeyParser {
  private inPaste = false;
  private pasteBuffer = "";

  feed(chunk: string | Buffer): KeyEvent[] {
    let input = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const events: KeyEvent[] = [];

    while (input.length > 0) {
      if (this.inPaste) {
        const endIdx = input.indexOf(PASTE_END);
        if (endIdx === -1) {
          this.pasteBuffer += input;
          input = "";
          break;
        }
        this.pasteBuffer += input.slice(0, endIdx);
        const normalized = this.pasteBuffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        events.push({ type: "paste", text: normalized });
        this.inPaste = false;
        this.pasteBuffer = "";
        input = input.slice(endIdx + PASTE_END.length);
        continue;
      }

      if (input.startsWith(PASTE_START)) {
        this.inPaste = true;
        this.pasteBuffer = "";
        input = input.slice(PASTE_START.length);
        continue;
      }

      // SGR Mouse sequence: ESC [ < b ; x ; y M|m
      if (input.startsWith("\u001B[<")) {
        const m = /^\u001B\[<(\d+);(\d+);(\d+)([Mm])/.exec(input);
        if (m) {
          const btn = Number(m[1]);
          if (btn === 64) {
            events.push({ type: "wheel", direction: "up" });
          } else if (btn === 65) {
            events.push({ type: "wheel", direction: "down" });
          }
          input = input.slice(m[0].length);
          continue;
        }
      }

      // Extended CSI sequences (Kitty / xterm modified Enter, F2, arrows, nav keys)
      if (input.startsWith("\u001B[")) {
        // Kitty protocol Enter with modifiers: CSI 13 ; mod u
        const kittyEnter = /^\u001B\[13;(\d+)u/.exec(input);
        if (kittyEnter) {
          const mod = Number(kittyEnter[1]);
          events.push({ type: (mod - 1) & 2 ? "alt-enter" : "shift-enter" });
          input = input.slice(kittyEnter[0].length);
          continue;
        }

        // xterm modifyOtherKeys Enter: CSI 27 ; mod ; 13 ~
        const xtermEnter = /^\u001B\[27;(\d+);13~/.exec(input);
        if (xtermEnter) {
          const mod = Number(xtermEnter[1]);
          events.push({ type: (mod - 1) & 2 ? "alt-enter" : "shift-enter" });
          input = input.slice(xtermEnter[0].length);
          continue;
        }

        if (input.startsWith("\u001B[A") || input.startsWith("\u001B[1;1A")) {
          events.push({ type: "up" });
          input = input.slice(input.startsWith("\u001B[1;1A") ? 6 : 3);
          continue;
        }
        if (input.startsWith("\u001B[B") || input.startsWith("\u001B[1;1B")) {
          events.push({ type: "down" });
          input = input.slice(input.startsWith("\u001B[1;1B") ? 6 : 3);
          continue;
        }
        if (input.startsWith("\u001B[C")) {
          events.push({ type: "right" });
          input = input.slice(3);
          continue;
        }
        if (input.startsWith("\u001B[D")) {
          events.push({ type: "left" });
          input = input.slice(3);
          continue;
        }
        if (input.startsWith("\u001B[H") || input.startsWith("\u001B[1~") || input.startsWith("\u001B[7~")) {
          events.push({ type: "home" });
          input = input.slice(input.startsWith("\u001B[H") ? 3 : 4);
          continue;
        }
        if (input.startsWith("\u001B[F") || input.startsWith("\u001B[4~") || input.startsWith("\u001B[8~")) {
          events.push({ type: "end" });
          input = input.slice(input.startsWith("\u001B[F") ? 3 : 4);
          continue;
        }
        if (input.startsWith("\u001B[3~")) {
          events.push({ type: "delete" });
          input = input.slice(4);
          continue;
        }
        if (input.startsWith("\u001B[5~")) {
          events.push({ type: "pageup" });
          input = input.slice(4);
          continue;
        }
        if (input.startsWith("\u001B[6~")) {
          events.push({ type: "pagedown" });
          input = input.slice(4);
          continue;
        }
        if (input.startsWith("\u001B[Z")) {
          events.push({ type: "backtab" });
          input = input.slice(3);
          continue;
        }
        if (input.startsWith("\u001B[12~")) {
          events.push({ type: "f2" });
          input = input.slice(5);
          continue;
        }

        // Consume any unrecognized CSI sequence safely without dropping following text
        const csiGeneric = /^\u001B\[[0-9;?]*[ -/]*[@-~]/.exec(input);
        if (csiGeneric) {
          input = input.slice(csiGeneric[0].length);
          continue;
        }
      }

      // SS3 sequences (Windows Terminal / xterm Home, End, F2)
      if (input.startsWith("\u001BOQ")) {
        events.push({ type: "f2" });
        input = input.slice(3);
        continue;
      }
      if (input.startsWith("\u001BOH")) {
        events.push({ type: "home" });
        input = input.slice(3);
        continue;
      }
      if (input.startsWith("\u001BOF")) {
        events.push({ type: "end" });
        input = input.slice(3);
        continue;
      }

      // Alt + Enter
      if (input.startsWith("\u001B\r") || input.startsWith("\u001B\n")) {
        events.push({ type: "alt-enter" });
        input = input.slice(2);
        continue;
      }

      // Bare Escape
      if (input[0] === "\u001B") {
        events.push({ type: "escape" });
        input = input.slice(1);
        continue;
      }

      const code = input.charCodeAt(0);
      if (code === 0x0d) {
        events.push({ type: "enter" });
        input = input.slice(1);
        continue;
      }
      if (code === 0x0a) {
        // Ctrl+J / raw LF inserts newline
        events.push({ type: "shift-enter" });
        input = input.slice(1);
        continue;
      }
      if (code === 0x09) {
        events.push({ type: "tab" });
        input = input.slice(1);
        continue;
      }
      if (code === 0x7f || code === 0x08) {
        events.push({ type: "backspace" });
        input = input.slice(1);
        continue;
      }
      if (code >= 0x01 && code <= 0x1a) {
        const letter = String.fromCharCode(code + 96);
        events.push({ type: "ctrl", key: letter });
        input = input.slice(1);
        continue;
      }

      // Printable UTF-8 character (handle surrogate pairs safely)
      const cp = input.codePointAt(0);
      if (cp !== undefined) {
        const ch = String.fromCodePoint(cp);
        if (cp >= 0x20) {
          events.push({ type: "char", char: ch });
        }
        input = input.slice(ch.length);
      } else {
        input = input.slice(1);
      }
    }

    return events;
  }
}

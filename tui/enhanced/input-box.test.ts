import { describe, expect, test } from "bun:test";
import { matchSlashCommands } from "../commands/registry.ts";
import { InputBox } from "./input-box.ts";
import { TerminalKeyParser } from "./key-parser.ts";

describe("tui/enhanced TerminalKeyParser & InputBox", () => {
  test("TerminalKeyParser handles bracketed paste across chunks without triggering submit", () => {
    const parser = new TerminalKeyParser();
    const events1 = parser.feed("\u001B[200~line one\r\n");
    expect(events1).toEqual([]);

    const events2 = parser.feed("line two\u001B[201~\r");
    expect(events2).toEqual([
      { type: "paste", text: "line one\nline two" },
      { type: "enter" },
    ]);
  });

  test("TerminalKeyParser parses SGR wheel, Shift+Enter, Ctrl combos, and F2", () => {
    const parser = new TerminalKeyParser();
    const ev = parser.feed(
      "\u001B[<64;10;5M\u001B[<65;10;5M\u001B[13;2u\u0002\u0014\u001BOQ",
    );
    expect(ev).toEqual([
      { type: "wheel", direction: "up" },
      { type: "wheel", direction: "down" },
      { type: "shift-enter" },
      { type: "ctrl", key: "b" },
      { type: "ctrl", key: "t" },
      { type: "f2" },
    ]);
  });

  test("InputBox supports multi-line editing, trailing backslash continuation, and Ctrl shortcuts", () => {
    const box = new InputBox({ commandProvider: matchSlashCommands });

    for (const ch of "hello world") {
      box.handleKey({ type: "char", char: ch });
    }
    expect(box.getText()).toBe("hello world");

    // Trailing backslash prevents accidental submit and inserts newline
    box.handleKey({ type: "char", char: "\\" });
    const backRes = box.handleKey({ type: "enter" });
    expect(backRes.type).toBe("changed");
    expect(box.getText()).toBe("hello world\n");

    box.handleKey({ type: "shift-enter" });
    box.insertText("final");
    expect(box.getText()).toBe("hello world\n\nfinal");

    // Ctrl+W deletes previous word
    box.handleKey({ type: "ctrl", key: "w" });
    expect(box.getText()).toBe("hello world\n\n");

    // Submit clears box and records history
    const sub = box.handleKey({ type: "enter" });
    expect(sub).toEqual({ type: "submit", text: "hello world" });
    expect(box.isEmpty()).toBe(true);

    // Up recalls previous submission
    box.handleKey({ type: "up" });
    expect(box.getText()).toBe("hello world");
  });

  test("InputBox integrates live slash autocomplete with Tab completion and Ctrl+C interrupt/exit", () => {
    const box = new InputBox({ commandProvider: matchSlashCommands });
    box.insertText("/go");
    const snap = box.getSnapshot();
    expect(snap.autocomplete.some((a) => a.command === "/goal")).toBe(true);

    box.handleKey({ type: "tab" });
    expect(box.getText()).toBe("/goal ");

    // Ctrl+C while streaming interrupts instead of quitting
    expect(box.handleKey({ type: "ctrl", key: "c" }, { isBusy: true })).toEqual({
      type: "interrupt",
    });
    expect(box.handleKey({ type: "ctrl", key: "c" }, { isBusy: false })).toEqual({
      type: "exit-request",
    });
  });
});

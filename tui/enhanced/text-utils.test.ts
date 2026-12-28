import { describe, expect, test } from "bun:test";
import chalk from "chalk";
import {
  hasEmoji,
  makeAsciiBox,
  padToWidth,
  stripAnsi,
  stripEmojis,
  truncateToWidth,
  visibleWidth,
  wrapPlainLines,
} from "./text-utils.ts";

describe("tui/enhanced/text-utils", () => {
  test("stripAnsi removes CSI, OSC, and SGR sequences while preserving text", () => {
    const styled = `${chalk.cyan.bold("astra")} ${chalk.dim("[agent]")}`;
    expect(stripAnsi(styled)).toBe("astra [agent]");
  });

  test("visibleWidth handles ASCII, ANSI escapes, and CJK double-width glyphs", () => {
    expect(visibleWidth("hello")).toBe(5);
    expect(visibleWidth(chalk.green("hello"))).toBe(5);
    expect(visibleWidth("日本語")).toBe(6);
    expect(visibleWidth("a日本b")).toBe(6);
  });

  test("truncateToWidth preserves ANSI safety and appends suffix within budget", () => {
    const text = chalk.red("abcdefghijklmnopqrstuvwxyz");
    const cut = truncateToWidth(text, 10, "...");
    expect(visibleWidth(cut)).toBeLessThanOrEqual(10);
    expect(stripAnsi(cut)).toBe("abcdefg...");
  });

  test("padToWidth supports left, center, and right alignment accurately across widths", () => {
    for (const width of [60, 80, 100, 140, 200]) {
      const padded = padToWidth("Astra", width, "center");
      expect(visibleWidth(padded)).toBe(width);
    }
    expect(stripAnsi(padToWidth("ok", 6, "right"))).toBe("    ok");
    expect(stripAnsi(padToWidth("ok", 6, "left"))).toBe("ok    ");
  });

  test("wrapPlainLines breaks long words and normalizes whitespace cleanly", () => {
    const lines = wrapPlainLines("first second superlongtokenhere end", 12);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(12);
    }
  });

  test("makeAsciiBox generates strict ASCII box chrome free of emojis", () => {
    const box = makeAsciiBox("GOALS", ["[X] 1. Setup SQLite", "[>] 2. Write tests"], 36);
    expect(box[0]!.startsWith("┌─ GOALS ")).toBe(true);
    expect(box[0]!.endsWith("┐")).toBe(true);
    expect(box[box.length - 1]!.startsWith("└")).toBe(true);
    expect(box[box.length - 1]!.endsWith("┘")).toBe(true);
    for (const row of box) {
      expect(visibleWidth(row)).toBe(36);
      expect(hasEmoji(row)).toBe(false);
    }
  });

  test("hasEmoji and stripEmojis catch and sanitize Unicode emojis while preserving ASCII/stars", () => {
    expect(hasEmoji("[>] Running * ✦ ★ ┌─┐")).toBe(false);
    expect(hasEmoji("⚡ Done 🌱")).toBe(true);
    expect(stripEmojis("⚡ Running tests 🌱")).toBe("Running tests");
  });
});

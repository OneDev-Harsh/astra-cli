import { describe, expect, test } from "bun:test";
import chalk from "chalk";
import { truncateAnsi, withSpinner, withSpinnerPaused } from "./spinner";

function stripAnsi(s: string): string {
    return s.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function captureStdout(isTTY: boolean, cols = 80) {
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    const origTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const origCols = Object.getOwnPropertyDescriptor(process.stdout, "columns");

    Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
    Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
    }) as typeof process.stdout.write;

    const restore = () => {
        process.stdout.write = origWrite;
        if (origTTY) Object.defineProperty(process.stdout, "isTTY", origTTY);
        else delete (process.stdout as any).isTTY;
        if (origCols) Object.defineProperty(process.stdout, "columns", origCols);
        else delete (process.stdout as any).columns;
    };

    return { writes, restore };
}

describe("truncateAnsi", () => {
    test("counts only visible columns and appends reset when truncated", () => {
        const styled = `${chalk.bold.magenta("»»»•«")} ${chalk.white("Agent is working on your task...")}`;
        const result = truncateAnsi(styled, 15);
        expect(stripAnsi(result)).toBe("»»»•« Agent is ");
        expect(result.endsWith("\u001B[0m")).toBe(true);
    });

    test("never splits an ANSI escape sequence when maxCols is smaller than sequence length", () => {
        const styled = "\u001B[38;2;167;139;250mHello World\u001B[39m";
        const result = truncateAnsi(styled, 5);
        expect(result).toBe("\u001B[38;2;167;139;250mHello\u001B[0m");
    });

    test("preserves full string without extra reset when within column budget", () => {
        const styled = "\u001B[32mOK\u001B[39m";
        expect(truncateAnsi(styled, 10)).toBe(styled);
    });

    test("accounts for wide emoji glyphs without splitting surrogate pairs", () => {
        const s = "⦾🪶   Agent";
        const result = truncateAnsi(s, 4);
        // ⦾ (1) + 🪶 (2) + " " (1) = 4 columns
        expect(result).toBe("⦾🪶 \u001B[0m");
    });
});

describe("withSpinner streaming behavior", () => {
    test("streams chunks verbatim without cursor save/restore or interleaved spinner frames in TTY", async () => {
        const cap = captureStdout(true, 100);
        try {
            await withSpinner({ message: "Agent is working on your task...", doneMessage: "done" }, async (ctx) => {
                // Allow initial spinner loop ticks before streaming starts
                await new Promise((r) => setTimeout(r, 120));

                const chunks = ["| **Visual", " Studio Code.l", "nk** |", " Shortcut |\n", "| **bo", "ok** | File |"];
                for (const c of chunks) {
                    ctx.writeStreamChunk(c);
                    // Wait longer than spinner metabolic tick interval between chunks
                    await new Promise((r) => setTimeout(r, 85));
                }
                ctx.updateTokens({ inputTokens: 100, outputTokens: 25 });
                ctx.logStep("");
            });

            const fullOutput = cap.writes.join("");
            // Must never emit SCO save/restore sequences (\u001B[s / \u001B[u)
            expect(fullOutput).not.toContain("\u001B[s");
            expect(fullOutput).not.toContain("\u001B[u");

            // Streamed chunks must appear contiguously in order without spinner interference
            expect(fullOutput).toContain("| **Visual Studio Code.lnk** | Shortcut |\n| **book** | File |");
            // Since last chunk did not end with \n, a newline must separate it from summary/done line
            expect(fullOutput).toContain("| **book** | File |\n");
            // Cursor must be restored at end
            expect(fullOutput.endsWith("\u001B[?25h") || fullOutput.includes("\u001B[?25h")).toBe(true);
        } finally {
            cap.restore();
        }
    });

    test("resumes spinner on logStep after streaming text", async () => {
        const cap = captureStdout(true, 100);
        try {
            await withSpinner({ message: "Working...", doneMessage: "done" }, async (ctx) => {
                ctx.writeStreamChunk("Checking files...");
                ctx.logStep("  ➔ Executed: list_files");
                await new Promise((r) => setTimeout(r, 90));
                ctx.writeStreamChunk("All good.\n");
                ctx.logStep("");
            });

            const fullOutput = cap.writes.join("");
            expect(fullOutput).toContain("Checking files...\n  ➔ Executed: list_files\n");
            expect(fullOutput).toContain("All good.\n");
            expect(fullOutput).not.toContain("\u001B[s");
        } finally {
            cap.restore();
        }
    });

    test("incrementOutputChunk updates telemetry without triggering save/restore cursor sequences", async () => {
        const cap = captureStdout(true, 120);
        try {
            await withSpinner({ message: "Multi-agent...", doneMessage: "done" }, async (ctx) => {
                ctx.incrementOutputChunk();
                ctx.incrementOutputChunk();
                await new Promise((r) => setTimeout(r, 170));
                ctx.updateTokens({ inputTokens: 50, outputTokens: 10 });
            });

            const fullOutput = cap.writes.join("");
            expect(fullOutput).not.toContain("\u001B[s");
            expect(fullOutput).not.toContain("\u001B[u");
            expect(stripAnsi(fullOutput)).toContain("↓2 ●");
        } finally {
            cap.restore();
        }
    });

    test("pauses parent spinner during nested withSpinner and withSpinnerPaused", async () => {
        const cap = captureStdout(true, 100);
        try {
            await withSpinner({ message: "Outer task", doneMessage: "done" }, async () => {
                await withSpinner({ message: "Inner task", doneMessage: "inner done" }, async () => {
                    await new Promise((r) => setTimeout(r, 60));
                });
                await withSpinnerPaused(async () => {
                    const beforeLen = cap.writes.length;
                    await new Promise((r) => setTimeout(r, 100));
                    // Outer spinner must remain completely silent while paused
                    expect(cap.writes.length).toBe(beforeLen);
                });
            });

            const clean = stripAnsi(cap.writes.join(""));
            expect(clean).toContain("Inner task — inner done");
            expect(clean).toContain("Outer task — done");
        } finally {
            cap.restore();
        }
    });

    test("non-TTY mode omits cursor/erase ANSI control sequences", async () => {
        const cap = captureStdout(false, 80);
        try {
            await withSpinner({ message: "Piped task", doneMessage: "done" }, async (ctx) => {
                await new Promise((r) => setTimeout(r, 80));
                ctx.writeStreamChunk("Hello\nWorld");
                ctx.updateTokens({ inputTokens: 10, outputTokens: 5 });
                ctx.logStep("");
            });

            const fullOutput = cap.writes.join("");
            expect(fullOutput).not.toContain("\u001B[?25l");
            expect(fullOutput).not.toContain("\u001B[?25h");
            expect(fullOutput).not.toContain("\r\u001B[K");
            expect(fullOutput).toContain("Hello\nWorld\n");
        } finally {
            cap.restore();
        }
    });
});

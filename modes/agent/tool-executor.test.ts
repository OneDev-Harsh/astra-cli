import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { ActionTracker } from "./action-tracker";
import { ToolExecutor } from "./tool-executor";
import { defaultAgentConfig } from "./types";
import { createAgentTools } from "./agent-tools";
import { ActionHistoryManager } from "../../session/action-history";

describe("ToolExecutor staging, safety, and tools", () => {
    let tmpDir: string;
    let tracker: ActionTracker;
    let executor: ToolExecutor;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-exec-test-"));
        fs.writeFileSync(path.join(tmpDir, "existing.txt"), "alpha\nbeta\nalpha\n", "utf8");
        fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=123\n", "utf8");
        fs.writeFileSync(path.join(tmpDir, ".env.example"), "SECRET=changeme\n", "utf8");
        fs.writeFileSync(path.join(tmpDir, "debug.log"), "log entry\n", "utf8");

        tracker = new ActionTracker();
        const cfg = defaultAgentConfig();
        cfg.codebasePath = tmpDir;
        executor = new ToolExecutor(tracker, cfg);
    });

    afterEach(async () => {
        // Detached background child on Windows may hold tmpDir as cwd briefly after exiting
        for (let attempt = 0; attempt < 15; attempt++) {
            try {
                fs.rmSync(tmpDir, { recursive: true, force: true });
                break;
            } catch (err: any) {
                if ((err?.code === "EBUSY" || err?.code === "EPERM") && attempt < 14) {
                    await new Promise((r) => setTimeout(r, 50));
                    continue;
                }
                throw err;
            }
        }
    });

    test("readFile and readMultipleFiles reflect staged overlay creations, edits, and deletions", () => {
        executor.createFile("new.ts", "export const x = 1;\n");
        expect(executor.readFile("new.ts")).toBe("export const x = 1;\n");
        expect(executor.readMultipleFiles(["new.ts", "existing.txt"])["new.ts"]).toBe("export const x = 1;\n");

        executor.replaceInFile("existing.txt", "beta", "BETA");
        expect(executor.readFile("existing.txt")).toBe("alpha\nBETA\nalpha\n");

        executor.deleteFile("existing.txt");
        expect(() => executor.readFile("existing.txt")).toThrow(/File not found/);
    });

    test("createFile rejects creating a file already staged in overlay", () => {
        executor.createFile("staged.ts", "v1");
        expect(() => executor.createFile("staged.ts", "v2")).toThrow(/already exists/);
    });

    test("replaceInFile rejects empty search string and supports replaceAll", () => {
        expect(() => executor.replaceInFile("existing.txt", "", "x")).toThrow(/cannot be empty/);
        executor.replaceInFile("existing.txt", "alpha", "OMEGA", true);
        expect(executor.readFile("existing.txt")).toBe("OMEGA\nbeta\nOMEGA\n");
    });

    test("discardStagedPath rebuilds remaining non-rejected staged state", () => {
        const a1 = tracker.log({
            type: "file_modify",
            path: "existing.txt",
            details: { before: "alpha\nbeta\nalpha\n", after: "step1" },
            status: "approved",
        });
        expect(a1.id).toBeDefined();
        executor.replaceInFile("existing.txt", "beta", "step2");
        const pending = tracker.getPendingMutationsForPath("existing.txt");
        for (const p of pending) tracker.updateStatus(p.id, "rejected", false);

        executor.discardStagedPath("existing.txt");
        expect(executor.getEffectiveText("existing.txt")).toBe("step1");
    });

    test("excluded permits .env.example while blocking .env and *.log", () => {
        expect(executor.readFile(".env.example")).toBe("SECRET=changeme\n");
        expect(() => executor.readFile(".env")).toThrow(/excluded by policy/);
        expect(() => executor.readFile("debug.log")).toThrow(/excluded by policy/);
    });

    test("searchFiles on a single file respects pattern and content_contains", () => {
        expect(executor.searchFiles("existing.txt", "*.ts")).toBe("(no matches)");
        expect(executor.searchFiles("existing.txt", "*.txt", "missing")).toBe("(no matches)");
        expect(executor.searchFiles("existing.txt", "*.txt", "beta")).toBe("existing.txt");
    });

    test("analyzeCodebase enforces excluded paths", () => {
        expect(() => executor.analyzeCodebase(".env")).toThrow(/excluded by policy/);
    });

    test("skillRoots discovers built-in .skills SKILL.md files", () => {
        const skills = executor.listSkills();
        expect(skills).toContain("SKILL.md");
    });

    test("shell commands honor allowShellExecution and runBackgroundCommand does not queue pending sync re-run", async () => {
        const roCfg = defaultAgentConfig();
        roCfg.codebasePath = tmpDir;
        roCfg.tools.allowShellExecution = false;
        const roExec = new ToolExecutor(new ActionTracker(), roCfg);
        expect(() => roExec.runCommand("echo hi")).toThrow(/Shell execution disabled/);
        expect(() => roExec.runTests()).toThrow(/Shell execution disabled/);

        const msg = executor.runBackgroundCommand({
            command: process.platform === "win32" ? "cmd /c exit 0" : "true",
            cwd: ".",
        });
        expect(msg).toContain("Background process started");
        expect(tracker.getPendingMutations().length).toBe(0);
        await new Promise((r) => setTimeout(r, 150));
    });

    test("createAgentTools exposes full executor toolset", () => {
        const tools = createAgentTools(executor);
        for (const name of [
            "read_file", "create_file", "modify_file", "delete_file", "create_folder",
            "list_files", "search_files", "analyze_codebase", "read_multiple_files",
            "grep", "replace_in_file", "append_to_file", "insert_at_line",
            "run_command", "run_background_command", "execute_shell",
            "run_tests", "run_test_file", "lint_project", "format_project",
            "git_status", "git_diff", "git_log", "read_package_json", "detect_framework",
            "show_pending_changes", "discard_changes", "list_skills", "read_skill",
            "create_plan", "get_plan", "web_search", "fetch_url",
        ]) {
            expect(name in tools).toBe(true);
        }
    });

    test("ActionHistoryManager deduplicates repeated action ids within the same session", async () => {
        const prevConfigDir = process.env.ASTRA_CONFIG_DIR;
        process.env.ASTRA_CONFIG_DIR = tmpDir;
        try {
            const fakeAction = {
                id: `dedupe_test_${Date.now()}`,
                timestamp: new Date(),
                type: "file_create" as const,
                path: "a.ts",
                details: { after: "ok" },
                status: "approved" as const,
            };
            const sid = `sess_dedupe_${Date.now()}`;
            await ActionHistoryManager.recordGlobalActions(sid, tmpDir, [fakeAction]);
            await ActionHistoryManager.recordGlobalActions(sid, tmpDir, [fakeAction]);
            const history = await ActionHistoryManager.getGlobalHistory(200);
            const matches = history.filter((h) => h.sessionId === sid && h.action.id === fakeAction.id);
            expect(matches.length).toBe(1);
        } finally {
            if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
            else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
        }
    });
});

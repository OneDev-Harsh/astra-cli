import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { ActionTracker } from "./action-tracker";
import { ToolExecutor } from "./tool-executor";
import { defaultAgentConfig } from "./types";
import { createAgentTools } from "./agent-tools";
import { ActionHistoryManager } from "../../session/action-history";
import { _resetSessionStoreCache } from "../../session/store";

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
        _resetSessionStoreCache();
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
        await expect(roExec.runCommand("echo hi")).rejects.toThrow(/Shell execution disabled/);
        await expect(roExec.runTests()).rejects.toThrow(/Shell execution disabled/);

        const bgTracker = new ActionTracker();
        const bgCfg = defaultAgentConfig();
        bgCfg.codebasePath = tmpDir;
        const bgExec = new ToolExecutor(bgTracker, bgCfg, {
            approveShellCommand: async () => "allow_once",
        });

        const msg = await bgExec.runBackgroundCommand({
            command: process.platform === "win32" ? "cmd /c exit 0" : "true",
            cwd: ".",
        });
        expect(msg).toContain("Background process started");
        expect(bgTracker.getPendingMutations().length).toBe(0);
        await new Promise((r) => setTimeout(r, 150));
    });

    test("shell commands enforce shellPolicy, allow_once, allow_session caching, deny logging, and fail-closed defaults", async () => {
        const echoCmd = process.platform === "win32" ? "cmd /c echo ok-shell" : "node -e \"console.log('ok-shell')\"";

        // 1. Default fail-closed without an approver on mutating command
        const deniedRes = await executor.runCommand(echoCmd);
        expect(deniedRes.denied).toBe(true);
        expect(deniedRes.exitCode).toBe(1);
        expect(deniedRes.stderr).toContain("denied");
        expect(tracker.getActions().some((a) => a.type === "tool_execute" && a.status === "rejected")).toBe(true);

        // 2. Read-only command succeeds without invoking approveShellCommand
        let calls = 0;
        const seqCfg = defaultAgentConfig();
        seqCfg.codebasePath = tmpDir;
        const seqTracker = new ActionTracker();
        const seqExec = new ToolExecutor(seqTracker, seqCfg, {
            shellPolicy: "ask",
            approveShellCommand: async () => {
                calls++;
                return "allow_once";
            },
        });
        const roCheck = await seqExec.runCommand("bun --version");
        expect(roCheck.exitCode).toBe(0);
        expect(calls).toBe(0);

        // 3. allow_once prompts each time; allow_session caches ONLY that exact normalized command
        let sessionCalls: string[] = [];
        const cachedExec = new ToolExecutor(new ActionTracker(), seqCfg, {
            shellPolicy: "ask",
            approveShellCommand: async (req) => {
                sessionCalls.push(req.command);
                return req.command.includes("cache-me") ? "allow_session" : "allow_once";
            },
        });
        const onceCmd = process.platform === "win32" ? "cmd /c echo once-only" : "node -e \"console.log('once-only')\"";
        const cacheCmd = process.platform === "win32" ? "cmd /c echo cache-me" : "node -e \"console.log('cache-me')\"";

        await cachedExec.runCommand(onceCmd);
        await cachedExec.runCommand(onceCmd);
        expect(sessionCalls.filter((c) => c === onceCmd)).toHaveLength(2);

        const c1 = await cachedExec.runCommand(cacheCmd);
        const c2 = await cachedExec.runCommand(cacheCmd);
        expect(c1.stdout).toContain("cache-me");
        expect(c2.stdout).toContain("cache-me");
        expect(sessionCalls.filter((c) => c === cacheCmd)).toHaveLength(1);

        // 4. User deny logs rejected action cleanly and blocks background process too
        const denyTracker = new ActionTracker();
        const denyExec = new ToolExecutor(denyTracker, seqCfg, {
            shellPolicy: "ask",
            approveShellCommand: async () => "deny",
        });
        const denyBg = await denyExec.runBackgroundCommand({ command: cacheCmd });
        expect(denyBg).toContain("denied by user");
        expect(denyTracker.getActions().some((a) => a.status === "rejected")).toBe(true);

        // 5. allow-readonly rejects mutating command without prompting; allow-all permits safe non-blocked command
        let readonlyPrompts = 0;
        const roPolicyExec = new ToolExecutor(new ActionTracker(), seqCfg, {
            shellPolicy: "allow-readonly",
            approveShellCommand: async () => {
                readonlyPrompts++;
                return "allow_once";
            },
        });
        const roBlocked = await roPolicyExec.runCommand(echoCmd);
        expect(roBlocked.denied).toBe(true);
        expect(readonlyPrompts).toBe(0);

        const allowAllExec = new ToolExecutor(new ActionTracker(), seqCfg, {
            shellPolicy: "allow-all",
        });
        const allOk = await allowAllExec.runCommand(echoCmd);
        expect(allOk.exitCode).toBe(0);
        expect(allOk.stdout).toContain("ok-shell");
        // Hard-blocked catastrophic command is still denied even under allow-all
        const blockedCat = await allowAllExec.runCommand("rm -rf /");
        expect(blockedCat.denied).toBe(true);
        expect(blockedCat.stderr).toContain("Blocked");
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

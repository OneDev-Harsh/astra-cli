import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

describe("CLI exit / event loop cleanup", () => {
    test("McpProxyManager health-check timer does not keep process alive", () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mcp-test-"));
        try {
            const result = spawnSync(
                "bun",
                [
                    "-e",
                    `import { McpProxyManager } from "./modes/mcp/manager.ts"; McpProxyManager.getInstance();`,
                ],
                {
                    cwd: path.resolve(import.meta.dir, "../.."),
                    env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
                    timeout: 4000,
                    encoding: "utf8",
                },
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });

    test("no-change approval flow + session + shutdown exits promptly without Ctrl+C prompt", () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-exit-test-"));
        try {
            const script = `
                import { ActionTracker } from "./modes/agent/action-tracker.ts";
                import { runApprovalFlow } from "./modes/agent/approval.ts";
                import { BrowserService } from "./modes/agent/browser-service.ts";
                import { McpProxyManager } from "./modes/mcp/manager.ts";
                import { beginSession, endSession, flushSessionStore } from "./session/index.ts";

                McpProxyManager.getInstance();
                const { entry } = beginSession({ workspacePath: process.cwd(), mode: "agent", goal: "inspect" });
                const tracker = new ActionTracker();
                const ok = await runApprovalFlow(tracker);
                if (!ok) {
                    await endSession(entry.id, tracker, "done");
                }
                await BrowserService.getInstance().shutdown();
                await McpProxyManager.getInstance().shutdown();
                flushSessionStore();
            `;
            const result = spawnSync("bun", ["-e", script], {
                cwd: path.resolve(import.meta.dir, "../.."),
                env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
                timeout: 5000,
                encoding: "utf8",
            });
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(result.stdout).toContain("No staged file, folder or shell changes to review.");
            expect(result.stdout).not.toContain("Press 'CTRL+C' to exit");
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });
});

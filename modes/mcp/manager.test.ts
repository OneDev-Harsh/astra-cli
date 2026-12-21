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
            const start = Date.now();
            const result = spawnSync("bun", ["-e", script], {
                cwd: path.resolve(import.meta.dir, "../.."),
                env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
                timeout: 5000,
                encoding: "utf8",
            });
            const elapsedMs = Date.now() - start;
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(elapsedMs).toBeLessThan(2000);
            expect(result.stdout).toContain("No staged file, folder or shell changes to review.");
            expect(result.stdout).not.toContain("Press 'CTRL+C' to exit");
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });

    test("connects to real stdio MCP server, assembles tools with inputSchema, executes, and shuts down cleanly", async () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mcp-e2e-"));
        const prevConfigDir = process.env.ASTRA_CONFIG_DIR;
        process.env.ASTRA_CONFIG_DIR = path.join(tmpHome, ".astra");

        const { McpProxyManager } = await import("./manager");
        McpProxyManager.resetInstance();

        const serverInline = `
            import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
            import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
            import { z } from "zod";

            const server = new McpServer({ name: "mock-echo", version: "1.0.0" });
            server.tool("echo_upper", "Uppercase a string", { text: z.string() }, async ({ text }) => ({
                content: [{ type: "text", text: text.toUpperCase() }],
            }));

            const transport = new StdioServerTransport();
            await server.connect(transport);
        `;

        const mgr = McpProxyManager.getInstance();
        try {
            const regMsg = await mgr.addServer("mock", {
                command: "bun",
                args: ["-e", serverInline],
            });
            expect(regMsg).toContain("Successfully registered");

            const assembled = await mgr.getAssembledTools();
            const echoTool = assembled["mock__echo_upper"];
            expect(echoTool).toBeDefined();
            expect(echoTool.inputSchema).toBeDefined();
            expect(typeof echoTool.execute).toBe("function");

            const res1 = await echoTool.execute({ text: "hello astra" });
            expect(res1.content[0].text).toBe("HELLO ASTRA");

            const res2 = await mgr.executeTool("mock", "echo_upper", { text: "direct call" });
            expect(res2.content[0].text).toBe("DIRECT CALL");

            const servers = mgr.listServers();
            expect(servers[0]?.executionCount).toBe(2);
        } finally {
            await mgr.shutdown();
            McpProxyManager.resetInstance();
            if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
            else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
            fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    }, 15000);
});

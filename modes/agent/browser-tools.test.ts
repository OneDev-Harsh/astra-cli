import { describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
    createNativeBrowserTools,
    normalizeUrl,
    parseSelector,
    resolveBrowserFilePath,
    validateKey,
} from "./browser-tools";
import { CdpConnection, CdpPage } from "./cdp-browser";
import {
    BROWSER_AUTOMATION_INSTRUCTION,
    CORE_BROWSER_TOOL_NAMES,
    filterToolsForProfile,
    getLocalToolProfileNotice,
    isBrowserAutomationRequest,
} from "../stream-helpers.ts";
import type { ResolvedProviderConfig } from "../../ai/providers/types.ts";

describe("browser-tools helpers", () => {
    test("normalizeUrl adds appropriate schemes", () => {
        expect(normalizeUrl("localhost:3000")).toBe("http://localhost:3000");
        expect(normalizeUrl("127.0.0.1:8080/test")).toBe("http://127.0.0.1:8080/test");
        expect(normalizeUrl("example.com")).toBe("https://example.com");
        expect(normalizeUrl("https://astra.dev")).toBe("https://astra.dev");
        expect(normalizeUrl("file:///tmp/a.html")).toBe("file:///tmp/a.html");
    });

    test("resolveBrowserFilePath resolves inside workspace and blocks escapes", () => {
        const root = path.resolve(process.cwd());
        expect(resolveBrowserFilePath("shot.png", root)).toBe(path.join(root, "shot.png"));
        expect(() => resolveBrowserFilePath("../outside.png", root)).toThrow(/outside workspace/);
        expect(() => resolveBrowserFilePath(path.resolve(root, "..", "escape.png"), root)).toThrow(/outside workspace/);
    });

    test("parseSelector handles role, text, aria with escaping, xpath, and CSS", () => {
        expect(parseSelector('xpath=//div[@id="app"]')).toBe('xpath=//div[@id="app"]');
        expect(parseSelector('role=button[name="Sign In"]')).toBe('role=button[name="Sign In"]');
        expect(parseSelector("role=button[name='Sign In']")).toBe('role=button[name="Sign In"]');
        expect(parseSelector('text="Click Here"')).toBe("text=Click Here");
        expect(parseSelector('aria=Search "Docs"')).toBe('[aria-label="Search \\"Docs\\""]');
        expect(parseSelector("#submit-btn")).toBe("#submit-btn");
    });

    test("validateKey accepts uppercase, punctuation, space, and key combos", () => {
        expect(validateKey("Enter")).toBe("Enter");
        expect(validateKey("A")).toBe("A");
        expect(validateKey("Shift+A")).toBe("Shift+A");
        expect(validateKey("Control+a")).toBe("Control+a");
        expect(validateKey(".")).toBe(".");
        expect(validateKey(" ")).toBe(" ");
        expect(validateKey("Control++")).toBe("Control++");
        expect(() => validateKey("")).toThrow();
        expect(() => validateKey("NotARealKeyName")).toThrow(/Invalid key/);
    });

    test("isBrowserAutomationRequest triggers browser tools on demand without catching source filenames", () => {
        expect(isBrowserAutomationRequest("use browser automation tools to check example.com")).toBe(true);
        expect(isBrowserAutomationRequest("open youtube and play a song")).toBe(true);
        expect(isBrowserAutomationRequest("can you visit https://example.com and click login?")).toBe(true);
        expect(isBrowserAutomationRequest("take a screenshot of localhost:3000")).toBe(true);

        expect(isBrowserAutomationRequest("explain modes/agent/browser-tools.ts")).toBe(false);
        expect(isBrowserAutomationRequest("fix auth.ts and run bun test")).toBe(false);
        expect(isBrowserAutomationRequest("build a landing page with dark mode")).toBe(false);
    });

    test("filterToolsForProfile keeps essential browser tools on browser requests in core mode and all tools in full mode", () => {
        const allTools = {
            read_file: { execute: async () => "ok" },
            ...createNativeBrowserTools(),
        };
        const coreCfg: ResolvedProviderConfig = {
            provider: "ollama",
            backend: "ollama",
            modelId: "qwen3.5:9b",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "local",
            timeoutMs: 120_000,
            thinking: "auto",
            structuredOutputs: false,
            toolProfile: "auto",
            resolvedToolProfile: "core",
        };

        const codingOnly = filterToolsForProfile(allTools, coreCfg, { isBrowserRequest: false });
        expect("read_file" in codingOnly).toBe(true);
        expect("browser_navigate" in codingOnly).toBe(false);

        const withBrowser = filterToolsForProfile(allTools, coreCfg, { isBrowserRequest: true });
        for (const name of CORE_BROWSER_TOOL_NAMES) {
            expect(name in withBrowser).toBe(true);
        }
        expect("browser_get_html" in withBrowser).toBe(false);
        expect(getLocalToolProfileNotice(coreCfg, { browserToolsEnabled: true })).toContain(
            "essential browser automation tools enabled",
        );
        expect(BROWSER_AUTOMATION_INSTRUCTION).toContain("browser_navigate");

        const fullCfg: ResolvedProviderConfig = { ...coreCfg, resolvedToolProfile: "full", toolProfile: "full" };
        const fullFiltered = filterToolsForProfile(allTools, fullCfg);
        expect("browser_get_html" in fullFiltered).toBe(true);
        expect(Object.keys(fullFiltered)).toHaveLength(Object.keys(allTools).length);
    });

    test("CdpConnection and CdpPage handle navigation, locator evaluate binding, input, and screenshots over WebSocket", async () => {
        const sentMethods: Array<{ method: string; params: Record<string, unknown> }> = [];

        class MockWebSocket extends EventTarget {
            readyState: number = WebSocket.OPEN;
            constructor() {
                super();
                queueMicrotask(() => this.dispatchEvent(new Event("open")));
            }
            send(raw: string) {
                const msg = JSON.parse(raw) as {
                    id: number;
                    method: string;
                    params?: Record<string, unknown>;
                    sessionId?: string;
                };
                sentMethods.push({ method: msg.method, params: msg.params ?? {} });

                let result: Record<string, unknown> = {};
                if (msg.method === "Page.getFrameTree") {
                    result = { frameTree: { frame: { id: "frame-1", url: "about:blank" } } };
                } else if (msg.method === "Page.navigate") {
                    this.dispatchEvent(
                        new MessageEvent("message", {
                            data: JSON.stringify({
                                method: "Page.domContentEventFired",
                                sessionId: msg.sessionId,
                                params: {},
                            }),
                        }),
                    );
                    result = { frameId: "frame-1" };
                } else if (msg.method === "Runtime.evaluate") {
                    const expr = String(msg.params?.expression ?? "");
                    if (msg.params?.returnByValue === false) {
                        result = { result: { objectId: "obj-1" } };
                    } else if (expr.includes("return { attached:")) {
                        result = { result: { value: { attached: true, visible: true } } };
                    } else if (expr === "window.location.href") {
                        result = { result: { value: "https://example.com/" } };
                    } else if (expr === "document.readyState") {
                        result = { result: { value: "complete" } };
                    } else if (expr === "document.title") {
                        result = { result: { value: "Example Domain" } };
                    }
                } else if (msg.method === "Runtime.callFunctionOn") {
                    const fnDecl = String(msg.params?.functionDeclaration ?? "");
                    // Ensure `this` is bound via wrapper function(__arg) { return (...)(this, __arg); }
                    expect(fnDecl).toContain("(this, __arg)");
                    result = { result: { value: { x: 100, y: 200, w: 50, h: 20 } } };
                } else if (msg.method === "Page.captureScreenshot") {
                    result = { data: Buffer.from("fake-png").toString("base64") };
                }

                queueMicrotask(() => {
                    this.dispatchEvent(
                        new MessageEvent("message", {
                            data: JSON.stringify({ id: msg.id, result }),
                        }),
                    );
                });
            }
            close() {
                this.readyState = WebSocket.CLOSED;
                this.dispatchEvent(new Event("close"));
            }
        }

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-cdp-test-"));
        try {
            const cdp = await CdpConnection.connect(
                "ws://127.0.0.1:9222/devtools/browser/mock",
                2000,
                () => new MockWebSocket() as unknown as WebSocket,
            );
            const page = new CdpPage(cdp, "target-1", "session-1");
            await page.init();

            const resp = await page.goto("https://example.com/", { waitUntil: "domcontentloaded", timeout: 2000 });
            expect(resp?.status()).toBe(200);
            expect(page.url()).toBe("https://example.com/");
            expect(await page.title()).toBe("Example Domain");

            await page.locator("#btn").first().click({ timeout: 2000 });
            expect(sentMethods.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mousePressed")).toBe(true);

            await page.keyboard.press("Control+a");
            expect(sentMethods.some((m) => m.method === "Input.dispatchKeyEvent" && m.params.modifiers === 2)).toBe(true);

            const shotPath = path.join(tmpDir, "out.png");
            await page.screenshot({ path: shotPath, type: "png" });
            expect(fs.readFileSync(shotPath, "utf8")).toBe("fake-png");

            cdp.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

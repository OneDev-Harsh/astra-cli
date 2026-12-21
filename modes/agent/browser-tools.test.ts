import { describe, expect, test } from "bun:test";
import path from "path";
import {
    createNativeBrowserTools,
    normalizeUrl,
    parseSelector,
    resolveBrowserFilePath,
    validateKey,
} from "./browser-tools";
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
});

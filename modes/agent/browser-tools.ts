/// <reference lib="dom" />
import fs from "fs";
import path from "path";
import { tool } from "ai";
import { z } from "zod";
import { BrowserService, type BrowserPage as Page } from "./browser-service";
import { logAndContinue } from "../../core/logger";

/**
 * Creates a complete, production-grade browser automation toolset.
 *
 * Design principles (inspired by Playwright MCP & Antigravity):
 * • Every tool is self-healing — it recovers from disconnected browsers,
 * closed pages, and stale selectors automatically.
 * • Tools never throw to the AI — they return descriptive error strings
 * so the agent can decide what to do next.
 * • Selectors are flexible: CSS, text=, aria=, or xpath= prefixes.
 * • Actions wait for stability before returning (no flaky race conditions).
 * • Screenshots, downloads, and multi-tab operations are first-class.
 */
/**
 * Normalize a URL — add https:// if no protocol is present.
 * Handles edge cases like "localhost:3000", "127.0.0.1:8080", etc.
 */
export function normalizeUrl(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) throw new Error("URL cannot be empty.");

    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (/^file:\/\//i.test(trimmed)) return trimmed;

    if (/^localhost/i.test(trimmed) || /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(trimmed)) {
        return `http://${trimmed}`;
    }

    return `https://${trimmed}`;
}

/**
 * Resolve a screenshot output path safely within the active workspace root.
 */
export function resolveBrowserFilePath(filePath: string, workspaceRoot = process.cwd()): string {
    const root = path.resolve(workspaceRoot);
    const abs = path.isAbsolute(filePath)
        ? path.resolve(filePath)
        : path.resolve(root, filePath);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Security Exception: Screenshot path is outside workspace: ${filePath}`);
    }
    return abs;
}

/**
 * Parse a selector string into a Playwright-compatible selector.
 */
export function parseSelector(raw: string): string {
    const trimmed = raw.trim();

    if (trimmed.startsWith("xpath=")) {
        return trimmed;
    }

    const roleMatch = trimmed.match(/^role\s*=\s*([\w-]+)(?:\[name=(?:"([^"]+)"|'([^']+)')\])?$/i);
    if (roleMatch) {
        const role = roleMatch[1];
        const name = roleMatch[2] ?? roleMatch[3];
        if (name !== undefined) {
            const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
            return `role=${role}[name="${escaped}"]`;
        }
        return `role=${role}`;
    }

    const textMatch = trimmed.match(/^text\s*=\s*(?:"([\s\S]+)"|'([\s\S]+)'|(.+))$/i);
    if (textMatch) {
        const val = textMatch[1] ?? textMatch[2] ?? textMatch[3] ?? "";
        return `text=${val}`;
    }

    const ariaMatch = trimmed.match(/^aria\s*=\s*(?:"([\s\S]+)"|'([\s\S]+)'|(.+))$/i);
    if (ariaMatch) {
        const val = (ariaMatch[1] ?? ariaMatch[2] ?? ariaMatch[3] ?? "")
            .replace(/\\/g, "\\\\")
            .replace(/"/g, '\\"');
        return `[aria-label="${val}"]`;
    }

    return trimmed;
}

const NAMED_PLAYWRIGHT_KEYS = new Set([
    "Enter", "Tab", "Escape", "Backspace", "Delete", "Insert", "CapsLock",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Home", "End", "PageUp", "PageDown",
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
    "Shift", "Control", "Alt", "Meta", "Space", "ControlOrMeta",
    "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4",
    "Numpad5", "Numpad6", "Numpad7", "Numpad8", "Numpad9",
    "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide",
    "NumpadDecimal", "NumpadEnter",
    "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight",
    "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash",
]);

/**
 * Validate a Playwright keyboard key or key combination.
 * Supports single keys ("Enter", "A", "."), named keys, and combos ("Control+a", "Shift+A").
 */
export function validateKey(key: string): string {
    if (!key) {
        throw new Error("Key cannot be empty.");
    }

    // Special case for single space or literal "+"
    if (key === " " || key === "+") return key;

    // Split combos carefully so trailing "+" (e.g., "Control++") works too
    const parts: string[] = [];
    if (key.endsWith("++")) {
        parts.push(...key.slice(0, -2).split("+").filter(Boolean), "+");
    } else {
        parts.push(...key.split("+"));
    }

    if (parts.length === 0 || parts.some((p) => p.length === 0)) {
        throw new Error(
            `Invalid key "${key}". Must be a valid Playwright key name (e.g. Enter, Tab, a, A) or combo (e.g. Control+a).`,
        );
    }

    for (const part of parts) {
        const isSinglePrintable = part.length === 1 && /^[\x20-\x7e]$/.test(part);
        if (!isSinglePrintable && !NAMED_PLAYWRIGHT_KEYS.has(part)) {
            throw new Error(
                `Invalid key "${part}" in "${key}". Must be a valid Playwright key name ` +
                `(e.g. Enter, Tab, Escape, ArrowDown) or combo (e.g. Control+a, Shift+Enter).`,
            );
        }
    }
    return key;
}

export function createNativeBrowserTools() {
    const browserService = BrowserService.getInstance();

    // ── Helpers ─────────────────────────────────────────────────────────

    /**
     * Ensure the parent directory of a file path exists.
     */
    function ensureParentDir(filePath: string): void {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    /**
     * Robust click helper — tries Playwright's click first, then falls back
     * to dispatchEvent if the element is obscured.
     */
    async function robustClick(page: Page, selector: string, timeout = 10_000): Promise<void> {
        const locator = page.locator(selector).first();

        // Wait for element to be visible and stable
        await locator.waitFor({ state: "visible", timeout });

        // Try the standard Playwright click (handles scrolling into view)
        try {
            await locator.click({ timeout: 5_000 });
            return;
        } catch {
            // Fallback: force click via dispatchEvent
        }

        // Fallback: dispatch a full mouse event sequence
        await locator.evaluate((el: Element) => {
            const rect = (el as HTMLElement).getBoundingClientRect();
            const x = rect.x + rect.width / 2;
            const y = rect.y + rect.height / 2;
            const opts: MouseEventInit = { bubbles: true, cancelable: true, clientX: x, clientY: y };

            el.dispatchEvent(new MouseEvent("mouseenter", opts));
            el.dispatchEvent(new MouseEvent("mouseover", opts));
            el.dispatchEvent(new MouseEvent("mousedown", opts));
            el.dispatchEvent(new MouseEvent("mouseup", opts));
            el.dispatchEvent(new MouseEvent("click", opts));
        });
    }

    /**
     * Robust type helper — clears the field and types text.
     * Uses Playwright's fill() which handles clearing internally,
     * then dispatches native events as a React/Vue fallback.
     */
    async function robustType(page: Page, selector: string, text: string, timeout = 10_000): Promise<void> {
        const locator = page.locator(selector).first();

        // Wait for element to be visible and interactable
        await locator.waitFor({ state: "visible", timeout });

        // fill() internally clears the field, focuses it, and sets the value.
        // No need for manual dblclick+Backspace which only selects one word.
        await locator.fill(text);

        // Dispatch native events only on standard HTML inputs/textareas (avoids
        // TypeError: Illegal invocation on contenteditable divs).
        await locator.evaluate((el: Element, value: string) => {
            if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) {
                return;
            }
            const setter = el instanceof HTMLTextAreaElement
                ? Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
                : Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
            if (setter && el.value !== value) {
                setter.call(el, value);
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }, text);
    }

    // ── Tools ───────────────────────────────────────────────────────────

    return {
        // ═══════════════════════════════════════════════════════════════════
        // NAVIGATION
        // ═══════════════════════════════════════════════════════════════════

        browser_navigate: tool({
            description: "Open a URL in the browser and safely wait for completion layout initialization.",
            inputSchema: z.object({
                url: z.string().min(1).describe("Absolute HTTP or HTTPS URL to navigate to"),
            }),
            execute: async ({ url }) => {
                try {
                    const normalizedUrl = normalizeUrl(url);
                    const page = await browserService.getPage();

                    const response = await page.goto(normalizedUrl, {
                        waitUntil: "domcontentloaded",
                        timeout: 30_000,
                    });

                    // Allow immediate client hydration without stalling 15s on heavy third-party assets
                    await page.waitForLoadState("load", { timeout: 4_000 }).catch(() => {});
                    await page.waitForTimeout(400).catch(() => {});

                    const status = response?.status() ?? 0;
                    const finalUrl = page.url();
                    const title = await page.title().catch(() => "(unknown)");

                    return [
                        `✅ Navigated successfully`,
                        `URL: ${finalUrl}`,
                        `Title: ${title || "(loading)"}`,
                        `Status: ${status || "(local/file)"}`,
                    ].join("\n");
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-navigate", error, { url });
                    return `❌ Navigation failed: ${msg}`;
                }
            },
        }),

        browser_go_back: tool({
            description: "Go back to the previous page in browser history.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    const page = await browserService.getPage();
                    await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
                    await page.waitForTimeout(300).catch(() => {});
                    return `⬅️ Went back. Now on: ${page.url()}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-go-back", error);
                    return `❌ Go back failed: ${msg}`;
                }
            },
        }),

        browser_go_forward: tool({
            description: "Go forward to the next page in browser history.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    const page = await browserService.getPage();
                    await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
                    await page.waitForTimeout(300).catch(() => {});
                    return `➡️ Went forward. Now on: ${page.url()}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-go-forward", error);
                    return `❌ Go forward failed: ${msg}`;
                }
            },
        }),

        browser_reload: tool({
            description: "Reload the current page.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    const page = await browserService.getPage();
                    await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
                    await page.waitForTimeout(300).catch(() => {});
                    return `🔄 Reloaded. Now on: ${page.url()}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-reload", error);
                    return `❌ Reload failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // SNAPSHOT & INSPECTION
        // ═══════════════════════════════════════════════════════════════════

        browser_snapshot: tool({
            description:
                "Get a structured snapshot of interactive elements on the current page " +
                "(links, buttons, inputs, headings). Use this before clicking to find valid selectors.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    const page = await browserService.getPage();

                    const snapshot = await page.evaluate(() => {
                        const isVisible = (el: Element): boolean => {
                            const htmlEl = el as HTMLElement;
                            if (typeof htmlEl.getBoundingClientRect !== "function") return false;
                            const r = htmlEl.getBoundingClientRect();
                            if (r.width === 0 || r.height === 0) return false;
                            const s = window.getComputedStyle(htmlEl);
                            return (
                                s.display !== "none" &&
                                s.visibility !== "hidden" &&
                                s.opacity !== "0"
                            );
                        };

                        const escAttr = (val: string) =>
                            val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

                        const isUnique = (sel: string): boolean => {
                            try {
                                return document.querySelectorAll(sel).length === 1;
                            } catch {
                                return false;
                            }
                        };

                        const bestSelector = (el: Element): string => {
                            const h = el as HTMLElement;
                            if (h.id) {
                                const idSel = `#${CSS.escape(h.id)}`;
                                if (isUnique(idSel)) return idSel;
                            }
                            const testId = h.getAttribute("data-testid");
                            if (testId) {
                                const sel = `[data-testid="${escAttr(testId)}"]`;
                                if (isUnique(sel)) return sel;
                            }
                            const aria = h.getAttribute("aria-label");
                            if (aria) {
                                const sel = `[aria-label="${escAttr(aria)}"]`;
                                if (isUnique(sel)) return sel;
                            }
                            const name = (h as unknown as HTMLInputElement).name;
                            if (name) {
                                const sel = `${h.tagName.toLowerCase()}[name="${escAttr(name)}"]`;
                                if (isUnique(sel)) return sel;
                            }
                            const rawText = (h.innerText ?? "").trim();
                            if (
                                rawText &&
                                rawText.length <= 40 &&
                                !rawText.includes("\n") &&
                                (h.tagName === "BUTTON" ||
                                    h.tagName === "A" ||
                                    h.getAttribute("role") === "button" ||
                                    h.getAttribute("role") === "link")
                            ) {
                                return `text="${rawText.replace(/"/g, '\\"')}"`;
                            }
                            // Build a parent-anchored CSS path so selectors stay unambiguous
                            const segments: string[] = [];
                            let cur: Element | null = el;
                            for (let depth = 0; cur && depth < 4 && cur !== document.body; depth++) {
                                const tag = cur.tagName.toLowerCase();
                                const curHtml = cur as HTMLElement;
                                if (curHtml.id && depth > 0) {
                                    segments.unshift(`#${CSS.escape(curHtml.id)}`);
                                    break;
                                }
                                const parent: Element | null = cur.parentElement;
                                if (parent) {
                                    const sameTag = Array.from(parent.children).filter(
                                        (c: Element) => c.tagName === cur!.tagName,
                                    );
                                    const idx = sameTag.indexOf(cur) + 1;
                                    segments.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${idx})` : tag);
                                } else {
                                    segments.unshift(tag);
                                }
                                cur = parent;
                            }
                            return segments.join(" > ");
                        };

                        const lines: string[] = [];
                        const seen = new Set<string>();

                        const elements = document.querySelectorAll(
                            "h1,h2,h3,h4,a,button,input,select,textarea,[contenteditable='true'],form,img," +
                            "[role='button'],[role='link'],[role='textbox'],[role='searchbox'],[role='form']",
                        );

                        for (const el of Array.from(elements)) {
                            if (!isVisible(el)) continue;
                            const tag = el.tagName.toLowerCase();
                            const text = ((el as HTMLElement).innerText ?? "").trim().slice(0, 80);
                            const sel = bestSelector(el);
                            let line = "";

                            if (["h1", "h2", "h3", "h4"].includes(tag)) {
                                line = `[${tag.toUpperCase()}] "${text}"`;
                            } else if (tag === "a" || el.getAttribute("role") === "link") {
                                const href = (el as HTMLAnchorElement).href || "";
                                line = `[Link] "${text}" → ${href} | \`${sel}\``;
                            } else if (tag === "button" || el.getAttribute("role") === "button") {
                                const label = text || el.getAttribute("aria-label") || "";
                                line = `[Button] "${label}" | \`${sel}\``;
                            } else if (tag === "input") {
                                const inp = el as HTMLInputElement;
                                line = `[Input:${inp.type}] placeholder="${inp.placeholder}" | \`${sel}\``;
                            } else if (tag === "select") {
                                line = `[Select] | \`${sel}\``;
                            } else if (
                                tag === "textarea" ||
                                el.getAttribute("contenteditable") === "true" ||
                                el.getAttribute("role") === "textbox" ||
                                el.getAttribute("role") === "searchbox"
                            ) {
                                const label = (el as HTMLTextAreaElement).placeholder || el.getAttribute("aria-label") || "";
                                line = `[Textbox] label="${label}" | \`${sel}\``;
                            } else if (tag === "form") {
                                const action = (el as HTMLFormElement).action || "";
                                const method = (el as HTMLFormElement).method || "GET";
                                line = `[Form] method=${method.toUpperCase()} action="${action}" | \`${sel}\``;
                            } else if (tag === "img") {
                                const src = (el as HTMLImageElement).src || "";
                                const alt = (el as HTMLImageElement).alt || "";
                                line = `[Image] alt="${alt}" src="${src.slice(0, 80)}" | \`${sel}\``;
                            }

                            if (line && !seen.has(line)) {
                                seen.add(line);
                                lines.push(line);
                            }
                        }

                        return {
                            title: document.title,
                            url: window.location.href,
                            elements: lines.slice(0, 120),
                        };
                    });

                    return [
                        `📋 Page Snapshot`,
                        `URL: ${snapshot.url}`,
                        `Title: ${snapshot.title}`,
                        "",
                        `Elements (${snapshot.elements.length}):`,
                        snapshot.elements.join("\n") || "(none)",
                    ].join("\n");
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-snapshot", error);
                    return `❌ Snapshot failed: ${msg}`;
                }
            },
        }),

        browser_get_text: tool({
            description: "Get the visible text content of the current page or a specific element.",
            inputSchema: z.object({
                selector: z.string().optional().describe("Optional CSS/text/aria/xpath selector. Omit for full page text."),
            }),
            execute: async ({ selector }) => {
                try {
                    const page = await browserService.getPage();
                    let text: string;
                    if (selector) {
                        const parsedSelector = parseSelector(selector);
                        const locator = page.locator(parsedSelector).first();
                        await locator.waitFor({ state: "attached", timeout: 10_000 });
                        text = await locator.innerText();
                    } else {
                        text = await page.evaluate(() => {
                            const body = document.body;
                            if (!body) return "(no body content)";
                            return body.innerText;
                        });
                    }
                    const cleaned = text.replace(/\n{3,}/g, "\n\n").trim();
                    const truncated = cleaned.length > 8000;
                    const result = cleaned.slice(0, 8000);
                    return truncated
                        ? `${result}\n\n... [truncated, ${cleaned.length} chars total]`
                        : result || "(empty page)";
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-get-text", error, { selector });
                    return `❌ Failed to get page text: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // INTERACTION
        // ═══════════════════════════════════════════════════════════════════

        browser_click: tool({
            description:
                "Click an element by CSS or text selector. " +
                "Supports: `#id`, `.class`, `text=Sign In`, `aria=Search`, `xpath=//div`.",
            inputSchema: z.object({
                selector: z.string().describe("CSS selector, text=, aria=, or xpath= selector"),
            }),
            execute: async ({ selector }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    await robustClick(page, parsedSelector);

                    // Wait for any resulting navigation or DOM updates
                    await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
                    await page.waitForTimeout(300).catch(() => {});

                    return `✅ Clicked: "${selector}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-click", error, { selector });
                    return `❌ Click failed on "${selector}": ${msg}`;
                }
            },
        }),

        browser_type: tool({
            description: "Clear a field and type text into it. Works with React, Vue, and vanilla inputs.",
            inputSchema: z.object({
                selector: z.string().describe("CSS selector for the input field"),
                text: z.string().describe("Text to type"),
            }),
            execute: async ({ selector, text }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    await robustType(page, parsedSelector, text);

                    return `✅ Typed "${text}" into "${selector}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-type", error, { selector });
                    return `❌ Type failed on "${selector}": ${msg}`;
                }
            },
        }),

        browser_press_key: tool({
            description:
                "Press a keyboard key or key combination. " +
                "Single keys: Enter, Tab, Escape, ArrowDown. " +
                "Combos: Control+a, Shift+Enter, Alt+F4.",
            inputSchema: z.object({
                key: z.string().describe("Key name or combo (e.g. 'Enter', 'Control+a', 'Shift+Enter')"),
            }),
            execute: async ({ key }) => {
                try {
                    const validKey = validateKey(key);
                    const page = await browserService.getPage();

                    await page.keyboard.press(validKey);

                    // Brief wait for any resulting navigation or DOM changes
                    await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
                    await page.waitForTimeout(200).catch(() => {});

                    return `✅ Pressed: "${validKey}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-press-key", error, { key });
                    return `❌ Key press failed: ${msg}`;
                }
            },
        }),

        browser_hover: tool({
            description: "Hover over an element to trigger tooltips, dropdowns, or hover effects.",
            inputSchema: z.object({
                selector: z.string().describe("CSS selector or text= selector"),
            }),
            execute: async ({ selector }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    const locator = page.locator(parsedSelector).first();
                    await locator.waitFor({ state: "visible", timeout: 10_000 });
                    await locator.hover();

                    // Wait for hover effects to render
                    await page.waitForTimeout(500).catch(() => {});

                    return `✅ Hovered: "${selector}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-hover", error, { selector });
                    return `❌ Hover failed on "${selector}": ${msg}`;
                }
            },
        }),

        browser_select: tool({
            description: "Select an option from a <select> dropdown by value or label.",
            inputSchema: z.object({
                selector: z.string().describe("CSS selector for the <select> element"),
                value: z.string().describe("Option value or visible label text"),
            }),
            execute: async ({ selector, value }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    const locator = page.locator(parsedSelector).first();
                    await locator.waitFor({ state: "visible", timeout: 10_000 });

                    // Try selecting by value first, then by label
                    try {
                        await locator.selectOption({ value });
                    } catch {
                        await locator.selectOption({ label: value });
                    }

                    // Dispatch change event
                    await locator.evaluate((el: Element) => {
                        el.dispatchEvent(new Event("change", { bubbles: true }));
                    });

                    return `✅ Selected "${value}" in "${selector}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-select", error, { selector, value });
                    return `❌ Select failed on "${selector}": ${msg}`;
                }
            },
        }),

        browser_checkbox: tool({
            description: "Check or uncheck a checkbox or toggle switch.",
            inputSchema: z.object({
                selector: z.string().describe("CSS selector for the checkbox"),
                checked: z.boolean().default(true).describe("True to check, false to uncheck"),
            }),
            execute: async ({ selector, checked }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    const locator = page.locator(parsedSelector).first();
                    await locator.waitFor({ state: "visible", timeout: 10_000 });

                    const isChecked = await locator.isChecked();
                    if (checked !== isChecked) {
                        await locator.click();
                        await page.waitForTimeout(200).catch(() => {});
                    }

                    return `${checked ? "☑️ Checked" : "☐ Unchecked"}: "${selector}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-checkbox", error, { selector, checked });
                    return `❌ Checkbox toggle failed on "${selector}": ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // WAITS
        // ═══════════════════════════════════════════════════════════════════

        browser_wait: tool({
            description: "Wait for a fixed duration in milliseconds.",
            inputSchema: z.object({
                ms: z.number().min(100).max(10_000).default(1500),
            }),
            execute: async ({ ms }) => {
                try {
                    const page = await browserService.getPage();
                    await page.waitForTimeout(ms);
                    return `⏱️ Waited ${ms}ms.`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-wait", error, { ms });
                    return `❌ Wait failed: ${msg}`;
                }
            },
        }),

        browser_wait_for_element: tool({
            description: "Wait until an element appears, disappears, or becomes visible.",
            inputSchema: z.object({
                selector: z.string(),
                state: z.enum(["visible", "hidden", "attached", "detached"]).default("visible").describe(
                    "Wait for the element to reach this state",
                ),
                timeout: z.number().min(500).max(30_000).default(10_000),
            }),
            execute: async ({ selector, state, timeout }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    await page.waitForSelector(parsedSelector, {
                        state,
                        timeout,
                    });

                    return `✅ "${selector}" is now ${state}.`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-wait-for-element", error, { selector, state, timeout });
                    return `❌ Timeout waiting for "${selector}" to be ${state}: ${msg}`;
                }
            },
        }),

        browser_wait_for_url: tool({
            description: "Wait until the page URL matches a pattern (substring or regex).",
            inputSchema: z.object({
                urlPattern: z.string().describe("URL substring or regex pattern to wait for"),
                timeout: z.number().min(1000).max(30_000).default(10_000),
            }),
            execute: async ({ urlPattern, timeout }) => {
                try {
                    const page = await browserService.getPage();
                    await page.waitForURL(
                        (url) => url.toString().includes(urlPattern),
                        { timeout },
                    );
                    return `✅ URL now contains: "${urlPattern}" (actual: ${page.url()})`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-wait-for-url", error, { urlPattern, timeout });
                    return `❌ Timeout waiting for URL containing "${urlPattern}": ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // SCROLLING
        // ═══════════════════════════════════════════════════════════════════

        browser_scroll: tool({
            description: "Scroll the page (positive = down, negative = up).",
            inputSchema: z.object({
                pixels: z.number().describe("Pixels to scroll"),
            }),
            execute: async ({ pixels }) => {
                try {
                    const page = await browserService.getPage();

                    // Clamp to reasonable bounds
                    const clamped = Math.max(-50_000, Math.min(50_000, pixels));

                    await page.evaluate((px) => {
                        window.scrollBy({ top: px, behavior: "smooth" });
                    }, clamped);

                    // Wait for smooth scroll to complete
                    await page.waitForTimeout(500);

                    const direction = clamped > 0 ? "down" : "up";
                    return `📜 Scrolled ${direction} ${Math.abs(clamped)}px.`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-scroll", error, { pixels });
                    return `❌ Scroll failed: ${msg}`;
                }
            },
        }),

        browser_scroll_to_element: tool({
            description: "Scroll until a specific element is visible in the viewport.",
            inputSchema: z.object({
                selector: z.string().describe("CSS selector for the element to scroll to"),
            }),
            execute: async ({ selector }) => {
                try {
                    const parsedSelector = parseSelector(selector);
                    const page = await browserService.getPage();

                    const locator = page.locator(parsedSelector).first();
                    await locator.scrollIntoViewIfNeeded();
                    await page.waitForTimeout(300).catch(() => {});

                    return `📜 Scrolled to: "${selector}"`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-scroll-to-element", error, { selector });
                    return `❌ Scroll to element failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // SCREENSHOTS
        // ═══════════════════════════════════════════════════════════════════

        browser_take_screenshot: tool({
            description: "Take a screenshot of the current viewport or full page.",
            inputSchema: z.object({
                filePath: z.string().optional().describe("Output file path (auto-generated if omitted)"),
                fullPage: z.boolean().default(false).describe("Capture the entire scrollable page, not just the viewport"),
            }),
            execute: async ({ filePath, fullPage }) => {
                try {
                    // Generate a timestamped filename inside workspace root if none provided
                    const effectivePath = filePath || `screenshot-${Date.now()}.png`;
                    const resolvedPath = resolveBrowserFilePath(effectivePath);
                    ensureParentDir(resolvedPath);

                    const page = await browserService.getPage();
                    await page.screenshot({
                        path: resolvedPath,
                        fullPage,
                        type: "png",
                    });

                    return `📸 Screenshot saved: ${resolvedPath}${fullPage ? " (full page)" : " (viewport)"}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-screenshot", error, { filePath });
                    return `❌ Screenshot failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // JAVASCRIPT EVALUATION
        // ═══════════════════════════════════════════════════════════════════

        browser_evaluate: tool({
            description:
                "Execute JavaScript in the page context and return the result. " +
                "Supports expressions (e.g. 'document.title') and statements.",
            inputSchema: z.object({
                expression: z.string().describe("JavaScript expression or statement to evaluate"),
            }),
            execute: async ({ expression }) => {
                try {
                    const page = await browserService.getPage();

                    // Use Playwright's evaluate which runs in an isolated context
                    // and is NOT subject to the page's CSP (unlike new Function).
                    const result = await page.evaluate((expr: string) => {
                        // Only retry parenthesized expression when direct eval hits a SyntaxError
                        // (e.g. object literal `{ a: 1 }`), never when expr throws a runtime error.
                        try {
                            return (0, eval)(expr);
                        } catch (err) {
                            if (err instanceof SyntaxError) {
                                return (0, eval)(`(${expr})`);
                            }
                            throw err;
                        }
                    }, expression);

                    if (result === undefined) return "undefined";
                    if (result === null) return "null";
                    if (typeof result === "string") return result;
                    return JSON.stringify(result, null, 2);
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-evaluate", error, { expression });
                    return `❌ Evaluate failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // MULTI-TAB
        // ═══════════════════════════════════════════════════════════════════

        browser_new_tab: tool({
            description: "Open a new browser tab and switch to it.",
            inputSchema: z.object({
                url: z.string().optional().describe("Optional URL to open in the new tab"),
            }),
            execute: async ({ url }) => {
                try {
                    const page = await browserService.openNewTab();

                    if (url) {
                        const normalizedUrl = normalizeUrl(url);
                        await page.goto(normalizedUrl, {
                            waitUntil: "domcontentloaded",
                            timeout: 20_000,
                        });
                        await page.waitForTimeout(300).catch(() => {});
                    }

                    return `📄 New tab opened${url ? `: ${url}` : ""}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-new-tab", error, { url });
                    return `❌ New tab failed: ${msg}`;
                }
            },
        }),

        browser_switch_tab: tool({
            description: "Switch to a different tab by URL fragment.",
            inputSchema: z.object({
                urlFragment: z.string().describe("Part of the URL to identify the target tab"),
            }),
            execute: async ({ urlFragment }) => {
                try {
                    const page = await browserService.switchToTab(urlFragment);
                    if (!page) {
                        return `❌ No tab found containing "${urlFragment}"`;
                    }
                    return `📄 Switched to tab: ${page.url()}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-switch-tab", error, { urlFragment });
                    return `❌ Switch tab failed: ${msg}`;
                }
            },
        }),

        browser_list_tabs: tool({
            description: "List all open browser tabs with their URLs and titles.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    // Ensure browser is launched before listing
                    await browserService.getPage();
                    const tabs = await browserService.listTabs();
                    if (tabs.length === 0) return "No tabs open.";

                    return tabs
                        .map((t, i) => `[${i}] ${t.title} → ${t.url}`)
                        .join("\n");
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-list-tabs", error);
                    return `❌ List tabs failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // VIEWPORT
        // ═══════════════════════════════════════════════════════════════════

        browser_set_viewport: tool({
            description: "Change the browser viewport size.",
            inputSchema: z.object({
                width: z.number().min(320).max(3840),
                height: z.number().min(240).max(2160),
            }),
            execute: async ({ width, height }) => {
                try {
                    const page = await browserService.getPage();
                    await page.setViewportSize({ width, height });
                    return `📐 Viewport set to ${width}×${height}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-set-viewport", error, { width, height });
                    return `❌ Set viewport failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // CLOSE
        // ═══════════════════════════════════════════════════════════════════

        browser_close: tool({
            description: "Close the browser and release all resources. Use when done with browser tasks.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    await browserService.shutdown();
                    return "🔒 Browser closed and resources released.";
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-close", error);
                    return `❌ Browser close failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // HTML INSPECTION
        // ═══════════════════════════════════════════════════════════════════

        browser_get_html: tool({
            description:
                "Get the raw HTML of the current page or a specific element. " +
                "Useful for debugging layout, inspecting structure, and extracting data.",
            inputSchema: z.object({
                selector: z.string().optional().describe(
                    "CSS selector for a specific element. Omit to get the full page HTML.",
                ),
                outer: z.boolean().default(true).describe(
                    "If true, returns outerHTML (includes the element itself). " +
                    "If false, returns innerHTML (contents only).",
                ),
            }),
            execute: async ({ selector, outer }) => {
                try {
                    const page = await browserService.getPage();

                    let html: string;
                    if (selector) {
                        const parsedSelector = parseSelector(selector);
                        const locator = page.locator(parsedSelector).first();
                        await locator.waitFor({ state: "attached", timeout: 10_000 });
                        html = outer
                            ? await locator.evaluate((el: Element) => el.outerHTML)
                            : await locator.evaluate((el: Element) => el.innerHTML);
                    } else {
                        html = await page.content();
                    }

                    // Truncate to prevent overwhelming the context window
                    const truncated = html.length > 15_000;
                    const result = html.slice(0, 15_000);
                    return truncated
                        ? `${result}\n\n... [truncated, ${html.length} chars total]`
                        : result;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-get-html", error, { selector });
                    return `❌ Get HTML failed: ${msg}`;
                }
            },
        }),

        // ═══════════════════════════════════════════════════════════════════
        // FORM FILLING
        // ═══════════════════════════════════════════════════════════════════

        browser_fill_form: tool({
            description:
                "Fill multiple form fields at once. Each field is specified as a " +
                "selector-value pair. More efficient than calling browser_type multiple times.",
            inputSchema: z.object({
                fields: z.array(
                    z.object({
                        selector: z.string().describe("CSS selector for the form field"),
                        value: z.string().describe("Value to fill in"),
                    }),
                ).describe("Array of {selector, value} pairs to fill"),
                submit: z.boolean().default(false).describe(
                    "If true, press Enter after filling the last field to submit the form",
                ),
            }),
            execute: async ({ fields, submit }) => {
                try {
                    const page = await browserService.getPage();
                    const results: string[] = [];

                    for (const { selector, value } of fields) {
                        try {
                            const parsedSelector = parseSelector(selector);
                            await robustType(page, parsedSelector, value);
                            results.push(`  ✅ "${selector}" ← "${value}"`);
                        } catch (fieldError) {
                            const fieldMsg = fieldError instanceof Error ? fieldError.message : String(fieldError);
                            results.push(`  ❌ "${selector}": ${fieldMsg}`);
                        }
                    }

                    if (submit) {
                        await page.keyboard.press("Enter");
                        await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
                        await page.waitForTimeout(500).catch(() => {});
                        results.push("  ⏎ Form submitted (Enter pressed)");
                    }

                    return `📝 Form fill results:\n${results.join("\n")}`;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    logAndContinue("browser-fill-form", error);
                    return `❌ Form fill failed: ${msg}`;
                }
            },
        }),
    };
}
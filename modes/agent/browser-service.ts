import { chromium, type Browser, type BrowserContext, type Page, type BrowserServer } from "playwright";
import { logAndContinue } from "../../core/logger";

/**
 * BrowserService — Robust singleton wrapper around Playwright's Chromium.
 *
 * Design philosophy (inspired by Playwright MCP & Antigravity):
 * • Never throw to callers — always recover or return a descriptive string.
 * • Lazy launch with a single shared promise (no races).
 * • Automatic recovery from crashes, disconnections, and closed pages.
 * • Graceful headless fallback when no display is available.
 * • Cross-platform launch flags (Windows / macOS / Linux / Docker / WSL).
 * • Process-level cleanup hooks registered once globally so the browser never leaks.
 */
export class BrowserService {
    private static instance: BrowserService | null = null;
    private static cleanupHooksRegistered = false;

    private browserServer: BrowserServer | null = null;
    private browser: Browser | null = null;
    private masterContext: BrowserContext | null = null;
    private activePage: Page | null = null;

    /** Single shared launch promise — concurrent callers await the same future. */
    private launchPromise: Promise<Page> | null = null;

    /** Maximum launch attempts before giving up. */
    private static readonly MAX_LAUNCH_RETRIES = 3;

    /** Timeout for each individual launch attempt (ms). */
    private static readonly LAUNCH_TIMEOUT = 30_000;

    /** Default viewport. */
    private static readonly VIEWPORT_WIDTH = 1280;
    private static readonly VIEWPORT_HEIGHT = 720;

    // ── Singleton ─────────────────────────────────────────────────────────

    private constructor() {}

    public static getInstance(): BrowserService {
        if (!BrowserService.instance) {
            BrowserService.instance = new BrowserService();
        }
        return BrowserService.instance;
    }

    // ── Process cleanup hooks ─────────────────────────────────────────────

    /**
     * Register SIGINT / SIGTERM / exit handlers once globally so active
     * browser processes are cleaned up when the host process exits.
     */
    private static ensureCleanupHooks(): void {
        if (BrowserService.cleanupHooksRegistered) return;
        BrowserService.cleanupHooksRegistered = true;

        const forceKillActive = () => {
            const inst = BrowserService.instance;
            if (!inst) return;
            try {
                if (inst.browserServer) {
                    inst.browserServer.kill().catch(() => {});
                }
                if (inst.browser && inst.browser.isConnected()) {
                    inst.browser.close().catch(() => {});
                }
            } catch { /* ignore */ }
        };

        process.on("SIGINT", () => {
            forceKillActive();
            process.exit(130);
        });

        process.on("SIGTERM", () => {
            forceKillActive();
            process.exit(143);
        });

        process.on("exit", forceKillActive);
    }

    private attachPageListeners(page: Page): void {
        page.on("close", () => {
            if (this.activePage === page) {
                this.activePage = null;
            }
        });
    }

    // ── Core launch ───────────────────────────────────────────────────────

    /**
     * Get a live Page, reusing an open context/tab if healthy or launching
     * a new browser cleanly without leaking prior processes.
     */
    public async getPage(): Promise<Page> {
        BrowserService.ensureCleanupHooks();

        if (this.launchPromise) {
            return this.launchPromise;
        }

        const existing = this.activePage;
        if (existing && this.isPageAlive(existing)) {
            return existing;
        }

        // If browser & context are still alive (e.g. user closed the active tab),
        // reuse another open tab or open a fresh tab instead of launching a duplicate browser.
        if (this.masterContext && this.browser && this.browser.isConnected()) {
            try {
                const openPage = this.masterContext.pages().find((p) => this.isPageAlive(p));
                if (openPage) {
                    this.activePage = openPage;
                    return openPage;
                }
                const newPage = await this.masterContext.newPage();
                this.attachPageListeners(newPage);
                this.activePage = newPage;
                return newPage;
            } catch {
                // Context is dead — clean up before relaunching below
            }
        }

        this.launchPromise = (async () => {
            // Ensure any previous server/browser/context is closed before relaunching
            await this.safeCleanup();
            return this.launchWithRetry();
        })();

        try {
            const launched = await this.launchPromise;
            this.activePage = launched;
            return launched;
        } finally {
            this.launchPromise = null;
        }
    }

    /**
     * Launch with retry + exponential backoff. Returns a live Page.
     */
    private async launchWithRetry(): Promise<Page> {
        let lastError: unknown;

        for (let attempt = 1; attempt <= BrowserService.MAX_LAUNCH_RETRIES; attempt++) {
            try {
                const page = await this.doLaunch(attempt);
                return page;
            } catch (error) {
                lastError = error;
                const errMsg = error instanceof Error ? error.message : String(error);
                logAndContinue(
                    "browser-service",
                    new Error(`Launch attempt ${attempt}/${BrowserService.MAX_LAUNCH_RETRIES} failed: ${errMsg}`),
                    { attempt, maxRetries: BrowserService.MAX_LAUNCH_RETRIES },
                );

                await this.safeCleanup();

                if (attempt < BrowserService.MAX_LAUNCH_RETRIES) {
                    const delay = Math.min(1000 * 2 ** (attempt - 1), 5000);
                    await new Promise((r) => setTimeout(r, delay));
                }
            }
        }

        throw new Error(
            `Browser failed to launch after ${BrowserService.MAX_LAUNCH_RETRIES} attempts. ` +
                `Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
        );
    }

    private async doLaunch(_attempt: number): Promise<Page> {
        const noDisplayLinux =
            process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
        const headless = process.env.HEADLESS === "true" || noDisplayLinux;

        const baseArgs = ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"];

        const channelsToTry: Array<string | undefined> = headless
            ? [undefined]
            : ["chrome", "msedge", undefined];

        let lastLaunchError: unknown;

        for (const channel of channelsToTry) {
            try {
                this.browserServer = await chromium.launchServer({
                    headless,
                    timeout: BrowserService.LAUNCH_TIMEOUT,
                    args: baseArgs,
                    ...(channel ? { channel } : {}),
                });

                this.browser = await chromium.connect({
                    wsEndpoint: this.browserServer.wsEndpoint(),
                    timeout: BrowserService.LAUNCH_TIMEOUT,
                });

                this.masterContext = await this.browser.newContext({
                    viewport: {
                        width: BrowserService.VIEWPORT_WIDTH,
                        height: BrowserService.VIEWPORT_HEIGHT,
                    },
                });

                const page = await this.masterContext.newPage();
                this.attachPageListeners(page);

                return page;
            } catch (error) {
                lastLaunchError = error;
                await this.safeCleanup();
            }
        }

        throw lastLaunchError instanceof Error
            ? lastLaunchError
            : new Error(String(lastLaunchError ?? "Unknown launch error"));
    }

    // ── Page health checks ─────────────────────────────────────────────────

    private isPageAlive(page: Page | null): boolean {
        if (!page) return false;
        try {
            if (page.isClosed()) return false;
            const ctx = page.context();
            if (!ctx) return false;
            const browser = ctx.browser();
            if (!browser || !browser.isConnected()) return false;
            return true;
        } catch {
            return false;
        }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────

    public async shutdown(): Promise<void> {
        await this.safeCleanup();
        BrowserService.instance = null;
    }

    private async safeCleanup(): Promise<void> {
        this.activePage = null;

        if (this.masterContext) {
            try {
                await this.masterContext.close();
            } catch { /* ignore */ }
            this.masterContext = null;
        }

        if (this.browser) {
            try {
                if (this.browser.isConnected()) {
                    await this.browser.close();
                }
            } catch { /* ignore */ }
            this.browser = null;
        }

        if (this.browserServer) {
            try {
                await this.browserServer.close();
            } catch { /* ignore */ }
            this.browserServer = null;
        }
    }

    // ── Diagnostics ───────────────────────────────────────────────────────

    public isReady(): boolean {
        return this.isPageAlive(this.activePage);
    }

    public async openNewTab(): Promise<Page> {
        BrowserService.ensureCleanupHooks();

        if (!this.masterContext || !this.browser || !this.browser.isConnected()) {
            return this.getPage();
        }

        const page = await this.masterContext.newPage();
        this.attachPageListeners(page);
        this.activePage = page;
        return page;
    }

    public async switchToTab(urlFragment: string): Promise<Page | null> {
        if (!this.masterContext) return null;

        const pages = this.masterContext.pages();
        for (const p of pages) {
            try {
                if (!p.isClosed() && p.url().includes(urlFragment)) {
                    this.activePage = p;
                    await p.bringToFront();
                    return p;
                }
            } catch { /* page may be closing */ }
        }
        return null;
    }

    public async listTabs(): Promise<Array<{ url: string; title: string }>> {
        if (!this.masterContext) return [];

        const tabs: Array<{ url: string; title: string }> = [];
        for (const p of this.masterContext.pages()) {
            if (p.isClosed()) continue;
            try {
                tabs.push({
                    url: p.url(),
                    title: await p.title().catch(() => "(unknown)"),
                });
            } catch { /* page may be closing */ }
        }
        return tabs;
    }
}

import { spawn, spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { logAndContinue } from "../../core/logger";
import { CdpConnection, CdpPage, type BrowserPage } from "./cdp-browser";

export type { BrowserPage } from "./cdp-browser";

/**
 * Scan standard Playwright Chromium cache directories without requiring `playwright`
 * to be installed as a runtime dependency.
 */
function findPlaywrightCachedBrowsers(headless: boolean): string[] {
  const results: string[] = [];
  const customRoot = process.env["PLAYWRIGHT_BROWSERS_PATH"];
  const roots: string[] = [];
  if (customRoot && customRoot !== "0") {
    roots.push(customRoot);
  }
  if (process.platform === "win32") {
    if (process.env["LOCALAPPDATA"]) {
      roots.push(path.join(process.env["LOCALAPPDATA"], "ms-playwright"));
    }
  } else if (process.platform === "darwin") {
    roots.push(path.join(os.homedir(), "Library", "Caches", "ms-playwright"));
  } else {
    const xdgCache = process.env["XDG_CACHE_HOME"] || path.join(os.homedir(), ".cache");
    roots.push(path.join(xdgCache, "ms-playwright"));
  }

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = fs
        .readdirSync(root)
        .filter((d) => d.startsWith("chromium-") || (headless && d.startsWith("chromium_headless_shell-")))
        .sort()
        .reverse();
    } catch {
      continue;
    }

    for (const dir of entries) {
      const base = path.join(root, dir);
      if (process.platform === "win32") {
        results.push(
          path.join(base, "chrome-win64", "chrome.exe"),
          path.join(base, "chrome-win", "chrome.exe"),
        );
        if (headless) {
          results.push(
            path.join(base, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
            path.join(base, "chrome-headless-shell-win32", "chrome-headless-shell.exe"),
          );
        }
      } else if (process.platform === "darwin") {
        results.push(
          path.join(base, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          path.join(base, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          path.join(base, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        );
      } else {
        results.push(
          path.join(base, "chrome-linux64", "chrome"),
          path.join(base, "chrome-linux", "chrome"),
        );
        if (headless) {
          results.push(
            path.join(base, "chrome-headless-shell-linux64", "chrome-headless-shell"),
            path.join(base, "chrome-headless-shell-linux", "chrome-headless-shell"),
          );
        }
      }
    }
  }

  return results;
}

/**
 * Resolve available Chrome / Edge / cached Chromium binaries across Windows,
 * macOS, and Linux, deduplicated and verified with `fs.existsSync`.
 */
function findBrowserExecutables(headless: boolean): string[] {
  const candidates: string[] = [];

  for (const envVar of ["ASTRA_BROWSER_PATH", "CHROME_PATH", "CHROMIUM_PATH"]) {
    const customPath = process.env[envVar]?.trim();
    if (customPath) candidates.push(customPath);
  }

  candidates.push(...findPlaywrightCachedBrowsers(headless));

  if (process.platform === "win32") {
    const roots = [
      process.env["PROGRAMFILES"],
      process.env["PROGRAMFILES(X86)"],
      process.env["LOCALAPPDATA"],
    ].filter((v): v is string => Boolean(v));

    const chromePaths = roots.map((r) => path.join(r, "Google", "Chrome", "Application", "chrome.exe"));
    const edgePaths = roots.map((r) => path.join(r, "Microsoft", "Edge", "Application", "msedge.exe"));

    if (headless) {
      candidates.push(...chromePaths, ...edgePaths);
    } else {
      candidates.unshift(...chromePaths);
      candidates.push(...edgePaths);
    }
  } else if (process.platform === "darwin") {
    const macPaths = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    if (headless) candidates.push(...macPaths);
    else candidates.unshift(...macPaths);
  } else {
    const linuxPaths = [
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    ];
    if (headless) candidates.push(...linuxPaths);
    else candidates.unshift(...linuxPaths);
  }

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const p of candidates) {
    const norm = process.platform === "win32" ? p.toLowerCase() : p;
    if (!seen.has(norm) && fs.existsSync(p)) {
      seen.add(norm);
      existing.push(p);
    }
  }
  return existing;
}

/**
 * BrowserService — Robust singleton browser automation controller.
 *
 * Uses direct `--remote-debugging-port=0` process spawning paired with Bun's
 * native WebSocket CDP client (`CdpConnection` / `CdpPage`) so Windows + Bun
 * never stalls on Playwright's `--remote-debugging-pipe` child stdio handles.
 */
export class BrowserService {
  private static instance: BrowserService | null = null;
  private static cleanupHooksRegistered = false;

  private cdp: CdpConnection | null = null;
  private browserProcess: ChildProcess | null = null;
  private userDataDir: string | null = null;
  private pages = new Map<string, CdpPage>();
  private activePage: CdpPage | null = null;

  /** Single shared launch promise — concurrent callers await the same future. */
  private launchPromise: Promise<BrowserPage> | null = null;

  /** Maximum launch attempts before giving up. */
  private static readonly MAX_LAUNCH_RETRIES = 2;

  /** Timeout for each individual launch attempt (ms). */
  private static readonly LAUNCH_TIMEOUT = 15_000;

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

  private static ensureCleanupHooks(): void {
    if (BrowserService.cleanupHooksRegistered) return;
    BrowserService.cleanupHooksRegistered = true;

    const forceKillActive = () => {
      const inst = BrowserService.instance;
      if (!inst) return;
      try {
        inst.cdp?.close();
      } catch {
        // ignore
      }
      try {
        if (inst.browserProcess && !inst.browserProcess.killed) {
          inst.browserProcess.kill();
        }
      } catch {
        // ignore
      }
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

  private attachPageListeners(page: CdpPage): void {
    page.on("close", () => {
      this.pages.delete(page.targetId);
      if (this.activePage === page) {
        this.activePage = null;
      }
    });
  }

  // ── Core launch ───────────────────────────────────────────────────────

  /**
   * Get a live BrowserPage, reusing an open tab if healthy or launching
   * a fresh browser process cleanly.
   */
  public async getPage(): Promise<BrowserPage> {
    BrowserService.ensureCleanupHooks();

    if (this.launchPromise) {
      return this.launchPromise;
    }

    const existing = this.activePage;
    if (existing && this.isPageAlive(existing)) {
      return existing;
    }

    if (this.cdp?.isConnected()) {
      for (const page of this.pages.values()) {
        if (this.isPageAlive(page)) {
          this.activePage = page;
          return page;
        }
      }
      try {
        const created = await this.createAndAttachPage("about:blank");
        this.activePage = created;
        return created;
      } catch {
        // Connection died — relaunch cleanly below
      }
    }

    this.launchPromise = (async () => {
      await this.safeCleanup();
      return this.launchWithRetry();
    })();

    try {
      const launched = (await this.launchPromise) as CdpPage;
      this.activePage = launched;
      return launched;
    } finally {
      this.launchPromise = null;
    }
  }

  private async launchWithRetry(): Promise<BrowserPage> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= BrowserService.MAX_LAUNCH_RETRIES; attempt++) {
      try {
        return await this.doLaunch();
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
          const delay = Math.min(500 * attempt, 2000);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }

    throw new Error(
      `Browser failed to launch after ${BrowserService.MAX_LAUNCH_RETRIES} attempts. ` +
        `Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  private async spawnAndDiscoverWs(exePath: string, headless: boolean): Promise<{
    child: ChildProcess;
    wsUrl: string;
    userDataDir: string;
  }> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-browser-"));
    const args = [
      ...(headless ? ["--headless=new"] : []),
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-features=Translate,OptimizationHints,MediaRouter",
      `--window-size=${BrowserService.VIEWPORT_WIDTH},${BrowserService.VIEWPORT_HEIGHT}`,
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "about:blank",
    ];

    const child = spawn(exePath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      detached: false,
    });

    try {
      const wsUrl = await new Promise<string>((resolve, reject) => {
        let settled = false;
        let stderrTail = "";

        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(
            new Error(
              `Timed out (${BrowserService.LAUNCH_TIMEOUT}ms) waiting for ${path.basename(exePath)} DevTools.${stderrTail ? ` stderr: ${stderrTail.slice(-240)}` : ""}`,
            ),
          );
        }, BrowserService.LAUNCH_TIMEOUT);
        timeout.unref?.();

        const finishErr = (msg: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(new Error(msg));
        };

        child.once("error", (err) => {
          finishErr(`Failed to start ${path.basename(exePath)}: ${err.message}`);
        });

        child.once("exit", (code) => {
          finishErr(
            `${path.basename(exePath)} exited prematurely (code ${code ?? "null"}).${stderrTail ? ` stderr: ${stderrTail.slice(-240)}` : ""}`,
          );
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          stderrTail = (stderrTail + text).slice(-1024);
          const match = stderrTail.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match?.[1] && !settled) {
            settled = true;
            clearTimeout(timeout);
            resolve(match[1]);
          }
        });
      });

      return { child, wsUrl, userDataDir };
    } catch (err) {
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private async attachTarget(targetId: string): Promise<CdpPage> {
    if (!this.cdp?.isConnected()) {
      throw new Error("Browser DevTools connection is not active.");
    }
    const existing = this.pages.get(targetId);
    if (existing && !existing.isClosed()) {
      return existing;
    }
    const res = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = res.sessionId as string | undefined;
    if (!sessionId) {
      throw new Error(`Failed attaching to browser tab (${targetId}).`);
    }
    const page = new CdpPage(this.cdp, targetId, sessionId);
    await page.init();
    this.pages.set(targetId, page);
    this.attachPageListeners(page);
    return page;
  }

  private async createAndAttachPage(url = "about:blank"): Promise<CdpPage> {
    if (!this.cdp?.isConnected()) {
      throw new Error("Browser DevTools connection is not active.");
    }
    const created = await this.cdp.send("Target.createTarget", { url });
    const targetId = created.targetId as string | undefined;
    if (!targetId) {
      throw new Error("Browser did not return a targetId for new tab.");
    }
    return this.attachTarget(targetId);
  }

  private async doLaunch(): Promise<CdpPage> {
    const noDisplayLinux =
      process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
    const headless = process.env.HEADLESS === "true" || noDisplayLinux;

    const executables = findBrowserExecutables(headless);
    if (executables.length === 0) {
      throw new Error(
        'No Chromium/Chrome/Edge executable found. Install Chrome/Edge, set CHROME_PATH, or run "bunx playwright install chromium".',
      );
    }

    let lastLaunchError: unknown;

    for (const exePath of executables) {
      try {
        const { child, wsUrl, userDataDir } = await this.spawnAndDiscoverWs(exePath, headless);
        this.browserProcess = child;
        this.userDataDir = userDataDir;

        this.cdp = await CdpConnection.connect(wsUrl, 8_000);

        const targetsRes = await this.cdp.send("Target.getTargets");
        const targetInfos = Array.isArray(targetsRes.targetInfos)
          ? (targetsRes.targetInfos as Array<{ targetId?: string; type?: string }>)
          : [];
        const initialTarget = targetInfos.find((t) => t.type === "page" && typeof t.targetId === "string");

        const page = initialTarget?.targetId
          ? await this.attachTarget(initialTarget.targetId)
          : await this.createAndAttachPage("about:blank");

        if (headless) {
          await page
            .setViewportSize({
              width: BrowserService.VIEWPORT_WIDTH,
              height: BrowserService.VIEWPORT_HEIGHT,
            })
            .catch(() => {});
        }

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

  private isPageAlive(page: CdpPage | null): boolean {
    if (!page) return false;
    return !page.isClosed() && Boolean(this.cdp?.isConnected());
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  public async shutdown(): Promise<void> {
    await this.safeCleanup();
    BrowserService.instance = null;
  }

  private async safeCleanup(): Promise<void> {
    this.activePage = null;
    this.pages.clear();

    if (this.cdp?.isConnected()) {
      try {
        await Promise.race([
          this.cdp.send("Browser.close"),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 400);
            t.unref?.();
          }),
        ]);
      } catch {
        // ignore
      }
    }

    if (this.cdp) {
      try {
        this.cdp.close();
      } catch {
        // ignore
      }
      this.cdp = null;
    }

    if (this.browserProcess) {
      const proc = this.browserProcess;
      this.browserProcess = null;
      const pid = proc.pid;
      try {
        if (!proc.killed) proc.kill();
      } catch {
        // ignore
      }
      if (process.platform === "win32" && typeof pid === "number" && proc.exitCode === null) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            timeout: 1500,
          });
        } catch {
          // ignore
        }
      }
    }

    if (this.userDataDir) {
      const dir = this.userDataDir;
      this.userDataDir = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Chrome profile lock may linger briefly on Windows; best-effort cleanup
      }
    }
  }

  // ── Diagnostics & Tab Management ──────────────────────────────────────

  public isReady(): boolean {
    return this.isPageAlive(this.activePage);
  }

  public async openNewTab(): Promise<BrowserPage> {
    BrowserService.ensureCleanupHooks();

    if (!this.cdp?.isConnected()) {
      return this.getPage();
    }

    const page = await this.createAndAttachPage("about:blank");
    this.activePage = page;
    return page;
  }

  public async switchToTab(urlFragment: string): Promise<BrowserPage | null> {
    if (!this.cdp?.isConnected()) return null;

    const targetsRes = await this.cdp.send("Target.getTargets").catch(() => null);
    const targetInfos = Array.isArray(targetsRes?.targetInfos)
      ? (targetsRes.targetInfos as Array<{ targetId?: string; type?: string; url?: string }>)
      : [];

    for (const info of targetInfos) {
      if (info.type !== "page" || !info.targetId) continue;
      const livePage = this.pages.get(info.targetId);
      const currentUrl = livePage?.url() ?? info.url ?? "";
      if (currentUrl.includes(urlFragment)) {
        const page = livePage && !livePage.isClosed() ? livePage : await this.attachTarget(info.targetId);
        this.activePage = page;
        await page.bringToFront();
        return page;
      }
    }
    return null;
  }

  public async listTabs(): Promise<Array<{ url: string; title: string }>> {
    if (!this.cdp?.isConnected()) return [];

    const targetsRes = await this.cdp.send("Target.getTargets").catch(() => null);
    const targetInfos = Array.isArray(targetsRes?.targetInfos)
      ? (targetsRes.targetInfos as Array<{ targetId?: string; type?: string; url?: string; title?: string }>)
      : [];

    const tabs: Array<{ url: string; title: string }> = [];
    for (const info of targetInfos) {
      if (info.type !== "page") continue;
      const livePage = info.targetId ? this.pages.get(info.targetId) : undefined;
      if (livePage && !livePage.isClosed()) {
        const title = await livePage.title().catch(() => info.title || "(unknown)");
        tabs.push({ url: livePage.url() || info.url || "", title: title || "(unknown)" });
      } else {
        tabs.push({ url: info.url || "", title: info.title || "(unknown)" });
      }
    }
    return tabs;
  }
}

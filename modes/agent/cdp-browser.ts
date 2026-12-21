import fs from "fs";
import path from "path";

export type WaitUntilState = "load" | "domcontentloaded" | "commit";
export type ElementWaitState = "visible" | "hidden" | "attached" | "detached";

export interface BrowserResponse {
  status(): number;
}

export interface BrowserLocator {
  first(): BrowserLocator;
  waitFor(options?: { state?: ElementWaitState; timeout?: number }): Promise<void>;
  click(options?: { timeout?: number }): Promise<void>;
  fill(text: string): Promise<void>;
  hover(): Promise<void>;
  selectOption(option: { value?: string; label?: string }): Promise<void>;
  isChecked(): Promise<boolean>;
  scrollIntoViewIfNeeded(): Promise<void>;
  innerText(): Promise<string>;
  evaluate<R, A = unknown>(fn: (el: Element, arg: A) => R, arg?: A): Promise<R>;
}

export interface BrowserPage {
  goto(url: string, options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<BrowserResponse | null>;
  goBack(options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<void>;
  goForward(options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<void>;
  reload(options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<void>;
  waitForLoadState(state?: WaitUntilState, options?: { timeout?: number }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  waitForSelector(selector: string, options?: { state?: ElementWaitState; timeout?: number }): Promise<void>;
  waitForURL(predicate: (url: URL) => boolean, options?: { timeout?: number }): Promise<void>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  screenshot(options: { path: string; fullPage?: boolean; type?: "png" | "jpeg" }): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  evaluate<R, A = unknown>(fn: (arg: A) => R, arg?: A): Promise<R>;
  locator(selector: string): BrowserLocator;
  keyboard: {
    press(key: string): Promise<void>;
  };
  isClosed(): boolean;
  on(event: "close", listener: () => void): void;
  bringToFront(): Promise<void>;
  context(): {
    browser(): {
      isConnected(): boolean;
    } | null;
  } | null;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, any>;
  sessionId?: string;
  result?: any;
  error?: { code?: number; message?: string };
}

type EventListener = (params: Record<string, any>) => void;

export class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>();
  private listeners = new Map<string, Set<EventListener>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as CdpMessage;
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              entry.resolve(msg.result ?? {});
            }
          }
          return;
        }
        if (msg.method) {
          const key = `${msg.sessionId ?? ""}::${msg.method}`;
          const globalKey = `*::${msg.method}`;
          const params = msg.params ?? {};
          for (const listener of this.listeners.get(key) ?? []) {
            try {
              listener(params);
            } catch {
              // ignore listener exceptions
            }
          }
          for (const listener of this.listeners.get(globalKey) ?? []) {
            try {
              listener(params);
            } catch {
              // ignore listener exceptions
            }
          }
        }
      } catch {
        // ignore malformed frames
      }
    });

    const handleDisconnect = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };

    this.ws.addEventListener("close", () => handleDisconnect("CDP WebSocket closed"));
    this.ws.addEventListener("error", () => handleDisconnect("CDP WebSocket error"));
  }

  static async connect(
    wsUrl: string,
    timeoutMs = 10_000,
    wsFactory: (url: string) => WebSocket = (u) => new WebSocket(u),
  ): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = wsFactory(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to browser DevTools (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      ws.addEventListener(
        "open",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(new CdpConnection(ws));
        },
        { once: true },
      );

      ws.addEventListener(
        "error",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed connecting to browser DevTools at ${wsUrl}`));
        },
        { once: true },
      );
    });
  }

  isConnected(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  async send(method: string, params: Record<string, any> = {}, sessionId?: string): Promise<any> {
    if (!this.isConnected()) {
      throw new Error("Browser connection is closed.");
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload: Record<string, any> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(method: string, listener: EventListener, sessionId = "*"): () => void {
    const key = `${sessionId}::${method}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      entry.reject(new Error("CDP connection closed"));
    }
    this.pending.clear();
    this.listeners.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const KEY_DEFINITIONS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Insert: { code: "Insert", keyCode: 45 },
  CapsLock: { code: "CapsLock", keyCode: 20 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  F1: { code: "F1", keyCode: 112 },
  F2: { code: "F2", keyCode: 113 },
  F3: { code: "F3", keyCode: 114 },
  F4: { code: "F4", keyCode: 115 },
  F5: { code: "F5", keyCode: 116 },
  F6: { code: "F6", keyCode: 117 },
  F7: { code: "F7", keyCode: 118 },
  F8: { code: "F8", keyCode: 119 },
  F9: { code: "F9", keyCode: 120 },
  F10: { code: "F10", keyCode: 121 },
  F11: { code: "F11", keyCode: 122 },
  F12: { code: "F12", keyCode: 123 },
  Shift: { code: "ShiftLeft", keyCode: 16 },
  Control: { code: "ControlLeft", keyCode: 17 },
  Alt: { code: "AltLeft", keyCode: 18 },
  Meta: { code: "MetaLeft", keyCode: 91 },
};

/**
 * Build a self-contained browser script string that resolves the first DOM Element
 * matching `selector` (supporting `xpath=`, `text=`, `role=`, CSS, and open Shadow DOM).
 */
function buildSelectorResolverBody(): string {
  return `
    function isElVisible(el) {
      if (!el || !(el instanceof Element)) return false;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    }

    function querySelectorDeep(root, sel) {
      try {
        var direct = root.querySelector(sel);
        if (direct) return direct;
      } catch (e) {}
      var all = root.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) {
        var sr = all[i].shadowRoot;
        if (sr) {
          var found = querySelectorDeep(sr, sel);
          if (found) return found;
        }
      }
      return null;
    }

    function findByRole(spec) {
      var m = /^([^\\[]+)(?:\\[name="((?:\\\\.|[^"])*)"\\])?$/i.exec(spec);
      if (!m) return null;
      var role = m[1].toLowerCase();
      var wantName = m[2] ? m[2].replace(/\\\\"/g, '"').replace(/\\\\\\\\/g, '\\\\').toLowerCase() : null;
      var selectorMap = {
        button: 'button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]',
        link: 'a[href],[role="link"]',
        textbox: 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]),textarea,[contenteditable="true"],[role="textbox"]',
        searchbox: 'input[type="search"],[role="searchbox"]',
        checkbox: 'input[type="checkbox"],[role="checkbox"]',
        radio: 'input[type="radio"],[role="radio"]',
        heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]'
      };
      var css = selectorMap[role] || ('[role="' + role + '"]');
      var candidates = Array.from(document.querySelectorAll(css));
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (!wantName) return el;
        var label = (
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('alt') ||
          el.getAttribute('title') ||
          el.innerText ||
          el.textContent ||
          el.value ||
          ''
        ).trim().toLowerCase();
        if (label === wantName || label.includes(wantName)) return el;
      }
      return null;
    }

    function findByText(needle) {
      var want = String(needle || '').trim().toLowerCase();
      if (!want) return null;
      var prioritySelector = 'button,a,[role="button"],[role="link"],input[type="submit"],input[type="button"],label,summary';
      var fallbackSelector = 'h1,h2,h3,h4,yt-formatted-string,span,p,div,li,td';

      function matchList(list) {
        var exact = null;
        var partial = null;
        for (var i = 0; i < list.length; i++) {
          var el = list[i];
          if (!isElVisible(el)) continue;
          var txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
          if (!txt) continue;
          if (txt === want) {
            exact = el;
            break;
          }
          if (!partial && txt.includes(want)) {
            partial = el;
          }
        }
        return { exact: exact, partial: partial };
      }

      var primary = matchList(Array.from(document.querySelectorAll(prioritySelector)));
      if (primary.exact) return primary.exact;

      // For generic containers, scan in reverse so deepest/leafmost visible match wins over wide wrapper divs
      var secondary = matchList(Array.from(document.querySelectorAll(fallbackSelector)).reverse());
      return secondary.exact || primary.partial || secondary.partial;
    }

    function resolveTarget(rawSel) {
      var s = String(rawSel || '').trim();
      if (!s) return null;
      if (s.startsWith('xpath=')) {
        var xp = s.slice(6);
        var res = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
        return res.singleNodeValue;
      }
      if (s.startsWith('role=')) {
        return findByRole(s.slice(5));
      }
      if (s.startsWith('text=')) {
        return findByText(s.slice(5));
      }
      return querySelectorDeep(document, s);
    }
  `;
}

export class CdpLocator implements BrowserLocator {
  constructor(
    private readonly page: CdpPage,
    private readonly selector: string,
  ) {}

  first(): BrowserLocator {
    return this;
  }

  async waitFor(options?: { state?: ElementWaitState; timeout?: number }): Promise<void> {
    await this.page.waitForSelector(this.selector, options);
  }

  private async resolveObjectId(timeoutMs = 10_000): Promise<string> {
    await this.waitFor({ state: "attached", timeout: timeoutMs });
    const expr = `(() => {
      ${buildSelectorResolverBody()}
      return resolveTarget(${JSON.stringify(this.selector)});
    })()`;
    const res = await this.page.rawSend("Runtime.evaluate", {
      expression: expr,
      returnByValue: false,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Selector error");
    }
    const objectId = res.result?.objectId as string | undefined;
    if (!objectId) {
      throw new Error(`Element not found for selector "${this.selector}"`);
    }
    return objectId;
  }

  private async releaseObject(objectId: string): Promise<void> {
    await this.page.rawSend("Runtime.releaseObject", { objectId }).catch(() => {});
  }

  async evaluate<R, A = unknown>(fn: (el: Element, arg: A) => R, arg?: A): Promise<R> {
    const objectId = await this.resolveObjectId();
    try {
      const args = arg === undefined ? [] : [{ value: arg }];
      const res = await this.page.rawSend("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function(__arg) { return (${fn.toString()})(this, __arg); }`,
        arguments: args,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed");
      }
      return res.result?.value as R;
    } finally {
      await this.releaseObject(objectId);
    }
  }

  async scrollIntoViewIfNeeded(): Promise<void> {
    await this.evaluate((el) => {
      el.scrollIntoView({ block: "center", inline: "nearest" });
    });
  }

  async innerText(): Promise<string> {
    return this.evaluate((el) => {
      return (el as HTMLElement).innerText ?? el.textContent ?? "";
    });
  }

  async isChecked(): Promise<boolean> {
    return this.evaluate((el) => {
      return Boolean((el as HTMLInputElement).checked || el.getAttribute("aria-checked") === "true");
    });
  }

  private async getCenterCoords(): Promise<{ x: number; y: number }> {
    const box = await this.evaluate((el) => {
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height };
    });
    if (box.w <= 0 || box.h <= 0) {
      throw new Error(`Element "${this.selector}" has zero size (${box.w}x${box.h})`);
    }
    return { x: Math.round(box.x), y: Math.round(box.y) };
  }

  async click(options?: { timeout?: number }): Promise<void> {
    await this.waitFor({ state: "visible", timeout: options?.timeout ?? 10_000 });
    const { x, y } = await this.getCenterCoords();
    await this.page.rawSend("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await this.page.rawSend("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.page.rawSend("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }

  async hover(): Promise<void> {
    await this.waitFor({ state: "visible", timeout: 10_000 });
    const { x, y } = await this.getCenterCoords();
    await this.page.rawSend("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  }

  async fill(text: string): Promise<void> {
    await this.waitFor({ state: "visible", timeout: 10_000 });
    await this.evaluate((el) => {
      el.scrollIntoView({ block: "center", inline: "center" });
      (el as HTMLElement).focus();
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        el.select();
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else if ((el as HTMLElement).isContentEditable) {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        document.execCommand("delete");
      }
    });
    const { x, y } = await this.getCenterCoords();
    await this.page.rawSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.page.rawSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await this.page.rawSend("Input.insertText", { text });
  }

  async selectOption(option: { value?: string; label?: string }): Promise<void> {
    await this.waitFor({ state: "visible", timeout: 10_000 });
    const matched = await this.evaluate((el, opt) => {
      if (!(el instanceof HTMLSelectElement)) {
        throw new Error("Target element is not a <select>");
      }
      const opts = Array.from(el.options);
      const found =
        opt.value !== undefined
          ? opts.find((o) => o.value === opt.value)
          : opts.find((o) => (o.label || o.text || "").trim() === opt.label);
      if (!found) return false;
      el.value = found.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }, option);

    if (!matched) {
      throw new Error(
        `Option ${option.value ?? option.label ?? ""} not found in "${this.selector}"`,
      );
    }
  }
}

export class CdpPage implements BrowserPage {
  private closed = false;
  private closeListeners = new Set<() => void>();
  private unsubscribers: Array<() => void> = [];
  private currentUrl = "about:blank";
  private mainFrameId: string | undefined;
  private lastMainStatus = 200;
  private domLoadedCounter = 0;
  private loadCounter = 0;

  keyboard: { press: (key: string) => Promise<void> };

  constructor(
    private readonly cdp: CdpConnection,
    public readonly targetId: string,
    public readonly sessionId: string,
  ) {
    this.keyboard = {
      press: (key) => this.pressKey(key),
    };
  }

  async init(): Promise<void> {
    await this.rawSend("Page.enable");
    await this.rawSend("Runtime.enable");
    await this.rawSend("Network.enable");
    await this.rawSend("DOM.enable");

    const tree = await this.rawSend("Page.getFrameTree").catch(() => null);
    if (tree?.frameTree?.frame) {
      this.mainFrameId = tree.frameTree.frame.id;
      this.currentUrl = tree.frameTree.frame.url || this.currentUrl;
    }

    this.unsubscribers.push(
      this.cdp.on(
        "Page.frameNavigated",
        (params) => {
          const frame = params.frame as { id?: string; parentId?: string; url?: string } | undefined;
          if (frame && !frame.parentId) {
            this.mainFrameId = frame.id;
            if (frame.url) this.currentUrl = frame.url;
          }
        },
        this.sessionId,
      ),
      this.cdp.on(
        "Page.navigatedWithinDocument",
        (params) => {
          if (typeof params.url === "string" && params.frameId === this.mainFrameId) {
            this.currentUrl = params.url;
          }
        },
        this.sessionId,
      ),
      this.cdp.on(
        "Network.responseReceived",
        (params) => {
          if (
            params.type === "Document" &&
            (!this.mainFrameId || params.frameId === this.mainFrameId) &&
            typeof params.response?.status === "number"
          ) {
            this.lastMainStatus = params.response.status;
          }
        },
        this.sessionId,
      ),
      this.cdp.on(
        "Page.domContentEventFired",
        () => {
          this.domLoadedCounter++;
        },
        this.sessionId,
      ),
      this.cdp.on(
        "Page.loadEventFired",
        () => {
          this.loadCounter++;
        },
        this.sessionId,
      ),
      this.cdp.on(
        "Target.targetDestroyed",
        (params) => {
          if (params.targetId === this.targetId) {
            this.markClosed();
          }
        },
        "*",
      ),
      this.cdp.on(
        "Inspector.detached",
        () => {
          this.markClosed();
        },
        this.sessionId,
      ),
    );
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const u of this.unsubscribers) u();
    this.unsubscribers = [];
    for (const fn of this.closeListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear();
  }

  async rawSend(method: string, params: Record<string, any> = {}): Promise<any> {
    if (this.closed || !this.cdp.isConnected()) {
      this.markClosed();
      throw new Error("Page is closed or disconnected.");
    }
    return this.cdp.send(method, params, this.sessionId);
  }

  isClosed(): boolean {
    if (!this.cdp.isConnected()) this.markClosed();
    return this.closed;
  }

  on(event: "close", listener: () => void): void {
    if (event === "close") {
      if (this.closed) {
        listener();
      } else {
        this.closeListeners.add(listener);
      }
    }
  }

  context() {
    if (this.closed || !this.cdp.isConnected()) return null;
    const cdpRef = this.cdp;
    return {
      browser() {
        return {
          isConnected: () => cdpRef.isConnected(),
        };
      },
    };
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    const res = await this.rawSend("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    });
    return typeof res.result?.value === "string" ? res.result.value : "";
  }

  async content(): Promise<string> {
    const res = await this.rawSend("Runtime.evaluate", {
      expression: "document.documentElement ? document.documentElement.outerHTML : ''",
      returnByValue: true,
    });
    return typeof res.result?.value === "string" ? res.result.value : "";
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  private async waitForCounter(kind: "dom" | "load", baseline: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.isClosed()) throw new Error("Page closed while waiting for load");
      const cur = kind === "dom" ? this.domLoadedCounter : this.loadCounter;
      if (cur > baseline) return;
      const readyState = await this.rawSend("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      })
        .then((r) => r.result?.value as string | undefined)
        .catch(() => undefined);
      if (kind === "dom" && (readyState === "interactive" || readyState === "complete")) return;
      if (kind === "load" && readyState === "complete") return;
      await this.waitForTimeout(50);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${kind === "dom" ? "domcontentloaded" : "load"}`);
  }

  async waitForLoadState(state: WaitUntilState = "load", options?: { timeout?: number }): Promise<void> {
    if (state === "commit") return;
    const timeoutMs = options?.timeout ?? 15_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rs = await this.rawSend("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      })
        .then((r) => r.result?.value as string | undefined)
        .catch(() => undefined);
      if (state === "domcontentloaded" && (rs === "interactive" || rs === "complete")) return;
      if (state === "load" && rs === "complete") return;
      await this.waitForTimeout(50);
    }
    throw new Error(`waitForLoadState("${state}") timed out after ${timeoutMs}ms`);
  }

  async goto(url: string, options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<BrowserResponse | null> {
    const waitUntil = options?.waitUntil ?? "load";
    const timeoutMs = options?.timeout ?? 30_000;
    const baseDom = this.domLoadedCounter;
    const baseLoad = this.loadCounter;

    const nav = await this.rawSend("Page.navigate", { url });
    if (nav.errorText) {
      throw new Error(`Navigation error: ${nav.errorText}`);
    }
    this.currentUrl = url;

    if (waitUntil === "domcontentloaded") {
      await this.waitForCounter("dom", baseDom, timeoutMs).catch(() => {});
    } else if (waitUntil === "load") {
      await this.waitForCounter("load", baseLoad, timeoutMs).catch(() => {});
    }

    const freshHref = await this.rawSend("Runtime.evaluate", {
      expression: "window.location.href",
      returnByValue: true,
    })
      .then((r) => r.result?.value as string | undefined)
      .catch(() => undefined);
    if (freshHref) this.currentUrl = freshHref;

    const statusCode = this.lastMainStatus;
    return { status: () => statusCode };
  }

  async goBack(options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<void> {
    const hist = await this.rawSend("Page.getNavigationHistory");
    const idx = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
    const entries = Array.isArray(hist.entries) ? hist.entries : [];
    const target = entries[idx - 1];
    if (!target || typeof target.id !== "number") {
      throw new Error("No previous entry in browser history.");
    }
    const baseDom = this.domLoadedCounter;
    await this.rawSend("Page.navigateToHistoryEntry", { entryId: target.id });
    if (typeof target.url === "string") this.currentUrl = target.url;
    await this.waitForCounter("dom", baseDom, options?.timeout ?? 15_000).catch(() => {});
  }

  async goForward(options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<void> {
    const hist = await this.rawSend("Page.getNavigationHistory");
    const idx = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
    const entries = Array.isArray(hist.entries) ? hist.entries : [];
    const target = entries[idx + 1];
    if (!target || typeof target.id !== "number") {
      throw new Error("No next entry in browser history.");
    }
    const baseDom = this.domLoadedCounter;
    await this.rawSend("Page.navigateToHistoryEntry", { entryId: target.id });
    if (typeof target.url === "string") this.currentUrl = target.url;
    await this.waitForCounter("dom", baseDom, options?.timeout ?? 15_000).catch(() => {});
  }

  async reload(options?: { waitUntil?: WaitUntilState; timeout?: number }): Promise<void> {
    const baseDom = this.domLoadedCounter;
    await this.rawSend("Page.reload", {});
    await this.waitForCounter("dom", baseDom, options?.timeout ?? 15_000).catch(() => {});
  }

  async evaluate<R, A = unknown>(fn: (arg: A) => R, arg?: A): Promise<R> {
    const serializedArg = arg === undefined ? "" : JSON.stringify(arg);
    const expr = `(${fn.toString()})(${serializedArg})`;
    const res = await this.rawSend("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "JavaScript evaluation error",
      );
    }
    return res.result?.value as R;
  }

  locator(selector: string): BrowserLocator {
    return new CdpLocator(this, selector);
  }

  async waitForSelector(
    selector: string,
    options?: { state?: ElementWaitState; timeout?: number },
  ): Promise<void> {
    const state = options?.state ?? "visible";
    const timeoutMs = options?.timeout ?? 10_000;
    const deadline = Date.now() + timeoutMs;

    const checkExpr = `(() => {
      ${buildSelectorResolverBody()}
      var el = resolveTarget(${JSON.stringify(selector)});
      if (!el) return { attached: false, visible: false };
      return { attached: true, visible: isElVisible(el) };
    })()`;

    while (Date.now() < deadline) {
      if (this.isClosed()) throw new Error("Page closed while waiting for selector");
      const status = await this.rawSend("Runtime.evaluate", {
        expression: checkExpr,
        returnByValue: true,
      })
        .then((r) => r.result?.value as { attached: boolean; visible: boolean } | undefined)
        .catch(() => undefined);

      if (status) {
        if (state === "attached" && status.attached) return;
        if (state === "detached" && !status.attached) return;
        if (state === "visible" && status.visible) return;
        if (state === "hidden" && !status.visible) return;
      }
      await this.waitForTimeout(80);
    }

    throw new Error(`Timeout ${timeoutMs}ms waiting for "${selector}" to become ${state}`);
  }

  async waitForURL(predicate: (url: URL) => boolean, options?: { timeout?: number }): Promise<void> {
    const timeoutMs = options?.timeout ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.isClosed()) throw new Error("Page closed while waiting for URL");
      const href = await this.rawSend("Runtime.evaluate", {
        expression: "window.location.href",
        returnByValue: true,
      })
        .then((r) => r.result?.value as string | undefined)
        .catch(() => undefined);
      if (href) {
        this.currentUrl = href;
        try {
          if (predicate(new URL(href))) return;
        } catch {
          // ignore unparseable URL
        }
      }
      await this.waitForTimeout(100);
    }
    throw new Error(`waitForURL timed out after ${timeoutMs}ms (current: ${this.currentUrl})`);
  }

  async setViewportSize(size: { width: number; height: number }): Promise<void> {
    await this.rawSend("Emulation.setDeviceMetricsOverride", {
      width: size.width,
      height: size.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async screenshot(options: { path: string; fullPage?: boolean; type?: "png" | "jpeg" }): Promise<void> {
    const format = options.type === "jpeg" ? "jpeg" : "png";
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

    if (options.fullPage) {
      const metrics = await this.rawSend("Page.getLayoutMetrics").catch(() => null);
      const size = metrics?.cssContentSize ?? metrics?.contentSize;
      if (size && size.width > 0 && size.height > 0) {
        clip = {
          x: 0,
          y: 0,
          width: Math.min(size.width, 8000),
          height: Math.min(size.height, 16000),
          scale: 1,
        };
      }
    }

    const res = await this.rawSend("Page.captureScreenshot", {
      format,
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    });

    if (typeof res.data !== "string") {
      throw new Error("Browser returned empty screenshot data.");
    }

    const dir = path.dirname(options.path);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(options.path, Buffer.from(res.data, "base64"));
  }

  async bringToFront(): Promise<void> {
    await this.cdp.send("Target.activateTarget", { targetId: this.targetId });
    await this.rawSend("Page.bringToFront").catch(() => {});
  }

  private async pressKey(combo: string): Promise<void> {
    const parts: string[] = [];
    if (combo === " " || combo === "+") {
      parts.push(combo);
    } else if (combo.endsWith("++")) {
      parts.push(...combo.slice(0, -2).split("+").filter(Boolean), "+");
    } else {
      parts.push(...combo.split("+"));
    }

    let modifiers = 0;
    const modBit = (p: string): number => {
      if (p === "Alt") return 1;
      if (p === "Control") return 2;
      if (p === "Meta") return 4;
      if (p === "ControlOrMeta") return process.platform === "darwin" ? 4 : 2;
      if (p === "Shift") return 8;
      return 0;
    };

    const mainKey = parts[parts.length - 1] ?? combo;
    for (let i = 0; i < parts.length - 1; i++) {
      modifiers |= modBit(parts[i] ?? "");
    }

    const def = KEY_DEFINITIONS[mainKey];
    let key = mainKey;
    let code = def?.code ?? "";
    let keyCode = def?.keyCode ?? 0;
    let text = def?.text;

    if (!def && mainKey.length === 1) {
      const ch = mainKey;
      const upper = ch.toUpperCase();
      const charCode = upper.charCodeAt(0);
      keyCode = charCode;
      if (upper >= "A" && upper <= "Z") code = `Key${upper}`;
      else if (upper >= "0" && upper <= "9") code = `Digit${upper}`;
      text = modifiers & 2 || modifiers & 4 ? undefined : ch;
      if (ch >= "A" && ch <= "Z") modifiers |= 8;
    }

    await this.rawSend("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      modifiers,
      key,
      code: code || undefined,
      windowsVirtualKeyCode: keyCode || undefined,
      nativeVirtualKeyCode: keyCode || undefined,
    });

    if (text) {
      await this.rawSend("Input.dispatchKeyEvent", {
        type: "char",
        modifiers,
        key,
        text,
        unmodifiedText: text,
      });
    }

    await this.rawSend("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers,
      key,
      code: code || undefined,
      windowsVirtualKeyCode: keyCode || undefined,
      nativeVirtualKeyCode: keyCode || undefined,
    });
  }
}

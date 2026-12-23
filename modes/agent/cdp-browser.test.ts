import { afterEach, describe, expect, test } from "bun:test";
import { BrowserService } from "./browser-service.ts";
import { CdpConnection, CdpPage } from "./cdp-browser.ts";
import { parseSelector } from "./browser-tools.ts";

describe("cdp-browser connection, page, and service lifecycle", () => {
  afterEach(async () => {
    await BrowserService.getInstance().shutdown();
  });

  test("CdpConnection multiplexes concurrent out-of-order responses and propagates CDP errors", async () => {
    class DuplexCdpWebSocket extends EventTarget {
      readyState: number = WebSocket.OPEN;
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { id: number; method: string };
        if (msg.method === "First.delayed") {
          setTimeout(() => {
            if (this.readyState === WebSocket.OPEN) {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ id: msg.id, result: { tag: "first" } }),
                }),
              );
            }
          }, 35);
        } else if (msg.method === "Second.fast") {
          queueMicrotask(() => {
            if (this.readyState === WebSocket.OPEN) {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ id: msg.id, result: { tag: "second" } }),
                }),
              );
            }
          });
        } else if (msg.method === "Fail.method") {
          queueMicrotask(() => {
            if (this.readyState === WebSocket.OPEN) {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    id: msg.id,
                    error: { code: -32000, message: "Target crashed" },
                  }),
                }),
              );
            }
          });
        }
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        this.dispatchEvent(new Event("close"));
      }
    }

    const cdp = await CdpConnection.connect(
      "ws://127.0.0.1:9222/duplex-mock",
      3_000,
      () => new DuplexCdpWebSocket() as unknown as WebSocket,
    );
    expect(cdp.isConnected()).toBe(true);

    const order: string[] = [];
    const p1 = cdp.send("First.delayed").then((r) => {
      order.push(r.tag);
      return r;
    });
    const p2 = cdp.send("Second.fast").then((r) => {
      order.push(r.tag);
      return r;
    });
    const pErr = cdp.send("Fail.method").then(
      () => new Error("expected rejection"),
      (err: unknown) => err,
    );

    const [r1, r2, errResult] = await Promise.all([p1, p2, pErr]);
    expect(r1).toEqual({ tag: "first" });
    expect(r2).toEqual({ tag: "second" });
    expect(order).toEqual(["second", "first"]);
    expect((errResult as Error).message).toContain("Target crashed");

    // Closing connection rejects any still-pending request cleanly
    const pending = cdp.send("Never.replies").then(
      () => new Error("expected close rejection"),
      (err: unknown) => err,
    );
    cdp.close();
    expect(((await pending) as Error).message).toContain("CDP connection closed");
    expect(cdp.isConnected()).toBe(false);
  });

  test("CdpConnection.connect times out cleanly and closes stalled WebSocket", async () => {
    let closedByTimeout = false;
    class StalledWebSocket extends EventTarget {
      readyState: number = WebSocket.CONNECTING;
      close() {
        closedByTimeout = true;
        this.readyState = WebSocket.CLOSED;
      }
      send() {}
    }

    await expect(
      CdpConnection.connect(
        "ws://127.0.0.1:19999/never",
        25,
        () => new StalledWebSocket() as unknown as WebSocket,
      ),
    ).rejects.toThrow("Timed out connecting to browser DevTools");
    expect(closedByTimeout).toBe(true);
  });

  test("CdpLocator builds leaf-first text/role/xpath/CSS resolvers, fills contenteditable safely, and waitForSelector times out cleanly", async () => {
    const calls: Array<{ method: string; params: Record<string, any> }> = [];

    class MockSocket extends EventTarget {
      readyState: number = WebSocket.OPEN;
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { id: number; method: string; params: Record<string, any> };
        calls.push({ method: msg.method, params: msg.params });

        let result: Record<string, any> = {};
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params.expression ?? "");
          if (msg.params.returnByValue === false) {
            result = { result: { objectId: "obj-edit-1" } };
          } else if (expr.includes("#missing")) {
            result = { result: { value: { attached: false, visible: false } } };
          } else if (expr.includes("return { attached:")) {
            result = { result: { value: { attached: true, visible: true } } };
          }
        } else if (msg.method === "Runtime.callFunctionOn") {
          result = { result: { value: { x: 10, y: 20, w: 80, h: 24 } } };
        }

        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: msg.id, result }) }));
        });
      }
      close() {
        this.readyState = WebSocket.CLOSED;
        this.dispatchEvent(new Event("close"));
      }
    }

    const cdp = await CdpConnection.connect(
      "ws://127.0.0.1:9222/mock",
      2_000,
      () => new MockSocket() as unknown as WebSocket,
    );

    try {
      const page = new CdpPage(cdp, "t-1", "s-1");
      await page.init();

      // Verify parser output for role, text, aria with quotes, xpath, CSS
      expect(parseSelector(`aria=Say "Hi"`)).toBe(`[aria-label="Say \\"Hi\\""]`);
      expect(parseSelector(`role=button[name="Play"]`)).toBe(`role=button[name="Play"]`);
      expect(parseSelector(`text=Subscribe`)).toBe(`text=Subscribe`);
      expect(parseSelector(`xpath=//button[1]`)).toBe(`xpath=//button[1]`);

      // Verify CdpLocator.fill emits contenteditable-safe clear + Input.insertText
      await page.locator(`[contenteditable="true"]`).first().fill("hello cdp");

      const clearFnCall = calls.find(
        (c) => c.method === "Runtime.callFunctionOn" && String(c.params.functionDeclaration).includes("isContentEditable"),
      );
      expect(clearFnCall).toBeDefined();

      const insertCall = calls.find((c) => c.method === "Input.insertText");
      expect(insertCall?.params).toEqual({ text: "hello cdp" });

      // Timeout on missing element rejects deterministically
      await expect(page.waitForSelector("#missing", { state: "visible", timeout: 30 })).rejects.toThrow(
        "Timeout 30ms waiting",
      );

      // BrowserService shutdown resets state cleanly
      await BrowserService.getInstance().shutdown();
      expect(BrowserService.getInstance().isReady()).toBe(false);
    } finally {
      cdp.close();
    }
  });
});

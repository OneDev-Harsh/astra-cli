import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearModelCache, clearRuntimeModelOverrides } from "../../ai/providers/index.ts";
import { reloadConfig } from "../../config/index.ts";
import { runAgentMode } from "../../modes/agent/orchestrator.ts";
import { buildSessionStartupContext } from "../../session/context-builder.ts";
import { InteractiveSessionMemory } from "../../session/conversation-memory.ts";
import { goalManager } from "../../session/goals.ts";
import { _resetSessionStoreCache, getSession } from "../../session/store.ts";
import { matchSlashCommands } from "../commands/registry.ts";
import { EnhancedUiAdapter } from "./enhanced-adapter.ts";
import { InputBox } from "./input-box.ts";
import { composeEnhancedFrame } from "./layout.ts";
import type { TerminalWriter } from "./renderer.ts";
import { hasEmoji, stripAnsi } from "./text-utils.ts";

class MockTerminalWriter implements TerminalWriter {
  writes: string[] = [];
  isTTY = true;
  cols: number;
  rows: number;

  constructor(cols = 100, rows = 32) {
    this.cols = cols;
    this.rows = rows;
  }

  write(chunk: string): void {
    this.writes.push(chunk);
  }

  getColumns(): number {
    return this.cols;
  }

  getRows(): number {
    return this.rows;
  }

  setRawMode(): void {}
}

const ENV_KEYS = [
  "ASTRA_CONFIG_DIR",
  "ASTRA_CONFIG",
  "ASTRA_CONFIG_CONTENT",
  "ASTRA_PROFILE",
  "ASTRA_PROVIDER",
  "ASTRA_MODEL",
  "ASTRA_LOCAL_BASE_URL",
  "ASTRA_LOCAL_MODEL",
  "ASTRA_LOCAL_API_KEY",
  "ASTRA_SANDBOX_ENABLED",
  "ASTRA_TOOL_PROFILE",
  "OPENROUTER_API_KEY",
  "OPENROUTER_DEFAULT_MODEL",
] as const;

// Note: Do NOT .unref() awaited test sleep timers in bun:test on Windows.
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function sseEvent(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

describe("tui/enhanced E2E interactive session flow & autonomous goals", () => {
  let tmpCfgDir = "";
  let tmpWsDir = "";
  let origCwd = "";
  let origFetch: typeof globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};
  const adaptersToCleanup: EnhancedUiAdapter[] = [];

  beforeEach(() => {
    origCwd = process.cwd();
    origFetch = globalThis.fetch;
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }

    tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-e2e-cfg-"));
    tmpWsDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-e2e-ws-"));

    process.env.ASTRA_CONFIG_DIR = tmpCfgDir;
    process.env.ASTRA_PROVIDER = "ollama";
    process.env.ASTRA_LOCAL_MODEL = "qwen3.5:9b";
    process.env.ASTRA_LOCAL_BASE_URL = "http://127.0.0.1:11434/v1";

    process.chdir(tmpWsDir);
    clearRuntimeModelOverrides();
    clearModelCache();
    reloadConfig();
    _resetSessionStoreCache();
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    while (adaptersToCleanup.length > 0) {
      const a = adaptersToCleanup.pop();
      if (a) await a.unmount();
    }
    try {
      process.chdir(origCwd);
    } catch {
      // ignore if origCwd unavailable
    }
    _resetSessionStoreCache();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
    clearRuntimeModelOverrides();
    clearModelCache();
    reloadConfig();

    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
    fs.rmSync(tmpWsDir, { recursive: true, force: true });
  });

  test("auto-populates & auto-clears goals, tracks paused [||], preserves multi-turn context, recasts unclosed thinking & scrolls palette", async () => {
    let clockMs = 10_000;
    let midThinkDurationCheck = "";
    const capturedBodies: Array<{
      messages?: Array<{ role?: string; content?: unknown }>;
    }> = [];
    let fetchCallIndex = 0;

    const writer = new MockTerminalWriter(100, 32);
    const adapter = new EnhancedUiAdapter({
      writer,
      enterAltScreenOnMount: false,
      attachCrashGuard: false,
      nowMs: () => clockMs,
    });
    adaptersToCleanup.push(adapter);
    await adapter.mount();

    const conversation = InteractiveSessionMemory.startOrResume({
      workspacePath: tmpWsDir,
      mode: "agent",
    });
    const sessionId = conversation.getSessionId();

    const turn3Abort = new AbortController();

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rawBody = String(init?.body ?? "{}");
      const parsedBody = JSON.parse(rawBody) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      capturedBodies.push(parsedBody);
      const currentCall = ++fetchCallIndex;
      const encoder = new TextEncoder();

      // Call 1 (Turn 1 Step 1): timed <think>...</think> + create_file("index.html")
      if (currentCall === 1) {
        const stream = new ReadableStream({
          async start(controller) {
            try {
              controller.enqueue(
                encoder.encode(
                  sseEvent({
                    id: "cmpl-t1-s1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3.5:9b",
                    choices: [
                      {
                        index: 0,
                        delta: { role: "assistant", content: "<think>Planning clean HTML layout" },
                        finish_reason: null,
                      },
                    ],
                  }),
                ),
              );
              await sleep(8);
              clockMs += 900;

              controller.enqueue(
                encoder.encode(
                  sseEvent({
                    id: "cmpl-t1-s1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3.5:9b",
                    choices: [
                      {
                        index: 0,
                        delta: { content: " and initial markup" },
                        finish_reason: null,
                      },
                    ],
                  }),
                ),
              );
              await sleep(8);
              const liveFrame = composeEnhancedFrame(adapter.getStateSnapshot(), 100, 32, clockMs)
                .lines.map(stripAnsi)
                .join("\n");
              if (liveFrame.includes("[thinking] 0.9s")) {
                midThinkDurationCheck = "0.9s";
              }

              clockMs += 900;
              controller.enqueue(
                encoder.encode(
                  sseEvent({
                    id: "cmpl-t1-s1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3.5:9b",
                    choices: [
                      {
                        index: 0,
                        delta: { content: "</think>" },
                        finish_reason: null,
                      },
                    ],
                  }),
                ),
              );
              controller.enqueue(
                encoder.encode(
                  sseEvent({
                    id: "cmpl-t1-s1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3.5:9b",
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id: "call_create_html",
                              type: "function",
                              function: {
                                name: "create_file",
                                arguments: JSON.stringify({
                                  path: "index.html",
                                  content:
                                    "<!doctype html>\n<html><body><h1>Initial Dark</h1></body></html>\n",
                                }),
                              },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  }),
                ),
              );
              controller.enqueue(
                encoder.encode(
                  sseEvent({
                    id: "cmpl-t1-s1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3.5:9b",
                    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                    usage: { prompt_tokens: 45, completion_tokens: 24, total_tokens: 69 },
                  }),
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } catch (err) {
              console.error("[E2E] c1 error:", err);
              controller.error(err);
            }
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }

      // Call 2 (Turn 1 Step 2): final answer after create_file approved
      if (currentCall === 2) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                sseEvent({
                  id: "cmpl-t1-s2",
                  object: "chat.completion.chunk",
                  created: 2,
                  model: "qwen3.5:9b",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        content: "Created index.html with an initial layout.",
                      },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
                }),
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }

      // Call 3 (Turn 2): UNCLOSED <think> containing real response (tests trapped-response recovery)
      if (currentCall === 3) {
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                sseEvent({
                  id: "cmpl-t2-s1",
                  object: "chat.completion.chunk",
                  created: 3,
                  model: "qwen3.5:9b",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        content:
                          "<think>Reviewing index.html structure for a brighter palette.\n\n",
                      },
                      finish_reason: null,
                    },
                  ],
                }),
              ),
            );
            await sleep(8);
            clockMs += 1_500;
            controller.enqueue(
              encoder.encode(
                sseEvent({
                  id: "cmpl-t2-s1",
                  object: "chat.completion.chunk",
                  created: 3,
                  model: "qwen3.5:9b",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        content:
                          "Updated index.html guidance with bright amber and neon cyan theme colors.",
                      },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 95, completion_tokens: 22, total_tokens: 117 },
                }),
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }

      // Call 4 (Turn 3 aborted mid-flight -> unfinished goals MUST NOT auto-clear)
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              sseEvent({
                id: "cmpl-t3-s1",
                object: "chat.completion.chunk",
                created: 4,
                model: "qwen3.5:9b",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Inspecting target file..." },
                    finish_reason: null,
                  },
                ],
              }),
            ),
          );
          await sleep(10);
          turn3Abort.abort();
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    let sawPausedIndicator = false;
    const approveModalLoop = async <T>(fn: () => Promise<T>): Promise<T> => {
      const timer = setInterval(() => {
        if (adapter.hasActiveModal()) {
          const modalFrame = composeEnhancedFrame(adapter.getStateSnapshot(), 100, 32, clockMs)
            .lines.map(stripAnsi)
            .join("\n");
          if (modalFrame.includes("[||]")) {
            sawPausedIndicator = true;
          }
          adapter.handleModalKey({ name: "enter" });
        }
      }, 4);
      try {
        return await fn();
      } finally {
        clearInterval(timer);
      }
    };

    // ── TURN 1: "make an html file" ──────────────────────────────────────────
    await approveModalLoop(() =>
      runAgentMode("make an html file", { ui: adapter, conversation, goalSettleMs: 45 }),
    );

    const createdHtmlPath = path.join(tmpWsDir, "index.html");
    expect(fs.existsSync(createdHtmlPath)).toBe(true);
    expect(adapter.hasActiveModal()).toBe(false);
    expect(sawPausedIndicator).toBe(true);
    expect(midThinkDurationCheck).toBe("0.9s");

    const turn1Snap = adapter.getStateSnapshot();
    const turn1Frame = composeEnhancedFrame(turn1Snap, 100, 32, clockMs)
      .lines.map(stripAnsi)
      .join("\n");
    expect(turn1Frame).toContain("[thinking] 1.8s");
    expect(turn1Frame).not.toContain("[thinking] 0.2s");
    expect(turn1Frame).toContain("Created index.html with an initial layout.");
    expect(turn1Frame).toContain("[x]  Create index.html");
    expect(turn1Frame).toContain("     structure");
    expect(turn1Frame).not.toContain("Progress:");
    expect(turn1Frame).not.toContain("[#");

    // Wait past goalSettleMs -> Goals panel auto-clears cleanly & archives batch in SQLite!
    await sleep(90);
    const clearedGoals = goalManager.listActiveGoals(sessionId);
    expect(clearedGoals.goals.length).toBe(0);
    expect(goalManager.listArchivedBatches(sessionId).length).toBe(1);
    const clearedFrame = composeEnhancedFrame(adapter.getStateSnapshot(), 100, 32, clockMs)
      .lines.map(stripAnsi)
      .join("\n");
    expect(clearedFrame).toContain("No active goals");

    // ── TURN 2: "change the theme to bright colors" ──────────────────────────
    clockMs += 5_000;
    await approveModalLoop(() =>
      runAgentMode("change the theme to bright colors", {
        ui: adapter,
        conversation,
        goalSettleMs: 45,
      }),
    );

    // Same continuous session ID + Working Set + prior turns sent to Turn 2
    expect(conversation.getSessionId()).toBe(sessionId);
    expect(capturedBodies.length).toBeGreaterThanOrEqual(3);
    const turn2PayloadText = JSON.stringify(capturedBodies[2]);
    expect(turn2PayloadText).toContain("make an html file");
    expect(turn2PayloadText).toContain("Created index.html with an initial layout.");
    expect(turn2PayloadText).toContain("index.html");

    // Unclosed <think> was rescued visibly
    const turn2Snap = adapter.getStateSnapshot();
    const assistantEntries = turn2Snap.entries.filter((e) => e.kind === "assistant");
    expect(assistantEntries.length).toBeGreaterThanOrEqual(2);
    expect(assistantEntries.some((e) => e.text.includes("bright amber and neon cyan"))).toBe(
      true,
    );

    const savedSession = getSession(sessionId);
    expect(savedSession?.transcript.length).toBe(4);
    expect(savedSession?.transcript[3]?.content).toContain("bright amber and neon cyan");

    // Wait for Turn 2 batch auto-archive cleanly
    await sleep(90);
    expect(goalManager.listArchivedBatches(sessionId).length).toBe(2);

    // ── TURN 3: Aborted multi-step turn MUST stay open & survive compaction ──
    await runAgentMode("audit styles and fix contrast bugs", {
      ui: adapter,
      conversation,
      abortSignal: turn3Abort.signal,
      goalSettleMs: 40,
    });

    await sleep(80);
    const openAfterAbort = goalManager.listActiveGoals(sessionId);
    expect(openAfterAbort.goals.length).toBeGreaterThanOrEqual(2);
    expect(openAfterAbort.goals.some((g) => g.status === "active")).toBe(true);

    // ── Scrollable `/` command palette ───────────────────────────────────────
    const box = new InputBox({
      commandProvider: matchSlashCommands,
      initialHistory: ["make an html file", "change the theme to bright colors"],
      terminalRows: 22,
    });
    box.insertText("/");
    expect(box.getPaletteSnapshot().open).toBe(true);
    for (let i = 0; i < 10; i++) {
      box.handleKey({ type: "down" });
    }
    const inputSnap = box.getSnapshot();
    expect(inputSnap.palette.selectedIndex).toBe(10);
    expect(inputSnap.palette.scrollOffset).toBeGreaterThan(0);
    expect(box.getText()).toBe("/");

    const paletteFrame = composeEnhancedFrame(
      {
        ...adapter.getStateSnapshot(),
        inputLines: inputSnap.lines,
        cursorRow: inputSnap.cursorRow,
        cursorCol: inputSnap.cursorCol,
        palette: inputSnap.palette,
      },
      100,
      22,
      clockMs,
    );
    expect(paletteFrame.lines.length).toBe(22);
    const palettePlain = paletteFrame.lines.map(stripAnsi).join("\n");
    expect(palettePlain).toContain("COMMANDS (11/");
    expect(palettePlain).toContain("#");
    for (const line of paletteFrame.lines) {
      expect(hasEmoji(line)).toBe(false);
    }

    // ── Context Compaction Check ─────────────────────────────────────────────
    for (let n = 4; n <= 24; n++) {
      await conversation.recordTurn({
        userPrompt: `follow up step ${n}`,
        assistantResponse: `completed follow up step ${n}`,
        mode: "agent",
      });
    }
    const compactedCtx = conversation.buildPromptContext("final verification check", {
      contextWindow: 8192,
    });
    expect(compactedCtx.compactedSummary).not.toBeNull();
    expect(compactedCtx.messages.length).toBeLessThan(48);

    const tier1Startup = buildSessionStartupContext({
      sessionId,
      workspacePath: tmpWsDir,
      projectContext: null,
      workingSetBlock: conversation.buildWorkingSetBlock(),
    });
    expect(tier1Startup).toContain("## Active Goals");
    expect(tier1Startup).not.toContain("Progress:");
    expect(tier1Startup).toContain("index.html");
  });
});

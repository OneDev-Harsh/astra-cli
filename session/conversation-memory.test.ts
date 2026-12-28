import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionTracker } from "../modes/agent/action-tracker.ts";
import { LegacyUiAdapter } from "../tui/legacy-adapter.ts";
import { buildSessionStartupContext } from "./context-builder.ts";
import { InteractiveSessionMemory } from "./conversation-memory.ts";
import { beginSession, endSession } from "./session-manager.ts";
import { _resetSessionStoreCache, getSession } from "./store.ts";

let tempCfgDir = "";
let tempWsDir = "";

beforeEach(() => {
  tempCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-conv-cfg-"));
  tempWsDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-conv-ws-"));
  process.env.ASTRA_CONFIG_DIR = tempCfgDir;
  _resetSessionStoreCache();
});

afterEach(() => {
  _resetSessionStoreCache();
  delete process.env.ASTRA_CONFIG_DIR;
  fs.rmSync(tempCfgDir, { recursive: true, force: true });
  fs.rmSync(tempWsDir, { recursive: true, force: true });
});

describe("session/conversation-memory multi-turn continuity & working set", () => {
  test("preserves same sessionId, artifact working set, and prior turn messages on Turn 1 -> Turn 2", async () => {
    const conv = InteractiveSessionMemory.startOrResume({
      workspacePath: tempWsDir,
      mode: "agent",
    });
    const sid = conv.getSessionId();
    expect(getSession(sid)?.status).toBe("active");

    const tracker = new ActionTracker();
    tracker.log({
      type: "file_create",
      path: "index.html",
      status: "approved",
      userApproved: true,
      details: { after: "<html><body><h1>Hi</h1></body></html>" },
    });

    await conv.recordTurn({
      userPrompt: "make an html file",
      assistantResponse: "Created a clean HTML page in index.html.",
      mode: "agent",
      actions: tracker.getActions(),
    });

    // Session stays active across turns until /exit
    expect(getSession(sid)?.status).toBe("active");
    expect(conv.getSessionId()).toBe(sid);

    // Turn 2 builds ModelMessage[] + Active Session Working Set
    const ctx = conv.buildPromptContext("change the theme to bright colors");
    expect(ctx.messages.length).toBe(3);
    expect(ctx.messages[0]).toEqual({ role: "user", content: "make an html file" });
    expect(ctx.messages[1]?.role).toBe("assistant");
    expect(ctx.messages[1]?.content).toContain("created index.html");
    expect(ctx.messages[1]?.content).toContain("Created a clean HTML page");
    expect(ctx.messages[2]).toEqual({ role: "user", content: "change the theme to bright colors" });

    const wsBlock = conv.buildWorkingSetBlock();
    expect(wsBlock).toContain("## Active Session Working Set");
    expect(wsBlock).toContain("Recently created: index.html (turn 1)");
    expect(wsBlock).toContain("brighter");

    const tier1 = buildSessionStartupContext({
      sessionId: sid,
      workspacePath: tempWsDir,
      workingSetBlock: wsBlock,
    });
    expect(tier1).toContain("Recently created: index.html");
  });

  test("rehydrates full turns and recentArtifacts from SQLite after process/adapter restart", async () => {
    const conv = InteractiveSessionMemory.startOrResume({
      workspacePath: tempWsDir,
      mode: "agent",
    });
    const sid = conv.getSessionId();

    const tracker = new ActionTracker();
    tracker.log({
      type: "file_create",
      path: "app.css",
      status: "approved",
      userApproved: true,
      details: { after: "body { color: #111; }" },
    });
    await conv.recordTurn({
      userPrompt: "make css",
      assistantResponse: "Wrote app.css.",
      mode: "agent",
      actions: tracker.getActions(),
    });

    // Simulate reload via /session resume or carryover across legacy <-> enhanced switch
    const reloaded = InteractiveSessionMemory.loadExisting(sid);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.getTurns().length).toBe(1);
    expect(reloaded!.getWorkingState().recentArtifacts[0]?.path).toBe("app.css");

    // Carryover across LegacyUiAdapter keeps the exact same conversation object
    const ui = new LegacyUiAdapter();
    await ui.mount({
      mode: "ask",
      sessionId: sid,
      usage: { inputTokens: 0, outputTokens: 0 },
      transcript: [],
      conversation: reloaded!,
    });
    expect(ui.getCarryover().conversation?.getSessionId()).toBe(sid);

    reloaded!.finish("completed");
    expect(getSession(sid)?.status).toBe("completed");
  });

  test("Tier-2 compaction across 25 turns retains recent verbatim turns and working set", async () => {
    const conv = InteractiveSessionMemory.startOrResume({
      workspacePath: tempWsDir,
      mode: "agent",
    });
    conv.recordArtifact("index.html", "created");

    for (let i = 1; i <= 25; i++) {
      await conv.recordTurn({
        userPrompt: `Turn ${i}: update section ${i} inside src/mod_${i}.ts`,
        assistantResponse: `Updated section ${i} with clean layout and verified styling output. `.repeat(5),
        mode: "agent",
      });
    }

    const built = conv.buildPromptContext("now change the theme to bright colors", {
      contextWindow: 8192,
    });
    expect(built.compactedSummary).not.toBeNull();
    expect(built.compactedSummary).toContain("<session_working_state");
    expect(built.messages[built.messages.length - 1]?.content).toBe("now change the theme to bright colors");
    // Working set still preserves index.html / recent turns
    expect(conv.buildWorkingSetBlock()).toContain("index.html");
  });

  test("short-window single-shot follow-up detects related session with 0% keyword overlap within 5 min", async () => {
    const t1 = beginSession({
      workspacePath: tempWsDir,
      mode: "agent",
      goal: "make an html file",
    });
    const tracker = new ActionTracker();
    tracker.log({
      type: "file_create",
      path: "index.html",
      status: "approved",
      userApproved: true,
      details: { after: "<html></html>" },
    });
    await endSession(t1.entry.id, tracker, "Created index.html");

    const t2 = beginSession({
      workspacePath: tempWsDir,
      mode: "agent",
      goal: "change the theme to bright colors",
    });
    expect(t2.autoResumed).toBe(true);
    expect(t2.resumedFrom?.id).toBe(t1.entry.id);
    expect(t2.contextSummary).toContain("index.html");
  });
});

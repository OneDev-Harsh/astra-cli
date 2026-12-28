import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearModelCache } from "../../ai/index.ts";
import { getConfig, reloadConfig, type UiMode } from "../../config/index.ts";
import { goalManager } from "../../session/index.ts";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { LegacyUiAdapter } from "../legacy-adapter.ts";
import { executeSlashCommand, matchSlashCommands, type SlashCommandContext } from "./registry.ts";

let tempCfgDir = "";
let tempWsDir = "";

beforeEach(() => {
  tempCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-cmd-cfg-"));
  tempWsDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-cmd-ws-"));
  process.env.ASTRA_CONFIG_DIR = tempCfgDir;
  _resetSessionStoreCache();
  reloadConfig();
  clearModelCache();
});

afterEach(() => {
  _resetSessionStoreCache();
  delete process.env.ASTRA_CONFIG_DIR;
  reloadConfig();
  clearModelCache();
  fs.rmSync(tempCfgDir, { recursive: true, force: true });
  fs.rmSync(tempWsDir, { recursive: true, force: true });
});

function makeContext(overrides?: Partial<SlashCommandContext>) {
  const logs: Array<{ level: string; message: string }> = [];
  let mode: SlashCommandContext["mode"] = "agent";
  let switchedTo: UiMode | undefined;
  let cleared = false;
  let exited = false;

  const adapter = new LegacyUiAdapter();
  const ctx: SlashCommandContext = {
    workspacePath: tempWsDir,
    sessionId: "sess-cmd-1",
    mode,
    setMode: (next) => {
      mode = next;
    },
    uiAdapter: adapter,
    switchUi: async (target) => {
      switchedTo = target;
    },
    clearStream: () => {
      cleared = true;
    },
    requestExit: () => {
      exited = true;
    },
    emit: (level, message) => {
      logs.push({ level, message });
    },
    ...overrides,
  };

  return {
    ctx,
    logs,
    getMode: () => mode,
    getSwitchedTo: () => switchedTo,
    wasCleared: () => cleared,
    wasExited: () => exited,
  };
}

describe("tui/commands/registry unified slash commands", () => {
  test("matchSlashCommands discovers aliases and commands cleanly", () => {
    const matches = matchSlashCommands("/go");
    expect(matches.some((m) => m.command === "/goal")).toBe(true);
    expect(matchSlashCommands("/?").some((m) => m.command === "/help")).toBe(true);
    expect(matchSlashCommands("plain text")).toEqual([]);
  });

  test("/goal lifecycle creates, adds step, completes, lists, and clears SQLite goals", async () => {
    const { ctx } = makeContext();

    const add = await executeSlashCommand("/goal add Ship SQLite engine", ctx);
    expect(add.ok).toBe(true);

    const step = await executeSlashCommand("/goal step 1 Write migration v2", ctx);
    expect(step.ok).toBe(true);

    const done = await executeSlashCommand("/goal done 1.1", ctx);
    expect(done.ok).toBe(true);

    const list = await executeSlashCommand("/goals", ctx);
    expect(list.ok).toBe(true);
    expect(list.message).toContain("1. Ship SQLite engine");
    expect(list.message).toContain("[x] 1.1 Write migration v2");
    expect(list.message).not.toContain("%");

    expect(goalManager.listActiveGoals("sess-cmd-1").goals.length).toBe(1);

    // Archive batch and verify /goals history outputs archived items cleanly
    goalManager.setGoalStatus("1", "sess-cmd-1", "completed");
    goalManager.archiveActiveGoals("sess-cmd-1");
    expect(goalManager.listActiveGoals("sess-cmd-1").goals.length).toBe(0);

    const hist = await executeSlashCommand("/goals history", ctx);
    expect(hist.ok).toBe(true);
    expect(hist.message).toContain("Batch 1");
    expect(hist.message).toContain("Ship SQLite engine");
  });

  test("/ui persists widget and density updates cleanly without wiping unrelated keys", async () => {
    const { ctx, getSwitchedTo } = makeContext();

    const sw = await executeSlashCommand("/ui enhanced", ctx);
    expect(sw.ok).toBe(true);
    expect(getSwitchedTo()).toBe("enhanced");

    const wRes = await executeSlashCommand("/ui widget metrics on", ctx);
    expect(wRes.ok).toBe(true);

    const dRes = await executeSlashCommand("/ui density compact", ctx);
    expect(dRes.ok).toBe(true);

    const cfg = getConfig();
    expect(cfg.ui?.widgets?.metrics).toBe(true);
    expect(cfg.ui?.density).toBe("compact");
  });

  test("/mode, /memory, /index, /status, /clear, /exit, and CLI_ONLY notices execute cleanly", async () => {
    const { ctx, getMode, wasCleared, wasExited } = makeContext();

    const mRes = await executeSlashCommand("/mode plan", ctx);
    expect(mRes.ok).toBe(true);
    expect(getMode()).toBe("plan");

    const memAdd = await executeSlashCommand('/memory add preference pkgmgr "Always use bun"', ctx);
    expect(memAdd.ok).toBe(true);
    const memRecall = await executeSlashCommand("/memory recall bun", ctx);
    expect(memRecall.ok).toBe(true);
    expect(memRecall.message).toContain("pkgmgr");

    fs.writeFileSync(path.join(tempWsDir, "index.ts"), "export const x = 1;\n", "utf8");
    const idxRes = await executeSlashCommand("/index rebuild", ctx);
    expect(idxRes.ok).toBe(true);
    expect(idxRes.message).toContain("Indexed");

    const stRes = await executeSlashCommand("/status", ctx);
    expect(stRes.ok).toBe(true);
    expect(stRes.message).toContain("Memories");

    const resetRes = await executeSlashCommand("/reset", ctx);
    expect(resetRes.handled).toBe(true);
    expect(resetRes.ok).toBe(false);
    expect(resetRes.message).toContain("astra reset");

    const clrRes = await executeSlashCommand("/clear", ctx);
    expect(clrRes.ok).toBe(true);
    expect(wasCleared()).toBe(true);

    const exitRes = await executeSlashCommand("/exit", ctx);
    expect(exitRes.shouldExit).toBe(true);
    expect(wasExited()).toBe(true);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { ActionTracker } from "./action-tracker.ts";
import { groupPending } from "./approval.ts";
import { composeBeforeAfter, formatPatch } from "./diff-view.ts";
import { ToolExecutor } from "./tool-executor.ts";
import { defaultAgentConfig, type ActionLog } from "./types.ts";

describe("diff-view and approval grouping", () => {
  let tmpRoot: string;
  let tmpDir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-diff-approval-"));
    tmpDir = path.join(tmpRoot, "workspace");
    const cfgDir = path.join(tmpRoot, "config");
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    process.env.ASTRA_CONFIG_DIR = cfgDir;
    _resetSessionStoreCache();
  });

  afterEach(() => {
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
    else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("formatPatch renders create, multi-hunk modify, delete, and no-op diffs", () => {
    const created = formatPatch("new.ts", "", "line1\nline2\n");
    expect(created).toContain("+line1");
    expect(created).toContain("+line2");

    const beforeLines = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`);
    const afterLines = [...beforeLines];
    afterLines[1] = "row-2-edited";
    afterLines[18] = "row-19-edited";
    const modified = formatPatch("app.ts", beforeLines.join("\n"), afterLines.join("\n"));
    expect(modified).toContain("-row-2");
    expect(modified).toContain("+row-2-edited");
    expect(modified).toContain("-row-19");
    expect(modified).toContain("+row-19-edited");

    const deleted = formatPatch("old.ts", "gone\n", "");
    expect(deleted).toContain("-gone");

    const noop = formatPatch("same.ts", "same\n", "same\n");
    expect(noop).not.toContain("\n@@");
  });

  test("composeBeforeAfter collapses sequential create -> edit -> edit -> delete transitions", () => {
    const baseTime = Date.now();
    const editSeq: ActionLog[] = [
      {
        id: "1",
        timestamp: new Date(baseTime),
        type: "file_create",
        path: "src/mod.ts",
        details: { after: "const v = 1;\n" },
        status: "pending",
      },
      {
        id: "2",
        timestamp: new Date(baseTime + 10),
        type: "file_modify",
        path: "src/mod.ts",
        details: { before: "const v = 1;\n", after: "const v = 2;\n" },
        status: "pending",
      },
      {
        id: "3",
        timestamp: new Date(baseTime + 20),
        type: "file_modify",
        path: "src/mod.ts",
        details: { before: "const v = 2;\n", after: "const v = 3;\n" },
        status: "pending",
      },
    ];
    expect(composeBeforeAfter(editSeq)).toEqual({ before: "", after: "const v = 3;\n" });

    const withDelete: ActionLog[] = [
      ...editSeq,
      {
        id: "4",
        timestamp: new Date(baseTime + 30),
        type: "file_delete",
        path: "src/mod.ts",
        details: { before: "const v = 3;\n" },
        status: "pending",
      },
    ];
    expect(composeBeforeAfter(withDelete)).toEqual({ before: "const v = 3;\n", after: "" });
  });

  test("groupPending groups files alphabetically, keeps folder/shell separate, and partial approval applies only approved files", async () => {
    const tracker = new ActionTracker();
    const config = defaultAgentConfig();
    config.codebasePath = tmpDir;
    const executor = new ToolExecutor(tracker, config);

    executor.createFolder("src");
    executor.createFile("z-rejected.ts", "export const rejected = true;\n");
    executor.createFile("a-approved.ts", "export const approved = 1;\n");
    executor.replaceInFile("a-approved.ts", "approved = 1", "approved = 2");
    executor.queueShell("echo queued-cmd");

    const pending = tracker.getPendingMutations();
    const groups = groupPending(pending);

    expect(groups.map((g) => g.label)).toEqual([
      "a-approved.ts (file_create, file_modify)",
      "Create folder: src",
      "z-rejected.ts (file_create)",
      "Shell: echo queued-cmd",
    ]);

    expect(groups[0]?.actionIds.length).toBe(2);
    expect(groups[0]?.patch).toContain("+export const approved = 2;");
    expect(groups[1]?.patch).toBeNull();
    expect(groups[3]?.patch).toBeNull();

    // Partially approve only a-approved.ts and src, reject z-rejected.ts + queued shell
    for (const action of pending) {
      if (action.path === "a-approved.ts" || action.path === "src") {
        tracker.updateStatus(action.id, "approved", true);
      } else {
        tracker.updateStatus(action.id, "rejected", false);
        if (action.path === "z-rejected.ts") {
          executor.discardStagedPath(action.path);
        }
      }
    }

    const res = executor.applyApprovedFromTracker();
    expect(res.errors).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, "a-approved.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, "a-approved.ts"), "utf8")).toContain("approved = 2");
    expect(fs.existsSync(path.join(tmpDir, "src"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "z-rejected.ts"))).toBe(false);
  });
});

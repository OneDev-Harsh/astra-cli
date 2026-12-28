import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { ActionHistoryManager } from "../../session/action-history.ts";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { ActionTracker } from "./action-tracker.ts";
import { groupPending } from "./approval.ts";
import { composeBeforeAfter, formatBinarySummaryCard, formatPatch } from "./diff-view.ts";
import { ToolExecutor } from "./tool-executor.ts";
import { defaultAgentConfig } from "./types.ts";

describe("binary document staging, structural diffs, and workspace safety", () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let configDir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-bin-stage-"));
    workspaceDir = path.join(tmpRoot, "workspace");
    configDir = path.join(tmpRoot, "config");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    process.env.ASTRA_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
    else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("stages binary create -> multi-edit in overlay, renders structural diff cards, applies atomically on approval, and logs SHA-256 without binary dumps", async () => {
    const tracker = new ActionTracker();
    const config = defaultAgentConfig();
    config.codebasePath = workspaceDir;
    const executor = new ToolExecutor(tracker, config);

    const bytesV1 = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const bytesV2 = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6, 5, 4]);

    executor.stageBinaryFile("reports/q4-summary.xlsx", bytesV1, {
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      operation: "create",
      summary: {
        format: "Excel Workbook (.xlsx)",
        structure: '2 sheets ("Summary": 14 rows x 6 cols, 3 formulas; "Raw Data": 120 rows x 6 cols)',
      },
    });

    // Must not exist on disk prior to approval
    const diskPath = path.join(workspaceDir, "reports/q4-summary.xlsx");
    expect(fs.existsSync(diskPath)).toBe(false);

    // Chained read inside same session sees staged bytes
    const readV1 = executor.readBinaryFile("reports/q4-summary.xlsx");
    expect(readV1.fromOverlay).toBe(true);
    expect(readV1.bytes).toEqual(bytesV1);

    // Chained edit inside same session transitions seamlessly
    executor.stageBinaryFile("reports/q4-summary.xlsx", bytesV2, {
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      operation: "modify",
      summary: {
        format: "Excel Workbook (.xlsx)",
        structure: '2 sheets ("Summary": 15 rows x 6 cols, 4 formulas; "Raw Data": 120 rows x 6 cols)',
        changes: ['Appended row 15 to "Summary"', "Updated TOTAL formula"],
      },
    });

    // UTF-8 text tools must reject binary paths cleanly
    expect(() => executor.readFile("reports/q4-summary.xlsx")).toThrow("inspect_document");
    expect(() => executor.modifyFile("reports/q4-summary.xlsx", "corrupt")).toThrow("binary Office/PDF");

    // groupPending collapses multiple binary ops into structural card
    const groups = groupPending(tracker.getPendingMutations());
    expect(groups.length).toBe(1);
    expect(groups[0]?.isBinary).toBe(true);
    expect(groups[0]?.actionIds.length).toBe(2);
    expect(groups[0]?.patch).toContain("[CREATE] reports/q4-summary.xlsx");
    expect(groups[0]?.patch).toContain("Format: Excel Workbook (.xlsx)");
    expect(groups[0]?.patch).toContain('Changes: Appended row 15 to "Summary"; Updated TOTAL formula');

    for (const id of groups[0]!.actionIds) {
      tracker.updateStatus(id, "approved", true);
    }
    const { errors } = executor.applyApprovedFromTracker();
    expect(errors).toEqual([]);

    // Verify exact binary bytes landed on disk
    expect(fs.existsSync(diskPath)).toBe(true);
    expect(new Uint8Array(fs.readFileSync(diskPath))).toEqual(bytesV2);
    expect(executor.hasStagedBinary("reports/q4-summary.xlsx")).toBe(false);

    // Record to actions.jsonl and verify metadata-only serialization (zero raw binary/base64 dump)
    const actions = tracker.getActions().filter((a) => a.status === "approved");
    await ActionHistoryManager.recordGlobalActions("sess_bin_1", workspaceDir, actions);
    const historyFile = path.join(configDir, "history", "actions.jsonl");
    const jsonl = fs.readFileSync(historyFile, "utf8");
    expect(jsonl).toContain("sha256After");
    expect(jsonl).toContain("reports/q4-summary.xlsx");
    expect(jsonl).not.toContain('"after":');
  });

  test("rejecting staged binary modification leaves original disk bytes intact and blocks path traversal", () => {
    const tracker = new ActionTracker();
    const config = defaultAgentConfig();
    config.codebasePath = workspaceDir;
    const executor = new ToolExecutor(tracker, config);

    const diskPath = path.join(workspaceDir, "decks/pitch.pptx");
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    const origBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 10, 20, 30]);
    fs.writeFileSync(diskPath, origBytes);

    const nextBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 99, 98, 97, 96]);
    executor.stageBinaryFile("decks/pitch.pptx", nextBytes, {
      mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      operation: "modify",
      summary: {
        format: "PowerPoint (.pptx)",
        changes: ['Replaced "Q3" -> "Q4" across 4 slides'],
      },
    });

    const groups = groupPending(tracker.getPendingMutations());
    expect(groups[0]?.patch).toContain("[MODIFY] decks/pitch.pptx (7 B -> 8 B)");
    expect(groups[0]?.patch).toContain("Format: PowerPoint (.pptx)");

    for (const id of groups[0]!.actionIds) {
      tracker.updateStatus(id, "rejected", false);
    }
    executor.discardStagedPath("decks/pitch.pptx");
    const { errors } = executor.applyApprovedFromTracker();
    expect(errors).toEqual([]);
    expect(new Uint8Array(fs.readFileSync(diskPath))).toEqual(origBytes);

    // Path traversal blocked on read and write
    expect(() => executor.readBinaryFile("../../outside.pdf")).toThrow("Path traversal");
    expect(() =>
      executor.stageBinaryFile("../../outside.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        mediaType: "application/pdf",
        summary: { format: "PDF Document (.pdf)" },
      }),
    ).toThrow("Path traversal");

    // Existing text file diffing & composeBeforeAfter remain identical
    const textTracker = new ActionTracker();
    const textExec = new ToolExecutor(textTracker, config);
    textExec.createFile("notes.txt", "hello\n");
    textExec.replaceInFile("notes.txt", "hello", "world");
    const textActs = textTracker.getPendingMutations();
    const composed = composeBeforeAfter(textActs);
    expect(composed).toEqual({ before: "", after: "world\n" });
    expect(formatPatch("notes.txt", composed.before, composed.after)).toContain("+world");

    const card = formatBinarySummaryCard("file_create", "a.pdf", {
      binaryFormat: "PDF Document (.pdf)",
      binaryStructure: "3 pages",
      byteSizeAfter: 2048,
    });
    expect(card).toContain("[CREATE] a.pdf (2.0 KB)");
  });
});

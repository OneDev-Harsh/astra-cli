import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import type { ResolvedProviderConfig } from "../../ai/index.ts";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { createAskTools } from "../ask/orchestrator.ts";
import { getFastPathIntent } from "../auto.ts";
import { selectRoleTools } from "../multi/multi-agent-orchestrator.ts";
import { WorkflowBuilder } from "../multi/workflow-builder.ts";
import { filterToolsForProfile, isDocumentRequest } from "../stream-helpers.ts";
import { ActionTracker } from "./action-tracker.ts";
import { createAgentTools } from "./agent-tools.ts";
import {
  ALL_DOCUMENT_TOOL_NAMES,
  MUTATING_DOCUMENT_TOOL_NAMES,
  createDocumentTools,
} from "./document-tools.ts";
import { ToolExecutor } from "./tool-executor.ts";
import { defaultAgentConfig } from "./types.ts";

describe("modes/agent document-tools, isolation, and on-demand routing", () => {
  let tmpRoot: string;
  let tmpDir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-doctools-"));
    tmpDir = path.join(tmpRoot, "workspace");
    const cfgDir = path.join(tmpRoot, "config");
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    process.env.ASTRA_CONFIG_DIR = cfgDir;
  });

  afterEach(() => {
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
    else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("executes all 10 document tools via binary staging and leaves disk untouched until approval", async () => {
    const tracker = new ActionTracker();
    const config = defaultAgentConfig();
    config.codebasePath = tmpDir;
    const executor = new ToolExecutor(tracker, config);
    const tools = createDocumentTools(executor);
    const execCtx = { toolCallId: "tc-1", messages: [] };

    // 1. Word create -> inspect -> read -> edit (staged)
    await tools.create_word_doc.execute!(
      {
        path: "docs/report.docx",
        title: "System Design",
        blocks: [{ type: "heading", level: 1, text: "Overview" }, { type: "paragraph", text: "Initial Q3 scope" }],
      },
      execCtx,
    );
    expect(fs.existsSync(path.join(tmpDir, "docs/report.docx"))).toBe(false);

    const docxInsp = await tools.inspect_document.execute!({ path: "docs/report.docx" }, execCtx);
    expect(docxInsp).toContain('"format": "docx"');
    expect(docxInsp).toContain('"fromStagedOverlay": true');

    await tools.edit_word_doc.execute!(
      { path: "docs/report.docx", operations: [{ op: "find_replace", find: "Q3", replace: "Q4" }] },
      execCtx,
    );
    const docxRead = await tools.read_document.execute!({ path: "docs/report.docx" }, execCtx);
    expect(docxRead).toContain("Initial Q4 scope");

    // 2. Excel create -> edit -> read
    await tools.create_excel_workbook.execute!(
      {
        path: "sheets/budget.xlsx",
        sheets: [{ name: "Budget", headers: ["Item", "Cost"], rows: [["Compute", 500]] }],
      },
      execCtx,
    );
    await tools.edit_excel_workbook.execute!(
      { path: "sheets/budget.xlsx", operations: [{ op: "append_rows", sheet: "Budget", rows: [["Storage", 300]] }] },
      execCtx,
    );
    const xlsxRead = await tools.read_document.execute!({ path: "sheets/budget.xlsx", sheet: "Budget" }, execCtx);
    expect(xlsxRead).toContain("Storage");

    // 3. PowerPoint create -> edit -> read
    await tools.create_presentation.execute!(
      {
        path: "decks/pitch.pptx",
        slides: [{ layout: "title", title: "Pitch V1", notes: "Draft notes" }],
      },
      execCtx,
    );
    await tools.edit_presentation.execute!(
      {
        path: "decks/pitch.pptx",
        operations: [{ op: "append_slides", slides: [{ title: "Traction", bullets: ["10x growth"] }] }],
      },
      execCtx,
    );
    const pptxRead = await tools.read_document.execute!({ path: "decks/pitch.pptx" }, execCtx);
    expect(pptxRead).toContain("Traction");

    // 4. PDF create -> edit -> read (staged until rejection/approval)
    await tools.create_pdf_doc.execute!(
      {
        path: "pdfs/brief.pdf",
        title: "Brief",
        blocks: [{ type: "paragraph", text: "Hello PDF world" }],
      },
      execCtx,
    );
    await tools.edit_pdf_doc.execute!(
      { path: "pdfs/brief.pdf", operations: [{ op: "add_watermark", text: "DRAFT" }] },
      execCtx,
    );
    const pdfRead = await tools.read_document.execute!({ path: "pdfs/brief.pdf" }, execCtx);
    expect(pdfRead).toContain("Hello PDF world");
    expect(pdfRead).toContain("DRAFT");

    // Reject pdf, approve docx/xlsx/pptx
    for (const action of tracker.getPendingMutations()) {
      if (action.path === "pdfs/brief.pdf") {
        tracker.updateStatus(action.id, "rejected", false);
      } else {
        tracker.updateStatus(action.id, "approved", true);
      }
    }
    executor.discardStagedPath("pdfs/brief.pdf");

    const { errors } = executor.applyApprovedFromTracker();
    expect(errors).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, "docs/report.docx"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "sheets/budget.xlsx"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "decks/pitch.pptx"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "pdfs/brief.pdf"))).toBe(false);
  }, 20_000);

  test("isDocumentRequest detects document prompts accurately without false-triggering on source files", () => {
    expect(isDocumentRequest("create a quarterly Excel budget")).toBe(true);
    expect(isDocumentRequest("edit deck.pptx")).toBe(true);
    expect(isDocumentRequest("summarize report.pdf")).toBe(true);
    expect(isDocumentRequest("can you make a ppt for this project?")).toBe(true);
    expect(isDocumentRequest("read ./docs/spec.docx")).toBe(true);

    expect(isDocumentRequest("refactor document-tools.ts")).toBe(false);
    expect(isDocumentRequest("fix store.ts")).toBe(false);
    expect(isDocumentRequest("fix bug in pdf-engine.ts")).toBe(false);
    expect(isDocumentRequest("check cdp-browser.test.ts")).toBe(false);
  });

  test("Auto Mode routes doc create/edit -> agent and doc summarize/inspect -> ask", () => {
    expect(getFastPathIntent("create a pitch deck pptx")).toBe("agent");
    expect(getFastPathIntent("can you make a ppt for this project?")).toBe("agent");
    expect(getFastPathIntent("edit budget.xlsx to add Q4 totals?")).toBe("agent");

    expect(getFastPathIntent("summarize report.pdf")).toBe("ask");
    expect(getFastPathIntent("what is inside Q4.xlsx?")).toBe("ask");
    expect(getFastPathIntent("inspect slides in deck.pptx")).toBe("ask");
  });

  test("Ask Mode, Multi-Agent roles, and local core profile strictly enforce tool isolation", () => {
    const config = defaultAgentConfig();
    config.codebasePath = tmpDir;
    const tracker = new ActionTracker();
    const executor = new ToolExecutor(tracker, config);

    // Ask Mode exposes ONLY read-only document tools
    const askTools = createAskTools(executor, tracker, tmpDir);
    expect("inspect_document" in askTools).toBe(true);
    expect("read_document" in askTools).toBe(true);
    for (const mut of MUTATING_DOCUMENT_TOOL_NAMES) {
      expect(mut in askTools).toBe(false);
    }

    // Local core profile omits doc tools on normal coding prompts and includes on doc prompts
    const localCore: ResolvedProviderConfig = {
      provider: "ollama",
      backend: "ollama",
      modelId: "qwen3.5:9b",
      baseUrl: "http://127.0.0.1:11434/v1",
      timeoutMs: 120_000,
      thinking: "auto",
      structuredOutputs: false,
      toolProfile: "core",
      resolvedToolProfile: "core",
    };

    const fullAgentSurface = {
      ...createAgentTools(executor),
      ...createDocumentTools(executor),
    };

    const normalCodingTools = filterToolsForProfile(fullAgentSurface, localCore, {
      isDocumentRequest: false,
    });
    for (const docTool of ALL_DOCUMENT_TOOL_NAMES) {
      expect(docTool in normalCodingTools).toBe(false);
    }

    const docPromptTools = filterToolsForProfile(fullAgentSurface, localCore, {
      isDocumentRequest: true,
    });
    for (const docTool of ALL_DOCUMENT_TOOL_NAMES) {
      expect(docTool in docPromptTools).toBe(true);
    }

    // Multi-agent role isolation: researcher gets read-only doc tools, implementer gets all 10
    const wf = new WorkflowBuilder("wf-doc", "Create a Q4 sales report.docx")
      .addResearcher("res", "Researcher", "Inspect files")
      .addImplementer("imp", "Implementer", "Build docx")
      .build();

    const resTools = selectRoleTools(wf.goal, fullAgentSurface, wf.agents[0]!);
    expect("inspect_document" in resTools).toBe(true);
    expect("read_document" in resTools).toBe(true);
    for (const mut of MUTATING_DOCUMENT_TOOL_NAMES) {
      expect(mut in resTools).toBe(false);
    }

    const impTools = selectRoleTools(wf.goal, fullAgentSurface, wf.agents[1]!);
    for (const docTool of ALL_DOCUMENT_TOOL_NAMES) {
      expect(docTool in impTools).toBe(true);
    }
  });
});

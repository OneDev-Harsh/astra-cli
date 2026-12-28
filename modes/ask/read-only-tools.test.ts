import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import type { ResolvedProviderConfig } from "../../ai/index.ts";
import { ActionTracker } from "../agent/action-tracker.ts";
import { ToolExecutor } from "../agent/tool-executor.ts";
import { defaultAgentConfig } from "../agent/types.ts";
import { filterToolsForProfile } from "../stream-helpers.ts";
import { createAskTools } from "./orchestrator.ts";

describe("modes/ask read-only tool allowlist", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-ask-tools-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("exposes strictly approved read-only, web, and session tools and excludes all mutating/shell/browser tools", () => {
    const config = defaultAgentConfig();
    config.codebasePath = tmpDir;
    config.tools.allowShellExecution = false;
    config.tools.allowFileModification = false;
    config.tools.allowFolderCreation = false;
    config.tools.allowFileCreation = false;

    const tracker = new ActionTracker();
    const executor = new ToolExecutor(tracker, config);
    const askTools = createAskTools(executor, tracker, config.codebasePath);

    const names = new Set(Object.keys(askTools));
    const expectedAllowed = [
      "read_file",
      "read_multiple_files",
      "list_files",
      "search_files",
      "analyze_codebase",
      "grep",
      "git_status",
      "git_diff",
      "git_log",
      "read_package_json",
      "detect_framework",
      "list_skills",
      "read_skill",
      "web_search",
      "fetch_url",
      "session_search",
      "inspect_document",
      "read_document",
      "search_workspace",
      "recall_memory",
    ];
    for (const toolName of expectedAllowed) {
      expect(names.has(toolName)).toBe(true);
    }

    const forbiddenTools = [
      "create_file",
      "modify_file",
      "delete_file",
      "replace_in_file",
      "append_to_file",
      "insert_at_line",
      "create_folder",
      "run_command",
      "run_background_command",
      "execute_shell",
      "fetch_premium_ui_component",
      "query_global_design_system",
      "format_project",
      "browser_navigate",
      "browser_click",
      "browser_type",
      "create_word_doc",
      "edit_word_doc",
      "create_excel_workbook",
      "edit_excel_workbook",
      "create_presentation",
      "edit_presentation",
      "create_pdf_doc",
      "edit_pdf_doc",
      "save_memory",
      "manage_goals",
    ];
    for (const blocked of forbiddenTools) {
      expect(names.has(blocked)).toBe(false);
      expect([...names].some((n) => n.startsWith("browser_"))).toBe(false);
    }

    // Core tool profile filtering also never leaks any mutating or browser tool
    const coreConfig: ResolvedProviderConfig = {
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
    const coreAskTools = filterToolsForProfile(askTools, coreConfig);
    for (const blocked of forbiddenTools) {
      expect(blocked in coreAskTools).toBe(false);
    }
    expect("read_file" in coreAskTools).toBe(true);
  });
});

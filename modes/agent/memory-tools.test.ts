import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedProviderConfig } from "../../ai/index.ts";
import { validateConfig } from "../../config/index.ts";
import { listMemories } from "../../core/memory/index.ts";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { createAskTools } from "../ask/orchestrator.ts";
import { selectRoleTools } from "../multi/multi-agent-orchestrator.ts";
import { WorkflowBuilder } from "../multi/workflow-builder.ts";
import { filterToolsForProfile } from "../stream-helpers.ts";
import { ActionTracker } from "./action-tracker.ts";
import { createMemoryTools, createReadOnlyMemoryTools } from "./memory-tools.ts";
import { ToolExecutor } from "./tool-executor.ts";
import { defaultAgentConfig } from "./types.ts";

describe("modes/agent memory-tools, mode isolation, config validation, and core profile retention", () => {
  let tmpRoot = "";
  let wsDir = "";
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env["ASTRA_CONFIG_DIR"];
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-memtools-"));
    process.env["ASTRA_CONFIG_DIR"] = path.join(tmpRoot, "config");
    wsDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    _resetSessionStoreCache();
  });

  afterEach(() => {
    _resetSessionStoreCache();
    if (prevConfigDir === undefined) delete process.env["ASTRA_CONFIG_DIR"];
    else process.env["ASTRA_CONFIG_DIR"] = prevConfigDir;
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("executes save_memory, recall_memory, and search_workspace and rejects secret keys", async () => {
    fs.writeFileSync(
      path.join(wsDir, "src", "server.ts"),
      "export function startHealthCheck() {\n  return { ok: true };\n}\n",
      "utf8",
    );

    const savedNotices: string[] = [];
    const tools = createMemoryTools(wsDir, {
      sessionId: "sess_test_1",
      onSaveNotice: (msg) => savedNotices.push(msg),
    });
    const execCtx = { toolCallId: "tc-mem", messages: [] };

    const wsRes = await tools["search_workspace"].execute({ query: "startHealthCheck" }, execCtx);
    expect(wsRes).toContain("src/server.ts");

    const okSave = await tools["save_memory"].execute(
      {
        key: "runtime-choice",
        content: "Use Bun >= 1.0 and sqlite WAL mode",
        category: "architecture",
        scope: "workspace",
      },
      execCtx,
    );
    expect(okSave).toContain("Saved memory [workspace/architecture] runtime-choice");
    expect(savedNotices.length).toBe(1);

    const blockedSecret = await tools["save_memory"].execute(
      {
        key: "openrouter-key",
        content: "sk-or-v1-abc1234567890secretkey",
        category: "fact",
        scope: "workspace",
      },
      execCtx,
    );
    expect(blockedSecret).toContain("Refused:");
    expect(listMemories({ workspacePath: wsDir }).length).toBe(1);

    const recallRes = await tools["recall_memory"].execute({ query: "sqlite WAL" }, execCtx);
    expect(recallRes).toContain("runtime-choice");
    expect(recallRes).toContain("Use Bun >= 1.0");
  });

  test("enforces read-only isolation in Ask Mode and Multi-Agent roles while retaining tools in local core profile", () => {
    const roTools = createReadOnlyMemoryTools(wsDir);
    expect("search_workspace" in roTools).toBe(true);
    expect("recall_memory" in roTools).toBe(true);
    expect("save_memory" in roTools).toBe(false);

    const cfg = defaultAgentConfig();
    cfg.codebasePath = wsDir;
    const tracker = new ActionTracker();
    const askTools = createAskTools(new ToolExecutor(tracker, cfg), tracker, wsDir);
    expect("search_workspace" in askTools).toBe(true);
    expect("recall_memory" in askTools).toBe(true);
    expect("save_memory" in askTools).toBe(false);

    // Multi-agent roles enforce strict role isolation (defense-in-depth)
    const builder = new WorkflowBuilder("wf-1", "Inspect and implement features");
    builder
      .addResearcher("res-1", "Researcher", "Finds context")
      .addReviewer("rev-1", "Reviewer", "Reviews changes")
      .addCoordinator("coord-1", "Coordinator", "Coordinates")
      .addImplementer("imp-1", "Implementer", "Edits code");
    const wf = builder.build();
    const fullTools = createMemoryTools(wsDir);

    const resTools = selectRoleTools(wf.goal, fullTools, wf.agents[0]!);
    expect("search_workspace" in resTools).toBe(true);
    expect("recall_memory" in resTools).toBe(true);
    expect("save_memory" in resTools).toBe(false);

    const revTools = selectRoleTools(wf.goal, fullTools, wf.agents[1]!);
    expect("save_memory" in revTools).toBe(false);

    const coordTools = selectRoleTools(wf.goal, fullTools, wf.agents[2]!);
    expect("save_memory" in coordTools).toBe(false);

    const impTools = selectRoleTools(wf.goal, fullTools, wf.agents[3]!);
    expect("search_workspace" in impTools).toBe(true);
    expect("recall_memory" in impTools).toBe(true);
    expect("save_memory" in impTools).toBe(true);

    // Defense-in-depth even if a caller misconfigures a researcher with save_memory in agent.tools
    const naughtyResearcher = { ...wf.agents[0]!, tools: ["search_workspace", "recall_memory", "save_memory"] };
    expect("save_memory" in selectRoleTools(wf.goal, fullTools, naughtyResearcher)).toBe(false);

    // Local "core" profile retains compact memory & search tools
    const localCoreCfg: ResolvedProviderConfig = {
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
    const coreFiltered = filterToolsForProfile(fullTools, localCoreCfg);
    expect("search_workspace" in coreFiltered).toBe(true);
    expect("recall_memory" in coreFiltered).toBe(true);
    expect("save_memory" in coreFiltered).toBe(true);
  });

  test("validates valid and invalid memory & rag config fields cleanly", () => {
    expect(
      validateConfig({
        memory: { enabled: true, maxPromptTokens: 350, includeGlobal: true },
        rag: {
          enabled: true,
          autoIndex: true,
          maxFileSizeBytes: 262144,
          extraPaths: ["../docs"],
          exclude: ["*.tmp"],
          embedding: {
            provider: "ollama",
            model: "nomic-embed-text",
            baseUrl: "http://127.0.0.1:11434",
            device: "cpu",
            timeoutMs: 8000,
          },
        },
      }),
    ).toEqual([]);

    const badIssues = validateConfig({
      memory: { maxPromptTokens: -5 },
      rag: {
        maxFileSizeBytes: 100,
        embedding: {
          provider: "bad-emb" as "none",
          device: "tpu" as "cpu",
          timeoutMs: 50,
        },
      },
    });
    expect(badIssues.length).toBeGreaterThanOrEqual(4);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { l2Normalize } from "../rag/embedder.ts";
import type { Embedder } from "../rag/types.ts";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { createSession } from "../../session/store.ts";
import {
  MemoryManager,
  MemorySecretError,
  canonicalizeMemoryKey,
  clearMemories,
  forgetMemory,
  getPinnedMemories,
  listMemories,
  recallMemories,
  saveMemory,
} from "./memory-manager.ts";
import { containsSecret, detectSecret } from "./secret-filter.ts";

describe("core/memory secret filter & durable MemoryManager", () => {
  let tmpRoot = "";
  let wsA = "";
  let wsB = "";
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env["ASTRA_CONFIG_DIR"];
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mem-test-"));
    process.env["ASTRA_CONFIG_DIR"] = path.join(tmpRoot, "config");
    wsA = path.join(tmpRoot, "repo-a");
    wsB = path.join(tmpRoot, "repo-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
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

  test("secret filter detects API keys, private keys, connection passwords, and blocks saving them", async () => {
    expect(containsSecret("sk-or-v1-1234567890abcdef1234")).toBe(true);
    expect(containsSecret("ghp_1234567890abcdefghij")).toBe(true);
    expect(containsSecret("AKIAIOSFODNN7EXAMPLE")).toBe(true);
    expect(containsSecret("-----BEGIN RSA PRIVATE KEY-----\nabc")).toBe(true);
    expect(containsSecret("Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def")).toBe(true);
    expect(containsSecret("postgres://admin:supersecretpw@localhost:5432/prod")).toBe(true);
    expect(containsSecret("OPENROUTER_API_KEY=real_live_token_value_1234")).toBe(true);

    // Safe non-secret architectural text & placeholder env refs must pass
    expect(containsSecret("Use OPENROUTER_API_KEY={env:OPENROUTER_API_KEY} or bun test")).toBe(false);
    expect(containsSecret("Always run bun test with temp ASTRA_CONFIG_DIR")).toBe(false);

    let thrown = false;
    try {
      await saveMemory({
        key: "api-token",
        category: "fact",
        scope: "workspace",
        workspacePath: wsA,
        content: "My OpenRouter key is sk-or-v1-secretkey9988776655",
      });
    } catch (err) {
      thrown = err instanceof MemorySecretError;
      expect(detectSecret("sk-or-v1-secretkey9988776655").hasSecret).toBe(true);
    }
    expect(thrown).toBe(true);
    expect(listMemories({ workspacePath: wsA }).length).toBe(0);
  });

  test("enforces canonical key superseding, FTS sync, deduplication, and workspace isolation", async () => {
    const first = await saveMemory({
      key: "  Test Command  ",
      category: "workflow",
      scope: "workspace",
      workspacePath: wsA,
      content: "Run npm test before pushing",
    });
    expect(first.record.canonicalKey).toBe(canonicalizeMemoryKey("Test Command"));
    expect(first.supersededCount).toBe(0);

    // Updating the same canonical key supersedes previous record and removes stale FTS entry
    const updated = await saveMemory({
      key: "test-command",
      category: "workflow",
      scope: "workspace",
      workspacePath: wsA,
      content: "Run bun test before pushing",
    });
    expect(updated.supersededCount).toBe(1);
    expect(updated.deduplicated).toBe(false);

    const activeList = listMemories({ workspacePath: wsA, scope: "workspace" });
    expect(activeList.length).toBe(1);
    expect(activeList[0]?.content).toBe("Run bun test before pushing");

    // Searching for "npm" must NOT match the superseded entry
    const npmRecall = await recallMemories({ query: "npm", workspacePath: wsA, includeSessions: false });
    expect(npmRecall.memories.length).toBe(0);

    // Exact duplicate deduplicates in-place
    const dup = await saveMemory({
      key: "test-command",
      category: "workflow",
      scope: "workspace",
      workspacePath: wsA,
      content: "Run bun test before pushing",
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.record.id).toBe(updated.record.id);

    // Workspace isolation: repo-a memory must NOT leak into repo-b; global memory visible in both
    await saveMemory({
      key: "style-guide",
      category: "preference",
      scope: "global",
      content: "Prefer concise direct engineering explanations",
    });
    await saveMemory({
      key: "db-engine",
      category: "architecture",
      scope: "workspace",
      workspacePath: wsB,
      content: "Uses PostgreSQL 16",
    });

    const pinsA = getPinnedMemories(wsA);
    expect(pinsA.some((m) => m.canonicalKey === "test-command")).toBe(true);
    expect(pinsA.some((m) => m.canonicalKey === "style-guide")).toBe(true);
    expect(pinsA.some((m) => m.canonicalKey === "db-engine")).toBe(false);

    const recallB = await recallMemories({ query: "bun test", workspacePath: wsB, includeSessions: false });
    expect(recallB.memories.some((h) => h.record.workspaceKey !== "" && h.record.canonicalKey === "test-command")).toBe(false);
  });

  test("unifies user_memories + past sessions in recall, supports vector boost, forget, and clear", async () => {
    const stubEmbedder: Embedder = {
      modelId: "stub-mem-emb",
      dim: 2,
      isAvailable: true,
      async embedBatch(texts) {
        return texts.map((t) =>
          l2Normalize(new Float32Array([t.toLowerCase().includes("vram") ? 1 : 0.1, 0.2])),
        );
      },
      async embedQuery(text) {
        return l2Normalize(new Float32Array([text.toLowerCase().includes("gpu") || text.toLowerCase().includes("vram") ? 1 : 0.1, 0.2]));
      },
    };

    const mgr = new MemoryManager(wsA, { embedder: stubEmbedder });
    await mgr.save({
      key: "hardware-vram",
      category: "constraint",
      scope: "global",
      content: "8GB VRAM machine requires CPU embeddings to prevent LLM eviction",
    });

    createSession({
      workspacePath: wsA,
      mode: "agent",
      goal: "Configure 8GB VRAM embedding settings",
    });

    const recalled = await mgr.recall({ query: "gpu constraint" });
    expect(recalled.memories.length).toBeGreaterThanOrEqual(1);
    expect(recalled.memories[0]?.record.canonicalKey).toBe("hardware-vram");
    expect(recalled.memories[0]?.record.accessCount).toBe(1);
    expect(recalled.formatted).toContain("hardware-vram");

    const bySession = await mgr.recall({ query: "8GB VRAM" });
    expect(bySession.relatedSessions.length).toBe(1);

    expect(forgetMemory("hardware-vram", wsA)).toBe(1);
    expect(listMemories({ workspacePath: wsA }).length).toBe(0);

    await mgr.save({ key: "temp-1", category: "fact", scope: "workspace", content: "temp value" });
    expect(clearMemories({ scope: "workspace", workspacePath: wsA })).toBe(1);
  });
});

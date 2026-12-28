import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveMemory } from "../core/memory/memory-manager.ts";
import {
  buildRetrievalHint,
  buildSessionStartupContext,
  compactConversationWindow,
} from "./context-builder.ts";
import { _resetSessionStoreCache, createSession } from "./store.ts";

describe("session/context-builder 3-tier token-budget pipeline", () => {
  let tmpRoot = "";
  let wsDir = "";
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env["ASTRA_CONFIG_DIR"];
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-ctx-test-"));
    process.env["ASTRA_CONFIG_DIR"] = path.join(tmpRoot, "config");
    wsDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(wsDir, { recursive: true });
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

  test("Tier 1 prioritizes ASTRA.md > pinned user_memories (~350 tok budget) > resumed session handoff", async () => {
    await saveMemory({
      key: "package-manager",
      category: "tech_stack",
      scope: "workspace",
      workspacePath: wsDir,
      content: "Use bun instead of npm",
    });
    for (let i = 0; i < 15; i++) {
      await saveMemory({
        key: `extra-fact-${i}`,
        category: "fact",
        scope: "workspace",
        workspacePath: wsDir,
        content: `Additional noisy memory entry ${i}: `.repeat(4),
      });
    }

    const session = createSession({
      workspacePath: wsDir,
      mode: "agent",
      goal: "Build hybrid RAG retrieval",
    });

    const assembled = buildSessionStartupContext({
      workspacePath: wsDir,
      projectContext: "Use strict TypeScript in ASTRA.md.",
      resumedSession: session,
      tokenBudget: 850,
      memoryBudgetTokens: 250,
    });

    expect(assembled).toContain("Use strict TypeScript in ASTRA.md.");
    expect(assembled).toContain("<user_memory>");
    expect(assembled).toContain("package-manager: Use bun instead of npm");
    expect(assembled).toContain("RESUMED SESSION CONTEXT");
    expect(assembled.length).toBeLessThanOrEqual(850 * 4 + 120);
  });

  test("Tier 2 compacts old turns into <session_working_state> without splitting tool-call/tool-result pairs", () => {
    const messages: Array<{ role: string; content: unknown }> = [
      { role: "system", content: "You are Astra." },
      { role: "user", content: "Inspect src/auth.ts and fix JWT bug" },
      { role: "assistant", content: [{ type: "tool-call", toolName: "read_file" }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "read_file" }] },
      { role: "assistant", content: "Read auth.ts." },
      { role: "user", content: "Also check session/store.ts" },
      { role: "assistant", content: [{ type: "tool-call", toolName: "grep" }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "grep" }] },
      { role: "assistant", content: "Checking store.ts" },
      { role: "user", content: "Now add tests in session/db-migration.test.ts" },
      { role: "assistant", content: "Adding tests now." },
    ];

    // Cut point naive (length - 4) lands directly on index 7 (`tool` message)!
    // Compactor must step back cleanly so index 6 (`assistant` tool-call) stays paired with index 7 (`tool` result).
    const compacted = compactConversationWindow(messages, {
      keepLastMessages: 4,
      compactThresholdMessages: 6,
    });

    expect(compacted[0]).toEqual({ role: "system", content: "You are Astra." });
    expect(compacted[1]?.role).toBe("system");
    expect(String(compacted[1]?.content)).toContain("<session_working_state");
    expect(String(compacted[1]?.content)).toContain("src/auth.ts");
    // First non-system kept message must NOT be an orphaned `tool` message
    expect(compacted[2]?.role).not.toBe("tool");
    expect(compacted[compacted.length - 1]).toEqual({
      role: "assistant",
      content: "Adding tests now.",
    });
  });

  test("Tier 3 emits compact read-only vs read-write retrieval hints", () => {
    const rw = buildRetrievalHint({ hasRag: true, hasMemory: true, isReadOnly: false });
    const ro = buildRetrievalHint({ hasRag: true, hasMemory: true, isReadOnly: true });
    expect(rw).toContain("search_workspace");
    expect(rw).toContain("save_memory");
    expect(ro).toContain("recall_memory");
    expect(ro).not.toContain("save_memory");
  });
});

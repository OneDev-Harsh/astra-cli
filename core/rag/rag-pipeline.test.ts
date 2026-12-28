import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getMemoryDb } from "../../session/db.ts";
import { _resetSessionStoreCache } from "../../session/store.ts";
import { l2Normalize } from "./embedder.ts";
import { clearWorkspaceIndex, getWorkspaceIndexStatus, indexWorkspace } from "./indexer.ts";
import { searchWorkspace } from "./retriever.ts";
import type { Embedder } from "./types.ts";

function createSemanticStubEmbedder(): Embedder {
  const vectorize = (text: string): Float32Array => {
    const t = text.toLowerCase();
    // [auth-concept, database-concept, ui-concept]
    const v = new Float32Array([
      t.includes("authenticate") || t.includes("sign in") || t.includes("login") || t.includes("jwt")
        ? 1
        : 0.05,
      t.includes("sqlite") || t.includes("migration") || t.includes("database") ? 1 : 0.05,
      t.includes("spinner") || t.includes("terminal") || t.includes("ui") ? 1 : 0.05,
    ]);
    return l2Normalize(v);
  };

  return {
    modelId: "stub-semantic-v1",
    dim: 3,
    isAvailable: true,
    async embedBatch(texts: string[]) {
      return texts.map((t) => vectorize(t));
    },
    async embedQuery(text: string) {
      return vectorize(text);
    },
  };
}

describe("core/rag full indexing, incremental updates, FTS5-only & hybrid RRF search", () => {
  let tmpRoot = "";
  let wsDir = "";
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env["ASTRA_CONFIG_DIR"];
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rag-pipe-"));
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

  test("indexes incrementally, handles FTS5 search with symbols/prefix/cap, and deletes cleanly from FTS5", async () => {
    fs.writeFileSync(
      path.join(wsDir, "src", "auth.ts"),
      "export function verifyJwtToken(token: string) {\n  // handles session/store.ts:142 token checks\n  return token.length > 0;\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(wsDir, "src", "db.ts"),
      "export function openWalDb() {\n  return 'PRAGMA journal_mode = WAL';\n}\n",
      "utf8",
    );

    const first = await indexWorkspace(wsDir);
    expect(first.indexed).toBe(2);
    expect(first.totalChunks).toBeGreaterThanOrEqual(2);
    expect(first.embeddedChunks).toBe(0);

    // Second run with no file modifications skips all files incrementally
    const second = await indexWorkspace(wsDir);
    expect(second.indexed).toBe(0);
    expect(second.skippedUnchanged).toBe(2);

    // FTS5-only search by symbol & pathPrefix
    const symHit = await searchWorkspace(wsDir, "verifyJwtToken");
    expect(symHit.mode).toBe("fts-only");
    expect(symHit.hits[0]?.relPath).toBe("src/auth.ts");
    expect(symHit.formatted).toContain("src/auth.ts:1-");

    const punctuatedHit = await searchWorkspace(wsDir, "session/store.ts:142", { pathPrefix: "src/" });
    expect(punctuatedHit.hits.length).toBe(1);
    expect(punctuatedHit.hits[0]?.relPath).toBe("src/auth.ts");

    const prefixedMiss = await searchWorkspace(wsDir, "verifyJwtToken", { pathPrefix: "docs/" });
    expect(prefixedMiss.hits.length).toBe(0);

    // Delete file and verify orphaned FTS5 virtual table rows are purged!
    fs.unlinkSync(path.join(wsDir, "src", "auth.ts"));
    const afterDelete = await indexWorkspace(wsDir);
    expect(afterDelete.removed).toBe(1);
    expect(afterDelete.indexed).toBe(0);

    const db = getMemoryDb();
    const ftsRemaining = db
      .query<{ cnt: number }, [string]>(
        `SELECT COUNT(*) AS cnt FROM file_chunks_fts WHERE rel_path = ?`,
      )
      .get("src/auth.ts");
    expect(ftsRemaining?.cnt).toBe(0);

    const postDeleteSearch = await searchWorkspace(wsDir, "verifyJwtToken", { autoIndex: false });
    expect(postDeleteSearch.hits.length).toBe(0);

    clearWorkspaceIndex(wsDir);
    expect(getWorkspaceIndexStatus(wsDir).totalChunks).toBe(0);
  });

  test("hybrid RRF combines vector semantics with FTS5 and enforces bounded maxChars formatting", async () => {
    fs.writeFileSync(
      path.join(wsDir, "src", "session_login.ts"),
      [
        "export function authenticateUser(email: string, pass: string): boolean {",
        "  // validates user credentials against hashed digest",
        "  return email.includes('@') && pass.length >= 8;",
        "}",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(wsDir, "src", "render_spinner.ts"),
      [
        "export function drawSpinnerFrame() {",
        "  // renders animated terminal progress indicator",
        ...Array.from({ length: 40 }, (_, i) => `  const framePadding${i} = 'frame-${i}';`),
        "  return true;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const embedder = createSemanticStubEmbedder();
    const stats = await indexWorkspace(wsDir, { embedder });
    expect(stats.embeddedChunks).toBe(stats.totalChunks);
    expect(stats.embeddingModel).toBe("stub-semantic-v1");

    // Semantic query ("sign in") has zero exact keyword overlap with "authenticateUser"
    const res = await searchWorkspace(wsDir, "how does user sign in work", {
      embedder,
      maxChars: 650,
    });

    expect(res.mode).toBe("hybrid");
    expect(res.hits.length).toBeGreaterThanOrEqual(1);
    expect(res.hits[0]?.relPath).toBe("src/session_login.ts");
    expect(res.hits[0]?.vectorScore).toBeGreaterThan(0.5);
    expect(res.formatted.length).toBeLessThanOrEqual(750);
  });
});

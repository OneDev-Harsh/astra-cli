import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDocx } from "../documents/docx-engine.ts";
import { isSecretBlockedFile, scanWorkspace } from "./scanner.ts";

describe("core/rag scanner security, ignore rules, and document extraction", () => {
  let tmpRoot = "";
  let wsDir = "";
  let extraDir = "";
  let outsideDir = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rag-scan-"));
    wsDir = path.join(tmpRoot, "workspace");
    extraDir = path.join(tmpRoot, "extra-docs");
    outsideDir = path.join(tmpRoot, "outside-secret");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("unconditionally blocks secret files regardless of .gitignore while allowing .env.example", async () => {
    fs.writeFileSync(path.join(wsDir, ".gitignore"), "!.env\n!credentials.json\nignored_dir/\n", "utf8");
    fs.mkdirSync(path.join(wsDir, "ignored_dir"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });

    // Secret files that MUST never be indexed
    fs.writeFileSync(path.join(wsDir, ".env"), "OPENAI_API_KEY=sk-secret-123\n", "utf8");
    fs.writeFileSync(path.join(wsDir, ".env.local"), "DB_PASS=secret\n", "utf8");
    fs.writeFileSync(path.join(wsDir, "credentials.json"), '{"key":"abc"}', "utf8");
    fs.writeFileSync(path.join(wsDir, "app.secret.json"), '{"token":"xyz"}', "utf8");
    fs.writeFileSync(path.join(wsDir, "server.pem"), "-----BEGIN PRIVATE KEY-----", "utf8");
    fs.writeFileSync(path.join(wsDir, "tls.key"), "KEYDATA", "utf8");
    fs.writeFileSync(path.join(wsDir, "id_rsa"), "SSH PRIVATE", "utf8");
    fs.writeFileSync(path.join(wsDir, "id_ed25519.pub"), "SSH PUB", "utf8");
    fs.writeFileSync(path.join(wsDir, "auth.json"), '{"token":"t"}', "utf8");
    fs.writeFileSync(path.join(wsDir, "memory.db"), "sqlite-bytes", "utf8");
    fs.writeFileSync(path.join(wsDir, "memory.db-wal"), "wal-bytes", "utf8");
    fs.writeFileSync(path.join(wsDir, ".npmrc"), "//registry.npmjs.org/:_authToken=123", "utf8");

    // Gitignored directory & noise lockfile
    fs.writeFileSync(path.join(wsDir, "ignored_dir", "secret_notes.ts"), "export const x = 1;", "utf8");
    fs.writeFileSync(path.join(wsDir, "ignored_dir", "plain.ts"), "export const y = 2;", "utf8");
    fs.writeFileSync(path.join(wsDir, "package-lock.json"), '{"lockfileVersion":3}', "utf8");

    // Binary file (contains null bytes)
    fs.writeFileSync(path.join(wsDir, "src", "blob.bin"), Buffer.from([1, 2, 0, 4, 5]));

    // Allowed files
    fs.writeFileSync(path.join(wsDir, ".env.example"), "API_KEY=changeme\n", "utf8");
    fs.writeFileSync(path.join(wsDir, "src", "index.ts"), "export const hello = 'world';\n", "utf8");

    const res = await scanWorkspace(wsDir);
    const relPaths = res.files.map((f) => f.relPath).sort();

    expect(relPaths).toEqual([".env.example", ".gitignore", "src/index.ts"]);
    expect(res.skippedSecretCount).toBeGreaterThanOrEqual(11);
    expect(isSecretBlockedFile(".env")).toBe(true);
    expect(isSecretBlockedFile(".env.example")).toBe(false);
    expect(isSecretBlockedFile(".ssh/config")).toBe(true);
    expect(isSecretBlockedFile("memory.db-shm")).toBe(true);
  });

  test("scans extraPaths, skips unchanged files by mtime+size, blocks outside symlinks, and extracts .docx", async () => {
    fs.writeFileSync(path.join(wsDir, "main.ts"), "export function main() { return 1; }\n", "utf8");
    fs.writeFileSync(path.join(extraDir, "guide.md"), "# Architecture\nUses SQLite WAL.\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "trap.txt"), "SHOULD NEVER BE READ", "utf8");

    const docxRes = await createDocx({
      title: "Product Spec",
      blocks: [{ type: "paragraph", text: "Latency budget is 15ms p99." }],
    });
    fs.writeFileSync(path.join(wsDir, "spec.docx"), docxRes.bytes);

    // Attempt symlink escape test cleanly (skip gracefully if Windows lacks symlink privileges)
    try {
      fs.symlinkSync(path.join(outsideDir, "trap.txt"), path.join(wsDir, "escape.txt"));
    } catch {
      // Symlink privilege unavailable in unprivileged Windows test runner
    }

    const first = await scanWorkspace(wsDir, { extraPaths: [extraDir] });
    const rels = first.files.map((f) => f.relPath);
    expect(rels).toContain("main.ts");
    expect(rels).toContain("spec.docx");
    expect(rels.some((r) => r.startsWith("@extra/") && r.endsWith("guide.md"))).toBe(true);
    expect(rels).not.toContain("escape.txt");

    const docFile = first.files.find((f) => f.relPath === "spec.docx");
    expect(docFile?.fileType).toBe("document");
    expect(docFile?.content).toContain("Latency budget is 15ms p99.");

    // Incremental fast-skip map preserves unchanged files
    const existingMap = new Map(
      first.files.map((f, idx) => [
        f.relPath,
        {
          id: idx + 1,
          relPath: f.relPath,
          contentHash: f.contentHash,
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
        },
      ]),
    );
    const second = await scanWorkspace(wsDir, { extraPaths: [extraDir] }, existingMap);
    expect(second.files.length).toBe(0);
    expect(second.unchangedRelPaths.length).toBe(first.files.length);
  });
});

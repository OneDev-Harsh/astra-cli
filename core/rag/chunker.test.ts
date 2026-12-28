import { describe, expect, test } from "bun:test";
import { chunkFile } from "./chunker.ts";

describe("core/rag chunker", () => {
  test("tracks markdown heading hierarchy and splits with line overlap and accurate 1-based line numbers", () => {
    const lines: string[] = [
      "# Top Title",
      ...Array.from({ length: 28 }, (_, i) => `Intro line ${i + 1}: background explanation padding text.`),
      "## Auth Flow",
      "### JWT Validation",
      ...Array.from({ length: 28 }, (_, i) => `JWT detail line ${i + 1}: verifying RS256 signatures cleanly.`),
    ];
    const content = lines.join("\n");

    const chunks = chunkFile({
      relPath: "docs/auth.md",
      content,
      fileType: "markdown",
      targetChars: 1100,
      overlapLines: 4,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]?.startLine).toBe(1);
    expect(chunks[0]?.symbolHint).toBe("Top Title");

    const jwtChunk = chunks.find((c) => c.content.includes("JWT detail line"));
    expect(jwtChunk).toBeDefined();
    expect(jwtChunk?.symbolHint).toContain("Auth Flow");
    expect(jwtChunk?.symbolHint).toContain("JWT Validation");
    expect(jwtChunk!.endLine).toBeLessThanOrEqual(lines.length);

    // Check overlap between adjacent chunks
    const firstLines = chunks[0]!.content.split("\n");
    const secondLines = chunks[1]!.content.split("\n");
    if (chunks[1]!.startLine <= chunks[0]!.endLine) {
      expect(secondLines[0]).toBe(firstLines[firstLines.length - (chunks[0]!.endLine - chunks[1]!.startLine + 1)]);
    }
  });

  test("tracks TypeScript code symbol hints across functions and classes", () => {
    const code = [
      "export function parseToken(raw: string): string {",
      ...Array.from({ length: 26 }, (_, i) => `  const step${i} = raw.trim(); // padding line ${i}`),
      "  return raw;",
      "}",
      "",
      "export class SessionService {",
      ...Array.from({ length: 26 }, (_, i) => `  public field${i} = ${i}; // service property padding`),
      "}",
    ].join("\n");

    const chunks = chunkFile({
      relPath: "src/session.ts",
      content: code,
      fileType: "code",
      targetChars: 1000,
      overlapLines: 4,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]?.symbolHint).toBe("parseToken");
    expect(chunks[chunks.length - 1]?.symbolHint).toBe("SessionService");
    expect(chunks.every((c) => c.tokenEstimate > 0)).toBe(true);
  });

  test("returns empty array for blank files", () => {
    expect(chunkFile({ relPath: "empty.ts", content: "   \n\t\n", fileType: "code" })).toEqual([]);
  });
});

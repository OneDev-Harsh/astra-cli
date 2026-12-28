import type { FileChunk, ScannedFileType } from "./types.ts";

const DEFAULT_TARGET_CHARS = 1600;
const MIN_SPLIT_CHARS = 800;
const MAX_LINE_CHARS = 2000;
const OVERLAP_LINES = 5;

const MARKDOWN_HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/;
const CODE_SYMBOL_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*class\s+([A-Za-z_][\w]*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/,
];

function extractCodeSymbol(line: string): string | null {
  for (const pat of CODE_SYMBOL_PATTERNS) {
    const m = pat.exec(line);
    if (m?.[1]) return m[1];
  }
  return null;
}

function clampLongLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return `${line.slice(0, MAX_LINE_CHARS)} ...[line truncated]`;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function chunkFile(input: {
  relPath: string;
  content: string;
  fileType: ScannedFileType;
  targetChars?: number;
  overlapLines?: number;
}): FileChunk[] {
  if (!input.content.trim()) return [];

  const targetChars = input.targetChars ?? DEFAULT_TARGET_CHARS;
  const overlap = Math.max(0, input.overlapLines ?? OVERLAP_LINES);
  const rawLines = input.content.split(/\r?\n/);

  const headingStack: Array<{ level: number; text: string }> = [];
  let activeCodeSymbol: string | null = null;

  const lineMeta: Array<{ text: string; lineNo: number; symbolHint: string | null; isBoundary: boolean }> = [];

  for (let idx = 0; idx < rawLines.length; idx++) {
    const text = clampLongLine(rawLines[idx] ?? "");
    const lineNo = idx + 1;
    let isBoundary = false;
    let hint: string | null = null;

    if (input.fileType === "markdown" || input.fileType === "document") {
      const m = MARKDOWN_HEADING_RE.exec(text);
      if (m?.[1] && m[2]) {
        const level = m[1].length;
        const headingText = m[2].trim();
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text: headingText });
        isBoundary = true;
      }
      hint = headingStack.length > 0 ? headingStack.map((h) => h.text).join(" > ") : null;
    } else if (input.fileType === "code") {
      const sym = extractCodeSymbol(text);
      if (sym) {
        activeCodeSymbol = sym;
        isBoundary = true;
      }
      hint = activeCodeSymbol;
    }

    lineMeta.push({ text, lineNo, symbolHint: hint, isBoundary });
  }

  const chunks: FileChunk[] = [];
  let startIdx = 0;

  while (startIdx < lineMeta.length) {
    let endIdx = startIdx;
    let charCount = 0;
    let chunkSymbol: string | null = lineMeta[startIdx]?.symbolHint ?? null;

    while (endIdx < lineMeta.length) {
      const entry = lineMeta[endIdx]!;
      const lineCost = entry.text.length + (endIdx > startIdx ? 1 : 0);

      // Cleanly split before a major heading/function boundary once past MIN_SPLIT_CHARS
      if (
        endIdx > startIdx &&
        entry.isBoundary &&
        charCount >= MIN_SPLIT_CHARS &&
        charCount + lineCost >= targetChars * 0.6
      ) {
        break;
      }

      if (endIdx > startIdx && charCount + lineCost > targetChars) {
        break;
      }

      charCount += lineCost;
      if (entry.symbolHint) {
        chunkSymbol = entry.symbolHint;
      }
      endIdx++;
    }

    if (endIdx === startIdx) {
      endIdx = startIdx + 1;
    }

    const slice = lineMeta.slice(startIdx, endIdx);
    const content = slice.map((s) => s.text).join("\n");
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;

    if (content.trim()) {
      chunks.push({
        chunkIndex: chunks.length,
        startLine: first.lineNo,
        endLine: last.lineNo,
        symbolHint: chunkSymbol ?? first.symbolHint ?? null,
        content,
        tokenEstimate: estimateTokens(content),
      });
    }

    if (endIdx >= lineMeta.length) break;

    const nextStart = Math.max(startIdx + 1, endIdx - overlap);
    startIdx = nextStart;
  }

  return chunks;
}

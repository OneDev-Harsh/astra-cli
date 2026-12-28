const ANSI_ESCAPE_RE =
  /\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

const EMOJI_EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

export function hasEmoji(input: string): boolean {
  const plain = stripAnsi(input);
  return EMOJI_EXTENDED_PICTOGRAPHIC_RE.test(plain);
}

const EMOJI_STRIP_RE = /\p{Extended_Pictographic}[\uFE0E\uFE0F\u200D\p{Extended_Pictographic}]*/gu;

export function stripEmojis(input: string): string {
  return input
    .replace(EMOJI_STRIP_RE, "")
    .replace(/[\uFE0E\uFE0F\u200D]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1fbff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function graphemeWidth(grapheme: string): number {
  let maxW = 0;
  for (const ch of grapheme) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      cp < 0x20 ||
      (cp >= 0x7f && cp < 0xa0) ||
      cp === 0x200d ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0x0300 && cp <= 0x036f)
    ) {
      continue;
    }
    const w = isWideCodePoint(cp) ? 2 : 1;
    if (w > maxW) maxW = w;
  }
  return maxW;
}

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

export function visibleWidth(input: string): number {
  const plain = stripAnsi(input);
  let width = 0;
  for (const g of splitGraphemes(plain)) {
    width += graphemeWidth(g);
  }
  return width;
}

/**
 * Truncates an ANSI string cleanly to `maxCols` visible columns without splitting escapes.
 */
export function truncateToWidth(input: string, maxCols: number, suffix = ""): string {
  if (maxCols <= 0) return "";
  if (visibleWidth(input) <= maxCols) return input;

  const suffixWidth = visibleWidth(suffix);
  const target = suffixWidth > 0 && maxCols > suffixWidth ? maxCols - suffixWidth : maxCols;

  let out = "";
  let vis = 0;
  let lastIndex = 0;
  let cut = false;

  ANSI_ESCAPE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushSegment = (seg: string): boolean => {
    for (const g of splitGraphemes(seg)) {
      const w = graphemeWidth(g);
      if (vis + w > target) {
        cut = true;
        return false;
      }
      out += g;
      vis += w;
    }
    return true;
  };

  while ((match = ANSI_ESCAPE_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      if (!pushSegment(input.slice(lastIndex, match.index))) break;
    }
    out += match[0];
    lastIndex = ANSI_ESCAPE_RE.lastIndex;
  }

  if (!cut && lastIndex < input.length) {
    pushSegment(input.slice(lastIndex));
  }

  if (cut) {
    out += "\u001B[0m";
    if (suffixWidth > 0 && maxCols > suffixWidth) {
      out += suffix;
    }
  }
  return out;
}

export function padToWidth(
  input: string,
  targetCols: number,
  align: "left" | "center" | "right" = "left",
): string {
  if (targetCols <= 0) return "";
  const clipped = truncateToWidth(input, targetCols);
  const w = visibleWidth(clipped);
  const missing = Math.max(0, targetCols - w);
  if (missing === 0) return clipped;

  if (align === "right") {
    return `${" ".repeat(missing)}${clipped}`;
  }
  if (align === "center") {
    const left = Math.floor(missing / 2);
    const right = missing - left;
    return `${" ".repeat(left)}${clipped}${" ".repeat(right)}`;
  }
  return `${clipped}${" ".repeat(missing)}`;
}

export function wrapPlainLines(text: string, maxCols: number): string[] {
  const width = Math.max(1, maxCols);
  const out: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) {
      out.push("");
      continue;
    }

    const plain = stripAnsi(rawLine);
    let current = "";
    let currentWidth = 0;

    // Preserve leading indentation per wrapped source line cleanly while wrapping words
    const tokens = plain.split(/(\s+)/);
    for (const tok of tokens) {
      if (!tok) continue;
      const tokW = visibleWidth(tok);

      if (currentWidth + tokW <= width) {
        current += tok;
        currentWidth += tokW;
        continue;
      }

      if (tok.trim() === "") {
        // Skip overflowing whitespace at wrap boundary
        continue;
      }

      if (currentWidth > 0) {
        out.push(current.trimEnd());
        current = "";
        currentWidth = 0;
      }

      if (tokW <= width) {
        current = tok;
        currentWidth = tokW;
      } else {
        // Hard wrap overly long token (paths/URLs)
        for (const g of splitGraphemes(tok)) {
          const gw = graphemeWidth(g);
          if (currentWidth + gw > width && currentWidth > 0) {
            out.push(current);
            current = g;
            currentWidth = gw;
          } else {
            current += g;
            currentWidth += gw;
          }
        }
      }
    }

    out.push(current.trimEnd());
  }

  return out.length > 0 ? out : [""];
}

export function makeAsciiBox(
  title: string,
  bodyLines: string[],
  width: number,
  options?: {
    borderFn?: (s: string) => string;
    titleRight?: string;
    footerLine?: string;
  },
): string[] {
  const safeWidth = Math.max(8, width);
  const innerWidth = safeWidth - 2;
  const bFn = options?.borderFn ?? ((s: string) => s);

  const rightPart = options?.titleRight ? ` ${options.titleRight} ` : "";
  const leftTitle = title ? `─ ${title} ` : "─";
  const rightAvail = Math.max(0, innerWidth - visibleWidth(leftTitle) - visibleWidth(rightPart));
  const topInner = truncateToWidth(
    `${leftTitle}${"─".repeat(rightAvail)}${rightPart}`,
    innerWidth,
  );
  const topBorder = `${bFn("┌")}${bFn(padToWidth(topInner, innerWidth).replace(/ /g, (ch, idx) => (idx >= leftTitle.length && idx < leftTitle.length + rightAvail ? "─" : ch)))}${bFn("┐")}`;

  const out: string[] = [topBorder];
  for (const raw of bodyLines) {
    out.push(`${bFn("│")}${padToWidth(raw, innerWidth)}${bFn("│")}`);
  }

  if (options?.footerLine) {
    out.push(`${bFn("├")}${bFn("─".repeat(innerWidth))}${bFn("┤")}`);
    out.push(`${bFn("│")}${padToWidth(options.footerLine, innerWidth)}${bFn("│")}`);
  }

  out.push(`${bFn("└")}${bFn("─".repeat(innerWidth))}${bFn("┘")}`);
  return out;
}

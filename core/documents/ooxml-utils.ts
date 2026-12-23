import type JSZip from "jszip";
import path from "path";
import { DOCUMENT_MEDIA_TYPES, DocumentError, type DocumentFormat } from "./types.ts";

export interface SafeZipLimits {
  maxEntries?: number;
  maxTotalUncompressedBytes?: number;
  maxEntryBytes?: number;
  maxCompressionRatio?: number;
}

const DEFAULT_ZIP_LIMITS: Required<SafeZipLimits> = {
  maxEntries: 10_000,
  maxTotalUncompressedBytes: 200 * 1024 * 1024,
  maxEntryBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 250,
};

export function hasZipMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

export function hasOle2LegacyMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  return (
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

export function hasPdfMagic(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, 1024);
  if (probeLen < 5) return false;
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, probeLen));
  return head.includes("%PDF-");
}

export function getFormatFromExtension(filePath: string): DocumentFormat | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".docx") return "docx";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".pptx") return "pptx";
  if (ext === ".pdf") return "pdf";
  return null;
}

export function validateMagicMatchesFormat(format: DocumentFormat, bytes: Uint8Array, filePath: string): void {
  if (hasOle2LegacyMagic(bytes)) {
    throw new DocumentError(
      `"${filePath}" uses the legacy binary Office format (.doc/.xls/.ppt) or is DRM-encrypted. Convert to modern .docx/.xlsx/.pptx first.`,
      "INVALID_FORMAT",
    );
  }
  if (format === "pdf") {
    if (!hasPdfMagic(bytes)) {
      throw new DocumentError(
        `"${filePath}" has a .pdf extension but is not a valid PDF file (missing %PDF- header).`,
        "INVALID_FORMAT",
      );
    }
    return;
  }
  if (!hasZipMagic(bytes)) {
    throw new DocumentError(
      `"${filePath}" has a .${format} extension but does not contain a valid OOXML ZIP container.`,
      "INVALID_FORMAT",
    );
  }
}

export async function detectDocumentFormat(filePath: string, bytes?: Uint8Array): Promise<DocumentFormat> {
  const byExt = getFormatFromExtension(filePath);
  if (bytes) {
    if (hasOle2LegacyMagic(bytes)) {
      throw new DocumentError(
        `"${filePath}" is a legacy OLE2 Office binary or encrypted container, which is not supported.`,
        "INVALID_FORMAT",
      );
    }
    if (byExt) {
      validateMagicMatchesFormat(byExt, bytes, filePath);
      if (byExt !== "pdf") {
        const zip = await openSafeZip(bytes, filePath);
        if (byExt === "docx" && !zip.has("word/document.xml")) {
          throw new DocumentError(
            `"${filePath}" is a valid ZIP archive but is missing word/document.xml.`,
            "INVALID_FORMAT",
          );
        }
        if (byExt === "xlsx" && !zip.has("xl/workbook.xml")) {
          throw new DocumentError(
            `"${filePath}" is a valid ZIP archive but is missing xl/workbook.xml.`,
            "INVALID_FORMAT",
          );
        }
        if (byExt === "pptx" && !zip.has("ppt/presentation.xml")) {
          throw new DocumentError(
            `"${filePath}" is a valid ZIP archive but is missing ppt/presentation.xml.`,
            "INVALID_FORMAT",
          );
        }
      }
      return byExt;
    }
    if (hasPdfMagic(bytes)) return "pdf";
    if (hasZipMagic(bytes)) {
      const zip = await openSafeZip(bytes, filePath);
      if (zip.has("word/document.xml")) return "docx";
      if (zip.has("xl/workbook.xml")) return "xlsx";
      if (zip.has("ppt/presentation.xml")) return "pptx";
    }
  }
  if (byExt) return byExt;
  throw new DocumentError(
    `Unsupported document format for "${filePath}". Expected .docx, .xlsx, .pptx, or .pdf.`,
    "INVALID_FORMAT",
  );
}

export function getMediaTypeForFormat(format: DocumentFormat): string {
  return DOCUMENT_MEDIA_TYPES[format];
}

export interface SafeZipHandle {
  zip: JSZip;
  readText(entryPath: string): Promise<string>;
  readBytes(entryPath: string): Promise<Uint8Array>;
  has(entryPath: string): boolean;
  listEntries(prefix?: string): string[];
}

export async function openSafeZip(
  bytes: Uint8Array,
  label = "archive",
  limits: SafeZipLimits = {},
): Promise<SafeZipHandle> {
  if (!hasZipMagic(bytes)) {
    if (hasOle2LegacyMagic(bytes)) {
      throw new DocumentError(
        `"${label}" appears to be password-encrypted or a legacy binary Office format.`,
        "ENCRYPTED",
      );
    }
    throw new DocumentError(`"${label}" is not a valid OOXML ZIP file.`, "CORRUPT_ARCHIVE");
  }

  const cfg = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const { default: JSZipLib } = await import("jszip");

  let zip: JSZip;
  try {
    zip = await JSZipLib.loadAsync(bytes);
  } catch (err) {
    throw new DocumentError(
      `Failed to open archive "${label}": ${err instanceof Error ? err.message : String(err)}`,
      "CORRUPT_ARCHIVE",
    );
  }

  const entryNames = Object.keys(zip.files);
  if (entryNames.length > cfg.maxEntries) {
    throw new DocumentError(
      `Archive "${label}" rejected: entry count (${entryNames.length}) exceeds limit (${cfg.maxEntries}).`,
      "ZIP_BOMB",
    );
  }

  if (zip.file("EncryptedPackage") || zip.file("EncryptionInfo")) {
    throw new DocumentError(
      `Archive "${label}" is password-protected / encrypted and cannot be inspected or edited.`,
      "ENCRYPTED",
    );
  }

  let declaredTotal = 0;
  for (const name of entryNames) {
    const fileObj = zip.files[name];
    if (!fileObj || fileObj.dir) continue;
    const internal = fileObj as unknown as {
      _data?: { compressedSize?: number; uncompressedSize?: number };
    };
    const uncomp = internal._data?.uncompressedSize;
    const comp = internal._data?.compressedSize;
    if (typeof uncomp === "number" && uncomp >= 0) {
      if (uncomp > cfg.maxEntryBytes) {
        throw new DocumentError(
          `Archive "${label}" entry "${name}" (${uncomp} bytes) exceeds per-entry limit (${cfg.maxEntryBytes}).`,
          "ZIP_BOMB",
        );
      }
      declaredTotal += uncomp;
      if (declaredTotal > cfg.maxTotalUncompressedBytes) {
        throw new DocumentError(
          `Archive "${label}" exceeds total uncompressed limit (${cfg.maxTotalUncompressedBytes} bytes).`,
          "ZIP_BOMB",
        );
      }
      if (typeof comp === "number" && comp > 0 && uncomp > 64 * 1024) {
        const ratio = uncomp / comp;
        if (ratio > cfg.maxCompressionRatio) {
          throw new DocumentError(
            `Archive "${label}" entry "${name}" compression ratio (${ratio.toFixed(1)}x) indicates a zip bomb.`,
            "ZIP_BOMB",
          );
        }
      }
    }
  }

  let readTotal = 0;

  const trackReadBytes = async (entryPath: string): Promise<Uint8Array> => {
    const entry = zip.file(entryPath);
    if (!entry) {
      throw new DocumentError(`Missing archive entry "${entryPath}" in "${label}".`, "CORRUPT_ARCHIVE");
    }
    const buf = await entry.async("uint8array");
    if (buf.byteLength > cfg.maxEntryBytes) {
      throw new DocumentError(
        `Archive "${label}" entry "${entryPath}" decompressed to ${buf.byteLength} bytes (limit ${cfg.maxEntryBytes}).`,
        "ZIP_BOMB",
      );
    }
    readTotal += buf.byteLength;
    if (readTotal > cfg.maxTotalUncompressedBytes) {
      throw new DocumentError(
        `Archive "${label}" exceeded safe total decompression budget (${cfg.maxTotalUncompressedBytes} bytes).`,
        "ZIP_BOMB",
      );
    }
    return buf;
  };

  return {
    zip,
    has: (entryPath) => Boolean(zip.file(entryPath)),
    listEntries: (prefix) =>
      entryNames.filter((n) => !zip.files[n]?.dir && (!prefix || n.startsWith(prefix))),
    readBytes: trackReadBytes,
    readText: async (entryPath: string) => {
      const buf = await trackReadBytes(entryPath);
      return new TextDecoder("utf-8").decode(buf);
    },
  };
}

export function stripXmlControlChars(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, "");
}

export function escapeXml(text: string): string {
  return stripXmlControlChars(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export async function parseXml(xml: string): Promise<Record<string, unknown>> {
  const { XMLParser } = await import("fast-xml-parser");
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    trimValues: false,
    parseTagValue: false,
    processEntities: true,
  });
  return parser.parse(xml) as Record<string, unknown>;
}

/**
 * Replace `find` with `replace` inside OOXML paragraphs (`<w:p>` or `<a:p>`),
 * handling matches split across adjacent `<w:t>` / `<a:t>` runs while preserving
 * run styling, attributes, hyperlinks, and non-matching paragraphs losslessly.
 */
export function replaceAcrossParagraphXml(
  xml: string,
  paragraphTag: "w:p" | "a:p",
  textTag: "w:t" | "a:t",
  find: string,
  replace: string,
  options?: { matchCase?: boolean; replaceAll?: boolean },
): { xml: string; replacements: number } {
  if (!find) {
    throw new DocumentError("find_replace: 'find' string cannot be empty.", "INVALID_INPUT");
  }

  const matchCase = options?.matchCase ?? true;
  const replaceAll = options?.replaceAll ?? true;
  const paraRe = new RegExp(`<${paragraphTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${paragraphTag}>`, "g");
  const textRe = new RegExp(`<${textTag}(\\s[^>]*)?>([\\s\\S]*?)<\\/${textTag}>`, "g");

  let totalReplacements = 0;

  const updatedXml = xml.replace(paraRe, (fullPara) => {
    if (!replaceAll && totalReplacements > 0) return fullPara;

    const segments: Array<{
      fullMatchStart: number;
      fullMatchEnd: number;
      attrs: string;
      decoded: string;
    }> = [];

    textRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = textRe.exec(fullPara)) !== null) {
      segments.push({
        fullMatchStart: m.index,
        fullMatchEnd: m.index + m[0].length,
        attrs: m[1] ?? "",
        decoded: decodeXmlEntities(m[2] ?? ""),
      });
    }

    if (segments.length === 0) return fullPara;

    const combined = segments.map((s) => s.decoded).join("");
    const haystack = matchCase ? combined : combined.toLowerCase();
    const needle = matchCase ? find : find.toLowerCase();

    const matches: Array<{ start: number; end: number }> = [];
    let searchFrom = 0;
    while (searchFrom <= haystack.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) break;
      matches.push({ start: idx, end: idx + find.length });
      if (!replaceAll) break;
      searchFrom = idx + Math.max(1, find.length);
    }

    if (matches.length === 0) return fullPara;

    const segStrings = segments.map((s) => s.decoded);
    const segStarts: number[] = [];
    const segEnds: number[] = [];
    let cursor = 0;
    for (const s of segStrings) {
      segStarts.push(cursor);
      cursor += s.length;
      segEnds.push(cursor);
    }

    // Apply matches from right to left so earlier segment offsets remain exact
    for (let mi = matches.length - 1; mi >= 0; mi--) {
      const match = matches[mi]!;
      let placedReplacement = false;

      for (let si = 0; si < segStrings.length; si++) {
        const sStart = segStarts[si]!;
        const sEnd = segEnds[si]!;
        if (sEnd <= match.start || sStart >= match.end) continue;

        const localStart = Math.max(0, match.start - sStart);
        const localEnd = Math.min(segStrings[si]!.length, match.end - sStart);
        const cur = segStrings[si]!;
        const insertion = placedReplacement ? "" : stripXmlControlChars(replace);
        placedReplacement = true;
        segStrings[si] = cur.slice(0, localStart) + insertion + cur.slice(localEnd);
      }

      totalReplacements++;
    }

    // Reconstruct paragraph from right to left cleanly
    let rebuilt = fullPara;
    for (let si = segments.length - 1; si >= 0; si--) {
      const seg = segments[si]!;
      const nextText = segStrings[si]!;
      if (nextText === seg.decoded) continue;

      const needsPreserve = /^\s|\s$/.test(nextText);
      let attrs = seg.attrs;
      if (needsPreserve && !/xml:space\s*=/.test(attrs)) {
        attrs = ` xml:space="preserve"${attrs}`;
      }
      const replacementTag = `<${textTag}${attrs}>${escapeXml(nextText)}</${textTag}>`;
      rebuilt =
        rebuilt.slice(0, seg.fullMatchStart) +
        replacementTag +
        rebuilt.slice(seg.fullMatchEnd);
    }

    return rebuilt;
  });

  return { xml: updatedXml, replacements: totalReplacements };
}

export function updateCorePropertiesXml(
  xml: string,
  metadata: { title?: string; author?: string; subject?: string; keywords?: string },
): string {
  let out = xml;
  const upsertTag = (tagName: string, value: string | undefined) => {
    if (value === undefined) return;
    const escaped = escapeXml(value);
    const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tagName}>`);
    if (re.test(out)) {
      out = out.replace(re, `<${tagName}>${escaped}</${tagName}>`);
    } else if (out.includes("</cp:coreProperties>")) {
      out = out.replace("</cp:coreProperties>", `  <${tagName}>${escaped}</${tagName}>\n</cp:coreProperties>`);
    }
  };
  upsertTag("dc:title", metadata.title);
  upsertTag("dc:creator", metadata.author);
  upsertTag("dc:subject", metadata.subject);
  upsertTag("cp:keywords", metadata.keywords);
  return out;
}

export function parseRangeSpec(spec: string | undefined, maxVal: number): number[] {
  if (!spec || !spec.trim()) {
    return Array.from({ length: maxVal }, (_, i) => i + 1);
  }
  const picked = new Set<number>();
  const parts = spec.split(",").map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end < start) {
        throw new DocumentError(`Invalid page/slide range "${part}".`, "INVALID_INPUT");
      }
      for (let i = start; i <= Math.min(end, maxVal); i++) picked.add(i);
      continue;
    }
    if (/^\d+$/.test(part)) {
      const num = Number(part);
      if (num >= 1 && num <= maxVal) picked.add(num);
      continue;
    }
    throw new DocumentError(`Invalid range token "${part}". Expected e.g. "1-5" or "1,3,5".`, "INVALID_INPUT");
  }
  return [...picked].sort((a, b) => a - b);
}

export function paginateOutput(
  fullText: string,
  maxChars = 8_000,
): { content: string; truncated: boolean; totalCharsBeforeCap: number } {
  const safeCap = Math.max(500, Math.min(maxChars, 10_000));
  const totalCharsBeforeCap = fullText.length;
  if (totalCharsBeforeCap <= safeCap) {
    return { content: fullText, truncated: false, totalCharsBeforeCap };
  }
  const cut = fullText.slice(0, safeCap);
  const lastNl = cut.lastIndexOf("\n");
  const head = lastNl > safeCap * 0.6 ? cut.slice(0, lastNl) : cut;
  const omitted = totalCharsBeforeCap - head.length;
  return {
    content: `${head}\n\n... [truncated ${omitted} chars; request a narrower page/slide/row range to read more]`,
    truncated: true,
    totalCharsBeforeCap,
  };
}

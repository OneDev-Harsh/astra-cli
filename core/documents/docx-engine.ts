import fs from "fs";
import path from "path";
import {
  DOCUMENT_FORMAT_LABELS,
  DOCUMENT_MEDIA_TYPES,
  DocumentError,
  type DocxBlock,
  type DocxCreateInput,
  type DocxEditOperation,
  type DocxInspectSummary,
  type DocumentContextHooks,
  type DocumentReadResult,
  type DocumentWriteResult,
} from "./types.ts";
import {
  decodeXmlEntities,
  escapeXml,
  openSafeZip,
  paginateOutput,
  parseRangeSpec,
  parseXml,
  replaceAcrossParagraphXml,
  stripXmlControlChars,
  updateCorePropertiesXml,
  validateMagicMatchesFormat,
} from "./ooxml-utils.ts";

interface ExtractedParagraph {
  kind: "paragraph";
  index: number;
  text: string;
  headingLevel?: number;
}

interface ExtractedTable {
  kind: "table";
  index: number;
  rows: string[][];
}

type DocxBodyElement = ExtractedParagraph | ExtractedTable;

function stripTagsAndDecode(xmlFragment: string): string {
  // Preserve <w:tab/> and <w:br/> separators inline alongside <w:t> runs
  const tokenRe =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br(?:\s[^>]*)?\/>|<w:tab(?:\s[^>]*)?\/>/g;
  const pieces: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(xmlFragment)) !== null) {
    if (m[1] !== undefined) {
      pieces.push(decodeXmlEntities(m[1]));
    } else if (m[0].startsWith("<w:tab")) {
      pieces.push("\t");
    } else {
      pieces.push("\n");
    }
  }
  return pieces.join("").trim();
}

function detectHeadingLevel(pXml: string): number | undefined {
  const pStyleMatch = /<w:pStyle\s+[^>]*w:val="([^"]+)"/i.exec(pXml);
  if (!pStyleMatch?.[1]) return undefined;
  const styleVal = pStyleMatch[1].trim();
  const numMatch = /^Heading(\d)$/i.exec(styleVal) ?? /^H(\d)$/i.exec(styleVal);
  if (numMatch?.[1]) return Number(numMatch[1]);
  if (/^Title$/i.test(styleVal)) return 1;
  if (/^Subtitle$/i.test(styleVal)) return 2;
  return undefined;
}

function extractBodyBlocks(documentXml: string): DocxBodyElement[] {
  const bodyMatch = /<w:body(?:\s[^>]*)?>([\s\S]*)<\/w:body>/.exec(documentXml);
  const bodyXml = bodyMatch?.[1] ?? documentXml;

  const elements: DocxBodyElement[] = [];
  let cursor = 0;
  let paraIndex = 0;
  let tableIndex = 0;

  // Scan top-level <w:p> and <w:tbl> blocks in document order
  while (cursor < bodyXml.length) {
    const nextP = bodyXml.indexOf("<w:p", cursor);
    const nextTbl = bodyXml.indexOf("<w:tbl", cursor);

    if (nextP === -1 && nextTbl === -1) break;

    const pickTable = nextTbl !== -1 && (nextP === -1 || nextTbl < nextP);
    if (pickTable) {
      const tagChar = bodyXml[nextTbl + 6];
      if (tagChar !== ">" && tagChar !== " " && tagChar !== "/") {
        cursor = nextTbl + 6;
        continue;
      }
      const closeTbl = findMatchingCloseTag(bodyXml, nextTbl, "w:tbl");
      if (closeTbl === -1) break;
      const tblXml = bodyXml.slice(nextTbl, closeTbl);
      const rows: string[][] = [];
      const trRe = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = trRe.exec(tblXml)) !== null) {
        const rowCells: string[] = [];
        const tcRe = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g;
        let tcMatch: RegExpExecArray | null;
        while ((tcMatch = tcRe.exec(trMatch[1] ?? "")) !== null) {
          rowCells.push(stripTagsAndDecode(tcMatch[1] ?? "").replace(/\s+/g, " "));
        }
        rows.push(rowCells);
      }
      elements.push({ kind: "table", index: tableIndex++, rows });
      cursor = closeTbl;
    } else {
      const tagChar = bodyXml[nextP + 4];
      if (tagChar !== ">" && tagChar !== " " && tagChar !== "/") {
        cursor = nextP + 4;
        continue;
      }
      const closeP = findMatchingCloseTag(bodyXml, nextP, "w:p");
      if (closeP === -1) break;
      const pXml = bodyXml.slice(nextP, closeP);
      const text = stripTagsAndDecode(pXml);
      if (text.length > 0) {
        elements.push({
          kind: "paragraph",
          index: paraIndex,
          text,
          headingLevel: detectHeadingLevel(pXml),
        });
      }
      paraIndex++;
      cursor = closeP;
    }
  }

  return elements;
}

function findMatchingCloseTag(xml: string, openStart: number, tagName: string): number {
  const openTagEnd = xml.indexOf(">", openStart);
  if (openTagEnd === -1) return -1;
  if (xml[openTagEnd - 1] === "/") return openTagEnd + 1;

  const openPrefix = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let depth = 1;
  let pos = openTagEnd + 1;

  while (pos < xml.length && depth > 0) {
    const nextOpen = xml.indexOf(openPrefix, pos);
    const nextClose = xml.indexOf(closeToken, pos);
    if (nextClose === -1) return -1;

    if (nextOpen !== -1 && nextOpen < nextClose) {
      const ch = xml[nextOpen + openPrefix.length];
      if (ch === ">" || ch === " " || ch === "/") {
        const gt = xml.indexOf(">", nextOpen);
        if (gt === -1) return -1;
        if (xml[gt - 1] !== "/") depth++;
        pos = gt + 1;
      } else {
        pos = nextOpen + openPrefix.length;
      }
    } else {
      depth--;
      pos = nextClose + closeToken.length;
    }
  }

  return depth === 0 ? pos : -1;
}

function extractCoreMetadata(coreParsed: Record<string, unknown>): {
  title?: string;
  author?: string;
} {
  const root = coreParsed["cp:coreProperties"] as Record<string, unknown> | undefined;
  if (!root || typeof root !== "object") return {};
  const str = (v: unknown): string | undefined => {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object" && "#text" in v) {
      const t = (v as Record<string, unknown>)["#text"];
      if (typeof t === "string" && t.trim()) return t.trim();
    }
    return undefined;
  };
  return {
    title: str(root["dc:title"]),
    author: str(root["dc:creator"]),
  };
}

export async function inspectDocx(bytes: Uint8Array, label = "document.docx"): Promise<DocxInspectSummary> {
  validateMagicMatchesFormat("docx", bytes, label);
  const zip = await openSafeZip(bytes, label);
  const docXml = await zip.readText("word/document.xml");
  const blocks = extractBodyBlocks(docXml);

  let title: string | undefined;
  let author: string | undefined;
  if (zip.has("docProps/core.xml")) {
    try {
      const coreXml = await zip.readText("docProps/core.xml");
      const parsed = await parseXml(coreXml);
      const meta = extractCoreMetadata(parsed);
      title = meta.title;
      author = meta.author;
    } catch {
      // ignore optional core metadata parse errors
    }
  }

  const headings: DocxInspectSummary["headings"] = [];
  let paragraphCount = 0;
  let tableCount = 0;
  let wordCount = 0;

  for (const el of blocks) {
    if (el.kind === "paragraph") {
      paragraphCount++;
      wordCount += el.text.split(/\s+/).filter(Boolean).length;
      if (el.headingLevel) {
        headings.push({ index: el.index, level: el.headingLevel, text: el.text });
      }
    } else {
      tableCount++;
      for (const row of el.rows) {
        for (const cell of row) {
          wordCount += cell.split(/\s+/).filter(Boolean).length;
        }
      }
    }
  }

  const headersCount = zip.listEntries("word/header").filter((f) => f.endsWith(".xml")).length;
  const footersCount = zip.listEntries("word/footer").filter((f) => f.endsWith(".xml")).length;

  return {
    format: "docx",
    byteLength: bytes.byteLength,
    title,
    author,
    paragraphCount,
    tableCount,
    wordCount,
    headings,
    headersCount,
    footersCount,
  };
}

export async function readDocx(
  bytes: Uint8Array,
  options?: { blockRange?: string; includeHeadersFooters?: boolean; maxChars?: number; label?: string },
): Promise<DocumentReadResult> {
  const label = options?.label ?? "document.docx";
  validateMagicMatchesFormat("docx", bytes, label);
  const zip = await openSafeZip(bytes, label);
  const docXml = await zip.readText("word/document.xml");
  const blocks = extractBodyBlocks(docXml);

  if (blocks.length === 0) {
    return {
      format: "docx",
      content: "(empty Word document — no text paragraphs or tables)",
      pageInfo: "Blocks 0-0 of 0",
      truncated: false,
      totalCharsBeforeCap: 0,
    };
  }

  const pickedIndices = parseRangeSpec(options?.blockRange, blocks.length);
  const lines: string[] = [];

  for (const num of pickedIndices) {
    const el = blocks[num - 1];
    if (!el) continue;
    if (el.kind === "paragraph") {
      if (el.headingLevel) {
        lines.push(`${"#".repeat(Math.min(el.headingLevel, 4))} ${el.text}`);
      } else {
        lines.push(el.text);
      }
    } else if (el.rows.length > 0) {
      const colCount = Math.max(...el.rows.map((r) => r.length), 1);
      const padRow = (r: string[]) => Array.from({ length: colCount }, (_, i) => (r[i] ?? "").replace(/\|/g, "\\|"));
      const header = padRow(el.rows[0]!);
      lines.push(`| ${header.join(" | ")} |`);
      lines.push(`| ${header.map(() => "---").join(" | ")} |`);
      for (const bodyRow of el.rows.slice(1)) {
        lines.push(`| ${padRow(bodyRow).join(" | ")} |`);
      }
    }
    lines.push("");
  }

  if (options?.includeHeadersFooters) {
    const hfFiles = [
      ...zip.listEntries("word/header").filter((f) => f.endsWith(".xml")),
      ...zip.listEntries("word/footer").filter((f) => f.endsWith(".xml")),
    ];
    for (const file of hfFiles) {
      const hfXml = await zip.readText(file);
      const hfText = stripTagsAndDecode(hfXml);
      if (hfText) lines.push(`[${path.posix.basename(file)}] ${hfText}`);
    }
  }

  const fullText = lines.join("\n").trim();
  const capped = paginateOutput(fullText, options?.maxChars ?? 8_000);
  const rangeStart = pickedIndices[0] ?? 0;
  const rangeEnd = pickedIndices[pickedIndices.length - 1] ?? 0;

  return {
    format: "docx",
    content: capped.content,
    pageInfo: `Blocks ${rangeStart}-${rangeEnd} of ${blocks.length}`,
    truncated: capped.truncated,
    totalCharsBeforeCap: capped.totalCharsBeforeCap,
  };
}

function normalizeHex(hex: string | undefined, fallback: string): string {
  const clean = (hex ?? fallback).replace(/^#/, "").trim();
  return /^[0-9a-fA-F]{6}$/.test(clean) ? clean.toUpperCase() : fallback;
}

function detectImageType(filePath: string): "png" | "jpg" | "gif" | "bmp" {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "jpg";
  if (ext === ".gif") return "gif";
  if (ext === ".bmp") return "bmp";
  return "png";
}

export async function createDocx(
  input: DocxCreateInput,
  hooks?: DocumentContextHooks,
): Promise<DocumentWriteResult> {
  const docx = await import("docx");
  const {
    AlignmentType,
    BorderStyle,
    Document,
    Footer,
    Header,
    HeadingLevel,
    ImageRun,
    LevelFormat,
    Packer,
    PageBreak,
    PageNumber,
    PageOrientation,
    Paragraph,
    ShadingType,
    Table,
    TableCell,
    TableRow,
    TextRun,
    WidthType,
  } = docx;

  const headingMap = {
    1: HeadingLevel.HEADING_1,
    2: HeadingLevel.HEADING_2,
    3: HeadingLevel.HEADING_3,
    4: HeadingLevel.HEADING_4,
  } as const;

  const alignMap = {
    left: AlignmentType.LEFT,
    center: AlignmentType.CENTER,
    right: AlignmentType.RIGHT,
    justify: AlignmentType.JUSTIFIED,
  } as const;

  const children: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = [];

  if (input.title) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.TITLE,
        spacing: { after: input.subtitle ? 100 : 240 },
        children: [new TextRun({ text: stripXmlControlChars(input.title), bold: true })],
      }),
    );
  }
  if (input.subtitle) {
    children.push(
      new Paragraph({
        spacing: { after: 240 },
        children: [
          new TextRun({
            text: stripXmlControlChars(input.subtitle),
            italics: true,
            color: "555555",
            size: 24,
          }),
        ],
      }),
    );
  }

  for (const block of input.blocks) {
    switch (block.type) {
      case "heading": {
        const lvl = block.level ?? 1;
        children.push(
          new Paragraph({
            heading: headingMap[lvl],
            spacing: { before: 200, after: 100 },
            children: [new TextRun(stripXmlControlChars(block.text))],
          }),
        );
        break;
      }
      case "paragraph": {
        children.push(
          new Paragraph({
            alignment: block.align ? alignMap[block.align] : undefined,
            spacing: { after: 140 },
            children: [
              new TextRun({
                text: stripXmlControlChars(block.text),
                bold: block.bold,
                italics: block.italic,
                underline: block.underline ? {} : undefined,
                color: block.color ? normalizeHex(block.color, "1F2937") : undefined,
              }),
            ],
          }),
        );
        break;
      }
      case "bullet_list": {
        for (const item of block.items) {
          children.push(
            new Paragraph({
              bullet: { level: 0 },
              spacing: { after: 80 },
              children: [new TextRun(stripXmlControlChars(item))],
            }),
          );
        }
        break;
      }
      case "numbered_list": {
        for (const item of block.items) {
          children.push(
            new Paragraph({
              numbering: { reference: "astra-numbered", level: 0 },
              spacing: { after: 80 },
              children: [new TextRun(stripXmlControlChars(item))],
            }),
          );
        }
        break;
      }
      case "table": {
        const headerFill = normalizeHex(block.headerFill, "1E3A8A");
        const border = { style: BorderStyle.SINGLE, size: 4, color: "CBD5E1" };
        const tableBorders = {
          top: border,
          bottom: border,
          left: border,
          right: border,
          insideHorizontal: border,
          insideVertical: border,
        };
        const colCount = Math.max(block.headers.length, ...block.rows.map((r) => r.length), 1);
        const colPct = Math.floor(100 / colCount);

        const headerRow = new TableRow({
          tableHeader: true,
          children: Array.from({ length: colCount }, (_, ci) =>
            new TableCell({
              width: { size: colPct, type: WidthType.PERCENTAGE },
              shading: { fill: headerFill, type: ShadingType.CLEAR, color: "auto" },
              borders: tableBorders,
              children: [
                new Paragraph({
                  spacing: { before: 60, after: 60 },
                  children: [
                    new TextRun({
                      text: stripXmlControlChars(String(block.headers[ci] ?? "")),
                      bold: true,
                      color: "FFFFFF",
                    }),
                  ],
                }),
              ],
            }),
          ),
        });

        const bodyRows = block.rows.map((row, ri) => {
          const fill = ri % 2 === 1 ? "F8FAFC" : undefined;
          return new TableRow({
            children: Array.from({ length: colCount }, (_, ci) =>
              new TableCell({
                width: { size: colPct, type: WidthType.PERCENTAGE },
                shading: fill ? { fill, type: ShadingType.CLEAR, color: "auto" } : undefined,
                borders: tableBorders,
                children: [
                  new Paragraph({
                    spacing: { before: 50, after: 50 },
                    children: [new TextRun(stripXmlControlChars(String(row[ci] ?? "")))],
                  }),
                ],
              }),
            ),
          });
        });

        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [headerRow, ...bodyRows],
          }),
          new Paragraph({ spacing: { after: 120 }, children: [] }),
        );
        break;
      }
      case "callout": {
        const accent = normalizeHex(block.accentColor, "2563EB");
        const runs = [];
        if (block.title) {
          runs.push(new TextRun({ text: `${stripXmlControlChars(block.title)}: `, bold: true, color: accent }));
        }
        const lines = block.text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          runs.push(
            new TextRun({
              text: stripXmlControlChars(line),
              ...(idx > 0 ? { break: 1 } : {}),
            }),
          );
        });
        children.push(
          new Paragraph({
            spacing: { before: 120, after: 140 },
            shading: { fill: "EFF6FF", type: ShadingType.CLEAR, color: "auto" },
            border: {
              left: { style: BorderStyle.SINGLE, size: 18, color: accent, space: 8 },
            },
            children: runs,
          }),
        );
        break;
      }
      case "divider": {
        children.push(
          new Paragraph({
            spacing: { before: 100, after: 100 },
            border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "CBD5E1" } },
            children: [],
          }),
        );
        break;
      }
      case "page_break": {
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;
      }
      case "image": {
        if (!hooks?.resolveWorkspacePath && !hooks?.readWorkspaceBytes) {
          throw new DocumentError(
            `Cannot resolve workspace image "${block.path}" without workspace hooks.`,
            "INVALID_INPUT",
          );
        }
        const resolvedAbs = hooks.resolveWorkspacePath ? hooks.resolveWorkspacePath(block.path) : block.path;
        const imgBytes = hooks.readWorkspaceBytes
          ? hooks.readWorkspaceBytes(block.path)
          : new Uint8Array(fs.readFileSync(resolvedAbs));
        const imgType = detectImageType(block.path);
        const width = block.width ?? 420;
        const height = block.height ?? 260;

        children.push(
          new Paragraph({
            spacing: { before: 100, after: block.caption ? 60 : 140 },
            children: [
              new ImageRun({
                type: imgType,
                data: imgBytes,
                transformation: { width, height },
              }),
            ],
          }),
        );
        if (block.caption) {
          children.push(
            new Paragraph({
              spacing: { after: 140 },
              children: [
                new TextRun({
                  text: stripXmlControlChars(block.caption),
                  italics: true,
                  size: 18,
                  color: "64748B",
                }),
              ],
            }),
          );
        }
        break;
      }
    }
  }

  const headerSection = input.headerText
    ? {
        default: new Header({
          children: [
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              children: [new TextRun({ text: stripXmlControlChars(input.headerText), color: "64748B", size: 18 })],
            }),
          ],
        }),
      }
    : undefined;

  const footerRuns = [];
  if (input.footerText) {
    footerRuns.push(new TextRun({ text: `${stripXmlControlChars(input.footerText)}   `, color: "64748B", size: 18 }));
  }
  if (input.includePageNumbers !== false && (input.footerText || input.title)) {
    footerRuns.push(
      new TextRun({ text: "Page ", color: "64748B", size: 18 }),
      new TextRun({ children: [PageNumber.CURRENT], color: "64748B", size: 18 }),
      new TextRun({ text: " of ", color: "64748B", size: 18 }),
      new TextRun({ children: [PageNumber.TOTAL_PAGES], color: "64748B", size: 18 }),
    );
  }

  const footerSection =
    footerRuns.length > 0
      ? {
          default: new Footer({
            children: [new Paragraph({ alignment: AlignmentType.CENTER, children: footerRuns })],
          }),
        }
      : undefined;

  const doc = new Document({
    title: input.title ? stripXmlControlChars(input.title) : undefined,
    creator: input.author ? stripXmlControlChars(input.author) : "Astra",
    numbering: {
      config: [
        {
          reference: "astra-numbered",
          levels: [
            {
              level: 0,
              format: LevelFormat.DECIMAL,
              text: "%1.",
              alignment: AlignmentType.LEFT,
            },
          ],
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              orientation: input.orientation === "landscape" ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
            },
          },
        },
        headers: headerSection,
        footers: footerSection,
        children,
      },
    ],
  });

  const buf = await Packer.toBuffer(doc);
  const bytes = new Uint8Array(buf);
  const info = await inspectDocx(bytes);

  return {
    bytes,
    mediaType: DOCUMENT_MEDIA_TYPES.docx,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.docx,
      structure: `${info.paragraphCount} paragraphs, ${info.tableCount} tables, ${info.wordCount} words`,
    },
  };
}

function serializeDocxBlocksXml(blocks: DocxBlock[]): string {
  const chunks: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "heading": {
        const lvl = Math.min(Math.max(block.level ?? 1, 1), 4);
        chunks.push(
          `<w:p><w:pPr><w:pStyle w:val="Heading${lvl}"/></w:pPr><w:r><w:t>${escapeXml(block.text)}</w:t></w:r></w:p>`,
        );
        break;
      }
      case "paragraph": {
        const rPrParts: string[] = [];
        if (block.bold) rPrParts.push("<w:b/>");
        if (block.italic) rPrParts.push("<w:i/>");
        if (block.underline) rPrParts.push(`<w:u w:val="single"/>`);
        if (block.color) rPrParts.push(`<w:color w:val="${normalizeHex(block.color, "1F2937")}"/>`);
        const rPr = rPrParts.length ? `<w:rPr>${rPrParts.join("")}</w:rPr>` : "";
        const jc = block.align ? `<w:pPr><w:jc w:val="${block.align === "justify" ? "both" : block.align}"/></w:pPr>` : "";
        chunks.push(
          `<w:p>${jc}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(block.text)}</w:t></w:r></w:p>`,
        );
        break;
      }
      case "bullet_list": {
        for (const item of block.items) {
          chunks.push(
            `<w:p><w:r><w:t xml:space="preserve">• ${escapeXml(item)}</w:t></w:r></w:p>`,
          );
        }
        break;
      }
      case "numbered_list": {
        block.items.forEach((item, idx) => {
          chunks.push(
            `<w:p><w:r><w:t xml:space="preserve">${idx + 1}. ${escapeXml(item)}</w:t></w:r></w:p>`,
          );
        });
        break;
      }
      case "table": {
        const fill = normalizeHex(block.headerFill, "1E3A8A");
        const colCount = Math.max(block.headers.length, ...block.rows.map((r) => r.length), 1);
        const tblBorders = `<w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/></w:tblBorders>`;
        const mkRow = (cells: Array<string | number>, isHeader: boolean) => {
          const tds = Array.from({ length: colCount }, (_, ci) => {
            const val = escapeXml(String(cells[ci] ?? ""));
            const tcPr = isHeader ? `<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/></w:tcPr>` : "";
            const rPr = isHeader ? `<w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>` : "";
            return `<w:tc>${tcPr}<w:p><w:r>${rPr}<w:t xml:space="preserve">${val}</w:t></w:r></w:p></w:tc>`;
          }).join("");
          return `<w:tr>${tds}</w:tr>`;
        };
        const rowsXml = [mkRow(block.headers, true), ...block.rows.map((r) => mkRow(r, false))].join("");
        chunks.push(`<w:tbl><w:tblPr>${tblBorders}</w:tblPr>${rowsXml}</w:tbl>`);
        break;
      }
      case "callout": {
        const accent = normalizeHex(block.accentColor, "2563EB");
        const prefix = block.title ? `<w:r><w:rPr><w:b/><w:color w:val="${accent}"/></w:rPr><w:t xml:space="preserve">${escapeXml(block.title)}: </w:t></w:r>` : "";
        const bodyRuns = block.text
          .split(/\r?\n/)
          .map(
            (line, idx) =>
              `<w:r>${idx > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`,
          )
          .join("");
        chunks.push(
          `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="EFF6FF"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="${accent}"/></w:pBdr></w:pPr>${prefix}${bodyRuns}</w:p>`,
        );
        break;
      }
      case "divider": {
        chunks.push(
          `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CBD5E1"/></w:pBdr></w:pPr></w:p>`,
        );
        break;
      }
      case "page_break": {
        chunks.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
        break;
      }
      case "image": {
        throw new DocumentError(
          `Appending embedded images during surgical edit_word_doc is not supported (${block.path}); create a new .docx for new embedded images.`,
          "INVALID_INPUT",
        );
      }
    }
  }
  return chunks.join("");
}

function replaceIthTag(
  xml: string,
  tagName: string,
  targetIndex: number,
  updater: (matchXml: string) => string,
): { xml: string; found: boolean } {
  const openPrefix = `<${tagName}`;
  let cursor = 0;
  let count = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(openPrefix, cursor);
    if (start === -1) break;
    const ch = xml[start + openPrefix.length];
    if (ch !== ">" && ch !== " " && ch !== "/") {
      cursor = start + openPrefix.length;
      continue;
    }
    const end = findMatchingCloseTag(xml, start, tagName);
    if (end === -1) break;
    if (count === targetIndex) {
      const replacement = updater(xml.slice(start, end));
      return {
        xml: xml.slice(0, start) + replacement + xml.slice(end),
        found: true,
      };
    }
    count++;
    cursor = end;
  }
  return { xml, found: false };
}

export async function editDocx(
  bytes: Uint8Array,
  operations: DocxEditOperation[],
  _hooks?: DocumentContextHooks,
  label = "document.docx",
): Promise<DocumentWriteResult> {
  validateMagicMatchesFormat("docx", bytes, label);
  const handle = await openSafeZip(bytes, label);
  let docXml = await handle.readText("word/document.xml");
  const changeNotes: string[] = [];

  for (const op of operations) {
    switch (op.op) {
      case "find_replace": {
        const res = replaceAcrossParagraphXml(docXml, "w:p", "w:t", op.find, op.replace, {
          matchCase: op.matchCase,
          replaceAll: op.replaceAll,
        });
        docXml = res.xml;
        let total = res.replacements;

        if (op.includeHeadersFooters) {
          const hfFiles = [
            ...handle.listEntries("word/header").filter((f) => f.endsWith(".xml")),
            ...handle.listEntries("word/footer").filter((f) => f.endsWith(".xml")),
          ];
          for (const hf of hfFiles) {
            const hfXml = await handle.readText(hf);
            const hfRes = replaceAcrossParagraphXml(hfXml, "w:p", "w:t", op.find, op.replace, {
              matchCase: op.matchCase,
              replaceAll: op.replaceAll,
            });
            if (hfRes.replacements > 0) {
              handle.zip.file(hf, hfRes.xml);
              total += hfRes.replacements;
            }
          }
        }
        changeNotes.push(`Replaced "${op.find}" -> "${op.replace}" (${total} occurrence${total === 1 ? "" : "s"})`);
        break;
      }

      case "append_blocks": {
        const serialized = serializeDocxBlocksXml(op.blocks);
        const sectIdx = docXml.lastIndexOf("<w:sectPr");
        if (sectIdx !== -1) {
          docXml = docXml.slice(0, sectIdx) + serialized + docXml.slice(sectIdx);
        } else if (docXml.includes("</w:body>")) {
          docXml = docXml.replace("</w:body>", `${serialized}</w:body>`);
        } else {
          throw new DocumentError("Invalid Word XML structure: missing </w:body>.", "CORRUPT_ARCHIVE");
        }
        changeNotes.push(`Appended ${op.blocks.length} block(s)`);
        break;
      }

      case "insert_after_heading": {
        const serialized = serializeDocxBlocksXml(op.blocks);
        const targetNeedle = op.headingText.trim().toLowerCase();
        let inserted = false;
        let fallbackPos = -1;
        let scan = 0;

        while (scan < docXml.length) {
          const pStart = docXml.indexOf("<w:p", scan);
          if (pStart === -1) break;
          const ch = docXml[pStart + 4];
          if (ch !== ">" && ch !== " " && ch !== "/") {
            scan = pStart + 4;
            continue;
          }
          const pEnd = findMatchingCloseTag(docXml, pStart, "w:p");
          if (pEnd === -1) break;
          const pXml = docXml.slice(pStart, pEnd);
          const pText = stripTagsAndDecode(pXml).trim().toLowerCase();
          if (pText === targetNeedle || pText.includes(targetNeedle)) {
            if (detectHeadingLevel(pXml)) {
              docXml = docXml.slice(0, pEnd) + serialized + docXml.slice(pEnd);
              inserted = true;
              break;
            }
            if (fallbackPos === -1) fallbackPos = pEnd;
          }
          scan = pEnd;
        }

        if (!inserted && fallbackPos !== -1) {
          docXml = docXml.slice(0, fallbackPos) + serialized + docXml.slice(fallbackPos);
          inserted = true;
        }
        if (!inserted) {
          throw new DocumentError(`Heading "${op.headingText}" not found in "${label}".`, "INVALID_INPUT");
        }
        changeNotes.push(`Inserted ${op.blocks.length} block(s) after "${op.headingText}"`);
        break;
      }

      case "update_table_cell": {
        const tblUpdate = replaceIthTag(docXml, "w:tbl", op.tableIndex, (tblXml) => {
          const rowUpdate = replaceIthTag(tblXml, "w:tr", op.rowIndex, (trXml) => {
            const cellUpdate = replaceIthTag(trXml, "w:tc", op.colIndex, (tcXml) => {
              const tcPrMatch = /<w:tcPr>[\s\S]*?<\/w:tcPr>/.exec(tcXml);
              const tcPr = tcPrMatch?.[0] ?? "";
              const pPrMatch = /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(tcXml);
              const pPr = pPrMatch?.[0] ?? "";
              const rPrMatch = /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(tcXml);
              const rPr = rPrMatch?.[0] ?? "";
              return `<w:tc>${tcPr}<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(op.text)}</w:t></w:r></w:p></w:tc>`;
            });
            if (!cellUpdate.found) {
              throw new DocumentError(
                `Column ${op.colIndex} not found in table ${op.tableIndex} row ${op.rowIndex}.`,
                "INVALID_INPUT",
              );
            }
            return cellUpdate.xml;
          });
          if (!rowUpdate.found) {
            throw new DocumentError(
              `Row ${op.rowIndex} not found in table ${op.tableIndex}.`,
              "INVALID_INPUT",
            );
          }
          return rowUpdate.xml;
        });
        if (!tblUpdate.found) {
          throw new DocumentError(`Table index ${op.tableIndex} not found.`, "INVALID_INPUT");
        }
        docXml = tblUpdate.xml;
        changeNotes.push(`Updated table[${op.tableIndex}][${op.rowIndex}][${op.colIndex}]`);
        break;
      }

      case "delete_paragraph_matching": {
        const matchCase = op.matchCase ?? false;
        const needle = matchCase ? op.textContains : op.textContains.toLowerCase();
        let removedCount = 0;
        let outXml = "";
        let pos = 0;

        while (pos < docXml.length) {
          const pStart = docXml.indexOf("<w:p", pos);
          if (pStart === -1) {
            outXml += docXml.slice(pos);
            break;
          }
          const ch = docXml[pStart + 4];
          if (ch !== ">" && ch !== " " && ch !== "/") {
            outXml += docXml.slice(pos, pStart + 4);
            pos = pStart + 4;
            continue;
          }
          const pEnd = findMatchingCloseTag(docXml, pStart, "w:p");
          if (pEnd === -1) {
            outXml += docXml.slice(pos);
            break;
          }
          outXml += docXml.slice(pos, pStart);
          const pXml = docXml.slice(pStart, pEnd);
          const rawText = stripTagsAndDecode(pXml);
          const haystack = matchCase ? rawText : rawText.toLowerCase();
          if (haystack.includes(needle) && !pXml.includes("<w:sectPr")) {
            removedCount++;
          } else {
            outXml += pXml;
          }
          pos = pEnd;
        }
        docXml = outXml;
        changeNotes.push(`Deleted ${removedCount} paragraph(s) matching "${op.textContains}"`);
        break;
      }

      case "set_metadata": {
        if (handle.has("docProps/core.xml")) {
          const coreXml = await handle.readText("docProps/core.xml");
          handle.zip.file(
            "docProps/core.xml",
            updateCorePropertiesXml(coreXml, {
              title: op.title,
              author: op.author,
              subject: op.subject,
            }),
          );
        }
        changeNotes.push("Updated document metadata");
        break;
      }
    }
  }

  handle.zip.file("word/document.xml", docXml);
  const outBytes = await handle.zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  const info = await inspectDocx(outBytes, label);

  return {
    bytes: outBytes,
    mediaType: DOCUMENT_MEDIA_TYPES.docx,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.docx,
      structure: `${info.paragraphCount} paragraphs, ${info.tableCount} tables, ${info.wordCount} words`,
      changes: changeNotes,
    },
  };
}

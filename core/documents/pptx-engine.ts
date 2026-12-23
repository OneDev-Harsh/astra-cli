import fs from "fs";
import path from "path";
import type PptxGenJS from "pptxgenjs";
import {
  DOCUMENT_FORMAT_LABELS,
  DOCUMENT_MEDIA_TYPES,
  DocumentError,
  type DocumentContextHooks,
  type DocumentReadResult,
  type DocumentWriteResult,
  type PptxCreateInput,
  type PptxEditOperation,
  type PptxInspectSummary,
  type PptxSlideOutline,
  type PptxThemeName,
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
  validateMagicMatchesFormat,
  type SafeZipHandle,
} from "./ooxml-utils.ts";

interface OrderedSlideRef {
  slideNumber: number;
  sldId: string;
  rId: string;
  slidePath: string;
  relsPath: string;
  rawSldIdTag: string;
}

const THEME_PALETTES: Record<
  PptxThemeName,
  { primary: string; accent: string; bg: string; text: string; surface: string; font: string }
> = {
  minimal: { primary: "111827", accent: "2563EB", bg: "FFFFFF", text: "1F2937", surface: "F8FAFC", font: "Calibri" },
  corporate: { primary: "0F172A", accent: "0284C7", bg: "FFFFFF", text: "1E293B", surface: "F1F5F9", font: "Calibri" },
  dark: { primary: "0F172A", accent: "38BDF8", bg: "0B1120", text: "F8FAFC", surface: "1E293B", font: "Calibri" },
  editorial: { primary: "7C2D12", accent: "D97706", bg: "FFFBF5", text: "292524", surface: "FEF3C7", font: "Georgia" },
};

function cleanHex(color: string | undefined, fallback: string): string {
  const c = (color ?? fallback).replace(/^#/, "").trim().toUpperCase();
  return /^[0-9A-F]{6}$/.test(c) ? c : fallback;
}

function normalizeZipRelTarget(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  return path.posix.normalize(path.posix.join(baseDir, target));
}

function parseRelsXml(relsXml: string): Array<{ id: string; type: string; target: string; raw: string }> {
  const results: Array<{ id: string; type: string; target: string; raw: string }> = [];
  const relRe = /<Relationship\b([^>]*?)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(relsXml)) !== null) {
    const attrs = m[1] ?? "";
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const type = /\bType="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1] ?? "";
    if (id) results.push({ id, type, target, raw: m[0] });
  }
  return results;
}

function getSlideRelsPath(slidePath: string): string {
  const dir = path.posix.dirname(slidePath);
  const base = path.posix.basename(slidePath);
  return path.posix.join(dir, "_rels", `${base}.rels`);
}

async function resolveOrderedSlides(handle: SafeZipHandle): Promise<OrderedSlideRef[]> {
  const presXml = await handle.readText("ppt/presentation.xml");
  const relsXml = handle.has("ppt/_rels/presentation.xml.rels")
    ? await handle.readText("ppt/_rels/presentation.xml.rels")
    : "";

  const rels = parseRelsXml(relsXml);
  const relTargetById = new Map<string, string>();
  for (const r of rels) {
    relTargetById.set(r.id, normalizeZipRelTarget("ppt", r.target));
  }

  const sldIdLstMatch = /<p:sldIdLst(?:\s[^>]*)?>([\s\S]*?)<\/p:sldIdLst>/.exec(presXml);
  if (!sldIdLstMatch?.[1]) {
    // Some producers emit empty <p:sldIdLst/> or omit slides
    const orderedFallback: OrderedSlideRef[] = [];
    return orderedFallback;
  }

  const slides: OrderedSlideRef[] = [];
  const sldRe = /<p:sldId\b([^>]*?)\/?>(?:<\/p:sldId>)?/g;
  let m: RegExpExecArray | null;
  while ((m = sldRe.exec(sldIdLstMatch[1])) !== null) {
    const attrs = m[1] ?? "";
    const sldId = /\bid="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const rId = /\br:id="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const slidePath = relTargetById.get(rId);
    if (!slidePath || !handle.has(slidePath)) continue;
    slides.push({
      slideNumber: slides.length + 1,
      sldId,
      rId,
      slidePath,
      relsPath: getSlideRelsPath(slidePath),
      rawSldIdTag: m[0],
    });
  }

  return slides;
}

async function findLinkedNotesPath(handle: SafeZipHandle, relsPath: string): Promise<string | null> {
  if (!handle.has(relsPath)) return null;
  const relsXml = await handle.readText(relsPath);
  const rels = parseRelsXml(relsXml);
  const notesRel = rels.find(
    (r) => r.type.endsWith("/notesSlide") || r.target.includes("notesSlide"),
  );
  if (!notesRel) return null;
  const resolved = normalizeZipRelTarget("ppt/slides", notesRel.target);
  return handle.has(resolved) ? resolved : null;
}

function extractParagraphsFromXml(xml: string): string[] {
  const paras: string[] = [];
  const pRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const pBody = (pm[1] ?? "").replace(/<a:br(?:\s[^>]*)?\/>/g, "\n");
    const runs: string[] = [];
    const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(pBody)) !== null) {
      runs.push(decodeXmlEntities(tm[1] ?? ""));
    }
    const text = runs.join("").trim();
    if (text) paras.push(text);
  }
  return paras;
}

function extractTablesFromSlideXml(slideXml: string): string[][] {
  const rows: string[][] = [];
  const tblRe = /<a:tbl(?:\s[^>]*)?>([\s\S]*?)<\/a:tbl>/g;
  let tm: RegExpExecArray | null;
  while ((tm = tblRe.exec(slideXml)) !== null) {
    const trRe = /<a:tr(?:\s[^>]*)?>([\s\S]*?)<\/a:tr>/g;
    let trm: RegExpExecArray | null;
    while ((trm = trRe.exec(tm[1] ?? "")) !== null) {
      const cells: string[] = [];
      const tcRe = /<a:tc(?:\s[^>]*)?>([\s\S]*?)<\/a:tc>/g;
      let tcm: RegExpExecArray | null;
      while ((tcm = tcRe.exec(trm[1] ?? "")) !== null) {
        cells.push(extractParagraphsFromXml(tcm[1] ?? "").join(" ").trim());
      }
      if (cells.length > 0) rows.push(cells);
    }
  }
  return rows;
}

function extractSlideContent(slideXml: string): { title: string; bodyLines: string[]; tableRows: string[][] } {
  const spRe = /<p:sp(?:\s[^>]*)?>([\s\S]*?)<\/p:sp>/g;
  let title = "";
  const bodyLines: string[] = [];
  let firstTextAssigned = false;

  let m: RegExpExecArray | null;
  while ((m = spRe.exec(slideXml)) !== null) {
    const spXml = m[1] ?? "";
    const phType = /\btype="([^"]+)"/.exec(spXml)?.[1]?.toLowerCase() ?? "";
    if (phType === "sldnum" || phType === "ftr" || phType === "dt") continue;

    const paras = extractParagraphsFromXml(spXml);
    if (paras.length === 0) continue;

    if (!title && (phType === "title" || phType === "ctrtitle")) {
      title = paras.join(" / ");
      firstTextAssigned = true;
    } else if (!firstTextAssigned && !phType) {
      title = paras[0] ?? "";
      bodyLines.push(...paras.slice(1));
      firstTextAssigned = true;
    } else {
      bodyLines.push(...paras);
    }
  }

  // Fallback for decks using non-standard shapes without <p:sp> placeholders
  if (!title && bodyLines.length === 0) {
    const allParas = extractParagraphsFromXml(slideXml);
    title = allParas[0] ?? "";
    bodyLines.push(...allParas.slice(1));
  }

  const tableRows = extractTablesFromSlideXml(slideXml);
  return { title, bodyLines, tableRows };
}

export async function inspectPptx(bytes: Uint8Array, label = "presentation.pptx"): Promise<PptxInspectSummary> {
  validateMagicMatchesFormat("pptx", bytes, label);
  const handle = await openSafeZip(bytes, label);
  const ordered = await resolveOrderedSlides(handle);

  let title: string | undefined;
  let author: string | undefined;
  if (handle.has("docProps/core.xml")) {
    try {
      const coreXml = await handle.readText("docProps/core.xml");
      const parsed = await parseXml(coreXml);
      const root = parsed["cp:coreProperties"] as Record<string, unknown> | undefined;
      if (root) {
        const readStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        title = readStr(root["dc:title"]);
        author = readStr(root["dc:creator"]);
      }
    } catch {
      // ignore metadata parse issues
    }
  }

  const slides: PptxSlideOutline[] = [];
  for (const s of ordered) {
    const slideXml = await handle.readText(s.slidePath);
    const extracted = extractSlideContent(slideXml);
    const notesPath = await findLinkedNotesPath(handle, s.relsPath);
    let hasNotes = false;
    if (notesPath) {
      const notesXml = await handle.readText(notesPath);
      const noteParas = extractParagraphsFromXml(notesXml).filter((p) => !/^\d+$/.test(p));
      hasNotes = noteParas.length > 0;
    }
    const previewSource = extracted.bodyLines.join(" · ").trim();
    slides.push({
      slideNumber: s.slideNumber,
      title: extracted.title || "(untitled slide)",
      textPreview: previewSource.slice(0, 140),
      hasNotes,
    });
  }

  return {
    format: "pptx",
    byteLength: bytes.byteLength,
    slideCount: slides.length,
    title,
    author,
    slides,
  };
}

export async function readPptx(
  bytes: Uint8Array,
  options?: { slides?: string; includeNotes?: boolean; maxChars?: number; label?: string },
): Promise<DocumentReadResult> {
  const label = options?.label ?? "presentation.pptx";
  validateMagicMatchesFormat("pptx", bytes, label);
  const handle = await openSafeZip(bytes, label);
  const ordered = await resolveOrderedSlides(handle);

  if (ordered.length === 0) {
    return {
      format: "pptx",
      content: "(empty presentation — 0 slides)",
      pageInfo: "Slides 0-0 of 0",
      truncated: false,
      totalCharsBeforeCap: 0,
    };
  }

  const picked = parseRangeSpec(options?.slides, ordered.length);
  const sections: string[] = [];

  for (const slideNum of picked) {
    const ref = ordered[slideNum - 1];
    if (!ref) continue;
    const xml = await handle.readText(ref.slidePath);
    const { title, bodyLines, tableRows } = extractSlideContent(xml);
    const lines: string[] = [`## Slide ${slideNum}${title ? `: ${title}` : ""}`];
    for (const b of bodyLines) {
      lines.push(`- ${b}`);
    }
    if (tableRows.length > 0) {
      const cols = Math.max(...tableRows.map((r) => r.length), 1);
      const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => (r[i] ?? "").replace(/\|/g, "\\|"));
      const head = pad(tableRows[0]!);
      lines.push(`| ${head.join(" | ")} |`);
      lines.push(`| ${head.map(() => "---").join(" | ")} |`);
      for (const row of tableRows.slice(1)) {
        lines.push(`| ${pad(row).join(" | ")} |`);
      }
    }
    if (options?.includeNotes !== false) {
      const notesPath = await findLinkedNotesPath(handle, ref.relsPath);
      if (notesPath) {
        const notesXml = await handle.readText(notesPath);
        const noteParas = extractParagraphsFromXml(notesXml).filter((p) => !/^\d+$/.test(p));
        if (noteParas.length > 0) {
          lines.push(`Notes: ${noteParas.join(" ")}`);
        }
      }
    }
    sections.push(lines.join("\n"));
  }

  const capped = paginateOutput(sections.join("\n\n"), options?.maxChars ?? 8_000);
  return {
    format: "pptx",
    content: capped.content,
    pageInfo: `Slides ${picked[0] ?? 0}-${picked[picked.length - 1] ?? 0} of ${ordered.length}`,
    truncated: capped.truncated,
    totalCharsBeforeCap: capped.totalCharsBeforeCap,
  };
}

function readWorkspaceImageAsDataUri(relPath: string, hooks?: DocumentContextHooks): string {
  if (!hooks?.resolveWorkspacePath && !hooks?.readWorkspaceBytes) {
    throw new DocumentError(`Cannot load image "${relPath}" without workspace hooks.`, "INVALID_INPUT");
  }
  const abs = hooks.resolveWorkspacePath ? hooks.resolveWorkspacePath(relPath) : relPath;
  const bytes = hooks.readWorkspaceBytes
    ? hooks.readWorkspaceBytes(relPath)
    : new Uint8Array(fs.readFileSync(abs));
  const ext = path.extname(relPath).toLowerCase().replace(/^\./, "") || "png";
  const mime = ext === "jpg" ? "jpeg" : ext;
  return `image/${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

export async function createPptx(
  input: PptxCreateInput,
  hooks?: DocumentContextHooks,
): Promise<DocumentWriteResult> {
  if (!input.slides || input.slides.length === 0) {
    throw new DocumentError("create_presentation requires at least one slide.", "INVALID_INPUT");
  }

  const mod = await import("pptxgenjs");
  const PptxGenCtor = mod.default as unknown as new () => PptxGenJS;
  const pres = new PptxGenCtor();
  pres.layout = "LAYOUT_16x9";
  if (input.title) pres.title = stripXmlControlChars(input.title);
  if (input.author) pres.author = stripXmlControlChars(input.author);
  if (input.company) pres.company = stripXmlControlChars(input.company);

  const preset = THEME_PALETTES[input.theme?.preset ?? "corporate"];
  const primary = cleanHex(input.theme?.primaryColor, preset.primary);
  const accent = cleanHex(input.theme?.accentColor, preset.accent);
  const bg = cleanHex(input.theme?.backgroundColor, preset.bg);
  const text = cleanHex(input.theme?.textColor, preset.text);
  const surface = preset.surface;
  const fontFace = stripXmlControlChars(input.theme?.fontFace ?? preset.font);

  for (const s of input.slides) {
    const slide = pres.addSlide();
    slide.background = { color: bg };
    const layout = s.layout ?? "bullets";

    if (input.footerText && layout !== "title") {
      slide.addText(stripXmlControlChars(input.footerText), {
        x: 0.6,
        y: 5.25,
        w: 8.0,
        h: 0.3,
        fontSize: 10,
        color: "64748B",
        fontFace,
      });
    }
    if (input.showSlideNumbers !== false && layout !== "title") {
      slide.slideNumber = { x: 9.2, y: 5.25, fontSize: 10, color: "64748B", fontFace };
    }

    const addHeaderTitle = (titleStr: string | undefined) => {
      if (!titleStr) return;
      slide.addShape(pres.ShapeType.rect, { x: 0.6, y: 0.35, w: 0.1, h: 0.55, fill: { color: accent } });
      slide.addText(stripXmlControlChars(titleStr), {
        x: 0.82,
        y: 0.32,
        w: 8.6,
        h: 0.6,
        fontSize: 24,
        bold: true,
        color: primary === bg ? text : primary,
        fontFace,
      });
    };

    switch (layout) {
      case "title": {
        slide.background = { color: primary };
        slide.addShape(pres.ShapeType.rect, { x: 0.8, y: 1.5, w: 1.2, h: 0.08, fill: { color: accent } });
        slide.addText(stripXmlControlChars(s.title ?? input.title ?? "Presentation"), {
          x: 0.8,
          y: 1.75,
          w: 8.4,
          h: 1.2,
          fontSize: 36,
          bold: true,
          color: "FFFFFF",
          fontFace,
        });
        if (s.subtitle) {
          slide.addText(stripXmlControlChars(s.subtitle), {
            x: 0.8,
            y: 3.1,
            w: 8.4,
            h: 0.8,
            fontSize: 18,
            color: "CBD5E1",
            fontFace,
          });
        }
        break;
      }

      case "section": {
        slide.addShape(pres.ShapeType.rect, { x: 0, y: 0, w: 0.45, h: 5.625, fill: { color: accent } });
        slide.addText(stripXmlControlChars(s.title ?? "Section"), {
          x: 1.0,
          y: 2.0,
          w: 8.2,
          h: 1.0,
          fontSize: 32,
          bold: true,
          color: primary === bg ? text : primary,
          fontFace,
        });
        if (s.subtitle) {
          slide.addText(stripXmlControlChars(s.subtitle), {
            x: 1.0,
            y: 3.05,
            w: 8.2,
            h: 0.7,
            fontSize: 16,
            color: text,
            fontFace,
          });
        }
        break;
      }

      case "two_column": {
        addHeaderTitle(s.title);
        const mkBullets = (items: string[] | undefined) =>
          (items ?? []).map((b) => ({ text: stripXmlControlChars(b), options: { bullet: true, breakLine: true } }));
        slide.addShape(pres.ShapeType.rect, { x: 0.6, y: 1.15, w: 4.25, h: 3.9, fill: { color: surface } });
        slide.addText(mkBullets(s.leftColumn), {
          x: 0.8,
          y: 1.3,
          w: 3.85,
          h: 3.6,
          fontSize: 15,
          color: text,
          valign: "top",
          fontFace,
        });
        slide.addShape(pres.ShapeType.rect, { x: 5.15, y: 1.15, w: 4.25, h: 3.9, fill: { color: surface } });
        slide.addText(mkBullets(s.rightColumn), {
          x: 5.35,
          y: 1.3,
          w: 3.85,
          h: 3.6,
          fontSize: 15,
          color: text,
          valign: "top",
          fontFace,
        });
        break;
      }

      case "table": {
        addHeaderTitle(s.title);
        if (s.table) {
          const tableRows = [
            s.table.headers.map((h) => ({
              text: stripXmlControlChars(String(h)),
              options: { bold: true, color: "FFFFFF", fill: { color: accent } },
            })),
            ...s.table.rows.map((row, ri) =>
              row.map((cell) => ({
                text: stripXmlControlChars(String(cell)),
                options: {
                  color: text,
                  fill: { color: ri % 2 === 1 ? surface : bg },
                },
              })),
            ),
          ];
          slide.addTable(tableRows, {
            x: 0.6,
            y: 1.2,
            w: 8.8,
            border: { pt: 1, color: "CBD5E1" },
            fontSize: 13,
            fontFace,
          });
        }
        break;
      }

      case "chart": {
        addHeaderTitle(s.title);
        if (s.chart) {
          const chartTypeMap = {
            bar: pres.ChartType.bar,
            line: pres.ChartType.line,
            pie: pres.ChartType.pie,
            doughnut: pres.ChartType.doughnut,
          } as const;
          const chartData = s.chart.series.map((ser) => ({
            name: stripXmlControlChars(ser.name),
            labels: s.chart!.labels.map((l) => stripXmlControlChars(l)),
            values: ser.values,
          }));
          slide.addChart(chartTypeMap[s.chart.type], chartData, {
            x: 0.7,
            y: 1.2,
            w: 8.6,
            h: 3.85,
            showLegend: true,
            title: s.chart.title ? stripXmlControlChars(s.chart.title) : undefined,
            showTitle: Boolean(s.chart.title),
          });
        }
        break;
      }

      case "metrics": {
        addHeaderTitle(s.title);
        const cards = (s.metrics ?? []).slice(0, 4);
        if (cards.length > 0) {
          const gap = 0.25;
          const totalW = 8.8;
          const cardW = (totalW - gap * (cards.length - 1)) / cards.length;
          cards.forEach((m, idx) => {
            const x = 0.6 + idx * (cardW + gap);
            slide.addShape(pres.ShapeType.rect, { x, y: 1.5, w: cardW, h: 2.5, fill: { color: surface } });
            slide.addShape(pres.ShapeType.rect, { x, y: 1.5, w: cardW, h: 0.08, fill: { color: accent } });
            slide.addText(stripXmlControlChars(m.value), {
              x: x + 0.15,
              y: 1.85,
              w: cardW - 0.3,
              h: 0.9,
              fontSize: 28,
              bold: true,
              color: accent,
              fontFace,
            });
            slide.addText(stripXmlControlChars(m.label), {
              x: x + 0.15,
              y: 2.75,
              w: cardW - 0.3,
              h: 0.5,
              fontSize: 14,
              bold: true,
              color: text,
              fontFace,
            });
            if (m.caption) {
              slide.addText(stripXmlControlChars(m.caption), {
                x: x + 0.15,
                y: 3.25,
                w: cardW - 0.3,
                h: 0.55,
                fontSize: 11,
                color: "64748B",
                fontFace,
              });
            }
          });
        }
        break;
      }

      case "quote": {
        slide.addShape(pres.ShapeType.rect, { x: 0.9, y: 1.4, w: 0.12, h: 2.6, fill: { color: accent } });
        slide.addText(`"${stripXmlControlChars(s.quote?.text ?? s.subtitle ?? "")}"`, {
          x: 1.3,
          y: 1.45,
          w: 7.8,
          h: 2.1,
          fontSize: 24,
          italic: true,
          color: text,
          fontFace,
        });
        if (s.quote?.attribution) {
          slide.addText(`— ${stripXmlControlChars(s.quote.attribution)}`, {
            x: 1.3,
            y: 3.6,
            w: 7.8,
            h: 0.5,
            fontSize: 15,
            bold: true,
            color: accent,
            fontFace,
          });
        }
        break;
      }

      case "blank": {
        addHeaderTitle(s.title);
        for (const el of s.elements ?? []) {
          if (el.kind === "text") {
            slide.addText(stripXmlControlChars(el.text), {
              x: el.x,
              y: el.y,
              w: el.w,
              h: el.h,
              fontSize: el.fontSize ?? 14,
              bold: el.bold,
              color: el.color ? cleanHex(el.color, text) : text,
              fontFace,
            });
          } else {
            slide.addImage({
              data: readWorkspaceImageAsDataUri(el.path, hooks),
              x: el.x,
              y: el.y,
              w: el.w,
              h: el.h,
            });
          }
        }
        break;
      }

      case "bullets":
      default: {
        addHeaderTitle(s.title);
        const textW = s.imagePath ? 5.1 : 8.8;
        const items = (s.bullets ?? (s.subtitle ? [s.subtitle] : [])).map((b) => ({
          text: stripXmlControlChars(b),
          options: { bullet: true, breakLine: true },
        }));
        if (items.length > 0) {
          slide.addText(items, {
            x: 0.7,
            y: 1.25,
            w: textW,
            h: 3.7,
            fontSize: 16,
            color: text,
            valign: "top",
            paraSpaceAfter: 8,
            fontFace,
          });
        }
        if (s.imagePath) {
          slide.addImage({
            data: readWorkspaceImageAsDataUri(s.imagePath, hooks),
            x: 6.0,
            y: 1.25,
            w: 3.4,
            h: 3.4,
          });
        }
        break;
      }
    }

    if (s.notes) {
      slide.addNotes(stripXmlControlChars(s.notes));
    }
  }

  const out = await pres.write({ outputType: "uint8array" });
  const bytes = out instanceof Uint8Array ? out : new Uint8Array(out as ArrayBuffer);

  return {
    bytes,
    mediaType: DOCUMENT_MEDIA_TYPES.pptx,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.pptx,
      structure: `${input.slides.length} slide(s)`,
    },
  };
}

function buildParagraphsXml(lines: string[], fontSizeHalfPts?: number): string {
  const safeLines = lines.length > 0 ? lines : [""];
  return safeLines
    .map((line) => {
      const rPr = fontSizeHalfPts ? `<a:rPr lang="en-US" sz="${fontSizeHalfPts}"/>` : `<a:rPr lang="en-US"/>`;
      return `<a:p><a:r>${rPr}<a:t>${escapeXml(line)}</a:t></a:r></a:p>`;
    })
    .join("");
}

function replaceShapeText(slideXml: string, shapeFilter: "title" | "body", lines: string[]): { xml: string; updated: boolean } {
  const spRe = /<p:sp(?:\s[^>]*)?>[\s\S]*?<\/p:sp>/g;
  const shapes: Array<{ start: number; end: number; xml: string; phType: string; isTextShape: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = spRe.exec(slideXml)) !== null) {
    const raw = m[0];
    const phType = /\btype="([^"]+)"/.exec(raw)?.[1]?.toLowerCase() ?? "";
    const isTextShape = /<p:txBody[\s>]/.test(raw);
    shapes.push({ start: m.index, end: m.index + raw.length, xml: raw, phType, isTextShape });
  }

  const candidate =
    shapeFilter === "title"
      ? shapes.find((s) => s.phType === "title" || s.phType === "ctrtitle") ?? shapes.find((s) => s.isTextShape)
      : shapes.find((s) => s.phType === "body" || s.phType === "subtitle" || s.phType === "obj") ??
        shapes.filter((s) => s.isTextShape && s.phType !== "sldnum" && s.phType !== "ftr" && s.phType !== "dt")[1];

  if (!candidate) return { xml: slideXml, updated: false };

  const txBodyRe = /(<p:txBody(?:\s[^>]*)?>)([\s\S]*?)(<\/p:txBody>)/;
  const txMatch = txBodyRe.exec(candidate.xml);
  if (!txMatch) return { xml: slideXml, updated: false };

  const bodyPr = /(<a:bodyPr[\s\S]*?(?:\/>|<\/a:bodyPr>))/.exec(txMatch[2] ?? "")?.[1] ?? "<a:bodyPr/>";
  const lstStyle = /(<a:lstStyle[\s\S]*?(?:\/>|<\/a:lstStyle>))/.exec(txMatch[2] ?? "")?.[1] ?? "<a:lstStyle/>";
  const nextShape = candidate.xml.replace(
    txBodyRe,
    `$1${bodyPr}${lstStyle}${buildParagraphsXml(lines)}$3`,
  );
  return {
    xml: slideXml.slice(0, candidate.start) + nextShape + slideXml.slice(candidate.end),
    updated: true,
  };
}

function addOverrideContentType(ctXml: string, partName: string, contentType: string): string {
  if (ctXml.includes(`PartName="${partName}"`)) return ctXml;
  const tag = `<Override PartName="${partName}" ContentType="${contentType}"/>`;
  if (ctXml.includes("</Types>")) {
    return ctXml.replace("</Types>", `${tag}</Types>`);
  }
  return ctXml;
}

function removeOverrideContentType(ctXml: string, partName: string): string {
  const escaped = partName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return ctXml.replace(new RegExp(`<Override\\b[^>]*PartName="${escaped}"[^>]*\\/>`, "g"), "");
}

function nextFreeRId(relsXml: string): string {
  let max = 0;
  for (const r of parseRelsXml(relsXml)) {
    const n = /^rId(\d+)$/i.exec(r.id)?.[1];
    if (n) max = Math.max(max, Number(n));
  }
  return `rId${max + 1}`;
}

async function ensureAndUpdateNotes(
  handle: SafeZipHandle,
  ref: OrderedSlideRef,
  notesText: string,
): Promise<void> {
  const existingNotesPath = await findLinkedNotesPath(handle, ref.relsPath);
  const lines = notesText.split(/\r?\n/);

  if (existingNotesPath) {
    const notesXml = await handle.readText(existingNotesPath);
    const updated = replaceShapeText(notesXml, "body", lines);
    if (updated.updated) {
      handle.zip.file(existingNotesPath, updated.xml);
      return;
    }
    // Fallback: replace first text shape that isn't sldNum
    const fallback = replaceShapeText(notesXml, "title", lines);
    if (fallback.updated) {
      handle.zip.file(existingNotesPath, fallback.xml);
      return;
    }
  }

  // Create a clean OOXML notesSlide part linked to this slide
  const existingNotes = handle.listEntries("ppt/notesSlides/notesSlide").filter((f) => f.endsWith(".xml"));
  let nextNum = 1;
  for (const p of existingNotes) {
    const m = /notesSlide(\d+)\.xml$/i.exec(p);
    if (m?.[1]) nextNum = Math.max(nextNum, Number(m[1]) + 1);
  }
  const notesPath = `ppt/notesSlides/notesSlide${nextNum}.xml`;
  const notesRelsPath = `ppt/notesSlides/_rels/notesSlide${nextNum}.xml.rels`;
  const slideBase = path.posix.basename(ref.slidePath);

  const notesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/>${buildParagraphsXml(lines)}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:notes>`;

  const notesRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/${slideBase}"/>
</Relationships>`;

  handle.zip.file(notesPath, notesXml);
  handle.zip.file(notesRelsPath, notesRelsXml);

  const slideRelsXml = handle.has(ref.relsPath)
    ? await handle.readText(ref.relsPath)
    : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n</Relationships>`;
  const rId = nextFreeRId(slideRelsXml);
  const relTag = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${nextNum}.xml"/>`;
  handle.zip.file(ref.relsPath, slideRelsXml.replace("</Relationships>", `${relTag}</Relationships>`));

  if (handle.has("[Content_Types].xml")) {
    const ctXml = await handle.readText("[Content_Types].xml");
    handle.zip.file(
      "[Content_Types].xml",
      addOverrideContentType(
        ctXml,
        `/${notesPath}`,
        "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml",
      ),
    );
  }
}

export async function editPptx(
  bytes: Uint8Array,
  operations: PptxEditOperation[],
  _hooks?: DocumentContextHooks,
  label = "presentation.pptx",
): Promise<DocumentWriteResult> {
  validateMagicMatchesFormat("pptx", bytes, label);
  const handle = await openSafeZip(bytes, label);
  const changeNotes: string[] = [];

  for (const op of operations) {
    const ordered = await resolveOrderedSlides(handle);

    switch (op.op) {
      case "find_replace": {
        const targets = op.slideNumbers?.length
          ? ordered.filter((s) => op.slideNumbers!.includes(s.slideNumber))
          : ordered;
        let total = 0;

        for (const s of targets) {
          const xml = await handle.readText(s.slidePath);
          const res = replaceAcrossParagraphXml(xml, "a:p", "a:t", op.find, op.replace, {
            matchCase: op.matchCase,
            replaceAll: true,
          });
          if (res.replacements > 0) {
            handle.zip.file(s.slidePath, res.xml);
            total += res.replacements;
          }
          if (op.includeNotes) {
            const notesPath = await findLinkedNotesPath(handle, s.relsPath);
            if (notesPath) {
              const nXml = await handle.readText(notesPath);
              const nRes = replaceAcrossParagraphXml(nXml, "a:p", "a:t", op.find, op.replace, {
                matchCase: op.matchCase,
                replaceAll: true,
              });
              if (nRes.replacements > 0) {
                handle.zip.file(notesPath, nRes.xml);
                total += nRes.replacements;
              }
            }
          }
        }
        changeNotes.push(`Replaced "${op.find}" -> "${op.replace}" across slides (${total} hit${total === 1 ? "" : "s"})`);
        break;
      }

      case "update_slide_text": {
        const target = ordered.find((s) => s.slideNumber === op.slideNumber);
        if (!target) {
          throw new DocumentError(`Slide ${op.slideNumber} out of range (1-${ordered.length}).`, "INVALID_INPUT");
        }
        let xml = await handle.readText(target.slidePath);
        if (op.title !== undefined) {
          const res = replaceShapeText(xml, "title", [op.title]);
          if (res.updated) xml = res.xml;
        }
        if (op.bodyLines !== undefined) {
          const res = replaceShapeText(xml, "body", op.bodyLines);
          if (res.updated) {
            xml = res.xml;
          } else {
            // Add a clean text shape if the slide didn't have a separate body placeholder
            const bodyShape = `<p:sp><p:nvSpPr><p:cNvPr id="99" name="Astra Body"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1371600"/><a:ext cx="7772400" cy="3657600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${buildParagraphsXml(op.bodyLines, 1600)}</p:txBody></p:sp>`;
            xml = xml.replace("</p:spTree>", `${bodyShape}</p:spTree>`);
          }
        }
        handle.zip.file(target.slidePath, xml);
        changeNotes.push(`Updated text on slide ${op.slideNumber}`);
        break;
      }

      case "set_speaker_notes": {
        const target = ordered.find((s) => s.slideNumber === op.slideNumber);
        if (!target) {
          throw new DocumentError(`Slide ${op.slideNumber} out of range (1-${ordered.length}).`, "INVALID_INPUT");
        }
        await ensureAndUpdateNotes(handle, target, op.notes);
        changeNotes.push(`Updated speaker notes on slide ${op.slideNumber}`);
        break;
      }

      case "reorder_slides": {
        if (op.newOrder.length !== ordered.length) {
          throw new DocumentError(
            `reorder_slides expected ${ordered.length} slide numbers, got ${op.newOrder.length}.`,
            "INVALID_INPUT",
          );
        }
        const seen = new Set<number>();
        const nextTags: string[] = [];
        for (const n of op.newOrder) {
          const ref = ordered.find((s) => s.slideNumber === n);
          if (!ref || seen.has(n)) {
            throw new DocumentError(`Invalid or duplicate slide number ${n} in reorder_slides.`, "INVALID_INPUT");
          }
          seen.add(n);
          nextTags.push(ref.rawSldIdTag);
        }
        const presXml = await handle.readText("ppt/presentation.xml");
        const updatedPres = presXml.replace(
          /<p:sldIdLst(?:\s[^>]*)?>[\s\S]*?<\/p:sldIdLst>/,
          `<p:sldIdLst>${nextTags.join("")}</p:sldIdLst>`,
        );
        handle.zip.file("ppt/presentation.xml", updatedPres);
        changeNotes.push(`Reordered slides to [${op.newOrder.join(", ")}]`);
        break;
      }

      case "delete_slides": {
        const toDelete = new Set(op.slideNumbers);
        const deleting = ordered.filter((s) => toDelete.has(s.slideNumber));
        if (deleting.length === 0) {
          throw new DocumentError("No matching slides found to delete.", "INVALID_INPUT");
        }
        const remaining = ordered.filter((s) => !toDelete.has(s.slideNumber));
        if (remaining.length === 0) {
          throw new DocumentError("Cannot delete every slide in a PowerPoint presentation.", "INVALID_INPUT");
        }

        const presXml = await handle.readText("ppt/presentation.xml");
        handle.zip.file(
          "ppt/presentation.xml",
          presXml.replace(
            /<p:sldIdLst(?:\s[^>]*)?>[\s\S]*?<\/p:sldIdLst>/,
            `<p:sldIdLst>${remaining.map((s) => s.rawSldIdTag).join("")}</p:sldIdLst>`,
          ),
        );

        let presRels = await handle.readText("ppt/_rels/presentation.xml.rels");
        let ctXml = handle.has("[Content_Types].xml") ? await handle.readText("[Content_Types].xml") : "";

        for (const s of deleting) {
          presRels = presRels.replace(
            new RegExp(`<Relationship\\b[^>]*Id="${s.rId}"[^>]*\\/>`, "g"),
            "",
          );
          if (ctXml) ctXml = removeOverrideContentType(ctXml, `/${s.slidePath}`);
          handle.zip.remove(s.slidePath);
          if (handle.has(s.relsPath)) handle.zip.remove(s.relsPath);
        }
        handle.zip.file("ppt/_rels/presentation.xml.rels", presRels);
        if (ctXml) handle.zip.file("[Content_Types].xml", ctXml);
        changeNotes.push(`Deleted slide(s) [${deleting.map((s) => s.slideNumber).join(", ")}]`);
        break;
      }

      case "append_slides": {
        const existingSlideFiles = handle.listEntries("ppt/slides/slide").filter((f) => f.endsWith(".xml"));
        let maxFileNum = 0;
        for (const f of existingSlideFiles) {
          const n = /slide(\d+)\.xml$/i.exec(f)?.[1];
          if (n) maxFileNum = Math.max(maxFileNum, Number(n));
        }

        let maxSldId = 256;
        for (const s of ordered) {
          const num = Number(s.sldId);
          if (Number.isFinite(num)) maxSldId = Math.max(maxSldId, num);
        }

        const templateSlide = ordered[ordered.length - 1];
        const templateLayoutRel =
          templateSlide && handle.has(templateSlide.relsPath)
            ? parseRelsXml(await handle.readText(templateSlide.relsPath)).find((r) =>
                r.type.endsWith("/slideLayout"),
              )?.target ?? "../slideLayouts/slideLayout1.xml"
            : "../slideLayouts/slideLayout1.xml";

        let presXml = await handle.readText("ppt/presentation.xml");
        let presRels = await handle.readText("ppt/_rels/presentation.xml.rels");
        let ctXml = handle.has("[Content_Types].xml") ? await handle.readText("[Content_Types].xml") : "";

        for (const newSlide of op.slides) {
          maxFileNum++;
          maxSldId++;
          const nextSlidePath = `ppt/slides/slide${maxFileNum}.xml`;
          const nextRelsPath = getSlideRelsPath(nextSlidePath);
          const nextRId = nextFreeRId(presRels);

          const bulletXml = (newSlide.bullets ?? []).length
            ? `<p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1371600"/><a:ext cx="7772400" cy="3657600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>${buildParagraphsXml(newSlide.bullets!, 1800)}</p:txBody>
      </p:sp>`
            : "";

          const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="7772400" cy="762000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>${buildParagraphsXml([newSlide.title], 2800)}</p:txBody>
      </p:sp>
      ${bulletXml}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;

          const slideRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="${escapeXml(templateLayoutRel)}"/>
</Relationships>`;

          handle.zip.file(nextSlidePath, slideXml);
          handle.zip.file(nextRelsPath, slideRels);

          const relEntry = `<Relationship Id="${nextRId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${maxFileNum}.xml"/>`;
          presRels = presRels.replace("</Relationships>", `${relEntry}</Relationships>`);

          const sldIdTag = `<p:sldId id="${maxSldId}" r:id="${nextRId}"/>`;
          if (presXml.includes("</p:sldIdLst>")) {
            presXml = presXml.replace("</p:sldIdLst>", `${sldIdTag}</p:sldIdLst>`);
          } else {
            presXml = presXml.replace(
              "</p:presentation>",
              `<p:sldIdLst>${sldIdTag}</p:sldIdLst></p:presentation>`,
            );
          }

          if (ctXml) {
            ctXml = addOverrideContentType(
              ctXml,
              `/${nextSlidePath}`,
              "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
            );
          }

          handle.zip.file("ppt/presentation.xml", presXml);
          handle.zip.file("ppt/_rels/presentation.xml.rels", presRels);
          if (ctXml) handle.zip.file("[Content_Types].xml", ctXml);

          if (newSlide.notes) {
            await ensureAndUpdateNotes(
              handle,
              {
                slideNumber: ordered.length + 1,
                sldId: String(maxSldId),
                rId: nextRId,
                slidePath: nextSlidePath,
                relsPath: nextRelsPath,
                rawSldIdTag: sldIdTag,
              },
              newSlide.notes,
            );
            ctXml = handle.has("[Content_Types].xml") ? await handle.readText("[Content_Types].xml") : "";
          }
        }
        changeNotes.push(`Appended ${op.slides.length} slide(s)`);
        break;
      }
    }
  }

  const outBytes = await handle.zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  const info = await inspectPptx(outBytes, label);

  return {
    bytes: outBytes,
    mediaType: DOCUMENT_MEDIA_TYPES.pptx,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.pptx,
      structure: `${info.slideCount} slide(s)`,
      changes: changeNotes,
    },
  };
}

import fs from "fs";
import path from "path";
import type { PDFDocument, PDFFont, PDFPage } from "pdf-lib";
import {
  DOCUMENT_FORMAT_LABELS,
  DOCUMENT_MEDIA_TYPES,
  DocumentError,
  type DocumentContextHooks,
  type DocumentReadResult,
  type DocumentWriteResult,
  type PdfCreateInput,
  type PdfEditOperation,
  type PdfFormFieldInfo,
  type PdfInspectSummary,
} from "./types.ts";
import { paginateOutput, parseRangeSpec, validateMagicMatchesFormat } from "./ooxml-utils.ts";

function sanitizeWinAnsi(text: string): string {
  const mapped = text
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/\u2014/g, "--")
    .replace(/\u2013/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "*")
    .replace(/\u2192/g, "->")
    .replace(/\u2190/g, "<-")
    .replace(/[\u2713\u2714]/g, "[x]")
    .replace(/[\u2717\u2718]/g, "[ ]")
    .replace(/\u00A0/g, " ");

  let clean = "";
  for (const ch of mapped) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x09) {
      clean += "  ";
    } else if (cp >= 0x20 && cp <= 0xff) {
      clean += ch;
    } else {
      const folded = ch.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
      for (const fch of folded) {
        const fcp = fch.codePointAt(0) ?? 0;
        if (fcp >= 0x20 && fcp <= 0xff) clean += fch;
      }
    }
  }
  return clean;
}

function wrapTextLines(text: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
  const safe = sanitizeWinAnsi(text);
  const rawParagraphs = safe.split(/\r?\n/);
  const lines: string[] = [];

  for (const para of rawParagraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = words[0]!;
    for (let i = 1; i < words.length; i++) {
      const candidate = `${current} ${words[i]!}`;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i]!;
      }
    }
    lines.push(current);
  }
  return lines;
}

function flattenOutlineTitles(items: Array<{ title: string; items?: unknown[] }>): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.title) out.push(item.title);
    if (Array.isArray(item.items) && item.items.length > 0) {
      out.push(...flattenOutlineTitles(item.items as Array<{ title: string; items?: unknown[] }>));
    }
  }
  return out;
}

async function extractPdfLibFormDetails(bytes: Uint8Array): Promise<PdfFormFieldInfo[]> {
  const {
    PDFCheckBox,
    PDFDocument: PDFDocClass,
    PDFDropdown,
    PDFOptionList,
    PDFRadioGroup,
    PDFTextField,
  } = await import("pdf-lib");

  try {
    const doc = await PDFDocClass.load(bytes, { ignoreEncryption: false });
    const form = doc.getForm();
    return form.getFields().map((field) => {
      const name = field.getName();
      const readOnly = field.isReadOnly();
      if (field instanceof PDFTextField) {
        return { name, type: "text", value: field.getText() ?? "", readOnly };
      }
      if (field instanceof PDFCheckBox) {
        return { name, type: "checkbox", value: field.isChecked(), readOnly };
      }
      if (field instanceof PDFDropdown) {
        return { name, type: "dropdown", value: field.getSelected(), options: field.getOptions(), readOnly };
      }
      if (field instanceof PDFRadioGroup) {
        return { name, type: "radio", value: field.getSelected() ?? "", options: field.getOptions(), readOnly };
      }
      if (field instanceof PDFOptionList) {
        return { name, type: "optionlist", value: field.getSelected(), options: field.getOptions(), readOnly };
      }
      return { name, type: "button", readOnly };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/encrypt/i.test(msg)) {
      throw new DocumentError("PDF document is encrypted/password-protected.", "ENCRYPTED");
    }
    return [];
  }
}

async function disposePdfProxy(proxy: object): Promise<void> {
  if ("destroy" in proxy && typeof proxy.destroy === "function") {
    await (proxy.destroy as () => Promise<void>)().catch(() => {});
  }
}

export async function inspectPdf(bytes: Uint8Array, label = "document.pdf"): Promise<PdfInspectSummary> {
  validateMagicMatchesFormat("pdf", bytes, label);
  const { extractOutline, getDocumentProxy, getMeta, inspectPages } = await import("unpdf");

  let proxy;
  try {
    proxy = await getDocumentProxy(bytes.slice());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/password|encrypt/i.test(msg)) {
      throw new DocumentError(`"${label}" is password-protected/encrypted.`, "ENCRYPTED");
    }
    throw new DocumentError(`Failed to open PDF "${label}": ${msg}`, "CORRUPT_ARCHIVE");
  }

  try {
    const meta = await getMeta(proxy).catch(() => null);
    if (meta?.info?.EncryptFilterName) {
      throw new DocumentError(`"${label}" is encrypted (${meta.info.EncryptFilterName}).`, "ENCRYPTED");
    }
    const outlineRaw = await extractOutline(proxy).catch(() => []);
    const pageInspection = await inspectPages(proxy).catch(() => ({ totalPages: proxy.numPages, pages: [] }));
    const likelyScannedPages = pageInspection.pages
      .map((p, idx) => (p.textLength === 0 && p.imageCount > 0 ? idx + 1 : null))
      .filter((n): n is number => n !== null);

    const formFields = await extractPdfLibFormDetails(bytes);

    return {
      format: "pdf",
      byteLength: bytes.byteLength,
      pageCount: proxy.numPages,
      title: meta?.info?.Title || undefined,
      author: meta?.info?.Author || undefined,
      subject: meta?.info?.Subject || undefined,
      outline: flattenOutlineTitles(outlineRaw),
      formFields,
      likelyScannedPages: likelyScannedPages.length > 0 ? likelyScannedPages : undefined,
    };
  } finally {
    await disposePdfProxy(proxy);
  }
}

export async function readPdf(
  bytes: Uint8Array,
  options?: { pages?: string; maxChars?: number; label?: string },
): Promise<DocumentReadResult> {
  const label = options?.label ?? "document.pdf";
  validateMagicMatchesFormat("pdf", bytes, label);
  const { extractText, getDocumentProxy, inspectPages } = await import("unpdf");

  let proxy;
  try {
    proxy = await getDocumentProxy(bytes.slice());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/password|encrypt/i.test(msg)) {
      throw new DocumentError(`"${label}" is password-protected/encrypted.`, "ENCRYPTED");
    }
    throw new DocumentError(`Failed to open PDF "${label}": ${msg}`, "CORRUPT_ARCHIVE");
  }

  try {
    const totalPages = proxy.numPages;
    if (totalPages === 0) {
      return {
        format: "pdf",
        content: "(empty PDF — 0 pages)",
        pageInfo: "Pages 0-0 of 0",
        truncated: false,
        totalCharsBeforeCap: 0,
      };
    }

    const pageNums = parseRangeSpec(options?.pages, totalPages);
    const [extracted, inspection] = await Promise.all([
      extractText(proxy, { pages: pageNums, mergePages: false }),
      inspectPages(proxy, { pages: pageNums }).catch(() => null),
    ]);

    const chunks: string[] = [];
    pageNums.forEach((pNum, idx) => {
      const text = (extracted.text[idx] ?? "").trim();
      const insp = inspection?.pages[idx];
      if (!text && insp && insp.imageCount > 0) {
        chunks.push(`--- Page ${pNum} / ${totalPages} ---\n[Warning: Page ${pNum} appears scanned/image-only (0 selectable text chars, ${insp.imageCount} image(s)).]`);
      } else {
        chunks.push(`--- Page ${pNum} / ${totalPages} ---\n${text || "(blank page)"}`);
      }
    });

    const capped = paginateOutput(chunks.join("\n\n"), options?.maxChars ?? 8_000);
    return {
      format: "pdf",
      content: capped.content,
      pageInfo: `Pages ${pageNums[0] ?? 0}-${pageNums[pageNums.length - 1] ?? 0} of ${totalPages}`,
      truncated: capped.truncated,
      totalCharsBeforeCap: capped.totalCharsBeforeCap,
    };
  } finally {
    await disposePdfProxy(proxy);
  }
}

function assertSelfContainedHtml(html: string): void {
  const externalRefRe =
    /(?:\b(?:src|href|poster|action)\s*=\s*["']\s*(?:https?:|\/\/)|@import\s+(?:url\()?["']?\s*(?:https?:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/)|\bfetch\s*\(|\bXMLHttpRequest\b)/i;
  if (externalRefRe.test(html)) {
    throw new DocumentError(
      "HTML-to-PDF blocked external network URLs/scripts in self-contained mode (pass allowExternalNetwork: true only when trusted).",
      "INVALID_INPUT",
    );
  }
}

async function renderHtmlToPdfViaCdp(html: string, allowExternalNetwork: boolean): Promise<Uint8Array> {
  if (!allowExternalNetwork) {
    assertSelfContainedHtml(html);
  }
  const { BrowserService } = await import("../../modes/agent/browser-service.ts");
  const browser = BrowserService.getInstance();
  const wasReady = browser.isReady();
  const page = await browser.openNewTab();

  try {
    const encoded = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    await page.goto(encoded, { waitUntil: "load", timeout: 15_000 });
    const res = await (page as unknown as { rawSend: (m: string, p?: Record<string, unknown>) => Promise<{ data?: string }> }).rawSend(
      "Page.printToPDF",
      {
        printBackground: true,
        preferCSSPageSize: true,
      },
    );
    if (!res.data) {
      throw new DocumentError("CDP Page.printToPDF returned empty PDF payload.", "RUNTIME");
    }
    return new Uint8Array(Buffer.from(res.data, "base64"));
  } finally {
    if (!wasReady) {
      await browser.shutdown().catch(() => {});
    }
  }
}

async function createStructuredPdfLib(
  input: PdfCreateInput,
  hooks?: DocumentContextHooks,
): Promise<Uint8Array> {
  const { PDFDocument: PDFDocClass, PageSizes, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocClass.create();

  if (input.title) doc.setTitle(sanitizeWinAnsi(input.title));
  doc.setAuthor(sanitizeWinAnsi(input.author ?? "Astra"));
  if (input.subject) doc.setSubject(sanitizeWinAnsi(input.subject));

  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pageSize = input.pageSize === "a4" ? PageSizes.A4 : PageSizes.Letter;
  const marginX = 52;
  const marginTop = 56;
  const marginBottom = 56;

  const pages: PDFPage[] = [];
  let page = doc.addPage(pageSize);
  pages.push(page);
  let y = page.getHeight() - marginTop;
  const contentWidth = page.getWidth() - marginX * 2;

  const newPage = () => {
    page = doc.addPage(pageSize);
    pages.push(page);
    y = page.getHeight() - marginTop;
  };

  const ensureSpace = (needed: number) => {
    if (y - needed < marginBottom) {
      newPage();
    }
  };

  if (input.title) {
    const titleLines = wrapTextLines(input.title, fontBold, 20, contentWidth);
    for (const line of titleLines) {
      ensureSpace(26);
      page.drawText(line, { x: marginX, y, size: 20, font: fontBold, color: rgb(0.06, 0.09, 0.16) });
      y -= 26;
    }
    page.drawLine({
      start: { x: marginX, y: y + 4 },
      end: { x: marginX + contentWidth, y: y + 4 },
      thickness: 1.2,
      color: rgb(0.15, 0.39, 0.92),
    });
    y -= 16;
  }

  for (const block of input.blocks ?? []) {
    switch (block.type) {
      case "heading": {
        const size = block.level === 1 ? 16 : block.level === 3 ? 12 : 14;
        const lineH = size + 6;
        const lines = wrapTextLines(block.text, fontBold, size, contentWidth);
        y -= 6;
        for (const line of lines) {
          ensureSpace(lineH);
          page.drawText(line, { x: marginX, y, size, font: fontBold, color: rgb(0.12, 0.23, 0.54) });
          y -= lineH;
        }
        y -= 4;
        break;
      }

      case "paragraph": {
        const font = block.bold ? fontBold : fontRegular;
        const size = 10.5;
        const lineH = 15;
        const lines = wrapTextLines(block.text, font, size, contentWidth);
        for (const line of lines) {
          ensureSpace(lineH);
          const w = font.widthOfTextAtSize(line, size);
          const x =
            block.align === "center"
              ? marginX + Math.max(0, (contentWidth - w) / 2)
              : block.align === "right"
                ? marginX + Math.max(0, contentWidth - w)
                : marginX;
          page.drawText(line, { x, y, size, font, color: rgb(0.12, 0.16, 0.23) });
          y -= lineH;
        }
        y -= 6;
        break;
      }

      case "bullet_list": {
        const size = 10.5;
        const lineH = 15;
        for (const item of block.items) {
          const lines = wrapTextLines(item, fontRegular, size, contentWidth - 16);
          lines.forEach((line, li) => {
            ensureSpace(lineH);
            if (li === 0) {
              page.drawText("*", { x: marginX + 4, y, size, font: fontBold, color: rgb(0.15, 0.39, 0.92) });
            }
            page.drawText(line, { x: marginX + 16, y, size, font: fontRegular, color: rgb(0.12, 0.16, 0.23) });
            y -= lineH;
          });
        }
        y -= 6;
        break;
      }

      case "table": {
        const cols = Math.max(block.headers.length, ...block.rows.map((r) => r.length), 1);
        const colW = contentWidth / cols;
        const rowH = 22;
        const drawTableRow = (cells: Array<string | number>, isHeader: boolean, rowIdx: number) => {
          ensureSpace(rowH);
          const topY = y + 6;
          page.drawRectangle({
            x: marginX,
            y: topY - rowH,
            width: contentWidth,
            height: rowH,
            color: isHeader
              ? rgb(0.12, 0.23, 0.54)
              : rowIdx % 2 === 1
                ? rgb(0.96, 0.97, 0.98)
                : rgb(1, 1, 1),
            borderColor: rgb(0.8, 0.84, 0.88),
            borderWidth: 0.6,
          });
          for (let ci = 0; ci < cols; ci++) {
            const raw = sanitizeWinAnsi(String(cells[ci] ?? ""));
            const fnt = isHeader ? fontBold : fontRegular;
            let text = raw;
            while (text.length > 3 && fnt.widthOfTextAtSize(text, 9) > colW - 10) {
              text = `${text.slice(0, -4)}...`;
            }
            page.drawText(text, {
              x: marginX + ci * colW + 5,
              y: topY - 14,
              size: 9,
              font: fnt,
              color: isHeader ? rgb(1, 1, 1) : rgb(0.12, 0.16, 0.23),
            });
          }
          y -= rowH;
        };

        drawTableRow(block.headers, true, 0);
        block.rows.forEach((row, ri) => drawTableRow(row, false, ri));
        y -= 10;
        break;
      }

      case "callout": {
        const prefix = block.title ? `${sanitizeWinAnsi(block.title)}: ` : "";
        const lines = wrapTextLines(`${prefix}${block.text}`, fontRegular, 10, contentWidth - 20);
        const boxH = lines.length * 14 + 14;
        ensureSpace(boxH);
        const topY = y + 6;
        page.drawRectangle({
          x: marginX,
          y: topY - boxH,
          width: contentWidth,
          height: boxH,
          color: rgb(0.94, 0.96, 1),
        });
        page.drawRectangle({
          x: marginX,
          y: topY - boxH,
          width: 4,
          height: boxH,
          color: rgb(0.15, 0.39, 0.92),
        });
        let cy = topY - 14;
        for (const l of lines) {
          page.drawText(l, { x: marginX + 12, y: cy, size: 10, font: fontRegular, color: rgb(0.12, 0.16, 0.23) });
          cy -= 14;
        }
        y = topY - boxH - 10;
        break;
      }

      case "image": {
        if (!hooks?.resolveWorkspacePath && !hooks?.readWorkspaceBytes) {
          throw new DocumentError(`Cannot load image "${block.path}" without workspace hooks.`, "INVALID_INPUT");
        }
        const abs = hooks.resolveWorkspacePath ? hooks.resolveWorkspacePath(block.path) : block.path;
        const imgBytes = hooks.readWorkspaceBytes
          ? hooks.readWorkspaceBytes(block.path)
          : new Uint8Array(fs.readFileSync(abs));
        const ext = path.extname(block.path).toLowerCase();
        const embedded =
          ext === ".jpg" || ext === ".jpeg"
            ? await doc.embedJpg(imgBytes)
            : await doc.embedPng(imgBytes);
        const w = Math.min(block.width ?? embedded.width, contentWidth);
        const scale = w / Math.max(1, embedded.width);
        const h = block.height ?? embedded.height * scale;
        ensureSpace(h + 18);
        page.drawImage(embedded, { x: marginX, y: y - h + 6, width: w, height: h });
        y -= h + 10;
        if (block.caption) {
          const cap = sanitizeWinAnsi(block.caption);
          page.drawText(cap, { x: marginX, y, size: 9, font: fontRegular, color: rgb(0.4, 0.45, 0.53) });
          y -= 14;
        }
        break;
      }

      case "page_break": {
        newPage();
        break;
      }
    }
  }

  // Draw optional running footers and page numbers
  const totalPages = pages.length;
  pages.forEach((pg, idx) => {
    const parts: string[] = [];
    if (input.footerText) parts.push(sanitizeWinAnsi(input.footerText));
    if (input.includePageNumbers !== false && (input.footerText || input.title)) {
      parts.push(`Page ${idx + 1} of ${totalPages}`);
    }
    if (parts.length > 0) {
      const footerLine = parts.join("  |  ");
      pg.drawText(footerLine, {
        x: marginX,
        y: 26,
        size: 8.5,
        font: fontRegular,
        color: rgb(0.45, 0.5, 0.58),
      });
    }
  });

  return new Uint8Array(await doc.save());
}

export async function createPdf(
  input: PdfCreateInput,
  hooks?: DocumentContextHooks,
): Promise<DocumentWriteResult> {
  let bytes: Uint8Array;
  let methodNote = "structured pdf-lib";

  if (input.html) {
    try {
      bytes = await renderHtmlToPdfViaCdp(input.html, Boolean(input.allowExternalNetwork));
      methodNote = "HTML via CDP";
    } catch (cdpErr) {
      if (input.blocks && input.blocks.length > 0) {
        bytes = await createStructuredPdfLib(input, hooks);
        methodNote = "structured pdf-lib fallback";
      } else {
        throw new DocumentError(
          `HTML-to-PDF rendering failed (${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}). Supply structured 'blocks' for zero-browser PDF creation.`,
          "RUNTIME",
        );
      }
    }
  } else {
    bytes = await createStructuredPdfLib(input, hooks);
  }

  const info = await inspectPdf(bytes);
  return {
    bytes,
    mediaType: DOCUMENT_MEDIA_TYPES.pdf,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.pdf,
      structure: `${info.pageCount} page(s) (${methodNote})`,
    },
  };
}

export async function editPdf(
  bytes: Uint8Array,
  operations: PdfEditOperation[],
  hooks?: DocumentContextHooks,
  label = "document.pdf",
): Promise<DocumentWriteResult> {
  validateMagicMatchesFormat("pdf", bytes, label);
  const {
    PDFCheckBox,
    PDFDocument: PDFDocClass,
    PDFDropdown,
    PDFOptionList,
    PDFRadioGroup,
    PDFTextField,
    StandardFonts,
    degrees,
    rgb,
  } = await import("pdf-lib");

  let doc: PDFDocument;
  try {
    doc = await PDFDocClass.load(bytes, { ignoreEncryption: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/encrypt/i.test(msg)) {
      throw new DocumentError(`"${label}" is encrypted/password-protected.`, "ENCRYPTED");
    }
    throw new DocumentError(`Failed to load PDF "${label}": ${msg}`, "CORRUPT_ARCHIVE");
  }

  const changeNotes: string[] = [];

  for (const op of operations) {
    switch (op.op) {
      case "merge_pdfs": {
        let insertIdx = op.insertAtPage !== undefined ? Math.max(0, Math.min(op.insertAtPage - 1, doc.getPageCount())) : doc.getPageCount();
        let addedCount = 0;
        for (const srcPath of op.sourcePaths) {
          if (!hooks?.readWorkspaceBytes) {
            throw new DocumentError("merge_pdfs requires workspace hooks to validate source PDF paths.", "INVALID_INPUT");
          }
          const srcBytes = hooks.readWorkspaceBytes(srcPath);
          validateMagicMatchesFormat("pdf", srcBytes, srcPath);
          const srcDoc = await PDFDocClass.load(srcBytes, { ignoreEncryption: false });
          const copied = await doc.copyPages(srcDoc, srcDoc.getPageIndices());
          for (const cp of copied) {
            doc.insertPage(insertIdx++, cp);
            addedCount++;
          }
        }
        changeNotes.push(`Merged ${addedCount} page(s) from ${op.sourcePaths.length} PDF(s)`);
        break;
      }

      case "extract_pages": {
        const count = doc.getPageCount();
        const indices = op.pages.map((p) => {
          if (p < 1 || p > count) throw new DocumentError(`Page ${p} out of range (1-${count}).`, "INVALID_INPUT");
          return p - 1;
        });
        const nextDoc = await PDFDocClass.create();
        const copied = await nextDoc.copyPages(doc, indices);
        for (const p of copied) nextDoc.addPage(p);
        doc = nextDoc;
        changeNotes.push(`Extracted pages [${op.pages.join(", ")}]`);
        break;
      }

      case "delete_pages": {
        const count = doc.getPageCount();
        const sortedDesc = [...new Set(op.pages)]
          .filter((p) => p >= 1 && p <= count)
          .sort((a, b) => b - a);
        if (sortedDesc.length === 0) {
          throw new DocumentError(`No valid pages to delete in [${op.pages.join(", ")}] (1-${count}).`, "INVALID_INPUT");
        }
        if (sortedDesc.length >= count) {
          throw new DocumentError("Cannot delete every page from a PDF document.", "INVALID_INPUT");
        }
        for (const p of sortedDesc) {
          doc.removePage(p - 1);
        }
        changeNotes.push(`Deleted page(s) [${sortedDesc.sort((a, b) => a - b).join(", ")}]`);
        break;
      }

      case "reorder_pages": {
        const count = doc.getPageCount();
        if (op.newOrder.length !== count) {
          throw new DocumentError(`reorder_pages expected ${count} pages, got ${op.newOrder.length}.`, "INVALID_INPUT");
        }
        const seen = new Set<number>();
        const indices: number[] = [];
        for (const p of op.newOrder) {
          if (p < 1 || p > count || seen.has(p)) {
            throw new DocumentError(`Invalid or duplicate page number ${p} in reorder_pages.`, "INVALID_INPUT");
          }
          seen.add(p);
          indices.push(p - 1);
        }
        const nextDoc = await PDFDocClass.create();
        const copied = await nextDoc.copyPages(doc, indices);
        for (const p of copied) nextDoc.addPage(p);
        doc = nextDoc;
        changeNotes.push(`Reordered pages to [${op.newOrder.join(", ")}]`);
        break;
      }

      case "rotate_pages": {
        const count = doc.getPageCount();
        const targets = op.pages?.length
          ? op.pages.filter((p) => p >= 1 && p <= count)
          : Array.from({ length: count }, (_, i) => i + 1);
        for (const p of targets) {
          const pg = doc.getPage(p - 1);
          const cur = pg.getRotation().angle;
          pg.setRotation(degrees((cur + op.degrees) % 360));
        }
        changeNotes.push(`Rotated ${targets.length} page(s) by ${op.degrees}°`);
        break;
      }

      case "add_text_overlay":
      case "add_watermark": {
        const font = await doc.embedFont(StandardFonts.HelveticaBold);
        const count = doc.getPageCount();
        const targets = op.pages?.length
          ? op.pages.filter((p) => p >= 1 && p <= count)
          : Array.from({ length: count }, (_, i) => i + 1);

        const isWatermark = op.op === "add_watermark";
        const text = sanitizeWinAnsi(op.text);
        const size = op.fontSize ?? (isWatermark ? 42 : 12);
        const opacity = op.opacity ?? (isWatermark ? 0.22 : 0.9);
        const rot = op.rotateDegrees ?? (isWatermark ? 35 : 0);
        const anchor = op.op === "add_text_overlay" ? op.anchor ?? "center" : "center";
        const textW = font.widthOfTextAtSize(text, size);

        for (const p of targets) {
          const pg = doc.getPage(p - 1);
          const { width, height } = pg.getSize();
          let x = Math.max(24, (width - textW) / 2);
          let y = height / 2;

          if (anchor === "custom" && op.op === "add_text_overlay" && op.x !== undefined && op.y !== undefined) {
            x = op.x;
            y = op.y;
          } else if (anchor === "header") {
            x = Math.max(36, (width - textW) / 2);
            y = height - 32;
          } else if (anchor === "footer") {
            x = Math.max(36, (width - textW) / 2);
            y = 24;
          } else if (anchor === "top-left") {
            x = 36;
            y = height - 36;
          } else if (anchor === "bottom-right") {
            x = Math.max(36, width - textW - 36);
            y = 24;
          }

          pg.drawText(text, {
            x,
            y,
            size,
            font,
            opacity,
            rotate: degrees(rot),
            color: isWatermark ? rgb(0.45, 0.5, 0.58) : rgb(0.1, 0.14, 0.22),
          });
        }
        changeNotes.push(
          isWatermark
            ? `Added watermark "${op.text}" to ${targets.length} page(s)`
            : `Added text overlay "${op.text}" to ${targets.length} page(s)`,
        );
        break;
      }

      case "fill_form_fields": {
        const form = doc.getForm();
        const availableNames = form.getFields().map((f) => f.getName());
        const availableSet = new Set(availableNames);

        for (const [fieldName, val] of Object.entries(op.fields)) {
          if (!availableSet.has(fieldName)) {
            throw new DocumentError(
              `AcroForm field "${fieldName}" not found. Available fields: ${availableNames.length ? availableNames.join(", ") : "(none)"}`,
              "INVALID_INPUT",
            );
          }
          const field = form.getField(fieldName);
          if (field instanceof PDFTextField) {
            field.setText(sanitizeWinAnsi(String(val)));
          } else if (field instanceof PDFCheckBox) {
            if (Boolean(val)) field.check();
            else field.uncheck();
          } else if (field instanceof PDFDropdown) {
            field.select(Array.isArray(val) ? val.map(String) : String(val));
          } else if (field instanceof PDFRadioGroup) {
            field.select(String(val));
          } else if (field instanceof PDFOptionList) {
            field.select(Array.isArray(val) ? val.map(String) : String(val));
          } else {
            throw new DocumentError(`Form field "${fieldName}" type is not fillable.`, "INVALID_INPUT");
          }
        }
        if (op.flatten) {
          form.flatten();
        }
        changeNotes.push(
          `Filled ${Object.keys(op.fields).length} form field(s)${op.flatten ? " and flattened" : ""}`,
        );
        break;
      }

      case "set_metadata": {
        if (op.title !== undefined) doc.setTitle(sanitizeWinAnsi(op.title));
        if (op.author !== undefined) doc.setAuthor(sanitizeWinAnsi(op.author));
        if (op.subject !== undefined) doc.setSubject(sanitizeWinAnsi(op.subject));
        if (op.keywords !== undefined) doc.setKeywords(op.keywords.map(sanitizeWinAnsi));
        changeNotes.push("Updated PDF metadata");
        break;
      }
    }
  }

  const outBytes = new Uint8Array(await doc.save());
  const info = await inspectPdf(outBytes, label);
  return {
    bytes: outBytes,
    mediaType: DOCUMENT_MEDIA_TYPES.pdf,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.pdf,
      structure: `${info.pageCount} page(s)`,
      changes: changeNotes,
    },
  };
}

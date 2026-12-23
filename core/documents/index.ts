export {
  DOCUMENT_FORMAT_LABELS,
  DOCUMENT_MEDIA_TYPES,
  DocumentError,
} from "./types.ts";
export type {
  DocumentContextHooks,
  DocumentFormat,
  DocumentInspectSummary,
  DocumentReadResult,
  DocumentWriteResult,
  DocxBlock,
  DocxCreateInput,
  DocxEditOperation,
  DocxInspectSummary,
  ExcelCellInput,
  PdfBlock,
  PdfCreateInput,
  PdfEditOperation,
  PdfFormFieldInfo,
  PdfInspectSummary,
  PptxCreateInput,
  PptxEditOperation,
  PptxInspectSummary,
  PptxSlideInput,
  PptxSlideOutline,
  PptxThemeName,
  PptxThemeSpec,
  XlsxCreateInput,
  XlsxCreateSheetInput,
  XlsxEditOperation,
  XlsxInspectSummary,
  XlsxSheetSummary,
} from "./types.ts";

export {
  decodeXmlEntities,
  detectDocumentFormat,
  escapeXml,
  getFormatFromExtension,
  getMediaTypeForFormat,
  hasOle2LegacyMagic,
  hasPdfMagic,
  hasZipMagic,
  openSafeZip,
  paginateOutput,
  parseRangeSpec,
  replaceAcrossParagraphXml,
  stripXmlControlChars,
  updateCorePropertiesXml,
  validateMagicMatchesFormat,
} from "./ooxml-utils.ts";

export { inspectDocx, readDocx, createDocx, editDocx } from "./docx-engine.ts";
export { inspectXlsx, readXlsx, createXlsx, editXlsx } from "./xlsx-engine.ts";
export { inspectPptx, readPptx, createPptx, editPptx } from "./pptx-engine.ts";
export { inspectPdf, readPdf, createPdf, editPdf } from "./pdf-engine.ts";

import { inspectDocx, readDocx } from "./docx-engine.ts";
import { inspectXlsx, readXlsx } from "./xlsx-engine.ts";
import { inspectPptx, readPptx } from "./pptx-engine.ts";
import { inspectPdf, readPdf } from "./pdf-engine.ts";
import { detectDocumentFormat } from "./ooxml-utils.ts";
import type { DocumentInspectSummary, DocumentReadResult } from "./types.ts";

export async function inspectDocument(
  filePath: string,
  bytes: Uint8Array,
): Promise<DocumentInspectSummary> {
  const format = await detectDocumentFormat(filePath, bytes);
  switch (format) {
    case "docx":
      return inspectDocx(bytes, filePath);
    case "xlsx":
      return inspectXlsx(bytes, filePath);
    case "pptx":
      return inspectPptx(bytes, filePath);
    case "pdf":
      return inspectPdf(bytes, filePath);
  }
}

export async function readDocument(
  filePath: string,
  bytes: Uint8Array,
  options?: {
    pages?: string;
    slides?: string;
    blockRange?: string;
    sheet?: string;
    startRow?: number;
    endRow?: number;
    maxCols?: number;
    includeHeadersFooters?: boolean;
    includeNotes?: boolean;
    maxChars?: number;
  },
): Promise<DocumentReadResult> {
  const format = await detectDocumentFormat(filePath, bytes);
  switch (format) {
    case "docx":
      return readDocx(bytes, {
        blockRange: options?.blockRange ?? options?.pages,
        includeHeadersFooters: options?.includeHeadersFooters,
        maxChars: options?.maxChars,
        label: filePath,
      });
    case "xlsx":
      return readXlsx(bytes, {
        sheet: options?.sheet,
        startRow: options?.startRow,
        endRow: options?.endRow,
        maxCols: options?.maxCols,
        maxChars: options?.maxChars,
        label: filePath,
      });
    case "pptx":
      return readPptx(bytes, {
        slides: options?.slides ?? options?.pages,
        includeNotes: options?.includeNotes,
        maxChars: options?.maxChars,
        label: filePath,
      });
    case "pdf":
      return readPdf(bytes, {
        pages: options?.pages,
        maxChars: options?.maxChars,
        label: filePath,
      });
  }
}

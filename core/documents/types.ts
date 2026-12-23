import type { DocumentChangeSummary } from "../../modes/agent/types.ts";

export type DocumentFormat = "docx" | "xlsx" | "pptx" | "pdf";

export const DOCUMENT_MEDIA_TYPES: Record<DocumentFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
};

export const DOCUMENT_FORMAT_LABELS: Record<DocumentFormat, string> = {
  docx: "Word Document (.docx)",
  xlsx: "Excel Workbook (.xlsx)",
  pptx: "PowerPoint (.pptx)",
  pdf: "PDF Document (.pdf)",
};

export class DocumentError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "INVALID_FORMAT"
      | "CORRUPT_ARCHIVE"
      | "ZIP_BOMB"
      | "ENCRYPTED"
      | "INVALID_INPUT"
      | "SIZE_LIMIT"
      | "MISSING_DEPENDENCY"
      | "RUNTIME",
  ) {
    super(message);
    this.name = "DocumentError";
  }
}

export interface DocumentContextHooks {
  /** Resolves & validates a workspace-relative path against traversal/excludes. */
  resolveWorkspacePath?: (relPath: string) => string;
  /** Reads binary bytes from workspace (checking staging overlay first). */
  readWorkspaceBytes?: (relPath: string) => Uint8Array;
}

export interface DocumentWriteResult {
  bytes: Uint8Array;
  mediaType: string;
  summary: DocumentChangeSummary;
}

export interface DocxInspectSummary {
  format: "docx";
  byteLength: number;
  title?: string;
  author?: string;
  paragraphCount: number;
  tableCount: number;
  wordCount: number;
  headings: Array<{ index: number; level: number; text: string }>;
  headersCount: number;
  footersCount: number;
}

export interface XlsxSheetSummary {
  name: string;
  rowCount: number;
  columnCount: number;
  headers: string[];
  mergedCellCount: number;
  formulaCount: number;
}

export interface XlsxInspectSummary {
  format: "xlsx";
  byteLength: number;
  sheetCount: number;
  sheets: XlsxSheetSummary[];
}

export interface PptxSlideOutline {
  slideNumber: number;
  title: string;
  textPreview: string;
  hasNotes: boolean;
}

export interface PptxInspectSummary {
  format: "pptx";
  byteLength: number;
  slideCount: number;
  title?: string;
  author?: string;
  slides: PptxSlideOutline[];
}

export interface PdfFormFieldInfo {
  name: string;
  type: "text" | "checkbox" | "dropdown" | "radio" | "optionlist" | "button" | "unknown";
  value?: string | boolean | string[];
  options?: string[];
  readOnly?: boolean;
}

export interface PdfInspectSummary {
  format: "pdf";
  byteLength: number;
  pageCount: number;
  title?: string;
  author?: string;
  subject?: string;
  outline: string[];
  formFields: PdfFormFieldInfo[];
  likelyScannedPages?: number[];
}

export type DocumentInspectSummary =
  | DocxInspectSummary
  | XlsxInspectSummary
  | PptxInspectSummary
  | PdfInspectSummary;

export interface DocumentReadResult {
  format: DocumentFormat;
  content: string;
  pageInfo: string;
  truncated: boolean;
  totalCharsBeforeCap: number;
}

// ── DOCX Create / Edit Inputs ───────────────────────────────────────────────

export type DocxBlock =
  | { type: "heading"; level?: 1 | 2 | 3 | 4; text: string }
  | {
      type: "paragraph";
      text: string;
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
      color?: string;
      align?: "left" | "center" | "right" | "justify";
    }
  | { type: "bullet_list"; items: string[] }
  | { type: "numbered_list"; items: string[] }
  | {
      type: "table";
      headers: string[];
      rows: Array<Array<string | number>>;
      headerFill?: string;
    }
  | { type: "callout"; title?: string; text: string; accentColor?: string }
  | { type: "divider" }
  | { type: "page_break" }
  | { type: "image"; path: string; width?: number; height?: number; caption?: string };

export interface DocxCreateInput {
  title?: string;
  subtitle?: string;
  author?: string;
  orientation?: "portrait" | "landscape";
  headerText?: string;
  footerText?: string;
  includePageNumbers?: boolean;
  blocks: DocxBlock[];
}

export type DocxEditOperation =
  | {
      op: "find_replace";
      find: string;
      replace: string;
      matchCase?: boolean;
      replaceAll?: boolean;
      includeHeadersFooters?: boolean;
    }
  | { op: "append_blocks"; blocks: DocxBlock[] }
  | { op: "insert_after_heading"; headingText: string; blocks: DocxBlock[] }
  | { op: "update_table_cell"; tableIndex: number; rowIndex: number; colIndex: number; text: string }
  | { op: "delete_paragraph_matching"; textContains: string; matchCase?: boolean }
  | { op: "set_metadata"; title?: string; author?: string; subject?: string };

// ── XLSX Create / Edit Inputs ───────────────────────────────────────────────

export type ExcelCellInput =
  | string
  | number
  | boolean
  | null
  | { formula: string; numFmt?: string };

export interface XlsxCreateSheetInput {
  name: string;
  headers?: string[];
  rows: ExcelCellInput[][];
  columnWidths?: number[];
  freezeTopRow?: boolean;
  autoFilter?: boolean;
  zebraStriping?: boolean;
  headerFill?: string;
  merges?: string[];
  validations?: Array<{
    range: string;
    values: string[];
  }>;
}

export interface XlsxCreateInput {
  creator?: string;
  title?: string;
  sheets: XlsxCreateSheetInput[];
}

export type XlsxEditOperation =
  | { op: "add_sheet"; sheet: XlsxCreateSheetInput }
  | { op: "rename_sheet"; from: string; to: string }
  | { op: "delete_sheet"; sheet: string }
  | {
      op: "set_cells";
      sheet: string;
      cells: Array<{
        ref: string;
        value?: string | number | boolean | null;
        formula?: string;
        numFmt?: string;
        bold?: boolean;
        fill?: string;
        fontColor?: string;
      }>;
    }
  | { op: "append_rows"; sheet: string; rows: ExcelCellInput[][] }
  | { op: "insert_rows"; sheet: string; rowIndex: number; rows: ExcelCellInput[][] }
  | { op: "delete_rows"; sheet: string; startRow: number; count?: number }
  | { op: "find_replace"; sheet?: string; find: string; replace: string; matchCase?: boolean }
  | { op: "auto_fit_columns"; sheet: string }
  | { op: "set_freeze_pane"; sheet: string; row?: number; col?: number }
  | { op: "set_auto_filter"; sheet: string; range: string };

// ── PPTX Create / Edit Inputs ───────────────────────────────────────────────

export type PptxThemeName = "minimal" | "corporate" | "dark" | "editorial";

export interface PptxThemeSpec {
  preset?: PptxThemeName;
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
  textColor?: string;
  fontFace?: string;
}

export interface PptxSlideInput {
  layout?: "title" | "section" | "bullets" | "two_column" | "table" | "chart" | "metrics" | "quote" | "blank";
  title?: string;
  subtitle?: string;
  bullets?: string[];
  leftColumn?: string[];
  rightColumn?: string[];
  table?: { headers: string[]; rows: Array<Array<string | number>> };
  chart?: {
    type: "bar" | "line" | "pie" | "doughnut";
    title?: string;
    labels: string[];
    series: Array<{ name: string; values: number[] }>;
  };
  metrics?: Array<{ label: string; value: string; caption?: string }>;
  quote?: { text: string; attribution?: string };
  elements?: Array<
    | { kind: "text"; text: string; x: number; y: number; w: number; h: number; fontSize?: number; bold?: boolean; color?: string }
    | { kind: "image"; path: string; x: number; y: number; w: number; h: number }
  >;
  imagePath?: string;
  notes?: string;
}

export interface PptxCreateInput {
  title?: string;
  author?: string;
  company?: string;
  footerText?: string;
  showSlideNumbers?: boolean;
  theme?: PptxThemeSpec;
  slides: PptxSlideInput[];
}

export type PptxEditOperation =
  | {
      op: "find_replace";
      find: string;
      replace: string;
      slideNumbers?: number[];
      matchCase?: boolean;
      includeNotes?: boolean;
    }
  | {
      op: "update_slide_text";
      slideNumber: number;
      title?: string;
      bodyLines?: string[];
    }
  | { op: "set_speaker_notes"; slideNumber: number; notes: string }
  | { op: "reorder_slides"; newOrder: number[] }
  | { op: "delete_slides"; slideNumbers: number[] }
  | { op: "append_slides"; slides: Array<{ title: string; bullets?: string[]; notes?: string }> };

// ── PDF Create / Edit Inputs ────────────────────────────────────────────────

export type PdfBlock =
  | { type: "heading"; level?: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string; bold?: boolean; align?: "left" | "center" | "right" }
  | { type: "bullet_list"; items: string[] }
  | { type: "table"; headers: string[]; rows: Array<Array<string | number>> }
  | { type: "callout"; title?: string; text: string }
  | { type: "image"; path: string; width?: number; height?: number; caption?: string }
  | { type: "page_break" };

export interface PdfCreateInput {
  title?: string;
  author?: string;
  subject?: string;
  footerText?: string;
  includePageNumbers?: boolean;
  pageSize?: "letter" | "a4";
  html?: string;
  allowExternalNetwork?: boolean;
  blocks?: PdfBlock[];
}

export type PdfEditOperation =
  | { op: "merge_pdfs"; sourcePaths: string[]; insertAtPage?: number }
  | { op: "extract_pages"; pages: number[] }
  | { op: "delete_pages"; pages: number[] }
  | { op: "reorder_pages"; newOrder: number[] }
  | { op: "rotate_pages"; pages?: number[]; degrees: 90 | 180 | 270 }
  | {
      op: "add_text_overlay";
      text: string;
      pages?: number[];
      anchor?: "center" | "header" | "footer" | "top-left" | "bottom-right" | "custom";
      x?: number;
      y?: number;
      fontSize?: number;
      opacity?: number;
      rotateDegrees?: number;
    }
  | {
      op: "add_watermark";
      text: string;
      pages?: number[];
      fontSize?: number;
      opacity?: number;
      rotateDegrees?: number;
    }
  | {
      op: "fill_form_fields";
      fields: Record<string, string | boolean | string[]>;
      flatten?: boolean;
    }
  | { op: "set_metadata"; title?: string; author?: string; subject?: string; keywords?: string[] };

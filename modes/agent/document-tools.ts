import { tool } from "ai";
import { z } from "zod";
import type {
  DocxBlock,
  DocxEditOperation,
  DocumentContextHooks,
  PdfBlock,
  PdfEditOperation,
  PptxEditOperation,
  PptxSlideInput,
  XlsxCreateSheetInput,
  XlsxEditOperation,
} from "../../core/documents/types.ts";
import type { ToolExecutor } from "./tool-executor.ts";

export interface DocumentToolHooks {
  afterCreateFile?: (filePath: string) => Promise<string | void>;
  afterMutation?: (filePath: string) => Promise<string | void>;
}

export const READ_ONLY_DOCUMENT_TOOL_NAMES = new Set<string>([
  "inspect_document",
  "read_document",
]);

export const MUTATING_DOCUMENT_TOOL_NAMES = new Set<string>([
  "create_word_doc",
  "edit_word_doc",
  "create_excel_workbook",
  "edit_excel_workbook",
  "create_presentation",
  "edit_presentation",
  "create_pdf_doc",
  "edit_pdf_doc",
]);

export const ALL_DOCUMENT_TOOL_NAMES = new Set<string>([
  ...READ_ONLY_DOCUMENT_TOOL_NAMES,
  ...MUTATING_DOCUMENT_TOOL_NAMES,
]);

export const DOCUMENT_AUTOMATION_INSTRUCTION =
  "NATIVE DOCUMENT TOOLS (.docx, .xlsx, .pptx, .pdf via binary staging):\n" +
  "- Pass `blocks`, `operations`, `sheets`, and `slides` as native JSON arrays (never stringified JSON strings).\n" +
  "- Parent directories are created automatically on save; never run `mkdir`, `create_folder`, or `list_files` first.\n" +
  "- Inspect/read existing files with `inspect_document` / `read_document` and update via `edit_*`; for long reports, create initial sections with `create_*` then append via `edit_*`.\n" +
  "- Never claim a document was created or updated if a tool call returned an error; fix the reported error and retry, or tell the user clearly what failed.";

function parseStringifiedArray(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw
    .trim()
    .replace(/^```(?:json|javascript|ts)?\s*([\s\S]*?)\s*```$/i, "$1")
    .trim();
  if (!trimmed.startsWith("[")) return raw;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : raw;
  } catch {
    return raw;
  }
}

/**
 * Wraps array fields so accidental stringified JSON arrays (`"[{...}]"`)
 * are coerced cleanly at parse time while keeping `"type": "array"` in emitted JSON Schema.
 */
function jsonArrayField<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(parseStringifiedArray, schema);
}

const docxHeadingSchema = z.object({
  type: z.literal("heading"),
  level: z.number().optional(),
  text: z.string(),
});

const docxCalloutSchema = z.object({
  type: z.literal("callout"),
  title: z.string().optional(),
  text: z.string().optional(),
  items: jsonArrayField(z.array(z.string())).optional(),
  accentColor: z.string().optional(),
});

const docxBlockSchema = z
  .discriminatedUnion("type", [
    docxHeadingSchema,
    z.object({
      type: z.literal("paragraph"),
      text: z.string(),
      bold: z.boolean().optional(),
      italic: z.boolean().optional(),
      underline: z.boolean().optional(),
      color: z.string().optional(),
      align: z.enum(["left", "center", "right", "justify"]).optional(),
    }),
    z.object({
      type: z.literal("bullet_list"),
      items: jsonArrayField(z.array(z.string())),
    }),
    z.object({
      type: z.literal("numbered_list"),
      items: jsonArrayField(z.array(z.string())),
    }),
    z.object({
      type: z.literal("table"),
      headers: jsonArrayField(z.array(z.string())),
      rows: jsonArrayField(z.array(z.array(z.union([z.string(), z.number()])))),
      headerFill: z.string().optional(),
    }),
    docxCalloutSchema,
    z.object({ type: z.literal("divider") }),
    z.object({
      type: z.literal("page_break"),
      text: z.string().optional(),
    }),
    z.object({
      type: z.literal("image"),
      path: z.string().min(1),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      caption: z.string().optional(),
    }),
  ])
  .superRefine((b, ctx) => {
    if (
      b.type === "callout" &&
      !(typeof b.text === "string" && b.text.trim().length > 0) &&
      !(Array.isArray(b.items) && b.items.some((i) => i.trim().length > 0))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Callout block requires 'text' or non-empty 'items'.",
      });
    }
  });

type RawDocxBlock = z.infer<typeof docxBlockSchema>;

function normalizeDocxLevel(rawLevel: number | undefined, defaultLevel: 1 | 2): 1 | 2 | 3 | 4 {
  if (rawLevel === undefined || !Number.isFinite(rawLevel)) return defaultLevel;
  const clamped = Math.min(4, Math.max(1, Math.round(rawLevel)));
  return clamped as 1 | 2 | 3 | 4;
}

function normalizeCalloutText(text?: string, items?: string[]): string {
  const cleanText = typeof text === "string" ? text.trim() : "";
  const itemLines = Array.isArray(items)
    ? items.map((s) => `• ${s.trim()}`).filter((s) => s.length > 2)
    : [];
  return [cleanText, itemLines.join("\n")].filter(Boolean).join("\n");
}

function normalizeDocxBlocks(blocks: RawDocxBlock[], defaultHeadingLevel: 1 | 2): DocxBlock[] {
  return blocks.map((block): DocxBlock => {
    switch (block.type) {
      case "heading":
        return {
          type: "heading",
          level: normalizeDocxLevel(block.level, defaultHeadingLevel),
          text: block.text,
        };
      case "callout":
        return {
          type: "callout",
          title: block.title,
          text: normalizeCalloutText(block.text, block.items),
          accentColor: block.accentColor,
        };
      case "page_break":
        return { type: "page_break" };
      default:
        return block;
    }
  });
}

const docxEditOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("find_replace"),
    find: z.string().min(1),
    replace: z.string(),
    matchCase: z.boolean().optional(),
    replaceAll: z.boolean().optional(),
    includeHeadersFooters: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("append_blocks"),
    blocks: jsonArrayField(z.array(docxBlockSchema).min(1)),
  }),
  z.object({
    op: z.literal("insert_after_heading"),
    headingText: z.string().min(1),
    blocks: jsonArrayField(z.array(docxBlockSchema).min(1)),
  }),
  z.object({
    op: z.literal("update_table_cell"),
    tableIndex: z.number().int().min(0),
    rowIndex: z.number().int().min(0),
    colIndex: z.number().int().min(0),
    text: z.string(),
  }),
  z.object({
    op: z.literal("delete_paragraph_matching"),
    textContains: z.string().min(1),
    matchCase: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("set_metadata"),
    title: z.string().optional(),
    author: z.string().optional(),
    subject: z.string().optional(),
  }),
]);

type RawDocxEditOp = z.infer<typeof docxEditOpSchema>;

function normalizeDocxOperations(ops: RawDocxEditOp[]): DocxEditOperation[] {
  return ops.map((op): DocxEditOperation => {
    if (op.op === "append_blocks") {
      return { op: "append_blocks", blocks: normalizeDocxBlocks(op.blocks, 2) };
    }
    if (op.op === "insert_after_heading") {
      return {
        op: "insert_after_heading",
        headingText: op.headingText,
        blocks: normalizeDocxBlocks(op.blocks, 2),
      };
    }
    return op;
  });
}

const excelCellSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.object({
    formula: z.string().min(1),
    numFmt: z.string().optional(),
  }),
]);

const xlsxSheetSchema: z.ZodType<XlsxCreateSheetInput, z.ZodTypeDef, unknown> = z.object({
  name: z.string().min(1),
  headers: jsonArrayField(z.array(z.string())).optional(),
  rows: jsonArrayField(z.array(z.array(excelCellSchema))),
  columnWidths: jsonArrayField(z.array(z.number().positive())).optional(),
  freezeTopRow: z.boolean().optional(),
  autoFilter: z.boolean().optional(),
  zebraStriping: z.boolean().optional(),
  headerFill: z.string().optional(),
  merges: jsonArrayField(z.array(z.string())).optional(),
  validations: jsonArrayField(
    z.array(z.object({ range: z.string().min(1), values: jsonArrayField(z.array(z.string()).min(1)) })),
  ).optional(),
});

const xlsxEditOpSchema: z.ZodType<XlsxEditOperation, z.ZodTypeDef, unknown> = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_sheet"), sheet: xlsxSheetSchema }),
  z.object({ op: z.literal("rename_sheet"), from: z.string().min(1), to: z.string().min(1) }),
  z.object({ op: z.literal("delete_sheet"), sheet: z.string().min(1) }),
  z.object({
    op: z.literal("set_cells"),
    sheet: z.string().min(1),
    cells: jsonArrayField(
      z.array(
        z.object({
          ref: z.string().min(1),
          value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
          formula: z.string().optional(),
          numFmt: z.string().optional(),
          bold: z.boolean().optional(),
          fill: z.string().optional(),
          fontColor: z.string().optional(),
        }),
      ),
    ),
  }),
  z.object({
    op: z.literal("append_rows"),
    sheet: z.string().min(1),
    rows: jsonArrayField(z.array(z.array(excelCellSchema))),
  }),
  z.object({
    op: z.literal("insert_rows"),
    sheet: z.string().min(1),
    rowIndex: z.number().int().min(1),
    rows: jsonArrayField(z.array(z.array(excelCellSchema))),
  }),
  z.object({
    op: z.literal("delete_rows"),
    sheet: z.string().min(1),
    startRow: z.number().int().min(1),
    count: z.number().int().min(1).optional(),
  }),
  z.object({
    op: z.literal("find_replace"),
    sheet: z.string().optional(),
    find: z.string().min(1),
    replace: z.string(),
    matchCase: z.boolean().optional(),
  }),
  z.object({ op: z.literal("auto_fit_columns"), sheet: z.string().min(1) }),
  z.object({
    op: z.literal("set_freeze_pane"),
    sheet: z.string().min(1),
    row: z.number().int().min(0).optional(),
    col: z.number().int().min(0).optional(),
  }),
  z.object({ op: z.literal("set_auto_filter"), sheet: z.string().min(1), range: z.string().min(1) }),
]);

const pptxSlideSchema: z.ZodType<PptxSlideInput, z.ZodTypeDef, unknown> = z.object({
  layout: z
    .enum(["title", "section", "bullets", "two_column", "table", "chart", "metrics", "quote", "blank"])
    .optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  bullets: jsonArrayField(z.array(z.string())).optional(),
  leftColumn: jsonArrayField(z.array(z.string())).optional(),
  rightColumn: jsonArrayField(z.array(z.string())).optional(),
  table: z
    .object({
      headers: jsonArrayField(z.array(z.string())),
      rows: jsonArrayField(z.array(z.array(z.union([z.string(), z.number()])))),
    })
    .optional(),
  chart: z
    .object({
      type: z.enum(["bar", "line", "pie", "doughnut"]),
      title: z.string().optional(),
      labels: jsonArrayField(z.array(z.string())),
      series: jsonArrayField(
        z.array(z.object({ name: z.string(), values: jsonArrayField(z.array(z.number())) })),
      ),
    })
    .optional(),
  metrics: jsonArrayField(
    z.array(
      z.object({
        label: z.string(),
        value: z.string(),
        caption: z.string().optional(),
      }),
    ),
  ).optional(),
  quote: z.object({ text: z.string(), attribution: z.string().optional() }).optional(),
  elements: jsonArrayField(
    z.array(
      z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("text"),
          text: z.string(),
          x: z.number(),
          y: z.number(),
          w: z.number(),
          h: z.number(),
          fontSize: z.number().optional(),
          bold: z.boolean().optional(),
          color: z.string().optional(),
        }),
        z.object({
          kind: z.literal("image"),
          path: z.string().min(1),
          x: z.number(),
          y: z.number(),
          w: z.number(),
          h: z.number(),
        }),
      ]),
    ),
  ).optional(),
  imagePath: z.string().optional(),
  notes: z.string().optional(),
});

const pptxEditOpSchema: z.ZodType<PptxEditOperation, z.ZodTypeDef, unknown> = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("find_replace"),
    find: z.string().min(1),
    replace: z.string(),
    slideNumbers: jsonArrayField(z.array(z.number().int().min(1))).optional(),
    matchCase: z.boolean().optional(),
    includeNotes: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("update_slide_text"),
    slideNumber: z.number().int().min(1),
    title: z.string().optional(),
    bodyLines: jsonArrayField(z.array(z.string())).optional(),
  }),
  z.object({
    op: z.literal("set_speaker_notes"),
    slideNumber: z.number().int().min(1),
    notes: z.string(),
  }),
  z.object({
    op: z.literal("reorder_slides"),
    newOrder: jsonArrayField(z.array(z.number().int().min(1)).min(1)),
  }),
  z.object({
    op: z.literal("delete_slides"),
    slideNumbers: jsonArrayField(z.array(z.number().int().min(1)).min(1)),
  }),
  z.object({
    op: z.literal("append_slides"),
    slides: jsonArrayField(
      z.array(
        z.object({
          title: z.string().min(1),
          bullets: jsonArrayField(z.array(z.string())).optional(),
          notes: z.string().optional(),
        }),
      ),
    ),
  }),
]);

const pdfCalloutSchema = z.object({
  type: z.literal("callout"),
  title: z.string().optional(),
  text: z.string().optional(),
  items: jsonArrayField(z.array(z.string())).optional(),
});

const pdfBlockSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("heading"),
      level: z.number().optional(),
      text: z.string(),
    }),
    z.object({
      type: z.literal("paragraph"),
      text: z.string(),
      bold: z.boolean().optional(),
      align: z.enum(["left", "center", "right"]).optional(),
    }),
    z.object({ type: z.literal("bullet_list"), items: jsonArrayField(z.array(z.string())) }),
    z.object({
      type: z.literal("table"),
      headers: jsonArrayField(z.array(z.string())),
      rows: jsonArrayField(z.array(z.array(z.union([z.string(), z.number()])))),
    }),
    pdfCalloutSchema,
    z.object({
      type: z.literal("image"),
      path: z.string().min(1),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      caption: z.string().optional(),
    }),
    z.object({ type: z.literal("page_break"), text: z.string().optional() }),
  ])
  .superRefine((b, ctx) => {
    if (
      b.type === "callout" &&
      !(typeof b.text === "string" && b.text.trim().length > 0) &&
      !(Array.isArray(b.items) && b.items.some((i) => i.trim().length > 0))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Callout block requires 'text' or non-empty 'items'.",
      });
    }
  });

type RawPdfBlock = z.infer<typeof pdfBlockSchema>;

function normalizePdfLevel(rawLevel: number | undefined): 1 | 2 | 3 {
  if (rawLevel === undefined || !Number.isFinite(rawLevel)) return 1;
  return Math.min(3, Math.max(1, Math.round(rawLevel))) as 1 | 2 | 3;
}

function normalizePdfBlocks(blocks?: RawPdfBlock[]): PdfBlock[] | undefined {
  if (!blocks) return undefined;
  return blocks.map((block): PdfBlock => {
    switch (block.type) {
      case "heading":
        return {
          type: "heading",
          level: normalizePdfLevel(block.level),
          text: block.text,
        };
      case "callout":
        return {
          type: "callout",
          title: block.title,
          text: normalizeCalloutText(block.text, block.items),
        };
      case "page_break":
        return { type: "page_break" };
      default:
        return block;
    }
  });
}

const pdfEditOpSchema: z.ZodType<PdfEditOperation, z.ZodTypeDef, unknown> = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("merge_pdfs"),
    sourcePaths: jsonArrayField(z.array(z.string().min(1)).min(1)),
    insertAtPage: z.number().int().min(1).optional(),
  }),
  z.object({ op: z.literal("extract_pages"), pages: jsonArrayField(z.array(z.number().int().min(1)).min(1)) }),
  z.object({ op: z.literal("delete_pages"), pages: jsonArrayField(z.array(z.number().int().min(1)).min(1)) }),
  z.object({ op: z.literal("reorder_pages"), newOrder: jsonArrayField(z.array(z.number().int().min(1)).min(1)) }),
  z.object({
    op: z.literal("rotate_pages"),
    pages: jsonArrayField(z.array(z.number().int().min(1))).optional(),
    degrees: z.union([z.literal(90), z.literal(180), z.literal(270)]),
  }),
  z.object({
    op: z.literal("add_text_overlay"),
    text: z.string().min(1),
    pages: jsonArrayField(z.array(z.number().int().min(1))).optional(),
    anchor: z.enum(["center", "header", "footer", "top-left", "bottom-right", "custom"]).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    fontSize: z.number().positive().optional(),
    opacity: z.number().min(0.05).max(1).optional(),
    rotateDegrees: z.number().optional(),
  }),
  z.object({
    op: z.literal("add_watermark"),
    text: z.string().min(1),
    pages: jsonArrayField(z.array(z.number().int().min(1))).optional(),
    fontSize: z.number().positive().optional(),
    opacity: z.number().min(0.05).max(1).optional(),
    rotateDegrees: z.number().optional(),
  }),
  z.object({
    op: z.literal("fill_form_fields"),
    fields: z.record(z.string(), z.union([z.string(), z.boolean(), jsonArrayField(z.array(z.string()))])),
    flatten: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("set_metadata"),
    title: z.string().optional(),
    author: z.string().optional(),
    subject: z.string().optional(),
    keywords: jsonArrayField(z.array(z.string())).optional(),
  }),
]);

function makeWorkspaceHooks(executor: ToolExecutor): DocumentContextHooks {
  return {
    resolveWorkspacePath: (rel) => executor.resolveWorkspaceFile(rel, "document_asset"),
    readWorkspaceBytes: (rel) => executor.readBinaryFile(rel).bytes,
  };
}

export function createReadOnlyDocumentTools(executor: ToolExecutor) {
  return {
    inspect_document: tool({
      description:
        "Inspect a Word (.docx), Excel (.xlsx), PowerPoint (.pptx), or PDF (.pdf) file to get its structure (outline, sheets, slides, pages, AcroForm fields, byte size) before reading or editing.",
      inputSchema: z.object({
        path: z.string().min(1).describe("Workspace-relative path to the document"),
      }),
      execute: async ({ path: filePath }) => {
        const { bytes, fromOverlay } = executor.readBinaryFile(filePath);
        const docs = await import("../../core/documents/index.ts");
        const summary = await docs.inspectDocument(filePath, bytes);
        const formatted = JSON.stringify({ ...summary, fromStagedOverlay: fromOverlay }, null, 2);
        executor.getTracker().log({
          type: "code_analysis",
          path: executor.normalizePath(filePath),
          details: { toolName: "inspect_document", toolResult: `[${summary.format}: ${bytes.byteLength} bytes]` },
          status: "executed",
        });
        return formatted;
      },
    }),

    read_document: tool({
      description:
        "Read paginated text, tables, slide contents/notes, or worksheet rows from a .docx, .xlsx, .pptx, or .pdf document (always bounded to protect context limits).",
      inputSchema: z.object({
        path: z.string().min(1).describe("Workspace-relative document path"),
        pages: z.string().optional().describe("Page range (e.g. '1-5' for PDF)"),
        slides: z.string().optional().describe("Slide range (e.g. '1-8' for PPTX)"),
        blockRange: z.string().optional().describe("Paragraph/table block range for DOCX (e.g. '1-40')"),
        sheet: z.string().optional().describe("Worksheet name for XLSX (defaults to first sheet)"),
        startRow: z.number().int().min(1).optional().describe("First row to read (1-indexed) for XLSX"),
        endRow: z.number().int().min(1).optional().describe("Last row to read for XLSX"),
        maxCols: z.number().int().min(1).max(40).optional().describe("Max columns to display for XLSX"),
        includeHeadersFooters: z.boolean().optional(),
        includeNotes: z.boolean().optional(),
        maxChars: z.number().int().min(500).max(10000).optional(),
      }),
      execute: async (args) => {
        const { bytes } = executor.readBinaryFile(args.path);
        const docs = await import("../../core/documents/index.ts");
        const res = await docs.readDocument(args.path, bytes, args);
        executor.getTracker().log({
          type: "code_analysis",
          path: executor.normalizePath(args.path),
          details: { toolName: "read_document", toolResult: `[${res.pageInfo}, ${res.content.length} chars]` },
          status: "executed",
        });
        return `[${res.format.toUpperCase()} | ${res.pageInfo}]\n\n${res.content}`;
      },
    }),
  };
}

export function createDocumentTools(executor: ToolExecutor, hooks: DocumentToolHooks = {}) {
  const ctxHooks = makeWorkspaceHooks(executor);

  return {
    ...createReadOnlyDocumentTools(executor),

    create_word_doc: tool({
      description:
        "Stage creation of a new formatted Word (.docx) document with headings, paragraphs, lists, tables, callouts, headers/footers, and optional images. Staged until approval. Parent directories are created automatically on save; do not call list_files, create_folder, or mkdir first.",
      inputSchema: z.object({
        path: z.string().min(1),
        title: z.string().optional(),
        subtitle: z.string().optional(),
        author: z.string().optional(),
        orientation: z.enum(["portrait", "landscape"]).optional(),
        headerText: z.string().optional(),
        footerText: z.string().optional(),
        includePageNumbers: z.boolean().optional(),
        blocks: jsonArrayField(z.array(docxBlockSchema).min(1)),
      }),
      execute: async ({ path: filePath, blocks, ...spec }) => {
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.createDocx(
          { ...spec, blocks: normalizeDocxBlocks(blocks, 1) },
          ctxHooks,
        );
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "create",
        });
        const followUp = await hooks.afterCreateFile?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    edit_word_doc: tool({
      description:
        "Losslessly edit an existing Word (.docx) document (find/replace preserving styling, append/insert blocks, update table cells, delete paragraphs, update metadata). Always inspect_document first.",
      inputSchema: z.object({
        path: z.string().min(1),
        operations: jsonArrayField(z.array(docxEditOpSchema).min(1)),
      }),
      execute: async ({ path: filePath, operations }) => {
        const { bytes } = executor.readBinaryFile(filePath);
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.editDocx(bytes, normalizeDocxOperations(operations), ctxHooks, filePath);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "modify",
        });
        const followUp = await hooks.afterMutation?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    create_excel_workbook: tool({
      description:
        "Stage creation of a new styled multi-sheet Excel (.xlsx) workbook with headers, formulas, number formats, frozen rows, auto-filters, and validations. Staged until approval. Parent directories are created automatically on save; do not call list_files, create_folder, or mkdir first.",
      inputSchema: z.object({
        path: z.string().min(1),
        creator: z.string().optional(),
        title: z.string().optional(),
        sheets: jsonArrayField(z.array(xlsxSheetSchema).min(1)),
      }),
      execute: async ({ path: filePath, ...spec }) => {
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.createXlsx(spec);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "create",
        });
        const followUp = await hooks.afterCreateFile?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    edit_excel_workbook: tool({
      description:
        "Edit an existing Excel (.xlsx) workbook in-place (add/rename/delete sheets, set cells/formulas, append/insert/delete rows, find/replace, freeze/filter) while preserving untouched sheets/styles.",
      inputSchema: z.object({
        path: z.string().min(1),
        operations: jsonArrayField(z.array(xlsxEditOpSchema).min(1)),
      }),
      execute: async ({ path: filePath, operations }) => {
        const { bytes } = executor.readBinaryFile(filePath);
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.editXlsx(bytes, operations, filePath);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "modify",
        });
        const followUp = await hooks.afterMutation?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    create_presentation: tool({
      description:
        "Stage creation of a themed 16:9 PowerPoint (.pptx) deck with layouts (title, bullets, two_column, table, chart, metrics, quote, blank), speaker notes, and optional images. Staged until approval. Parent directories are created automatically on save; do not call list_files, create_folder, or mkdir first.",
      inputSchema: z.object({
        path: z.string().min(1),
        title: z.string().optional(),
        author: z.string().optional(),
        company: z.string().optional(),
        footerText: z.string().optional(),
        showSlideNumbers: z.boolean().optional(),
        theme: z
          .object({
            preset: z.enum(["minimal", "corporate", "dark", "editorial"]).optional(),
            primaryColor: z.string().optional(),
            accentColor: z.string().optional(),
            backgroundColor: z.string().optional(),
            textColor: z.string().optional(),
            fontFace: z.string().optional(),
          })
          .optional(),
        slides: jsonArrayField(z.array(pptxSlideSchema).min(1)),
      }),
      execute: async ({ path: filePath, ...spec }) => {
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.createPptx(spec, ctxHooks);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "create",
        });
        const followUp = await hooks.afterCreateFile?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    edit_presentation: tool({
      description:
        "Losslessly edit an existing PowerPoint (.pptx) presentation (find/replace, update slide text, set speaker notes, reorder/delete/append slides) preserving themes and masters.",
      inputSchema: z.object({
        path: z.string().min(1),
        operations: jsonArrayField(z.array(pptxEditOpSchema).min(1)),
      }),
      execute: async ({ path: filePath, operations }) => {
        const { bytes } = executor.readBinaryFile(filePath);
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.editPptx(bytes, operations, ctxHooks, filePath);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "modify",
        });
        const followUp = await hooks.afterMutation?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    create_pdf_doc: tool({
      description:
        "Stage creation of a PDF (.pdf) document using pure-JS structured blocks (headings, paragraphs, lists, tables, callouts, images, page numbers) or optional self-contained HTML via CDP. Staged until approval. Parent directories are created automatically on save; do not call list_files, create_folder, or mkdir first.",
      inputSchema: z.object({
        path: z.string().min(1),
        title: z.string().optional(),
        author: z.string().optional(),
        subject: z.string().optional(),
        footerText: z.string().optional(),
        includePageNumbers: z.boolean().optional(),
        pageSize: z.enum(["letter", "a4"]).optional(),
        html: z.string().optional(),
        allowExternalNetwork: z.boolean().optional(),
        blocks: jsonArrayField(z.array(pdfBlockSchema)).optional(),
      }),
      execute: async ({ path: filePath, blocks, ...spec }) => {
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.createPdf({ ...spec, blocks: normalizePdfBlocks(blocks) }, ctxHooks);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "create",
        });
        const followUp = await hooks.afterCreateFile?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),

    edit_pdf_doc: tool({
      description:
        "Edit an existing PDF (.pdf) document (merge PDFs, extract/delete/reorder/rotate pages, add text overlay or watermark, fill/flatten AcroForm fields, update metadata).",
      inputSchema: z.object({
        path: z.string().min(1),
        operations: jsonArrayField(z.array(pdfEditOpSchema).min(1)),
      }),
      execute: async ({ path: filePath, operations }) => {
        const { bytes } = executor.readBinaryFile(filePath);
        const docs = await import("../../core/documents/index.ts");
        const result = await docs.editPdf(bytes, operations, ctxHooks, filePath);
        const msg = executor.stageBinaryFile(filePath, result.bytes, {
          mediaType: result.mediaType,
          summary: result.summary,
          operation: "modify",
        });
        const followUp = await hooks.afterMutation?.(executor.normalizePath(filePath));
        return followUp ?? msg;
      },
    }),
  };
}

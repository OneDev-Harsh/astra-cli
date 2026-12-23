import type ExcelJS from "exceljs";
import {
  DOCUMENT_FORMAT_LABELS,
  DOCUMENT_MEDIA_TYPES,
  DocumentError,
  type DocumentReadResult,
  type DocumentWriteResult,
  type ExcelCellInput,
  type XlsxCreateInput,
  type XlsxCreateSheetInput,
  type XlsxEditOperation,
  type XlsxInspectSummary,
  type XlsxSheetSummary,
} from "./types.ts";
import { openSafeZip, paginateOutput, stripXmlControlChars, validateMagicMatchesFormat } from "./ooxml-utils.ts";

function sanitizeSheetName(raw: string, existingNames: Set<string>): string {
  let clean = stripXmlControlChars(raw)
    .replace(/[\\/*?:[\]]/g, " ")
    .replace(/^'+|'+$/g, "")
    .trim();
  if (!clean) clean = "Sheet";
  clean = clean.slice(0, 31).trim() || "Sheet";

  if (!existingNames.has(clean.toLowerCase())) {
    existingNames.add(clean.toLowerCase());
    return clean;
  }

  let idx = 2;
  while (idx < 1000) {
    const suffix = ` (${idx})`;
    const candidate = `${clean.slice(0, 31 - suffix.length)}${suffix}`;
    if (!existingNames.has(candidate.toLowerCase())) {
      existingNames.add(candidate.toLowerCase());
      return candidate;
    }
    idx++;
  }
  return `Sheet_${Date.now()}`.slice(0, 31);
}

function normalizeArgb(color: string | undefined, fallback: string): string {
  const clean = (color ?? fallback).replace(/^#/, "").trim();
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `FF${clean.toUpperCase()}`;
  if (/^[0-9a-fA-F]{8}$/.test(clean)) return clean.toUpperCase();
  return `FF${fallback}`;
}

function toCellValue(input: ExcelCellInput): ExcelJS.CellValue {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") {
    const clean = stripXmlControlChars(input);
    if (clean.startsWith("=") && clean.length > 1) {
      return { formula: clean.slice(1) };
    }
    return clean;
  }
  if (typeof input === "object" && "formula" in input) {
    return {
      formula: stripXmlControlChars(input.formula.replace(/^=/, "")),
    };
  }
  return input;
}

function formatCellDisplay(cell: ExcelJS.Cell): string {
  const val = cell.value;
  if (val === null || val === undefined) return "";
  if (typeof val === "object") {
    if ("formula" in val) {
      const res = (val as { result?: unknown }).result;
      return res !== undefined ? `=${val.formula} [${String(res)}]` : `=${val.formula}`;
    }
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join("");
    }
    if (val instanceof Date) {
      return val.toISOString().slice(0, 10);
    }
    if ("text" in val && typeof val.text === "string") {
      return val.text;
    }
    if ("error" in val) {
      return String(val.error);
    }
  }
  return String(val);
}

function applyAutoFitColumns(sheet: ExcelJS.Worksheet): void {
  sheet.columns.forEach((col) => {
    let maxLen = 10;
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const text = formatCellDisplay(cell);
      maxLen = Math.max(maxLen, Math.min(text.length + 3, 48));
    });
    col.width = Math.max(col.width ?? 0, maxLen);
  });
}

function populateWorksheet(
  ws: ExcelJS.Worksheet,
  spec: XlsxCreateSheetInput,
): { rowCount: number; colCount: number; formulaCount: number } {
  const headerFill = normalizeArgb(spec.headerFill, "1E3A8A");
  let rowOffset = 0;
  let formulaCount = 0;

  if (spec.headers && spec.headers.length > 0) {
    const headerRow = ws.addRow(spec.headers.map((h) => stripXmlControlChars(String(h))));
    headerRow.height = 22;
    headerRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: headerFill } };
      cell.alignment = { vertical: "middle", horizontal: "left" };
      cell.border = {
        top: { style: "thin", color: { argb: "FFCBD5E1" } },
        bottom: { style: "medium", color: { argb: "FF94A3B8" } },
      };
    });
    rowOffset = 1;
  }

  spec.rows.forEach((rawRow, idx) => {
    const vals = rawRow.map((item) => {
      const cv = toCellValue(item);
      if (cv && typeof cv === "object" && "formula" in cv) formulaCount++;
      return cv;
    });
    const row = ws.addRow(vals);
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const orig = rawRow[colNumber - 1];
      if (orig && typeof orig === "object" && "numFmt" in orig && orig.numFmt) {
        cell.numFmt = orig.numFmt;
      }
      if (spec.zebraStriping && idx % 2 === 1) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      }
    });
  });

  if (spec.columnWidths?.length) {
    spec.columnWidths.forEach((w, idx) => {
      const col = ws.getColumn(idx + 1);
      if (col && w > 0) col.width = w;
    });
  } else {
    applyAutoFitColumns(ws);
  }

  if (spec.freezeTopRow && rowOffset === 1) {
    ws.views = [{ state: "frozen", ySplit: 1 }];
  }

  if (spec.autoFilter && spec.headers?.length) {
    ws.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: Math.max(1, ws.rowCount), column: spec.headers.length },
    };
  }

  if (spec.merges?.length) {
    for (const range of spec.merges) {
      ws.mergeCells(range);
    }
  }

  if (spec.validations?.length) {
    for (const v of spec.validations) {
      const listFormula = `"${v.values.map((s) => stripXmlControlChars(s).replace(/"/g, "")).join(",")}"`;
      const rangeParts = v.range.split(":");
      const startRef = rangeParts[0] ?? "A2";
      const endRef = rangeParts[1] ?? startRef;
      const startCol = Number(ws.getCell(startRef).col);
      const startRow = Number(ws.getCell(startRef).row);
      const endCol = Number(ws.getCell(endRef).col);
      const endRow = Number(ws.getCell(endRef).row);
      for (let r = Math.min(startRow, endRow); r <= Math.max(startRow, endRow); r++) {
        for (let c = Math.min(startCol, endCol); c <= Math.max(startCol, endCol); c++) {
          ws.getCell(r, c).dataValidation = {
            type: "list",
            allowBlank: true,
            formulae: [listFormula],
          };
        }
      }
    }
  }

  return {
    rowCount: ws.rowCount,
    colCount: ws.columnCount,
    formulaCount,
  };
}

async function loadWorkbook(bytes: Uint8Array, label: string): Promise<ExcelJS.Workbook> {
  validateMagicMatchesFormat("xlsx", bytes, label);
  await openSafeZip(bytes, label); // enforces zip-bomb limits & checks encryption before ExcelJS loads
  const { default: ExcelJSLib } = await import("exceljs");
  const wb = new ExcelJSLib.Workbook();
  try {
    const ab = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(ab).set(bytes);
    await wb.xlsx.load(ab);
  } catch (err) {
    throw new DocumentError(
      `Failed to parse workbook "${label}": ${err instanceof Error ? err.message : String(err)}`,
      "CORRUPT_ARCHIVE",
    );
  }
  return wb;
}

function summarizeWorkbook(wb: ExcelJS.Workbook, byteLength: number): XlsxInspectSummary {
  const sheets: XlsxSheetSummary[] = wb.worksheets.map((ws) => {
    const firstRow = ws.getRow(1);
    const headers: string[] = [];
    for (let c = 1; c <= Math.min(ws.columnCount, 30); c++) {
      headers.push(formatCellDisplay(firstRow.getCell(c)));
    }
    let formulaCount = 0;
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.value && typeof cell.value === "object" && "formula" in cell.value) {
          formulaCount++;
        }
      });
    });
    const merges = (ws.model as { merges?: string[] } | undefined)?.merges ?? [];
    return {
      name: ws.name,
      rowCount: ws.rowCount,
      columnCount: ws.columnCount,
      headers,
      mergedCellCount: merges.length,
      formulaCount,
    };
  });

  return {
    format: "xlsx",
    byteLength,
    sheetCount: sheets.length,
    sheets,
  };
}

export async function inspectXlsx(bytes: Uint8Array, label = "workbook.xlsx"): Promise<XlsxInspectSummary> {
  const wb = await loadWorkbook(bytes, label);
  return summarizeWorkbook(wb, bytes.byteLength);
}

export async function readXlsx(
  bytes: Uint8Array,
  options?: {
    sheet?: string;
    startRow?: number;
    endRow?: number;
    maxCols?: number;
    maxChars?: number;
    label?: string;
  },
): Promise<DocumentReadResult> {
  const label = options?.label ?? "workbook.xlsx";
  const wb = await loadWorkbook(bytes, label);
  if (wb.worksheets.length === 0) {
    return {
      format: "xlsx",
      content: "(empty workbook — 0 worksheets)",
      pageInfo: "Sheets 0 of 0",
      truncated: false,
      totalCharsBeforeCap: 0,
    };
  }

  const targetWs = options?.sheet
    ? wb.getWorksheet(options.sheet) ??
      wb.worksheets.find((s) => s.name.toLowerCase() === options.sheet!.toLowerCase())
    : wb.worksheets[0];

  if (!targetWs) {
    const available = wb.worksheets.map((s) => `"${s.name}"`).join(", ");
    throw new DocumentError(`Worksheet "${options?.sheet}" not found. Available: ${available}`, "INVALID_INPUT");
  }

  const startRow = Math.max(1, options?.startRow ?? 1);
  const endRow = Math.min(targetWs.rowCount, Math.max(startRow, options?.endRow ?? Math.min(targetWs.rowCount, 50)));
  const maxCols = Math.min(Math.max(1, options?.maxCols ?? 20), Math.max(1, targetWs.columnCount));

  const lines: string[] = [`Sheet "${targetWs.name}" (rows ${startRow}-${endRow} of ${targetWs.rowCount}, ${targetWs.columnCount} cols)`];

  if (targetWs.rowCount > 0) {
    const mkColName = (colIdx: number) => {
      let n = colIdx;
      let labelStr = "";
      while (n > 0) {
        const rem = (n - 1) % 26;
        labelStr = String.fromCharCode(65 + rem) + labelStr;
        n = Math.floor((n - 1) / 26);
      }
      return labelStr;
    };

    const colHeaders = ["Row", ...Array.from({ length: maxCols }, (_, i) => mkColName(i + 1))];
    lines.push(`| ${colHeaders.join(" | ")} |`);
    lines.push(`| ${colHeaders.map(() => "---").join(" | ")} |`);

    for (let r = startRow; r <= endRow; r++) {
      const row = targetWs.getRow(r);
      const cells = [
        String(r),
        ...Array.from({ length: maxCols }, (_, ci) => formatCellDisplay(row.getCell(ci + 1)).replace(/\|/g, "\\|")),
      ];
      lines.push(`| ${cells.join(" | ")} |`);
    }
  } else {
    lines.push("(empty worksheet)");
  }

  const capped = paginateOutput(lines.join("\n"), options?.maxChars ?? 8_000);
  return {
    format: "xlsx",
    content: capped.content,
    pageInfo: `Sheet "${targetWs.name}": rows ${startRow}-${endRow} of ${targetWs.rowCount}`,
    truncated: capped.truncated,
    totalCharsBeforeCap: capped.totalCharsBeforeCap,
  };
}

export async function createXlsx(input: XlsxCreateInput): Promise<DocumentWriteResult> {
  if (!input.sheets || input.sheets.length === 0) {
    throw new DocumentError("create_excel_workbook requires at least one sheet.", "INVALID_INPUT");
  }
  const { default: ExcelJSLib } = await import("exceljs");
  const wb = new ExcelJSLib.Workbook();
  wb.creator = stripXmlControlChars(input.creator ?? "Astra");
  if (input.title) wb.title = stripXmlControlChars(input.title);

  const usedNames = new Set<string>();
  const sheetDescs: string[] = [];

  for (const sheetSpec of input.sheets) {
    const safeName = sanitizeSheetName(sheetSpec.name, usedNames);
    const ws = wb.addWorksheet(safeName);
    const stats = populateWorksheet(ws, sheetSpec);
    sheetDescs.push(`"${safeName}": ${stats.rowCount} rows x ${stats.colCount} cols, ${stats.formulaCount} formulas`);
  }

  const rawBuf = await wb.xlsx.writeBuffer();
  const bytes = new Uint8Array(rawBuf);

  return {
    bytes,
    mediaType: DOCUMENT_MEDIA_TYPES.xlsx,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.xlsx,
      structure: `${input.sheets.length} sheet(s) (${sheetDescs.join("; ")})`,
    },
  };
}

function getRequiredSheet(wb: ExcelJS.Workbook, name: string): ExcelJS.Worksheet {
  const ws =
    wb.getWorksheet(name) ??
    wb.worksheets.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!ws) {
    const available = wb.worksheets.map((s) => `"${s.name}"`).join(", ");
    throw new DocumentError(`Worksheet "${name}" not found. Available: ${available}`, "INVALID_INPUT");
  }
  return ws;
}

export async function editXlsx(
  bytes: Uint8Array,
  operations: XlsxEditOperation[],
  label = "workbook.xlsx",
): Promise<DocumentWriteResult> {
  const wb = await loadWorkbook(bytes, label);
  const changeNotes: string[] = [];

  for (const op of operations) {
    switch (op.op) {
      case "add_sheet": {
        const existingNames = new Set(wb.worksheets.map((s) => s.name.toLowerCase()));
        const safeName = sanitizeSheetName(op.sheet.name, existingNames);
        const ws = wb.addWorksheet(safeName);
        populateWorksheet(ws, op.sheet);
        changeNotes.push(`Added sheet "${safeName}"`);
        break;
      }
      case "rename_sheet": {
        const ws = getRequiredSheet(wb, op.from);
        const existing = new Set(
          wb.worksheets.filter((s) => s !== ws).map((s) => s.name.toLowerCase()),
        );
        const safeName = sanitizeSheetName(op.to, existing);
        ws.name = safeName;
        changeNotes.push(`Renamed sheet "${op.from}" -> "${safeName}"`);
        break;
      }
      case "delete_sheet": {
        if (wb.worksheets.length <= 1) {
          throw new DocumentError("Cannot delete the last remaining worksheet.", "INVALID_INPUT");
        }
        const ws = getRequiredSheet(wb, op.sheet);
        wb.removeWorksheet(ws.id);
        changeNotes.push(`Deleted sheet "${ws.name}"`);
        break;
      }
      case "set_cells": {
        const ws = getRequiredSheet(wb, op.sheet);
        for (const item of op.cells) {
          const cell = ws.getCell(item.ref);
          if (item.formula !== undefined) {
            cell.value = { formula: stripXmlControlChars(item.formula.replace(/^=/, "")) };
          } else if (item.value !== undefined) {
            cell.value = typeof item.value === "string" ? stripXmlControlChars(item.value) : item.value;
          }
          if (item.numFmt) cell.numFmt = item.numFmt;
          if (item.bold !== undefined || item.fontColor) {
            cell.font = {
              ...(cell.font ?? {}),
              ...(item.bold !== undefined ? { bold: item.bold } : {}),
              ...(item.fontColor ? { color: { argb: normalizeArgb(item.fontColor, "000000") } } : {}),
            };
          }
          if (item.fill) {
            cell.fill = {
              type: "pattern",
              pattern: "solid",
              fgColor: { argb: normalizeArgb(item.fill, "F1F5F9") },
            };
          }
        }
        changeNotes.push(`Updated ${op.cells.length} cell(s) in "${ws.name}"`);
        break;
      }
      case "append_rows": {
        const ws = getRequiredSheet(wb, op.sheet);
        for (const raw of op.rows) {
          ws.addRow(raw.map((v) => toCellValue(v)));
        }
        changeNotes.push(`Appended ${op.rows.length} row(s) to "${ws.name}"`);
        break;
      }
      case "insert_rows": {
        const ws = getRequiredSheet(wb, op.sheet);
        const vals = op.rows.map((r) => r.map((v) => toCellValue(v)));
        ws.insertRows(op.rowIndex, vals);
        changeNotes.push(`Inserted ${op.rows.length} row(s) at row ${op.rowIndex} in "${ws.name}"`);
        break;
      }
      case "delete_rows": {
        const ws = getRequiredSheet(wb, op.sheet);
        const count = Math.max(1, op.count ?? 1);
        ws.spliceRows(op.startRow, count);
        changeNotes.push(`Deleted ${count} row(s) from row ${op.startRow} in "${ws.name}"`);
        break;
      }
      case "find_replace": {
        const targets = op.sheet ? [getRequiredSheet(wb, op.sheet)] : wb.worksheets;
        const matchCase = op.matchCase ?? true;
        const needle = matchCase ? op.find : op.find.toLowerCase();
        let replacements = 0;

        for (const ws of targets) {
          ws.eachRow((row) => {
            row.eachCell((cell) => {
              if (typeof cell.value === "string") {
                const hay = matchCase ? cell.value : cell.value.toLowerCase();
                if (hay.includes(needle)) {
                  const re = matchCase
                    ? new RegExp(op.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")
                    : new RegExp(op.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
                  cell.value = stripXmlControlChars(cell.value.replace(re, op.replace));
                  replacements++;
                }
              }
            });
          });
        }
        changeNotes.push(`Replaced "${op.find}" -> "${op.replace}" in ${replacements} cell(s)`);
        break;
      }
      case "auto_fit_columns": {
        const ws = getRequiredSheet(wb, op.sheet);
        applyAutoFitColumns(ws);
        changeNotes.push(`Auto-fitted columns on "${ws.name}"`);
        break;
      }
      case "set_freeze_pane": {
        const ws = getRequiredSheet(wb, op.sheet);
        ws.views = [{ state: "frozen", xSplit: op.col ?? 0, ySplit: op.row ?? 1 }];
        changeNotes.push(`Updated freeze pane on "${ws.name}"`);
        break;
      }
      case "set_auto_filter": {
        const ws = getRequiredSheet(wb, op.sheet);
        ws.autoFilter = op.range;
        changeNotes.push(`Set autoFilter ${op.range} on "${ws.name}"`);
        break;
      }
    }
  }

  const outBuf = await wb.xlsx.writeBuffer();
  const outBytes = new Uint8Array(outBuf);
  const summary = summarizeWorkbook(wb, outBytes.byteLength);
  const sheetDescs = summary.sheets.map(
    (s) => `"${s.name}": ${s.rowCount} rows x ${s.columnCount} cols, ${s.formulaCount} formulas`,
  );

  return {
    bytes: outBytes,
    mediaType: DOCUMENT_MEDIA_TYPES.xlsx,
    summary: {
      format: DOCUMENT_FORMAT_LABELS.xlsx,
      structure: `${summary.sheetCount} sheet(s) (${sheetDescs.join("; ")})`,
      changes: changeNotes,
    },
  };
}

import { describe, expect, test } from "bun:test";
import { createXlsx, editXlsx, inspectXlsx, readXlsx } from "./xlsx-engine.ts";

describe("core/documents xlsx-engine", () => {
  test("creates multi-sheet styled workbook, sanitizes >31 char names and control chars, and preserves formulas", async () => {
    const created = await createXlsx({
      title: "Budget Plan",
      sheets: [
        {
          name: "Very Long Sheet Name [Q4] / Revenue*Breakdown?:2026",
          headers: ["Category", "Amount", "Tax", "Status"],
          freezeTopRow: true,
          autoFilter: true,
          zebraStriping: true,
          rows: [
            ["Compute\uFFFE", 1200, { formula: "B2*0.1", numFmt: "$#,##0.00" }, "Active"],
            ["Storage", 800, "=B3*0.1", "Active"],
            ["Total", "=SUM(B2:B3)", "=SUM(C2:C3)", "Locked"],
          ],
          validations: [{ range: "D2:D3", values: ["Active", "Paused"] }],
        },
        {
          name: "Very Long Sheet Name [Q4] / Revenue*Breakdown?:2026",
          headers: ["Note"],
          rows: [["Duplicate name auto-disambiguated"]],
        },
      ],
    });

    const info = await inspectXlsx(created.bytes);
    expect(info.sheetCount).toBe(2);
    expect(info.sheets[0]!.name.length).toBeLessThanOrEqual(31);
    expect(info.sheets[1]!.name.length).toBeLessThanOrEqual(31);
    expect(info.sheets[0]!.name).not.toBe(info.sheets[1]!.name);
    expect(info.sheets[0]!.formulaCount).toBe(4);
    expect(info.sheets[0]!.headers).toEqual(["Category", "Amount", "Tax", "Status"]);

    const preview = await readXlsx(created.bytes, { sheet: info.sheets[0]!.name, startRow: 1, endRow: 4 });
    expect(preview.content).toContain("Compute");
    expect(preview.content).toContain("=SUM(B2:B3)");
  }, 15_000);

  test("editXlsx updates cells, rows, sheets, and text while preserving untouched tabs", async () => {
    const base = await createXlsx({
      sheets: [
        { name: "Summary", headers: ["Item", "Cost"], rows: [["API", 100], ["Total", "=SUM(B2:B2)"]] },
        { name: "KeepSheet", headers: ["Key"], rows: [["Immutable"]] },
      ],
    });

    const edited = await editXlsx(base.bytes, [
      { op: "insert_rows", sheet: "Summary", rowIndex: 3, rows: [["CDN", 250]] },
      { op: "set_cells", sheet: "Summary", cells: [{ ref: "B4", formula: "SUM(B2:B3)", bold: true }] },
      { op: "find_replace", sheet: "Summary", find: "API", replace: "Gateway API" },
      { op: "add_sheet", sheet: { name: "Audit", headers: ["Checked"], rows: [["Yes"]] } },
      { op: "rename_sheet", from: "Audit", to: "Audit Log" },
      { op: "auto_fit_columns", sheet: "Summary" },
    ]);

    const info = await inspectXlsx(edited.bytes);
    expect(info.sheets.map((s) => s.name)).toEqual(["Summary", "KeepSheet", "Audit Log"]);

    const summaryRead = await readXlsx(edited.bytes, { sheet: "Summary" });
    expect(summaryRead.content).toContain("Gateway API");
    expect(summaryRead.content).toContain("CDN");
    expect(summaryRead.content).toContain("=SUM(B2:B3)");

    const keepRead = await readXlsx(edited.bytes, { sheet: "KeepSheet" });
    expect(keepRead.content).toContain("Immutable");

    const trimmed = await editXlsx(edited.bytes, [
      { op: "delete_sheet", sheet: "Audit Log" },
      { op: "delete_rows", sheet: "Summary", startRow: 3, count: 1 },
    ]);
    const finalInfo = await inspectXlsx(trimmed.bytes);
    expect(finalInfo.sheetCount).toBe(2);
  });
});

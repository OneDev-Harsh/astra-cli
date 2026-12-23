import { describe, expect, test } from "bun:test";
import { createPdf, editPdf, inspectPdf, readPdf } from "./pdf-engine.ts";

describe("core/documents pdf-engine", () => {
  test("creates multi-page structured PDF with WinAnsi punctuation, tables, callouts, page numbers and extracts text via unpdf", async () => {
    const created = await createPdf({
      title: "Architecture Spec — V1",
      author: "Astra Team",
      subject: "Storage Design",
      footerText: "Internal Draft",
      includePageNumbers: true,
      blocks: [
        { type: "heading", level: 1, text: "Section 1 • Overview" },
        { type: "paragraph", text: "Smart quotes “hello” and arrows → work without crashing WinAnsi encoding." },
        { type: "bullet_list", items: ["Atomic rename", "Bounded output"] },
        {
          type: "table",
          headers: ["Format", "Engine"],
          rows: [
            ["DOCX", "docx + jszip"],
            ["PDF", "pdf-lib + unpdf"],
          ],
        },
        { type: "callout", title: "Important", text: "Always validate workspace paths." },
        { type: "page_break" },
        { type: "heading", level: 2, text: "Section 2 — Operations" },
        { type: "paragraph", text: "Second page body content verified here." },
      ],
    });

    const info = await inspectPdf(created.bytes);
    expect(info.pageCount).toBe(2);
    expect(info.title).toBe("Architecture Spec -- V1");
    expect(info.author).toBe("Astra Team");

    const readBoth = await readPdf(created.bytes, { pages: "1-2" });
    expect(readBoth.pageInfo).toBe("Pages 1-2 of 2");
    expect(readBoth.content).toContain("Section 1 * Overview");
    expect(readBoth.content).toContain("Second page body content verified here.");
    expect(readBoth.content).toContain("Page 2 of 2");
  }, 15_000);

  test("editPdf supports merge, extract, reorder, rotate, delete, watermark, and AcroForm fill + flatten", async () => {
    const pdfA = await createPdf({
      blocks: [
        { type: "paragraph", text: "Alpha Page One" },
        { type: "page_break" },
        { type: "paragraph", text: "Alpha Page Two" },
      ],
    });
    const pdfB = await createPdf({
      blocks: [{ type: "paragraph", text: "Beta Page Three" }],
    });

    // Merge pdfB into pdfA
    const merged = await editPdf(
      pdfA.bytes,
      [{ op: "merge_pdfs", sourcePaths: ["beta.pdf"] }],
      {
        readWorkspaceBytes: (p) => {
          expect(p).toBe("beta.pdf");
          return pdfB.bytes;
        },
      },
    );
    expect((await inspectPdf(merged.bytes)).pageCount).toBe(3);

    // Reorder [3, 1, 2], rotate page 1, delete page 2, watermark, metadata
    const transformed = await editPdf(merged.bytes, [
      { op: "reorder_pages", newOrder: [3, 1, 2] },
      { op: "rotate_pages", pages: [1], degrees: 90 },
      { op: "delete_pages", pages: [2] },
      { op: "add_watermark", text: "CONFIDENTIAL" },
      { op: "set_metadata", title: "Merged & Watermarked", author: "QA" },
    ]);
    const tInfo = await inspectPdf(transformed.bytes);
    expect(tInfo.pageCount).toBe(2);
    expect(tInfo.title).toBe("Merged & Watermarked");
    const tRead = await readPdf(transformed.bytes, { pages: "1-2" });
    expect(tRead.content).toContain("Beta Page Three");
    expect(tRead.content).toContain("CONFIDENTIAL");

    // Extract single page
    const extracted = await editPdf(transformed.bytes, [{ op: "extract_pages", pages: [1] }]);
    expect((await inspectPdf(extracted.bytes)).pageCount).toBe(1);

    // AcroForm inspect + fill + flatten
    const { PDFDocument } = await import("pdf-lib");
    const formDoc = await PDFDocument.create();
    const pg = formDoc.addPage([400, 300]);
    const form = formDoc.getForm();
    const nameField = form.createTextField("applicant_name");
    nameField.addToPage(pg, { x: 20, y: 200, width: 150, height: 24 });
    const agreeBox = form.createCheckBox("agree_terms");
    agreeBox.addToPage(pg, { x: 20, y: 150, width: 20, height: 20 });
    const planDrop = form.createDropdown("plan_tier");
    planDrop.addOptions(["Free", "Pro", "Enterprise"]);
    planDrop.addToPage(pg, { x: 20, y: 100, width: 120, height: 24 });
    const formBytes = new Uint8Array(await formDoc.save());

    const formInfo = await inspectPdf(formBytes);
    expect(formInfo.formFields.map((f) => f.name)).toEqual(["applicant_name", "agree_terms", "plan_tier"]);

    const filled = await editPdf(formBytes, [
      {
        op: "fill_form_fields",
        fields: {
          applicant_name: "Ada Lovelace",
          agree_terms: true,
          plan_tier: "Pro",
        },
        flatten: false,
      },
    ]);
    const filledInfo = await inspectPdf(filled.bytes);
    expect(filledInfo.formFields.find((f) => f.name === "applicant_name")?.value).toBe("Ada Lovelace");
    expect(filledInfo.formFields.find((f) => f.name === "agree_terms")?.value).toBe(true);
    expect(filledInfo.formFields.find((f) => f.name === "plan_tier")?.value).toEqual(["Pro"]);

    const flattened = await editPdf(filled.bytes, [
      { op: "fill_form_fields", fields: { applicant_name: "Ada Lovelace" }, flatten: true },
    ]);
    expect((await inspectPdf(flattened.bytes)).formFields).toEqual([]);
  });

  test("createPdf HTML mode blocks external network URLs unless explicitly permitted", async () => {
    await expect(
      createPdf({
        html: '<html><body><script src="https://evil.example/a.js"></script><h1>Hi</h1></body></html>',
      }),
    ).rejects.toThrow("external network");
  });
});

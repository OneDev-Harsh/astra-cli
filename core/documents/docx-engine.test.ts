import { describe, expect, test } from "bun:test";
import { createDocx, editDocx, inspectDocx, readDocx } from "./docx-engine.ts";
import { openSafeZip } from "./ooxml-utils.ts";

// Minimal valid 1x1 transparent PNG (67 bytes)
const TINY_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);

describe("core/documents docx-engine", () => {
  test("creates rich .docx with headings, tables, lists, callout, header/footer, image and reads/inspects it accurately", async () => {
    const created = await createDocx(
      {
        title: "Q4 Architecture Review",
        subtitle: "Reliability & Storage Upgrades",
        author: "Astra Engineering",
        headerText: "Confidential Draft",
        footerText: "Astra Internal",
        includePageNumbers: true,
        blocks: [
          { type: "heading", level: 1, text: "Executive Summary" },
          { type: "paragraph", text: "System throughput increased by 42% after binary staging isolation.", bold: true },
          { type: "bullet_list", items: ["Zero data loss", "Atomic rename writes"] },
          { type: "numbered_list", items: ["Phase 1 staging", "Phase 2 engines"] },
          {
            type: "table",
            headers: ["Component", "Latency"],
            rows: [
              ["Docx", "12ms"],
              ["Xlsx", "18ms"],
            ],
          },
          { type: "callout", title: "Note", text: "All edits require approval before touching disk." },
          { type: "divider" },
          { type: "image", path: "assets/diagram.png", width: 120, height: 80, caption: "Figure 1" },
        ],
      },
      {
        resolveWorkspacePath: (rel) => rel,
        readWorkspaceBytes: (rel) => {
          expect(rel).toBe("assets/diagram.png");
          return TINY_PNG;
        },
      },
    );

    const info = await inspectDocx(created.bytes);
    expect(info.title).toBe("Q4 Architecture Review");
    expect(info.author).toBe("Astra Engineering");
    expect(info.tableCount).toBe(1);
    expect(info.headings.some((h) => h.text === "Executive Summary")).toBe(true);
    expect(info.headersCount).toBeGreaterThanOrEqual(1);
    expect(info.footersCount).toBeGreaterThanOrEqual(1);

    const fullRead = await readDocx(created.bytes, { includeHeadersFooters: true });
    expect(fullRead.content).toContain("# Q4 Architecture Review");
    expect(fullRead.content).toContain("| Component | Latency |");
    expect(fullRead.content).toContain("Confidential Draft");

    const slicedRead = await readDocx(created.bytes, { blockRange: "1-2" });
    expect(slicedRead.pageInfo).toContain("Blocks 1-2");
  });

  test("editDocx performs lossless surgical edits including split XML runs, table cells, insert after heading, and metadata", async () => {
    const base = await createDocx({
      title: "Base Report",
      blocks: [
        { type: "heading", level: 1, text: "Metrics" },
        { type: "paragraph", text: "Baseline placeholder" },
        {
          type: "table",
          headers: ["Quarter", "Status"],
          rows: [["Q3", "Draft"]],
        },
        { type: "paragraph", text: "OBSOLETE_LINE to delete" },
      ],
    });

    // Inject a split-run paragraph into word/document.xml to prove split-run replacement preserves bold formatting
    const zipHandle = await openSafeZip(base.bytes, "split.docx");
    const docXml = await zipHandle.readText("word/document.xml");
    const splitPara = `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Q3 </w:t></w:r><w:r><w:t>Targets</w:t></w:r></w:p>`;
    zipHandle.zip.file("word/document.xml", docXml.replace("</w:body>", `${splitPara}</w:body>`));
    const withSplit = await zipHandle.zip.generateAsync({ type: "uint8array" });

    const edited = await editDocx(withSplit, [
      { op: "find_replace", find: "Q3 Targets", replace: "Q4 Goals & OKRs" },
      {
        op: "insert_after_heading",
        headingText: "Metrics",
        blocks: [{ type: "paragraph", text: "Added under Metrics: 99.9% SLO" }],
      },
      { op: "update_table_cell", tableIndex: 0, rowIndex: 1, colIndex: 1, text: "Approved <Final>" },
      { op: "delete_paragraph_matching", textContains: "OBSOLETE_LINE" },
      {
        op: "append_blocks",
        blocks: [
          { type: "heading", level: 2, text: "Appendix" },
          { type: "table", headers: ["Key", "Value"], rows: [["Owner", "Platform"]] },
        ],
      },
      { op: "set_metadata", title: "Updated Report Title", author: "Principal Eng", subject: "Audit" },
    ]);

    const afterZip = await openSafeZip(edited.bytes, "edited.docx");
    const finalXml = await afterZip.readText("word/document.xml");
    expect(finalXml).toContain("<w:b/>");
    expect(finalXml).toContain("Q4 Goals &amp; OKRs");
    expect(finalXml).toContain("Approved &lt;Final&gt;");
    expect(finalXml).not.toContain("OBSOLETE_LINE");

    const info = await inspectDocx(edited.bytes);
    expect(info.title).toBe("Updated Report Title");
    expect(info.author).toBe("Principal Eng");
    expect(info.tableCount).toBe(2);

    const textRead = await readDocx(edited.bytes);
    expect(textRead.content).toContain("Added under Metrics: 99.9% SLO");
    expect(textRead.content).toContain("| Q3 | Approved <Final> |");
    expect(textRead.content).toContain("## Appendix");
  });
});

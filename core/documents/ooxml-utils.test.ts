import { describe, expect, test } from "bun:test";
import { DocumentError } from "./types.ts";
import {
  detectDocumentFormat,
  escapeXml,
  openSafeZip,
  replaceAcrossParagraphXml,
  stripXmlControlChars,
} from "./ooxml-utils.ts";

describe("core/documents ooxml-utils safety & XML helpers", () => {
  test("detectDocumentFormat verifies magic bytes vs extensions and rejects legacy OLE2 / corrupt files", async () => {
    const { default: JSZip } = await import("jszip");

    const docxZip = new JSZip();
    docxZip.file("word/document.xml", "<w:document><w:body/></w:document>");
    const docxBytes = await docxZip.generateAsync({ type: "uint8array" });

    expect(await detectDocumentFormat("report.docx", docxBytes)).toBe("docx");
    await expect(detectDocumentFormat("misnamed.xlsx", docxBytes)).rejects.toThrow("xl/workbook.xml");
    await expect(detectDocumentFormat("fake.pdf", docxBytes)).rejects.toThrow("not a valid PDF");

    // Legacy OLE2 magic bytes
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
    await expect(detectDocumentFormat("legacy.docx", ole2)).rejects.toThrow("legacy");

    // Corrupt non-zip bytes
    const garbage = new TextEncoder().encode("not a zip archive");
    await expect(detectDocumentFormat("broken.pptx", garbage)).rejects.toThrow("OOXML ZIP");
  });

  test("escapeXml & stripXmlControlChars remove illegal XML 1.0 chars and escape special characters", () => {
    const dirty = "AT&T <Q3> \"Revenue\"\x00\x07\uFFFE '100%'\nLine2";
    expect(stripXmlControlChars(dirty)).toBe("AT&T <Q3> \"Revenue\" '100%'\nLine2");
    expect(escapeXml(dirty)).toBe("AT&amp;T &lt;Q3&gt; &quot;Revenue&quot; &apos;100%&apos;\nLine2");
  });

  test("replaceAcrossParagraphXml replaces matches split across adjacent XML runs while keeping styling", () => {
    const xml =
      `<w:p>` +
      `<w:r><w:rPr><w:b/></w:rPr><w:t>Q</w:t></w:r>` +
      `<w:r><w:t>3 Revenue</w:t></w:r>` +
      `<w:r><w:t> grew fast.</w:t></w:r>` +
      `</w:p>`;

    const res = replaceAcrossParagraphXml(xml, "w:p", "w:t", "Q3 Revenue", "Q4 & Beyond", {
      matchCase: true,
      replaceAll: true,
    });
    expect(res.replacements).toBe(1);
    expect(res.xml).toContain("<w:rPr><w:b/></w:rPr><w:t>Q4 &amp; Beyond</w:t>");
    expect(res.xml).toContain("<w:t> grew fast.</w:t>");

    // Also verify xml:space="preserve" is added when a modified segment ends with whitespace
    const spRes = replaceAcrossParagraphXml(
      `<w:p><w:r><w:t>HelloWorld</w:t></w:r></w:p>`,
      "w:p",
      "w:t",
      "HelloWorld",
      "Hello ",
    );
    expect(spRes.xml).toContain(`<w:t xml:space="preserve">Hello </w:t>`);
  });

  test("openSafeZip rejects encrypted archives and enforces zip-bomb limits", async () => {
    const { default: JSZip } = await import("jszip");

    const encZip = new JSZip();
    encZip.file("EncryptedPackage", new Uint8Array([1, 2, 3, 4]));
    const encBytes = await encZip.generateAsync({ type: "uint8array" });

    let caughtCode: string | undefined;
    try {
      await openSafeZip(encBytes, "secret.docx");
    } catch (e: unknown) {
      if (e instanceof DocumentError) caughtCode = e.code;
    }
    expect(caughtCode).toBe("ENCRYPTED");

    // Trigger total uncompressed byte cap when reading an entry
    const bigZip = new JSZip();
    bigZip.file("word/document.xml", "A".repeat(20_000));
    const bigBytes = await bigZip.generateAsync({ type: "uint8array", compression: "DEFLATE" });

    await expect(
      openSafeZip(bigBytes, "big.docx", { maxEntryBytes: 10_000 }),
    ).rejects.toThrow("limit");

    // Entry count threshold
    const manyZip = new JSZip();
    for (let i = 0; i < 6; i++) manyZip.file(`f${i}.txt`, "x");
    const manyBytes = await manyZip.generateAsync({ type: "uint8array" });
    await expect(openSafeZip(manyBytes, "many.docx", { maxEntries: 3 })).rejects.toThrow("entry count");
  });
});

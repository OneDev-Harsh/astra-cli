import { describe, expect, test } from "bun:test";
import { openSafeZip } from "./ooxml-utils.ts";
import { createPptx, editPptx, inspectPptx, readPptx } from "./pptx-engine.ts";

describe("core/documents pptx-engine", () => {
  test("creates themed multi-layout deck with charts, tables, metrics, notes and inspects/reads in true slide order", async () => {
    const created = await createPptx({
      title: "Q4 Strategy Deck",
      author: "Astra",
      footerText: "Confidential",
      theme: { preset: "corporate" },
      slides: [
        { layout: "title", title: "Q4 Platform Roadmap", subtitle: "Reliability & Velocity", notes: "Intro script" },
        { layout: "bullets", title: "Priorities", bullets: ["Ship binary staging", "Add PPTX editing"] },
        { layout: "two_column", title: "Tradeoffs", leftColumn: ["Pure JS"], rightColumn: ["Zero native deps"] },
        { layout: "table", title: "Benchmarks", table: { headers: ["Task", "Time"], rows: [["Create", "40ms"]] } },
        {
          layout: "chart",
          title: "Growth",
          chart: { type: "bar", labels: ["Q1", "Q2"], series: [{ name: "Users", values: [120, 340] }] },
        },
        {
          layout: "metrics",
          title: "KPIs",
          metrics: [{ label: "Uptime", value: "99.98%", caption: "Last 90d" }],
        },
      ],
    });

    const info = await inspectPptx(created.bytes);
    expect(info.slideCount).toBe(6);
    expect(info.title).toBe("Q4 Strategy Deck");
    expect(info.slides[0]?.title).toContain("Q4 Platform Roadmap");
    expect(info.slides[0]?.hasNotes).toBe(true);
    expect(info.slides[1]?.hasNotes).toBe(false);

    const readOut = await readPptx(created.bytes, { slides: "1-4" });
    expect(readOut.pageInfo).toBe("Slides 1-4 of 6");
    expect(readOut.content).toContain("Intro script");
    expect(readOut.content).toContain("| Task | Time |");
  });

  test("editPptx performs surgical find_replace, notes add/update, append >=10 slides true ordering, reorder, and delete with valid rels", async () => {
    const base = await createPptx({
      slides: [
        { layout: "title", title: "Q3 Launch Plan", subtitle: "Original Scope", notes: "Q3 kickoff notes" },
        { layout: "bullets", title: "Milestones", bullets: ["Q3 alpha", "Q3 beta"] },
      ],
    });

    // Append 8 more slides so slide10.xml exists — verify slide 10 sorts AFTER slide 9, never after slide 1!
    const appendOps = Array.from({ length: 8 }, (_, idx) => ({
      title: `Slide #${idx + 3}`,
      bullets: [`Detail ${idx + 3}`],
    }));

    const tenSlideDeck = await editPptx(base.bytes, [
      { op: "find_replace", find: "Q3", replace: "Q4", includeNotes: true },
      { op: "update_slide_text", slideNumber: 2, title: "Updated Milestones", bodyLines: ["M1 shipped", "M2 ready"] },
      { op: "set_speaker_notes", slideNumber: 2, notes: "Brand new speaker notes for slide 2" },
      { op: "append_slides", slides: appendOps },
    ]);

    const tenInfo = await inspectPptx(tenSlideDeck.bytes);
    expect(tenInfo.slideCount).toBe(10);
    expect(tenInfo.slides[0]?.title).toContain("Q4 Launch Plan");
    expect(tenInfo.slides[1]?.title).toBe("Updated Milestones");
    expect(tenInfo.slides[1]?.hasNotes).toBe(true);
    expect(tenInfo.slides[9]?.title).toBe("Slide #10");

    const readNotes = await readPptx(tenSlideDeck.bytes, { slides: "1-2" });
    expect(readNotes.content).toContain("Q4 kickoff notes");
    expect(readNotes.content).toContain("Brand new speaker notes for slide 2");

    // Delete slides 3..9 leaving slides 1, 2, 10, then reorder to [1, 3, 2]
    const deleted = await editPptx(tenSlideDeck.bytes, [
      { op: "delete_slides", slideNumbers: [3, 4, 5, 6, 7, 8, 9] },
    ]);
    const deletedInfo = await inspectPptx(deleted.bytes);
    expect(deletedInfo.slideCount).toBe(3);
    expect(deletedInfo.slides.map((s) => s.title)).toEqual([
      "Q4 Launch Plan",
      "Updated Milestones",
      "Slide #10",
    ]);

    // Verify presentation.xml & rels have no dangling relationship references
    const zipHandle = await openSafeZip(deleted.bytes, "deleted.pptx");
    const presXml = await zipHandle.readText("ppt/presentation.xml");
    const relsXml = await zipHandle.readText("ppt/_rels/presentation.xml.rels");
    const rIdsInPres = [...presXml.matchAll(/r:id="([^"]+)"/g)].map((m) => m[1]!);
    for (const rid of rIdsInPres) {
      expect(relsXml).toContain(`Id="${rid}"`);
    }

    const reordered = await editPptx(deleted.bytes, [{ op: "reorder_slides", newOrder: [1, 3, 2] }]);
    const reorderedInfo = await inspectPptx(reordered.bytes);
    expect(reorderedInfo.slides.map((s) => s.title)).toEqual([
      "Q4 Launch Plan",
      "Slide #10",
      "Updated Milestones",
    ]);
  });
});

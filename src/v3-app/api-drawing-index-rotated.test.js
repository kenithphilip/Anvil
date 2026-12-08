// @vitest-environment node
//
// G-4 end to end on the geometry, with no stubs: a drawing stored with
// /Rotate 90 (common for CAD exports), built with pdf-lib, read by the real
// unpdf (extractTextItems), then line blocks -> stamp -> table rows -> the
// G-3 balloon detector. This is the case the run's own _evidence gets wrong
// (SF-1), which is why G-4 builds its row boxes from the G-2 items.

import { describe, it, expect, beforeAll } from "vitest";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { extractTextItems } from "../api/_lib/docai/text_layer.js";
import { stampEvidenceOnLines } from "../api/_lib/docai/bbox-evidence.js";
import { lineBlocks, growRowsToTable, partsListArea, detectBalloons } from "../api/_lib/drawing-callouts.js";

// The viewer shows a 1000 x 700 landscape sheet. It is stored as a 700 x 1000
// portrait page turned 90 degrees clockwise, so a viewer point (vx, vy) is the
// user-space point (x = vy, y = vx), and text reads left to right in the
// viewer when it is drawn at 90 degrees in user space.
const VIEW_W = 1000;
const VIEW_H = 700;

// [text, viewer x of the left edge, viewer y of the baseline, size]
const TEXT = [
  ["1", 200, 210, 10], ["2", 300, 160, 10], ["3", 250, 330, 10],
  ["1", 100, 600, 10],                                   // a balloon on row 1's baseline
  ["1", 700, 600, 8], ["AB-1001", 730, 600, 8], ["BOLT M8", 820, 600, 8], ["2", 950, 600, 8],
  ["2", 700, 615, 8], ["AB-1002", 730, 615, 8], ["NUT M8", 820, 615, 8], ["4", 950, 615, 8],
  ["3", 700, 630, 8], ["AB-1003", 730, 630, 8], ["WASHER", 820, 630, 8], ["1", 950, 630, 8],
];

let pages;

beforeAll(async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([VIEW_H, VIEW_W]);
  for (const [text, vx, vy, size] of TEXT) page.drawText(text, { x: vy, y: vx, size, font, rotate: degrees(90) });
  page.setRotation(degrees(90));
  pages = (await extractTextItems({ bytes: Buffer.from(await doc.save()) })).raw_pages;
});

describe("G-4 geometry on a page stored with /Rotate 90", () => {
  it("boxes each parts-list row across the table and finds the balloons outside it", () => {
    expect(pages[0]).toMatchObject({ width: VIEW_W, height: VIEW_H, rotation: 90 });
    const rows = [
      { balloon_no: "1", partNumber: "AB-1001", description: "BOLT M8" },
      { balloon_no: "2", partNumber: "AB-1002", description: "NUT M8" },
      { balloon_no: "3", partNumber: "AB-1003", description: "WASHER" },
    ];
    stampEvidenceOnLines({ lines: rows }, { raw_pages: pages.map((p) => ({ ...p, blocks: lineBlocks(p) })) });
    growRowsToTable(rows, pages);

    for (const [i, r] of rows.entries()) {
      const [x0, y0, x1, y1] = r._evidence.bbox;
      expect(x0).toBeCloseTo(700, 0);          // the ITEM column
      expect(x1).toBeGreaterThan(950);         // through the QTY column
      expect(y1).toBeCloseTo(600 + 15 * i, 0); // on the row's baseline
      expect(y0).toBeLessThan(y1);
    }

    const area = partsListArea(rows, 1);
    const { callouts, coverage } = detectBalloons({ page: pages[0], labels: ["1", "2", "3"], exclude: [area] });
    expect(coverage).toBe(1);
    const at = callouts.map((c) => [c.label, Math.round(c.bbox.x0), Math.round(c.bbox.y1)]).sort();
    expect(at).toEqual([["1", 100, 600], ["1", 200, 210], ["2", 300, 160], ["3", 250, 330]]);
  });
});

// @vitest-environment node
//
// Runs in node, not jsdom: unpdf/pdf.js needs real Node APIs (see
// api-docai-text-geometry.test.js). The PDFs are built here with pdf-lib, so
// this exercises the real unpdf/pdf.js path.
//
// G-2 (docs PR #647): extractTextItems gives one box per text item, mapped
// through the page viewport, so a box lands where a viewer draws the glyphs,
// also on a page stored with /Rotate 90 or 270.

import { describe, it, expect, beforeAll } from "vitest";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { extractTextItems } from "../api/_lib/docai/text_layer.js";

const W = 400;
const H = 600;
const SIZE = 10;
const ROTATIONS = [0, 90, 180, 270];

// Where a viewer shows the user-space point (x, y) of a W x H page that is
// turned clockwise by the page rotation. Stated from the geometry, not taken
// from pdf.js, so the test does not repeat the code under test.
const VIEW = {
  0: { size: [W, H], at: (x, y) => [x, H - y] },
  90: { size: [H, W], at: (x, y) => [y, x] },
  180: { size: [W, H], at: (x, y) => [W - x, y] },
  270: { size: [H, W], at: (x, y) => [H - y, W - x] },
};

const LABELS = [
  { text: "12", x: 50, y: 500 },   // left
  { text: "7", x: 330, y: 500 },   // right, on the same baseline
  { text: "3", x: 200, y: 100 },
];

let pdfBytes;
let blankBytes;
let widthOf;

beforeAll(async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  widthOf = (s) => font.widthOfTextAtSize(s, SIZE);
  for (const rot of ROTATIONS) {
    const page = doc.addPage([W, H]);
    for (const l of LABELS) page.drawText(l.text, { x: l.x, y: l.y, size: SIZE, font });
    page.setRotation(degrees(rot));
  }
  pdfBytes = Buffer.from(await doc.save());

  const blank = await PDFDocument.create();
  blank.addPage([W, H]);
  blankBytes = Buffer.from(await blank.save());
});

// The box a viewer draws for a label: its run spans [x, x + width] along the
// baseline and [y, y + font size] up from it, in user space.
const expectedBox = (rot, l) => {
  const w = widthOf(l.text);
  const pts = [[l.x, l.y], [l.x + w, l.y], [l.x, l.y + SIZE], [l.x + w, l.y + SIZE]]
    .map(([x, y]) => VIEW[rot].at(x, y));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

describe("extractTextItems", () => {
  it("returns one page entry per page, with the rotated viewport size", async () => {
    const out = await extractTextItems({ bytes: pdfBytes });
    expect(out.source).toBe("text_layer_items");
    expect(out.raw_pages.map((p) => p.index)).toEqual([0, 1, 2, 3]);
    out.raw_pages.forEach((p, i) => {
      const rot = ROTATIONS[i];
      expect(p.rotation).toBe(rot);
      expect([p.width, p.height]).toEqual(VIEW[rot].size);
    });
  });

  it.each(ROTATIONS)("puts each box where a viewer shows it (rotation %i)", async (rot) => {
    const out = await extractTextItems({ bytes: pdfBytes });
    const page = out.raw_pages[ROTATIONS.indexOf(rot)];
    expect(page.items.map((it) => it.text).sort()).toEqual(LABELS.map((l) => l.text).sort());
    for (const l of LABELS) {
      const item = page.items.find((it) => it.text === l.text);
      const want = expectedBox(rot, l);
      item.bbox.forEach((v, k) => expect(v).toBeCloseTo(want[k], 1));
      expect(item.height).toBeCloseTo(SIZE, 1);
    }
  });

  it("keeps two numbers on one baseline at opposite sides as two narrow items", async () => {
    const out = await extractTextItems({ bytes: pdfBytes });
    const items = out.raw_pages[0].items;
    const left = items.find((it) => it.text === "12");
    const right = items.find((it) => it.text === "7");
    expect(left.bbox[2]).toBeLessThan(right.bbox[0]);
    expect(left.bbox[2] - left.bbox[0]).toBeLessThan(20);
    expect(right.bbox[2] - right.bbox[0]).toBeLessThan(20);
  });

  it("stops at maxPages", async () => {
    const out = await extractTextItems({ bytes: pdfBytes, maxPages: 2 });
    expect(out.raw_pages.map((p) => p.index)).toEqual([0, 1]);
  });

  it("returns null for non-PDF bytes, no bytes, or a PDF with no text", async () => {
    expect(await extractTextItems({ bytes: Buffer.from("not a pdf") })).toBeNull();
    expect(await extractTextItems({ bytes: null })).toBeNull();
    expect(await extractTextItems()).toBeNull();
    expect(await extractTextItems({ bytes: blankBytes })).toBeNull();
  });

  it("does not detach the caller's bytes", async () => {
    const before = pdfBytes.length;
    await extractTextItems({ bytes: pdfBytes });
    expect(pdfBytes.length).toBe(before);
    expect(pdfBytes.subarray(0, 4).toString("latin1")).toBe("%PDF");
  });
});

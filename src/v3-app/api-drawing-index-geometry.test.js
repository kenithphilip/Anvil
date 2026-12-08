// G-4 geometry helpers in drawing-callouts.js: line blocks for stamping,
// growing a matched block to the whole parts-list row, and the gun named on
// each page (docs/GUN_DRAWING_PART_HIGHLIGHT.md 3.3, 4.2 c).

import { describe, it, expect } from "vitest";
import { lineBlocks, growRowsToTable, gunsNamedOnPages, gunCheck } from "../api/_lib/drawing-callouts.js";

// Top-left origin; y grows down. h is the glyph height.
const item = (text, x0, x1, yBottom, h = 8) => ({ text, bbox: [x0, yBottom - h, x1, yBottom], height: h });

// A 3-row parts list (ITEM, PART NO, DESCRIPTION, QTY) and a balloon "1" far
// to the left on the first row's baseline.
const tablePage = () => ({
  index: 0, width: 1000, height: 700,
  items: [
    item("1", 700, 706, 600), item("AB-1001", 730, 790, 600), item("BOLT M8", 820, 870, 600), item("2", 950, 956, 600),
    item("2", 700, 706, 615), item("AB-1002", 730, 790, 615), item("NUT M8", 820, 860, 615), item("4", 950, 956, 615),
    item("3", 700, 706, 630), item("AB-1003", 730, 790, 630), item("WASHER", 820, 868, 630), item("1", 950, 956, 630),
    item("1", 100, 106, 599, 10),
  ],
});

describe("lineBlocks", () => {
  it("joins items on one baseline only across small gaps", () => {
    const texts = lineBlocks(tablePage()).map((b) => b.text);
    expect(texts).toContain("1 AB-1001");     // gap 24 = 3 glyph heights
    expect(texts).toContain("BOLT M8");       // gap 30: its own block
    // The far balloon on row 1's baseline stays out of the row (SF-2).
    expect(texts.some((t) => t.includes("AB-1001") && t.startsWith("1 1"))).toBe(false);
    expect(lineBlocks(tablePage()).find((b) => b.text === "1 AB-1001").bbox).toEqual([700, 592, 790, 600]);
  });
});

describe("growRowsToTable", () => {
  const anchored = () => [
    { balloon_no: "1", _evidence: { page: 1, bbox: [730, 592, 790, 600] } },
    { balloon_no: "2", _evidence: { page: 1, bbox: [820, 607, 860, 615] } },
    { balloon_no: "3", _evidence: { page: 1, bbox: [700, 622, 790, 630] } },
  ];

  it("grows each row over every table column, and leaves out a balloon on the same baseline", () => {
    const rows = growRowsToTable(anchored(), [tablePage()]);
    expect(rows[0]._evidence.bbox).toEqual([700, 592, 956, 600]);
    expect(rows[1]._evidence.bbox).toEqual([700, 607, 956, 615]);
    expect(rows[2]._evidence.bbox).toEqual([700, 622, 956, 630]);
  });

  it("drops the box of a stray match that shares no column with the other rows", () => {
    const page = tablePage();
    page.items.push(item("BOLT", 300, 330, 200));
    const rows = anchored();
    rows.push({ balloon_no: "4", _evidence: { page: 1, bbox: [300, 192, 330, 200] } });
    growRowsToTable(rows, [page]);
    expect(rows[3]._evidence).toBeUndefined();
    expect(rows[0]._evidence.bbox).toEqual([700, 592, 956, 600]);
  });

  it("keeps a lone row's own box", () => {
    const rows = [{ balloon_no: "1", _evidence: { page: 1, bbox: [730, 592, 790, 600] } }];
    growRowsToTable(rows, [tablePage()]);
    expect(rows[0]._evidence.bbox).toEqual([730, 592, 790, 600]);
  });
});

describe("gunsNamedOnPages and gunCheck", () => {
  const cands = [
    { gun_no: "GUN-12", codes: ["GUN-12", "ASM-7712"] },
    { gun_no: "GUN-13", codes: ["GUN-13"] },
    { gun_no: "G1", codes: ["G1"] },
  ];
  const page = (...texts) => ({ items: texts.map((text) => ({ text })) });

  it("matches whole tokens only, and by asset code too", () => {
    expect(gunsNamedOnPages([page("DRG", "GUN-12 REV A")], cands)).toEqual([["GUN-12"]]);
    expect(gunsNamedOnPages([page("ASM-7712")], cands)).toEqual([["GUN-12"]]);
    expect(gunsNamedOnPages([page("GUN-123")], cands)).toEqual([[]]);
    // Codes under 3 characters never match.
    expect(gunsNamedOnPages([page("G1")], cands)).toEqual([[]]);
  });

  it("flags a different gun, and a book of several guns", () => {
    expect(gunCheck([["GUN-13"]], "GUN-12")).toEqual({ reason: "gun_mismatch", guns: ["GUN-13"] });
    expect(gunCheck([["GUN-12"], ["GUN-13"]], "GUN-12")).toEqual({ reason: "multi_gun", guns: ["GUN-12", "GUN-13"] });
    expect(gunCheck([["GUN-12", "GUN-13"]], "GUN-12")).toBeNull();   // a note may name another gun
    expect(gunCheck([[]], "GUN-12")).toBeNull();
    expect(gunCheck([[]], "GUN-12", ["GUN-13"])).toEqual({ reason: "gun_mismatch", guns: ["GUN-13"] });
  });
});

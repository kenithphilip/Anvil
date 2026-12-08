// G-9: drawing-revisions.js (pure): the revision diff, carry-over of
// confirmations, and the drawing-vs-BOM revision check.

import { describe, it, expect } from "vitest";
import { revisionDiff, carryOver, bomCheck, normRev, sameSpot } from "../api/_lib/drawing-revisions.js";

const box = (x, y, W = 1000, H = 1000) => ({ x0: x - 5, y0: y - 5, x1: x + 5, y1: y + 5, page_width: W, page_height: H });
const row = (part_no, label, qty = null, over = {}) => ({
  id: "r-" + part_no + label, kind: "parts_list_row", part_no, part_key: part_no.replace(/[^A-Z0-9]/gi, "").toUpperCase(), label, qty, link_status: "auto", ...over,
});
const balloon = (part_no, label, x, y, over = {}) => ({
  id: "b-" + part_no + label + x, kind: "balloon", page_no: 1, part_no, part_key: part_no.replace(/[^A-Z0-9]/gi, "").toUpperCase(), label, bbox: box(x, y), link_status: "auto", ...over,
});

describe("revisionDiff (7.2)", () => {
  it("lists added, removed (with the cells that still hold it), renumbered, moved and quantity changes", () => {
    const oldC = [
      row("AB-1", "1", 2), row("AB-2", "2", 1), row("AB-3", "3", 4), row("AB-4", "4"), row("AB-9", "9", 1, { link_status: "rejected" }),
      balloon("AB-1", "1", 100, 100), balloon("AB-3", "3", 300, 300), balloon("AB-4", "4", 400, 400),
    ];
    const newC = [
      row("AB-1", "1", 2), row("AB-3", "5", 6), row("AB-4", "4"), row("AB-5", "6", 1),
      balloon("AB-1", "1", 120, 100),  // 2 % of the page: same spot
      balloon("AB-3", "5", 300, 300),  // renumbered, so not "moved" (no old balloon 5)
      balloon("AB-4", "4", 400, 480),  // 8 % of the page: moved
      balloon("AB-4", "4", 400, 490),  // a second box of the same balloon: listed once
    ];
    const d = revisionDiff({ oldCallouts: oldC, newCallouts: newC, matrix: { AB2: ["Nozzle"] } });
    expect(d.added).toEqual([{ part_no: "AB-5", labels: ["6"] }]);
    // A rejected row of the old revision was never a part of it.
    expect(d.removed).toEqual([{ part_no: "AB-2", labels: ["2"], matrix: ["Nozzle"] }]);
    expect(d.renumbered).toEqual([{ part_no: "AB-3", from: ["3"], to: ["5"] }]);
    expect(d.qty_changed).toEqual([{ part_no: "AB-3", from: 4, to: 6 }]);
    expect(d.moved).toEqual([{ part_no: "AB-4", label: "4", page_no: 1 }]);
    expect(d.counts).toEqual({ added: 1, removed: 1, renumbered: 1, moved: 1, qty_changed: 1 });
  });

  it("does not call a balloon added beside the old one a move", () => {
    const oldC = [row("AB-1", "1"), balloon("AB-1", "1", 100, 100)];
    const newC = [row("AB-1", "1"), balloon("AB-1", "1", 100, 100), balloon("AB-1", "1", 700, 700)];
    expect(revisionDiff({ oldCallouts: oldC, newCallouts: newC }).moved).toEqual([]);
  });

  it("says nothing changed between two equal revisions", () => {
    const cs = [row("AB-1", "1", 2), balloon("AB-1", "1", 100, 100)];
    expect(revisionDiff({ oldCallouts: cs, newCallouts: cs }).counts).toEqual({ added: 0, removed: 0, renumbered: 0, moved: 0, qty_changed: 0 });
  });

  it("treats another page, or a box with no page size, correctly", () => {
    const a = balloon("AB-1", "1", 100, 100);
    expect(sameSpot(a, { ...a, page_no: 2 })).toBe(false);
    expect(sameSpot(a, { ...a, bbox: { ...a.bbox, page_width: 0 } })).toBe(true);
  });
});

describe("carryOver (7.3)", () => {
  it("confirms the same part and label at the same spot, and nothing else", () => {
    const oldC = [
      balloon("AB-1", "1", 100, 100, { id: "o1", link_status: "confirmed" }),
      balloon("AB-2", "2", 200, 200, { id: "o2", link_status: "confirmed" }),
      balloon("AB-3", "3", 300, 300, { id: "o3", link_status: "rejected" }),
      row("AB-1", "1", 2, { id: "o4", link_status: "confirmed" }),
    ];
    const fresh = [
      balloon("AB-1", "1", 102, 100),                          // carried
      balloon("AB-2", "2", 200, 300),                          // moved: not carried
      balloon("AB-3", "3", 300, 300),                          // old one rejected: not carried
      balloon("AB-1", "7", 100, 100),                          // another label: not carried
      row("AB-1", "1", 2),                                      // the row carries (no spot rule)
      balloon("AB-1", "1", 100, 100, { link_status: "unlinked", part_key: null }),
    ];
    const out = carryOver(fresh, oldC);
    expect(out.map((c) => c.link_status)).toEqual(["confirmed", "auto", "auto", "auto", "confirmed", "unlinked"]);
    expect(out[0].link_detail).toEqual({ carried_from: "o1" });
    expect(out[4].link_detail.carried_from).toBe("o4");
    expect(fresh[0].link_status).toBe("auto");
  });
});

describe("bomCheck (7.4)", () => {
  it("is null when the revisions match or one is missing", () => {
    expect(normRev(" Rev. b ")).toBe("B");
    expect(bomCheck({ drawingRevision: "REV B", bomRevision: "b", rows: [], bomLines: [] })).toBeNull();
    expect(bomCheck({ drawingRevision: "B", bomRevision: null, rows: [], bomLines: [] })).toBeNull();
  });

  it("lists the parts-list difference by part key; a missing quantity is not a difference", () => {
    const rows = [
      { partNumber: "ab-1", quantity: 2 }, { partNumber: "AB-2", quantity: null }, { partNumber: "AB-3", quantity: 5 }, { partNumber: "AB-7", quantity: 1 },
    ];
    const bomLines = [{ part_no: "AB-1", qty: 2 }, { part_no: "AB-2", qty: 3 }, { part_no: "AB 3", qty: 4 }, { part_no: "AB-8", qty: 1 }];
    expect(bomCheck({ drawingRevision: "C", bomRevision: "B", rows, bomLines })).toEqual({
      drawing_revision: "C", bom_revision: "B",
      added: ["AB-7"], removed: ["AB-8"],
      qty_changed: [{ part_no: "AB 3", bom: 4, drawing: 5 }],
      counts: { added: 1, removed: 1, qty_changed: 1 },
    });
  });
});

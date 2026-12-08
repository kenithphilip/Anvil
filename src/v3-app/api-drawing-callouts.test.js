// G-3: balloon detector and link scoring (docs/GUN_DRAWING_PART_HIGHLIGHT.md,
// sections 4.3, 5.2, 5.3, 5.5).

import { describe, it, expect } from "vitest";
import {
  normLabel, partsListArea, detectBalloons, matchScore, linkStatus, linkCallouts, lowerScoreWins,
} from "../api/_lib/drawing-callouts.js";

const item = (text, x, y, h = 10) => ({ text, bbox: [x, y, x + 8, y + h], height: h });
const page = (items) => ({ index: 0, width: 1000, height: 700, items });
const labels = (r) => r.callouts.map((c) => c.label).sort();

describe("normLabel", () => {
  it("trims, uppercases and strips leading zeros", () => {
    expect(normLabel("01")).toBe("1");
    expect(normLabel("010A")).toBe("10A");
    expect(normLabel("0")).toBe("0");
    expect(normLabel("00")).toBe("0");
    expect(normLabel(" 7a ")).toBe("7A");
    expect(normLabel(null)).toBe("");
  });
});

describe("detectBalloons", () => {
  it("drops dimension text that has a different height", () => {
    const r = detectBalloons({
      page: page([item("1", 100, 100), item("2", 200, 100), item("3", 300, 100), item("25", 400, 400, 5)]),
      labels: ["1", "2", "3", "25"],
    });
    expect(labels(r)).toEqual(["1", "2", "3"]);
  });

  it("drops a label inside the parts-list area, and one within its margin", () => {
    const rows = [
      { balloon_no: "1", _evidence: { page: 1, bbox: [700, 500, 950, 512] } },
      { balloon_no: "2", _evidence: { page: 1, bbox: [700, 515, 950, 527] } },
      { balloon_no: "4", _evidence: { page: 2, bbox: [0, 0, 1000, 700] } },
    ];
    const area = partsListArea(rows, 1);
    expect(area).toEqual([700, 500, 950, 527]);
    const r = detectBalloons({
      page: page([item("2", 705, 516), item("1", 688, 495), item("4", 100, 100), item("1", 200, 100)]),
      labels: ["1", "2", "4"],
      exclude: [area, null],
    });
    // "2" sits in the table; the first "1" centres 8 units left of it, inside the 10-unit margin.
    expect(r.callouts.map((c) => [c.label, c.bbox.x0])).toEqual([["4", 100], ["1", 200]]);
  });

  it("matches labels across leading zeros and keeps the raw text", () => {
    const r = detectBalloons({ page: page([item("1", 100, 100), item("002", 200, 100)]), labels: ["01", "02"] });
    expect(labels(r)).toEqual(["1", "2"]);
    expect(r.callouts.find((c) => c.label === "2").label_raw).toBe("002");
  });

  it("drops text longer than 4 characters", () => {
    const r = detectBalloons({ page: page([item("00001", 100, 100), item("1", 200, 100)]), labels: ["1"] });
    expect(r.callouts).toHaveLength(1);
    expect(r.callouts[0].label_raw).toBe("1");
  });

  it("returns the EvidenceBbox shape, page_no and the text-layer detect score", () => {
    const r = detectBalloons({ page: { ...page([item("5", 100, 50)]), index: 2 }, labels: ["5"] });
    expect(r.callouts[0]).toMatchObject({
      page_no: 3, label: "5", source: "text_layer", detect_score: 0.9, repeated: false,
      bbox: { x0: 100, y0: 50, x1: 108, y1: 60, page_width: 1000, page_height: 700 },
    });
  });

  it("flags a label seen 3 or more times on one page as repeated", () => {
    const r = detectBalloons({
      page: page([item("5", 100, 100), item("5", 200, 100), item("5", 300, 100), item("6", 400, 100), item("6", 500, 100)]),
      labels: ["5", "6"],
    });
    expect(r.callouts.filter((c) => c.label === "5").every((c) => c.repeated)).toBe(true);
    expect(r.callouts.filter((c) => c.label === "6").some((c) => c.repeated)).toBe(false);
  });

  it("reports coverage as located labels over parts-list labels", () => {
    const r = detectBalloons({ page: page([item("1", 100, 100), item("1", 150, 100), item("3", 200, 100)]), labels: ["1", "2", "3", "4", "4"] });
    expect(r.located.sort()).toEqual(["1", "3"]);
    expect(r.coverage).toBe(0.5);
    expect(detectBalloons({ page: page([]), labels: [] }).coverage).toBe(0);
  });

  it("scores OCR at 0.9 times the block confidence, 0.5 when unknown", () => {
    const r = detectBalloons({
      page: page([{ ...item("1", 100, 100), confidence: 0.8 }, item("2", 200, 100)]),
      labels: ["1", "2"],
      source: "ocr",
    });
    expect(r.callouts.map((c) => [c.label, c.source, c.detect_score])).toEqual([["1", "ocr", 0.72], ["2", "ocr", 0.5]]);
  });
});

describe("matchScore (section 5.2)", () => {
  const sup = new Map([["OLD-1", "NEW-1"]]);
  const m = (partNo, balloonNo, bomLines, extra = {}) => matchScore({ partNo, balloonNo, bomLines, supersessionMap: sup, ...extra });

  it("1.00 when the BOM has the same balloon and the same part", () => {
    expect(m("ab1", "01", [{ part_no: "AB-1", balloon_no: "1" }])).toEqual({ score: 1, rule: "bom_balloon_and_part", conflict: false, superseded_to: null });
  });

  it("0.90 when the BOM has the part under another balloon", () => {
    expect(m("AB-1", "1", [{ part_no: "AB-1", balloon_no: "3" }])).toMatchObject({ score: 0.9, rule: "bom_part", conflict: false });
    // ...and a conflict when the BOM puts another part at this balloon.
    expect(m("AB-1", "1", [{ part_no: "AB-1", balloon_no: "3" }, { part_no: "ZZ-9", balloon_no: "1" }])).toMatchObject({ score: 0.9, conflict: true });
  });

  it("0.80 when the part reaches a BOM part through supersession, either way", () => {
    expect(m("OLD-1", "1", [{ part_no: "NEW-1", balloon_no: "1" }])).toEqual({ score: 0.8, rule: "bom_supersession", conflict: false, superseded_to: "NEW-1" });
    expect(m("NEW-1", "1", [{ part_no: "OLD-1", balloon_no: "1" }])).toMatchObject({ score: 0.8, conflict: false, superseded_to: null });
  });

  it("0.70 when the gun has no BOM and the part is in the item master", () => {
    expect(m("AB-1", "1", [], { itemPartKeys: new Set(["AB1"]) })).toMatchObject({ score: 0.7, rule: "item_master" });
    expect(m("OLD-1", "1", [], { itemPartKeys: new Set(["NEW1"]) })).toMatchObject({ score: 0.7, superseded_to: "NEW-1" });
    expect(m("AB-1", "1", [])).toMatchObject({ score: 0, rule: "no_match", conflict: false });
  });

  it("0.40 with a conflict when the BOM has the balloon with a different part", () => {
    expect(m("AB-1", "1", [{ part_no: "ZZ-9", balloon_no: "1" }])).toEqual({ score: 0.4, rule: "bom_balloon_conflict", conflict: true, superseded_to: null });
  });

  it("0.40 with a conflict when the gun's BOM lacks the part", () => {
    expect(m("AB-1", "1", [{ part_no: "ZZ-9", balloon_no: "2" }])).toMatchObject({ score: 0.4, rule: "not_in_bom", conflict: true });
  });

  it("0.00 when the row has no part number", () => {
    expect(m("", "1", [{ part_no: "AB-1", balloon_no: "1" }])).toMatchObject({ score: 0, rule: "no_part", conflict: false });
    expect(m(null, "1", [])).toMatchObject({ score: 0, rule: "no_part" });
  });
});

describe("linkStatus (section 5.3)", () => {
  it("auto at 0.85 and above with no conflict and no repeat", () => {
    expect(linkStatus(0.9)).toBe("auto");
    expect(linkStatus(0.85)).toBe("auto");
  });
  it("needs_review from 0.50 to 0.85, on any conflict, or when repeated", () => {
    expect(linkStatus(0.84)).toBe("needs_review");
    expect(linkStatus(0.5)).toBe("needs_review");
    expect(linkStatus(1, { conflict: true })).toBe("needs_review");
    expect(linkStatus(0.4, { conflict: true })).toBe("needs_review");
    expect(linkStatus(0.9, { repeated: true })).toBe("needs_review");
  });
  it("unlinked below 0.50", () => {
    expect(linkStatus(0.49)).toBe("unlinked");
    expect(linkStatus(0)).toBe("unlinked");
  });
});

describe("linkCallouts", () => {
  const rows = [
    { balloon_no: "1", partNumber: "AB-1", description: "Shank", quantity: "2", _evidence: { page: 1, bbox: [700, 500, 950, 512] } },
    { balloon_no: "2", partNumber: null, description: "Cap", quantity: 1 },
    { balloon_no: "3", partNumber: "CD-3", description: "Tip", quantity: null },
  ];
  const bomLines = [{ part_no: "AB-1", balloon_no: "1" }, { part_no: "CD-3", balloon_no: "3" }];
  const { callouts } = detectBalloons({
    page: page([item("1", 100, 100), item("2", 200, 100), item("7", 300, 100)]),
    labels: ["1", "2", "7"],
  });
  const out = linkCallouts({ callouts, partsListRows: rows, bomLines, pages: [{ index: 0, width: 1000, height: 700 }] });
  const balloon = (l) => out.find((r) => r.kind === "balloon" && r.label === l);
  const row = (l) => out.find((r) => r.kind === "parts_list_row" && r.label === l);

  it("links a clean balloon as auto with link_score = min(detect, match)", () => {
    expect(balloon("1")).toMatchObject({
      page_no: 1, part_no: "AB-1", part_key: "AB1", description: "Shank", qty: 2, source: "text_layer",
      detect_score: 0.9, match_score: 1, link_score: 0.9, link_status: "auto",
      link_detail: { rule: "bom_balloon_and_part", conflict: false, superseded_to: null, repeated: false },
    });
  });

  it("leaves a balloon unlinked when its row has no part number or no row has its label", () => {
    expect(balloon("2")).toMatchObject({ part_no: null, link_status: "unlinked", link_detail: { rule: "no_part" } });
    expect(balloon("7")).toMatchObject({ part_no: null, link_score: 0, link_status: "unlinked", link_detail: { rule: "no_row" } });
  });

  it("emits one parts_list_row per row, with its box, page and not_located", () => {
    expect(out.filter((r) => r.kind === "parts_list_row")).toHaveLength(3);
    expect(row("1")).toMatchObject({
      page_no: 1, label_raw: "1", detect_score: 1, link_status: "auto",
      bbox: { x0: 700, y0: 500, x1: 950, y1: 512, page_width: 1000, page_height: 700 },
      link_detail: { not_located: false },
    });
    expect(row("3")).toMatchObject({ page_no: null, bbox: null, qty: null, link_status: "auto", link_detail: { not_located: true } });
    expect(row("2").link_status).toBe("unlinked");
  });

  it("sends a repeated balloon to review", () => {
    const rep = detectBalloons({ page: page([item("1", 100, 100), item("1", 200, 100), item("1", 300, 100)]), labels: ["1"] });
    const r = linkCallouts({ callouts: rep.callouts, partsListRows: rows, bomLines });
    expect(r.filter((x) => x.kind === "balloon").map((x) => x.link_status)).toEqual(["needs_review", "needs_review", "needs_review"]);
  });

  it("sends a balloon to review when two rows share its number with different parts", () => {
    const dup = [...rows, { balloon_no: "01", partNumber: "XY-5" }];
    const r = linkCallouts({ callouts, partsListRows: dup, bomLines });
    expect(r.find((x) => x.kind === "balloon" && x.label === "1")).toMatchObject({ part_no: "AB-1", link_status: "needs_review", link_detail: { conflict: true } });
  });
});

describe("lowerScoreWins (section 5.5)", () => {
  it("keeps the lower match score when one file serves two guns", () => {
    const rows = [{ balloon_no: "1", partNumber: "AB-1" }];
    const { callouts } = detectBalloons({ page: page([item("1", 100, 100)]), labels: ["1"] });
    const gunA = linkCallouts({ callouts, partsListRows: rows, bomLines: [{ part_no: "AB-1", balloon_no: "1" }] });
    const gunB = linkCallouts({ callouts, partsListRows: rows, bomLines: [{ part_no: "ZZ-9", balloon_no: "1" }] });
    const merged = gunA.map((r, i) => lowerScoreWins(r, gunB[i]));
    expect(merged.map((r) => [r.kind, r.match_score, r.link_status])).toEqual([
      ["balloon", 0.4, "needs_review"],
      ["parts_list_row", 0.4, "needs_review"],
    ]);
    expect(lowerScoreWins(gunB[0], gunA[0])).toBe(gunB[0]);
  });
});

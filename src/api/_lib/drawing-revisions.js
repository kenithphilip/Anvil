// G-9: drawing revisions (docs/GUN_DRAWING_PART_HIGHLIGHT.md, section 7).
// Pure: no I/O.
//
//   revisionDiff - what a new revision changed against the one it replaced,
//                  by part_key: added, removed, renumbered, moved, qty changed.
//   carryOver    - a new callout with the same part and label as a confirmed
//                  callout of the old revision starts as confirmed. A balloon
//                  that moved does not carry over.
//   bomCheck     - the drawing's title-block revision against the BOM's, and,
//                  when they differ, the parts-list difference (computeDiff).
//                  The drawing never writes over the BOM (GD-3).

import { computeDiff } from "./bom-ingest.js";
import { normPart } from "./line-compare.js";

// "Moved": the box centre moved more than this share of the page (7.2).
export const MOVE_LIMIT = 0.05;

const live = (c) => c && c.part_key && c.link_status !== "rejected";
const centre = (b) => ({ x: (b.x0 + b.x1) / 2 / b.page_width, y: (b.y0 + b.y1) / 2 / b.page_height });
const sized = (b) => b && Number(b.page_width) > 0 && Number(b.page_height) > 0;

// Two balloons at the same spot: same page and the centre within MOVE_LIMIT.
// Without a box or a page size on either side, the spot is unknown: not moved.
export const sameSpot = (a, b) => {
  if (!sized(a?.bbox) || !sized(b?.bbox)) return true;
  if ((a.page_no ?? null) !== (b.page_no ?? null)) return false;
  const p = centre(a.bbox), q = centre(b.bbox);
  return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)) <= MOVE_LIMIT;
};

// part_key -> { part_no, labels, qty } from the parts-list rows.
const partsList = (cs) => {
  const m = new Map();
  for (const c of cs) {
    if (c.kind !== "parts_list_row" || !live(c)) continue;
    const p = m.get(c.part_key) || { part_no: c.part_no || c.part_key, labels: new Set(), qty: null };
    if (c.label) p.labels.add(c.label);
    const q = Number(c.qty);
    if (c.qty != null && Number.isFinite(q)) p.qty = (p.qty ?? 0) + q;
    m.set(c.part_key, p);
  }
  return m;
};
const sorted = (s) => [...s].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

// matrix: { part_key: [spare-matrix columns] } for this gun's row (gunCategories),
// so a removed part that a cell still holds is named with its cells.
export const revisionDiff = ({ oldCallouts = [], newCallouts = [], matrix = {} }) => {
  const was = partsList(oldCallouts);
  const now = partsList(newCallouts);
  const added = [], removed = [], renumbered = [], qty_changed = [], moved = [];
  for (const [k, p] of now) {
    const o = was.get(k);
    if (!o) { added.push({ part_no: p.part_no, labels: sorted(p.labels) }); continue; }
    const from = sorted(o.labels), to = sorted(p.labels);
    if (from.join() !== to.join()) renumbered.push({ part_no: p.part_no, from, to });
    if (o.qty != null && p.qty != null && o.qty !== p.qty) qty_changed.push({ part_no: p.part_no, from: o.qty, to: p.qty });
  }
  for (const [k, o] of was) {
    if (!now.has(k)) removed.push({ part_no: o.part_no, labels: sorted(o.labels), matrix: matrix[k] || [] });
  }
  // Moved: an old balloon's spot is empty in the new revision, and the same
  // part and label are at a new spot. A balloon added beside the old one is not a move.
  const group = (cs) => {
    const m = new Map();
    for (const c of cs) if (c.kind === "balloon" && live(c) && c.label) m.set(c.part_key + "|" + c.label, [...(m.get(c.part_key + "|" + c.label) || []), c]);
    return m;
  };
  const oldBalloons = group(oldCallouts);
  for (const [key, after] of group(newCallouts)) {
    const before = oldBalloons.get(key) || [];
    const arrived = after.find((c) => !before.some((o) => sameSpot(o, c)));
    const left = before.some((o) => !after.some((c) => sameSpot(o, c)));
    if (before.length && arrived && left) moved.push({ part_no: arrived.part_no || arrived.part_key, label: arrived.label, page_no: arrived.page_no ?? null });
  }
  const counts = { added: added.length, removed: removed.length, renumbered: renumbered.length, moved: moved.length, qty_changed: qty_changed.length };
  return { added, removed, renumbered, moved, qty_changed, counts };
};

// Returns the callouts with carried confirmations; the input is not changed.
export const carryOver = (callouts, oldCallouts) => {
  const confirmed = (oldCallouts || []).filter((o) => o.link_status === "confirmed" && o.part_key && o.label);
  return (callouts || []).map((c) => {
    if (!c.part_key || !c.label || (c.link_status !== "auto" && c.link_status !== "needs_review")) return c;
    const o = confirmed.find((x) => x.kind === c.kind && x.part_key === c.part_key && x.label === c.label
      && (c.kind !== "balloon" || sameSpot(x, c)));
    return o ? { ...c, link_status: "confirmed", link_detail: { ...(c.link_detail || {}), carried_from: o.id } } : c;
  });
};

// "Rev. B", "REV B" and "b" are one revision.
export const normRev = (s) => String(s ?? "").trim().toUpperCase().replace(/^REV(ISION)?[.:\s-]*/, "");

// rows: the drawing's parts list ({ partNumber | part_no, quantity }); bomLines:
// the gun's BOM ({ part_no, qty }). null when either revision is missing or
// they are the same.
export const bomCheck = ({ drawingRevision, bomRevision, rows = [], bomLines = [] }) => {
  const d = normRev(drawingRevision), b = normRev(bomRevision);
  if (!d || !b || d === b) return null;
  const name = new Map();
  const side = (list, pn, qty) => list.flatMap((x) => {
    const k = normPart(pn(x));
    if (!k) return [];
    if (!name.has(k)) name.set(k, String(pn(x)).trim());
    const q = Number(qty(x));
    return [{ part_no: k, qty: qty(x) == null || !Number.isFinite(q) ? null : q }];
  });
  const bom = side(bomLines, (l) => l.part_no, (l) => l.qty);
  const bomQty = new Map(bom.map((l) => [l.part_no, l.qty]));
  // A quantity missing on either side is not a difference.
  const drawing = side(rows, (r) => r.partNumber ?? r.part_no, (r) => r.quantity ?? r.qty)
    .map((l) => (l.qty == null || bomQty.get(l.part_no) == null ? { ...l, qty: bomQty.get(l.part_no) ?? null } : l));
  const diff = computeDiff(bom, drawing);
  const drawingQty = new Map(drawing.map((l) => [l.part_no, l.qty]));
  return {
    drawing_revision: drawingRevision,
    bom_revision: bomRevision,
    added: diff.added.map((k) => name.get(k)),
    removed: diff.removed.map((k) => name.get(k)),
    qty_changed: diff.changed.map((k) => ({ part_no: name.get(k), bom: bomQty.get(k), drawing: drawingQty.get(k) })),
    counts: { added: diff.counts.added, removed: diff.counts.removed, qty_changed: diff.counts.changed },
  };
};

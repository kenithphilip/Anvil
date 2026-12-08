// G-3: balloon detector and link scoring for gun assembly drawings.
// Design: docs/GUN_DRAWING_PART_HIGHLIGHT.md (PR #647), sections 4.3, 5.2, 5.3,
// 5.5 and 6.2. Pure: no IO, no DB. G-4 (index route) calls it; G-7 reuses the
// detector on OCR blocks.
//
// Page input (G-2 extractTextItems, or OCR blocks for G-7):
//   { index, width, height, items: [{ text, bbox: [x0, y0, x1, y1], height }] }
//   top-left origin, page units, rotation already applied; page_no = index + 1.
// Parts-list rows: the assembly_bom normaliser output (docai/claude.js),
//   { balloon_no, partNumber, description, quantity, _evidence? }.

import { normPart, pick, num } from "./line-compare.js";
import { resolveReplacement } from "./part-supersession.js";

const MAX_LABEL_LEN = 4;
const HEIGHT_TOLERANCE = 0.25;
const REPEAT_LIMIT = 3;
// Exclusion boxes grow by this fraction of the page's larger side, so the
// margin is the same on a text layer (points) and on OCR (pixels).
const EXCLUDE_MARGIN = 0.01;
const AUTO_MIN = 0.85;
const REVIEW_MIN = 0.5;

const round3 = (n) => Math.round(n * 1000) / 1000;

// "01" -> "1", "010A" -> "10A", "0" stays "0".
export const normLabel = (s) => String(s == null ? "" : s).trim().toUpperCase().replace(/^0+(?=.)/, "");

// Union of the parts-list row boxes on one page (section 4.3 "parts-list
// area"), or null when no row on that page has a box.
export const partsListArea = (rows, pageNo) => {
  const bs = (rows || []).map((r) => r?._evidence)
    .filter((e) => e && Number(e.page) === pageNo && Array.isArray(e.bbox))
    .map((e) => e.bbox.map(Number));
  if (!bs.length) return null;
  return [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...bs.map((b) => b[i])));
};

// Section 5.2 detect score. Text layer 0.90; OCR is 0.9 times the block
// confidence (0..1).
const detectScore = (source, confidence) => {
  if (source !== "ocr") return 0.9;
  const c = num(confidence);
  // shortcut: an OCR block with no confidence scores 0.5, so it lands in review and never auto; G-7 to measure.
  return Number.isFinite(c) ? round3(0.9 * Math.min(1, Math.max(0, c))) : 0.5;
};

// Section 4.3. Keeps an item when its normalised text is a parts-list balloon
// number, is short, sits outside every exclude box (plus margin), and its
// height is within 25 % of the most common candidate height on the page.
export const detectBalloons = ({ page, labels, exclude = [], source = "text_layer", confidenceOf = (it) => it.confidence }) => {
  const want = new Set([...(labels || [])].map(normLabel).filter(Boolean));
  const W = Number(page?.width) || 0;
  const H = Number(page?.height) || 0;
  const m = EXCLUDE_MARGIN * Math.max(W, H);
  const boxes = (exclude || []).filter(Array.isArray).map(([x0, y0, x1, y1]) => [x0 - m, y0 - m, x1 + m, y1 + m]);
  const excluded = ([x0, y0, x1, y1]) => {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return boxes.some((b) => cx >= b[0] && cx <= b[2] && cy >= b[1] && cy <= b[3]);
  };

  const cands = (page?.items || []).filter((it) => {
    const raw = String(it?.text ?? "").trim();
    return raw && raw.length <= MAX_LABEL_LEN && want.has(normLabel(raw)) && Array.isArray(it.bbox) && !excluded(it.bbox.map(Number));
  });
  const hOf = (it) => Number(it.height) || Math.abs(it.bbox[3] - it.bbox[1]);
  const near = (h, ref) => Math.abs(h - ref) <= HEIGHT_TOLERANCE * ref;
  // Most common height: the candidate height with the most others near it.
  // A tie goes to the larger height (balloon text is usually drawn larger than dimensions).
  let ref = 0, best = -1;
  for (const a of cands) {
    const h = hOf(a);
    const n = cands.filter((b) => near(hOf(b), h)).length;
    if (n > best || (n === best && h > ref)) { best = n; ref = h; }
  }
  const kept = cands.filter((it) => near(hOf(it), ref));

  const seen = new Map();
  for (const it of kept) { const l = normLabel(it.text); seen.set(l, (seen.get(l) || 0) + 1); }
  const pageNo = Number(page?.index ?? 0) + 1;
  const callouts = kept.map((it) => {
    const [x0, y0, x1, y1] = it.bbox.map(Number);
    const label = normLabel(it.text);
    return {
      page_no: pageNo,
      label,
      label_raw: String(it.text),
      bbox: { x0, y0, x1, y1, page_width: W, page_height: H },
      source,
      detect_score: detectScore(source, confidenceOf(it)),
      repeated: seen.get(label) >= REPEAT_LIMIT,
    };
  });
  const located = [...seen.keys()];
  return { callouts, coverage: want.size ? round3(located.length / want.size) : 0, located };
};

// Section 5.2 match table. bomLines are the gun's BOM lines ({ part_no,
// balloon_no }), empty when the gun has no BOM. supersessionMap is
// loadSupersessionMap's Map; itemPartKeys is a Set of normPart(item_master.part_no).
export const matchScore = ({ partNo, balloonNo, bomLines = [], supersessionMap, itemPartKeys = new Set() }) => {
  const key = normPart(partNo);
  if (!key) return { score: 0, rule: "no_part", conflict: false, superseded_to: null };
  const sup = resolveReplacement(supersessionMap, partNo);
  const superseded_to = sup.superseded ? sup.part_no : null;
  const active = normPart(sup.part_no);
  const label = normLabel(balloonNo);
  const lines = (bomLines || []).filter((l) => normPart(l?.part_no));
  const samePart = (l) => normPart(l.part_no) === key;
  const viaSup = (l) => normPart(resolveReplacement(supersessionMap, l.part_no).part_no) === active;
  const atBalloon = label ? lines.filter((l) => normLabel(l.balloon_no) === label) : [];
  // The BOM puts a different part at this balloon number.
  const conflict = atBalloon.length > 0 && !atBalloon.some((l) => samePart(l) || viaSup(l));
  const out = (score, rule, c = conflict) => ({ score, rule, conflict: c, superseded_to });

  if (atBalloon.some(samePart)) return out(1, "bom_balloon_and_part");
  if (lines.some(samePart)) return out(0.9, "bom_part");
  if (lines.some(viaSup)) return out(0.8, "bom_supersession");
  if (!lines.length) return itemPartKeys.has(key) || itemPartKeys.has(active) ? out(0.7, "item_master") : out(0, "no_match");
  if (conflict) return out(0.4, "bom_balloon_conflict");
  // Not in the table: the gun has a BOM that lacks this part. Flag it for review (GD-3), never auto.
  return out(0.4, "not_in_bom", true);
};

// Section 5.3 bands.
export const linkStatus = (linkScore, { conflict = false, repeated = false } = {}) => {
  if (conflict) return "needs_review";
  if (linkScore < REVIEW_MIN) return "unlinked";
  return linkScore >= AUTO_MIN && !repeated ? "auto" : "needs_review";
};

// Rows shaped like the drawing_callouts table (section 6.2): one per balloon
// callout, then one per parts-list row. pages ({ index, width, height }) give
// the page size for a parts-list row box.
export const linkCallouts = ({ callouts = [], partsListRows = [], bomLines = [], supersessionMap, itemPartKeys, pages = [], rowSource = "text_layer" }) => {
  const rows = (partsListRows || []).map((r) => {
    const part_no = pick(r?.partNumber, r?.part_no, r?.part_number) ?? null;
    const q = num(r?.quantity);
    return {
      r,
      label: normLabel(r?.balloon_no),
      part: { part_no, part_key: normPart(part_no) || null, description: r?.description ?? null, qty: Number.isFinite(q) ? q : null },
      match: matchScore({ partNo: part_no, balloonNo: r?.balloon_no, bomLines, supersessionMap, itemPartKeys }),
    };
  });
  const byLabel = new Map();
  for (const x of rows) if (x.label) byLabel.set(x.label, [...(byLabel.get(x.label) || []), x]);

  const build = (base, detect, match, extra = {}) => {
    const link = round3(Math.min(detect, match.score));
    return {
      ...base,
      detect_score: detect,
      match_score: match.score,
      link_score: link,
      link_status: linkStatus(link, { conflict: match.conflict, repeated: extra.repeated }),
      link_detail: { rule: match.rule, conflict: match.conflict, superseded_to: match.superseded_to, ...extra },
    };
  };
  const none = { part_no: null, part_key: null, description: null, qty: null };

  const balloons = callouts.map((c) => {
    const hits = byLabel.get(c.label) || [];
    const base = { kind: "balloon", page_no: c.page_no, label: c.label, label_raw: c.label_raw, bbox: c.bbox, source: c.source };
    if (!hits.length) return build({ ...base, ...none }, c.detect_score, { score: 0, rule: "no_row", conflict: false, superseded_to: null }, { repeated: c.repeated });
    // Two rows with one balloon number and different parts: never auto.
    const twoParts = new Set(hits.map((h) => h.part.part_key)).size > 1;
    const match = twoParts ? { ...hits[0].match, conflict: true } : hits[0].match;
    return build({ ...base, ...hits[0].part }, c.detect_score, match, { repeated: c.repeated });
  });

  const located = new Set(callouts.map((c) => c.label));
  const listRows = rows.map(({ r, label, part, match }) => {
    const ev = r?._evidence;
    const pageNo = ev?.page == null ? null : Number(ev.page);
    const size = pages.find((p) => Number(p?.index) + 1 === pageNo);
    const [x0, y0, x1, y1] = Array.isArray(ev?.bbox) ? ev.bbox.map(Number) : [];
    const bbox = size && x1 != null ? { x0, y0, x1, y1, page_width: Number(size.width), page_height: Number(size.height) } : null;
    // The parts list is the dictionary (section 4.3), so a row is read, not guessed: detect 1.00.
    return build({ kind: "parts_list_row", page_no: pageNo, label: label || null, label_raw: r?.balloon_no ?? null, bbox, source: rowSource, ...part },
      1, match, { not_located: !located.has(label) });
  });
  return [...balloons, ...listRows];
};

// Section 5.5: one file used by two guns. Link the same callouts against each
// gun's BOM, then keep the lower match score per row (rows align by index).
export const lowerScoreWins = (a, b) => (b && b.match_score < a.match_score ? b : a);

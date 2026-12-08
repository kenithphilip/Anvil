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
import { normGun } from "./gun-drawing-match.js";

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

// ---- G-4: geometry for the index route (sections 3.3, 4.2 c) ----

const unionBox = (bs) => [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...bs.map((b) => Number(b[i]))));
const itemH = (it) => Number(it.height) || Math.abs(it.bbox[3] - it.bbox[1]);
const cyOf = (b) => (Number(b[1]) + Number(b[3])) / 2;

// G-2 items joined into line blocks for stampEvidenceOnLines: the same
// baseline (centres within half a glyph height), and a gap to the next item
// of at most 3 glyph heights, so a balloon far off on the row's baseline
// stays out of the row (SF-2).
export const lineBlocks = (page, gapFactor = 3) => {
  const lines = [];
  const items = (page?.items || []).filter((it) => Array.isArray(it?.bbox) && String(it.text ?? "").trim())
    .slice().sort((a, b) => a.bbox[0] - b.bbox[0]);
  for (const it of items) {
    const b = it.bbox.map(Number);
    const h = itemH(it);
    const ln = lines.find((l) => {
      const H = Math.max(h, l.h);
      return Math.abs(l.cy - cyOf(b)) <= H / 2 && b[0] - l.bbox[2] <= gapFactor * H;
    });
    if (ln) { ln.text += " " + String(it.text).trim(); ln.bbox = unionBox([ln.bbox, b]); ln.h = Math.max(ln.h, h); }
    else lines.push({ text: String(it.text).trim(), bbox: b, cy: cyOf(b), h });
  }
  return lines.map(({ text, bbox }) => ({ text, bbox }));
};

// Grow each row's matched block (its _evidence) to the whole table row, so
// the parts-list area of 4.3 also covers the ITEM column, which holds every
// balloon number. A table column is an x span that items on the other rows'
// baselines share; text on a row's baseline outside every column (a balloon,
// a note) is left out. With 3 or more rows on a page, a row whose baseline
// shares no column with the others is a stray match and loses its box.
// shortcut: two tables side by side share baselines, so a row box spans both; fine for exclusion, wide for the G-5 highlight.
export const growRowsToTable = (rows, pages) => {
  for (const p of pages || []) {
    const pageNo = Number(p?.index) + 1;
    const located = (rows || []).filter((r) => Number(r?._evidence?.page) === pageNo && Array.isArray(r._evidence.bbox));
    if (!located.length) continue;
    const items = (p.items || []).filter((it) => Array.isArray(it?.bbox));
    const onRow = located.map((r) => {
      const [, y0, , y1] = r._evidence.bbox.map(Number);
      return items.filter((it) => cyOf(it.bbox) >= y0 && cyOf(it.bbox) <= y1);
    });
    const need = Math.max(1, Math.ceil((located.length - 1) / 2));
    const overlapX = (a, b) => a.bbox[0] <= b.bbox[2] && b.bbox[0] <= a.bbox[2];
    located.forEach((r, i) => {
      const kept = onRow[i].filter((it) => onRow.filter((o, j) => j !== i && o.some((x) => overlapX(it, x))).length >= need);
      if (kept.length) r._evidence = { page: pageNo, bbox: unionBox(kept.map((it) => it.bbox)), source: "table_row" };
      else if (located.length >= 3) delete r._evidence;
    });
  }
  return rows;
};

// Section 3.2 signal 2: the guns each page's text names, on whole tokens.
// candidates: [{ gun_no, codes: [gun_no, asset_code, drawing_no, ...] }].
// shortcut: codes under 3 characters are skipped (too many false hits); a code split across two text items is missed.
export const gunsNamedOnPages = (pages, candidates) => {
  const isWord = (ch) => /[A-Z0-9]/.test(ch || "");
  const hasToken = (text, code) => {
    const k = normGun(code);
    if (k.length < 3) return false;
    for (let i = text.indexOf(k); i >= 0; i = text.indexOf(k, i + 1)) {
      if (!isWord(text[i - 1]) && !isWord(text[i + k.length])) return true;
    }
    return false;
  };
  return (pages || []).map((p) => {
    const text = normGun((p?.items || []).map((it) => it.text).join(" "));
    return [...new Set((candidates || []).filter((c) => (c.codes || []).some((k) => hasToken(text, k))).map((c) => c.gun_no))];
  });
};

// Sections 3.3 and 3.4 at index time. multi_gun: two pages each name one,
// different, gun (a book of drawings, GD-6). gun_mismatch: the drawing names
// guns of this matrix but never its own. Otherwise null.
export const gunCheck = (perPage, gunNo, alsoNamed = []) => {
  const singles = [...new Set((perPage || []).filter((g) => g.length === 1).map((g) => g[0]))];
  if (singles.length > 1) return { reason: "multi_gun", guns: singles };
  const named = [...new Set([...(perPage || []).flat(), ...alsoNamed])];
  if (named.length && !named.some((g) => normGun(g) === normGun(gunNo))) return { reason: "gun_mismatch", guns: named };
  return null;
};

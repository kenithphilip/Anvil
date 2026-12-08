// G-8: the vision fallback for balloon boxes (docs/GUN_DRAWING_PART_HIGHLIGHT.md,
// sections 4.4 and 5.2).
//
// One Gemini call per page: the model gets the page (a one-page PDF or the
// image) and the parts-list balloon numbers, and returns a box for every
// balloon it sees. Boxes come back as box_2d [ymin, xmin, ymax, xmax] on a
// 0-1000 grid; normaliseBbox turns them into page fractions, then page units.
//
// Detect score (5.2): 0.80 when a text or OCR item with the same label sits
// inside the box, else 0.60. Both are under the 0.85 auto line, so every vision
// box goes to review.
//
// scoreVision measures the boxes against the tenant's reviewed balloons. The
// repo is public, so the golden set is the tenant's own data, never files here.

import { callGemini, parseStructuredGemini } from "./gemini.js";
import { allowedToCall, recordCall, __consts__ } from "./cost_guard.js";
import { geminiApiKey } from "./docai/gemini.js";
import { selectGeminiModel, selectGeminiFallbackModel } from "./docai/model_selector.js";
import { chunkPdf } from "./docai/pdf-chunker.js";
import { normaliseBbox } from "./docai/bbox-evidence.js";
import { normLabel } from "./drawing-callouts.js";

export const MAX_VISION_PAGES = 4;
export const VISION_AGREE = 0.8;
export const VISION_ALONE = 0.6;
// A balloon is small. A box wider or taller than this share of the page is not one.
const MAX_BOX_SIDE = 0.08;
const MIN_CALL_MS = 8000;

const SYSTEM = [
  "You read engineering assembly drawings.",
  "A balloon is a short label (a number, sometimes with a letter) inside a circle, with a leader line to a part.",
  "Return a box for every balloon on the page whose label is in the given list. A label can appear more than once.",
  "Do not return numbers from the parts list table, the title block, dimensions, notes, or revision tables.",
  "box_2d is [ymin, xmin, ymax, xmax] on a 0-1000 grid over the whole page, and it surrounds the circle.",
].join(" ");

const SCHEMA = {
  type: "object",
  properties: {
    balloons: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          box_2d: { type: "array", items: { type: "number" } },
        },
        required: ["label", "box_2d"],
      },
    },
  },
  required: ["balloons"],
};

const centreIn = (a, b) => !!(a && b)
  && (a.x0 + a.x1) / 2 >= b.x0 && (a.x0 + a.x1) / 2 <= b.x1
  && (a.y0 + a.y1) / 2 >= b.y0 && (a.y0 + a.y1) / 2 <= b.y1;
const itemBox = (it) => {
  const [x0, y0, x1, y1] = (it.bbox || []).map(Number);
  return { x0, y0, x1, y1 };
};

// box_2d on the 0-1000 grid -> a callout box in page units, or null.
export const pageBox = (box2d, W, H) => {
  if (!Array.isArray(box2d) || box2d.length < 4 || !(W > 0) || !(H > 0)) return null;
  const [ymin, xmin, ymax, xmax] = box2d.map(Number);
  // normaliseBbox passes a box with every coordinate <= 1 through as fractions; on this grid that is a speck.
  if (!(Math.max(ymin, xmin, ymax, xmax) > 1)) return null;
  const f = normaliseBbox([xmin, ymin, xmax, ymax], 1000, 1000);
  if (!f) return null;
  const [fx0, fy0, fx1, fy1] = f;
  if (!(fx1 > fx0 && fy1 > fy0) || fx1 - fx0 > MAX_BOX_SIDE || fy1 - fy0 > MAX_BOX_SIDE) return null;
  return { x0: fx0 * W, y0: fy0 * H, x1: fx1 * W, y1: fy1 * H, page_width: W, page_height: H };
};

// One model answer -> callouts for one page. items: the text and OCR items of
// that page in the same units, for the agreement check.
export const toCallouts = ({ balloons, page, labels }) => {
  const want = new Set((labels || []).map(normLabel).filter(Boolean));
  const out = [];
  for (const b of (Array.isArray(balloons) ? balloons : [])) {
    const label = normLabel(b?.label);
    if (!want.has(label)) continue;
    const bbox = pageBox(b.box_2d, Number(page.width), Number(page.height));
    if (!bbox) continue;
    const agree = (page.items || []).some((it) => normLabel(it.text) === label && centreIn(itemBox(it), bbox));
    out.push({ page_no: page.page_no, label, label_raw: String(b.label), bbox, source: "vision", detect_score: agree ? VISION_AGREE : VISION_ALONE });
  }
  return out;
};

const prompt = (labels) => "Balloon labels in this drawing's parts list: " + [...new Set(labels.map(String))].join(", ")
  + ". Return every balloon on this page with one of these labels.";

// Read balloon boxes on the given pages ({ page_no, width, height, items }),
// at most MAX_VISION_PAGES, in parallel. Checks the tenant's gemini budget
// before each call and records each call. Never throws:
// { ok, callouts, runs: [{ page, model, cost_usd, found, tokens, error }], cost_usd, error }.
export async function visionBalloons({ svc, settings, tenantId, bytes, mime, pages, labels, deadlineAt = 0 }) {
  const key = geminiApiKey(settings);
  const todo = (pages || []).slice(0, MAX_VISION_PAGES);
  if (!key) return { ok: false, callouts: [], runs: [], cost_usd: 0, error: "not_configured" };
  if (!todo.length || !labels?.length) return { ok: true, callouts: [], runs: [], cost_usd: 0, error: null };
  const isImage = String(mime || "").startsWith("image/");
  const sel = selectGeminiModel({ kind: "drawing_vision", settings });
  const fallback = selectGeminiFallbackModel({ primary: sel.model, setting: settings?.docai_gemini_fallback_model, pinned: sel.reason === "tenant_pinned" });
  const usd = __consts__?.DEFAULT_COST_USD?.gemini ?? 0.0035;

  const one = async (page) => {
    const fail = (error) => ({ run: { page: page.page_no, model: sel.model, cost_usd: 0, found: 0, error }, callouts: [] });
    try {
      if (deadlineAt && deadlineAt - Date.now() < MIN_CALL_MS) return fail("deadline");
      const guard = await allowedToCall(svc, { ...(settings || {}), tenant_id: tenantId }, "gemini");
      if (!guard.allowed) return fail("over_daily_budget");
      let block;
      if (isImage) {
        block = { type: "image", source: { type: "base64", media_type: mime, data: Buffer.from(bytes).toString("base64") } };
      } else {
        const c = await chunkPdf(bytes, { keepPages: [page.page_no], maxPagesPerChunk: 1 });
        if (!c.chunks.length) return fail("no_pages");
        block = { type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(c.chunks[0].buffer).toString("base64") } };
      }
      const resp = await callGemini({
        tenantId, apiKey: key,
        messages: [{ role: "user", content: [block, { type: "text", text: prompt(labels) }] }],
        system: [{ type: "text", text: SYSTEM }],
        model: sel.model,
        max_tokens: 8000,
        temperature: 0,
        response_schema: SCHEMA,
        thinking_level: "low",
        deadlineAt, reserveMs: 0,
        ...(fallback ? { fallback_model: fallback } : {}),
      });
      if (!resp?.ok) return fail(String(resp?.error || "provider_error").slice(0, 200));
      // shortcut: cost is cost_guard's per-call estimate; tokens are kept so the real cost can be worked out later.
      await recordCall(svc, { tenantId, adapter: "gemini", costUsd: usd });
      const parsed = parseStructuredGemini(resp.data);
      const u = resp.data?.usageMetadata || {};
      const tokens = { in: u.promptTokenCount ?? null, out: u.candidatesTokenCount ?? null };
      if (!parsed.ok) return { run: { page: page.page_no, model: resp.model || sel.model, cost_usd: usd, found: 0, tokens, error: "no_structured_output" }, callouts: [] };
      const callouts = toCallouts({ balloons: parsed.value?.balloons, page, labels });
      return { run: { page: page.page_no, model: resp.model || sel.model, cost_usd: usd, found: callouts.length, tokens }, callouts };
    } catch (err) {
      return fail(String(err?.message || err).slice(0, 200));
    }
  };

  const got = await Promise.all(todo.map(one));
  const runs = got.map((g) => g.run);
  const cost = Math.round(runs.reduce((a, r) => a + (r.cost_usd || 0), 0) * 1e4) / 1e4;
  const errors = runs.filter((r) => r.error);
  return { ok: errors.length < runs.length, callouts: got.flatMap((g) => g.callouts), runs, cost_usd: cost, error: errors[0]?.error || null };
}

// Vision boxes against reviewed balloons on the same pages. truths: confirmed
// or manual balloon callouts; negatives: rejected ones. A box matches a truth
// with the same page and label when either centre is inside the other box;
// each truth matches once.
//   tp       box on a reviewed balloon
//   fp       box with a reviewed label on that page that hits no reviewed
//            balloon (also a second box on one balloon), or a box on a rejected spot
//   unscored box with a label nobody reviewed on that page (no truth to judge by)
// shortcut: a true repeat of a reviewed label that nobody confirmed counts as fp, so precision is a floor.
export const scoreVision = (preds, truths, negatives = []) => {
  const used = new Set();
  const reviewed = new Set(truths.map((t) => t.page_no + ":" + t.label));
  const near = (a, b) => centreIn(a, b) || centreIn(b, a);
  let tp = 0, fp = 0, unscored = 0;
  for (const p of preds) {
    const i = truths.findIndex((t, j) => !used.has(j) && t.page_no === p.page_no && t.label === p.label && near(p.bbox, t.bbox));
    if (i >= 0) { used.add(i); tp++; }
    else if (reviewed.has(p.page_no + ":" + p.label) || negatives.some((n) => n.page_no === p.page_no && near(p.bbox, n.bbox))) fp++;
    else unscored++;
  }
  return { tp, fp, unscored, truths: truths.length };
};

// Totals over drawings' vision_eval, with precision and recall (null with no data).
export const sumEvals = (evals) => {
  const s = { drawings: 0, tp: 0, fp: 0, unscored: 0, truths: 0, cost_usd: 0 };
  for (const e of evals) {
    if (!e) continue;
    s.drawings++;
    for (const k of ["tp", "fp", "unscored", "truths"]) s[k] += Number(e[k]) || 0;
    s.cost_usd += Number(e.cost_usd) || 0;
  }
  s.cost_usd = Math.round(s.cost_usd * 1e4) / 1e4;
  const r3 = (n) => Math.round(n * 1000) / 1000;
  return { ...s, precision: s.tp + s.fp ? r3(s.tp / (s.tp + s.fp)) : null, recall: s.truths ? r3(s.tp / s.truths) : null };
};

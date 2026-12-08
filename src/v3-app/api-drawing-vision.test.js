// G-8: the vision reader (drawing-vision.js) and the measure-and-switch route
// (/api/spare_matrix/drawings/vision) against an in-memory Supabase shim.
// Gemini, the budget and the PDF splitter are stubbed.

import { describe, it, expect, vi, beforeEach } from "vitest";

const TENANT = "00000000-0000-0000-0000-0000000000aa";
const OTHER = "00000000-0000-0000-0000-0000000000bb";

const H = vi.hoisted(() => ({ ctx: null, tables: {}, settings: {}, gemini: null, geminiCalls: [], budgetOk: true, recorded: [], audits: [], failTable: null }));

const makeSvc = () => ({
  from(table) {
    const ds = H.tables[table] || (H.tables[table] = []);
    const filters = [];
    let mode = "select";
    let payload = null;
    let single = false;
    let slice = null;
    const hit = () => ds.filter((r) => filters.every((f) => f(r)));
    const b = {
      select: () => b,
      eq: (c, v) => { filters.push((r) => String(r[c]) === String(v)); return b; },
      in: (c, vals) => { const s = new Set(vals.map(String)); filters.push((r) => s.has(String(r[c]))); return b; },
      order: () => b,
      range: (a, z) => { slice = [a, z + 1]; return b; },
      maybeSingle: () => { single = true; return b; },
      update: (p) => { mode = "update"; payload = p; return b; },
      upsert: (p) => { mode = "upsert"; payload = p; return b; },
      then: (fn) => Promise.resolve(fn(run())),
    };
    const run = () => {
      if (H.failTable === table) return { data: null, error: { message: "column does not exist" } };
      if (mode === "update") { const rs = hit(); for (const r of rs) Object.assign(r, payload); return { data: single ? rs[0] || null : rs, error: null }; }
      if (mode === "upsert") {
        let r = ds.find((x) => x.tenant_id === payload.tenant_id);
        if (r) Object.assign(r, payload); else { r = { ...payload }; ds.push(r); }
        return { data: r, error: null };
      }
      const rs = slice ? hit().slice(...slice) : hit();
      return { data: single ? rs[0] || null : rs, error: null };
    };
    return b;
  },
  storage: { from: () => ({ download: async () => ({ data: { arrayBuffer: async () => new Uint8Array([37, 80, 68, 70]).buffer }, error: null }) }) },
});

vi.mock("../api/_lib/cors.js", () => ({
  applyCors: () => {},
  handlePreflight: () => false,
  readBody: async (req) => req._body,
  json: (res, status, body) => { res._status = status; res._json = body; return res; },
  sendError: (res, err) => { res._status = err.status || 500; res._json = { error: { message: err.message } }; return res; },
}));
vi.mock("../api/_lib/auth.js", async (importOriginal) => ({ ...(await importOriginal()), resolveContext: async () => H.ctx }));
vi.mock("../api/_lib/supabase.js", () => ({ serviceClient: () => makeSvc() }));
vi.mock("../api/_lib/audit.js", () => ({ recordAudit: async (_ctx, a) => { H.audits.push(a); }, recordEvent: async () => {} }));
vi.mock("../api/_lib/stripe-client.js", () => ({ tenantSettings: async () => H.settings }));
vi.mock("../api/_lib/docai/pdf-chunker.js", () => ({
  chunkPdf: async (_bytes, { keepPages }) => ({ chunks: [{ buffer: new Uint8Array([keepPages[0]]) }] }),
}));
vi.mock("../api/_lib/cost_guard.js", () => ({
  allowedToCall: async () => (H.budgetOk ? { allowed: true } : { allowed: false, reason: "over_daily_budget" }),
  recordCall: async (_svc, x) => { H.recorded.push(x); },
  __consts__: { DEFAULT_COST_USD: { gemini: 0.0035 } },
}));
vi.mock("../api/_lib/gemini.js", async (importOriginal) => ({
  ...(await importOriginal()),
  callGemini: async (args) => { H.geminiCalls.push(args); return H.gemini(args); },
}));
vi.mock("../api/_lib/docai/gemini.js", async (importOriginal) => ({ ...(await importOriginal()), geminiApiKey: (s) => s?.gemini_key || null }));

import { pageBox, toCallouts, scoreVision, sumEvals, visionBalloons, MAX_VISION_PAGES } from "../api/_lib/drawing-vision.js";
import visionRoute, { MIN_TRUTHS } from "../api/spare_matrix/drawings/vision.js";

// A Gemini answer: balloons keyed by page number (the stubbed one-page PDF carries it).
const answer = (byPage) => async (args) => {
  const block = args.messages[0].content[0];
  const page = block.type === "document" ? Buffer.from(block.source.data, "base64")[0] : 1;
  return { ok: true, model: "gemini-test", data: { candidates: [{ content: { parts: [{ text: JSON.stringify({ balloons: byPage[page] || [] }) }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40 } } };
};
// A balloon box on the 0-1000 grid around a point given in page fractions.
const at = (label, fx, fy) => ({ label, box_2d: [fy * 1000 - 10, fx * 1000 - 10, fy * 1000 + 10, fx * 1000 + 10] });
const box = (x0, y0, x1, y1, W = 1000, H2 = 700) => ({ x0, y0, x1, y1, page_width: W, page_height: H2 });

describe("drawing-vision helpers", () => {
  it("turns a 0-1000 box into page units and drops specks and boxes too big for a balloon", () => {
    expect(pageBox([200, 300, 220, 320], 1000, 700)).toEqual({ x0: 300, y0: 140, x1: 320, y1: 154, page_width: 1000, page_height: 700 });
    expect(pageBox([0, 0, 1, 1], 1000, 700)).toBeNull();
    expect(pageBox([100, 100, 400, 400], 1000, 700)).toBeNull();
    expect(pageBox([200, 300, 220], 1000, 700)).toBeNull();
  });

  it("keeps only parts-list labels, and scores 0.80 when a text item inside the box agrees", () => {
    const page = { page_no: 2, width: 1000, height: 1000, items: [{ text: "05", bbox: [498, 498, 502, 502] }] };
    const got = toCallouts({ page, labels: ["5", "6"], balloons: [at("5", 0.5, 0.5), at("6", 0.2, 0.2), at("99", 0.3, 0.3)] });
    expect(got.map((c) => [c.label, c.page_no, c.source, c.detect_score])).toEqual([["5", 2, "vision", 0.8], ["6", 2, "vision", 0.6]]);
  });

  it("scores boxes against reviewed balloons: tp, fp, unscored, rejected spots", () => {
    const truths = [{ page_no: 1, label: "1", bbox: box(100, 100, 110, 110) }, { page_no: 1, label: "2", bbox: box(200, 200, 210, 210) }];
    const negatives = [{ page_no: 1, label: "7", bbox: box(500, 500, 510, 510) }];
    const preds = [
      { page_no: 1, label: "1", bbox: box(98, 98, 112, 112) },   // tp
      { page_no: 1, label: "1", bbox: box(99, 99, 111, 111) },   // second box on the same balloon: fp
      { page_no: 1, label: "2", bbox: box(600, 600, 612, 612) }, // reviewed label, wrong place: fp
      { page_no: 1, label: "7", bbox: box(498, 498, 512, 512) }, // a rejected spot: fp
      { page_no: 1, label: "8", bbox: box(700, 100, 712, 112) }, // nobody reviewed 8: unscored
    ];
    expect(scoreVision(preds, truths, negatives)).toEqual({ tp: 1, fp: 3, unscored: 1, truths: 2 });
    expect(sumEvals([{ tp: 8, fp: 2, unscored: 1, truths: 10, cost_usd: 0.007 }, null, { tp: 9, fp: 0, unscored: 0, truths: 10, cost_usd: 0.0035 }]))
      .toEqual({ drawings: 2, tp: 17, fp: 2, unscored: 1, truths: 20, cost_usd: 0.0105, precision: 0.895, recall: 0.85 });
    expect(sumEvals([])).toMatchObject({ precision: null, recall: null });
  });
});

describe("visionBalloons", () => {
  beforeEach(() => { H.geminiCalls = []; H.recorded = []; H.budgetOk = true; });
  const pages = (n) => Array.from({ length: n }, (_, i) => ({ page_no: i + 1, width: 1000, height: 1000, items: [] }));

  it("needs a Gemini key", async () => {
    const r = await visionBalloons({ svc: {}, settings: {}, tenantId: TENANT, bytes: new Uint8Array([1]), mime: "application/pdf", pages: pages(1), labels: ["1"] });
    expect(r).toMatchObject({ ok: false, error: "not_configured", callouts: [] });
    expect(H.geminiCalls).toHaveLength(0);
  });

  it("sends each page as its own one-page PDF, at most four, and records each call", async () => {
    H.gemini = answer({ 1: [at("1", 0.1, 0.1)], 3: [at("2", 0.5, 0.5)] });
    const r = await visionBalloons({ svc: {}, settings: { gemini_key: "k" }, tenantId: TENANT, bytes: new Uint8Array([1]), mime: "application/pdf", pages: pages(6), labels: ["1", "2"] });
    expect(H.geminiCalls).toHaveLength(MAX_VISION_PAGES);
    expect(H.geminiCalls[0].response_schema.required).toEqual(["balloons"]);
    expect(H.geminiCalls[0].messages[0].content[1].text).toContain("1, 2");
    expect(r.callouts.map((c) => c.page_no + ":" + c.label)).toEqual(["1:1", "3:2"]);
    expect(r.runs.map((x) => x.found)).toEqual([1, 0, 1, 0]);
    expect(r.runs[0].tokens).toEqual({ in: 900, out: 40 });
    expect(r.cost_usd).toBe(0.014);
    expect(H.recorded).toHaveLength(4);
    expect(H.recorded[0]).toMatchObject({ tenantId: TENANT, adapter: "gemini" });
  });

  it("sends an image as an image, and stops at the daily budget", async () => {
    H.gemini = answer({ 1: [at("1", 0.1, 0.1)] });
    const r = await visionBalloons({ svc: {}, settings: { gemini_key: "k" }, tenantId: TENANT, bytes: new Uint8Array([1]), mime: "image/png", pages: pages(1), labels: ["1"] });
    expect(H.geminiCalls[0].messages[0].content[0]).toMatchObject({ type: "image", source: { media_type: "image/png" } });
    expect(r.callouts).toHaveLength(1);
    H.budgetOk = false;
    const r2 = await visionBalloons({ svc: {}, settings: { gemini_key: "k" }, tenantId: TENANT, bytes: new Uint8Array([1]), mime: "image/png", pages: pages(1), labels: ["1"] });
    expect(r2).toMatchObject({ ok: false, error: "over_daily_budget" });
    expect(H.geminiCalls).toHaveLength(1);
  });
});

describe("/api/spare_matrix/drawings/vision (G-8)", () => {
  const call = async (method, body = null) => {
    const res = { setHeader() {}, _status: 0, _json: null };
    await visionRoute({ method, query: {}, _body: body }, res);
    return res;
  };
  // Balloon n sits at (100n, 100) on a 1000 x 1000 page.
  const balloon = (doc, n, over = {}) => ({
    tenant_id: TENANT, document_id: doc, kind: "balloon", page_no: 1, label: String(n),
    bbox: box(100 * n - 4, 96, 100 * n + 4, 104, 1000, 1000), link_status: "confirmed", source: "text_layer", ...over,
  });
  const truthsFor = (doc, count) => Array.from({ length: count }, (_, i) => balloon(doc, i + 1));

  beforeEach(() => {
    H.ctx = { tenantId: TENANT, user: { id: "u1" }, role: "admin" };
    H.settings = { gemini_key: "k" };
    H.geminiCalls = []; H.recorded = []; H.audits = []; H.budgetOk = true; H.failTable = null;
    // Gemini finds every balloon 1..9 on page 1, plus a wrong 1.
    H.gemini = answer({ 1: [...Array.from({ length: 9 }, (_, i) => at(String(i + 1), (100 * (i + 1)) / 1000, 0.1)), at("1", 0.9, 0.9)] });
    H.tables = {
      tenant_settings: [{ tenant_id: TENANT, drawing_vision_enabled: false }],
      documents: [
        { id: "d1", tenant_id: TENANT, storage_bucket: "b", storage_path: "p", mime_type: "application/pdf", scan_status: "clean" },
        { id: "d2", tenant_id: TENANT, storage_bucket: "b", storage_path: "p", mime_type: "application/pdf", scan_status: "clean" },
      ],
      gun_drawings: [
        { id: "w1", tenant_id: TENANT, gun_no: "G1", kind: "drawing_2d", format: "pdf", document_id: "d1", status: "committed", original_filename: "g1.pdf", vision_eval: null },
        // A second gun on the same file: one golden drawing per file.
        { id: "w2", tenant_id: TENANT, gun_no: "G2", kind: "drawing_2d", format: "pdf", document_id: "d1", status: "committed", original_filename: "g1.pdf", vision_eval: null },
        { id: "w3", tenant_id: TENANT, gun_no: "G3", kind: "drawing_2d", format: "pdf", document_id: "d2", status: "committed", original_filename: "g3.pdf", vision_eval: null },
        { id: "w9", tenant_id: OTHER, gun_no: "G9", kind: "drawing_2d", format: "pdf", document_id: "d9", status: "committed", original_filename: "x.pdf", vision_eval: null },
      ],
      drawing_callouts: [
        ...truthsFor("d1", 5),
        balloon("d1", 6, { link_status: "auto" }),                       // not reviewed
        balloon("d1", 7, { source: "vision" }),                           // confirmed vision box: not truth
        // The parts list: balloons 1 to 8.
        ...Array.from({ length: 8 }, (_, i) => ({ tenant_id: TENANT, document_id: "d1", kind: "parts_list_row", page_no: 1, label: String(i + 1), bbox: box(900, i, 990, i + 1, 1000, 1000), link_status: "auto", source: "text_layer" })),
        balloon("d2", 1, { link_status: "auto" }),                        // d2 has no reviewed balloon
        ...truthsFor("d9", 3).map((c) => ({ ...c, tenant_id: OTHER })),
      ],
    };
  });

  it("lists the golden set: files with reviewed balloons, one drawing per file, this tenant only", async () => {
    const res = await call("GET");
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ enabled: false, min_truths: MIN_TRUTHS, summary: { drawings: 0, truths: 0, precision: null } });
    expect(res._json.drawings.map((d) => [d.id, d.truths])).toEqual([["w1", 5]]);
  });

  it("reads every reviewed balloon past Supabase's 1000-row page", async () => {
    H.tables.drawing_callouts.push(...Array.from({ length: 1200 }, (_, i) => ({ ...balloon("d1", 1), id: "c" + i })));
    const res = await call("GET");
    expect(res._json.drawings.map((d) => [d.id, d.truths])).toEqual([["w1", 1205]]);
  });

  it("measures one drawing on its reviewed pages and saves the counts", async () => {
    const res = await call("POST", { id: "w1" });
    expect(res._status).toBe(200);
    // Labels 1..8 from the parts list (9 is dropped). 1..5 are reviewed: tp. 6 (auto), 7 (a confirmed
    // vision box is not truth) and 8 have no truth: unscored. The second box for 1 is fp.
    expect(res._json.vision_eval).toMatchObject({ tp: 5, fp: 1, unscored: 3, truths: 5, pages: [1], model: "gemini-test", cost_usd: 0.0035 });
    expect(H.geminiCalls).toHaveLength(1);
    expect(H.geminiCalls[0].messages[0].content[1].text).toContain(": 1, 2, 3, 4, 5, 6, 7, 8.");
    expect(H.tables.gun_drawings.find((d) => d.id === "w1").vision_eval.tp).toBe(5);
    expect(H.audits.at(-1)).toMatchObject({ action: "gun_drawing_vision_measure", objectId: "w1" });
  });

  it("scores with every label when the file has no parts-list rows", async () => {
    H.tables.drawing_callouts = H.tables.drawing_callouts.filter((c) => c.kind !== "parts_list_row");
    const res = await call("POST", { id: "w1" });
    // Labels 1..5: the wrong 1 at (0.9, 0.9) is a second box for a reviewed label.
    expect(res._json.vision_eval).toMatchObject({ tp: 5, fp: 1, unscored: 0, truths: 5 });
  });

  it("refuses a drawing with no reviewed balloons, another tenant's drawing, and a non-admin", async () => {
    expect((await call("POST", { id: "w3" }))._status).toBe(400);
    expect((await call("POST", { id: "w9" }))._status).toBe(404);
    H.ctx = { ...H.ctx, role: "design_engineer" };
    expect((await call("POST", { id: "w1" }))._status).toBe(403);
    expect((await call("POST", { enabled: true }))._status).toBe(403);
    expect(H.geminiCalls).toHaveLength(0);
  });

  it("turns on only after a measurement over MIN_TRUTHS reviewed balloons; turns off at any time", async () => {
    let res = await call("POST", { enabled: true });
    expect(res._status).toBe(400);
    expect(res._json.error.code).toBe("NOT_MEASURED");
    H.tables.drawing_callouts.push(...truthsFor("d1", MIN_TRUTHS).slice(5).map((c) => ({ ...c, label: "x" + c.label })));
    await call("POST", { id: "w1" });
    res = await call("POST", { enabled: true });
    expect(res._status).toBe(200);
    expect(res._json.enabled).toBe(true);
    expect(H.tables.tenant_settings[0].drawing_vision_enabled).toBe(true);
    expect(H.audits.at(-1)).toMatchObject({ action: "drawing_vision_toggle", after: { enabled: true, truths: MIN_TRUTHS } });
    res = await call("POST", { enabled: false });
    expect(res._json.enabled).toBe(false);
  });

  it("returns NEEDS_MIGRATION before migration 277", async () => {
    H.failTable = "tenant_settings";
    const res = await call("GET");
    expect(res._status).toBe(409);
    expect(res._json.error.code).toBe("NEEDS_MIGRATION");
  });
});

// G-4: POST /api/spare_matrix/drawings/index and GET .../callouts against an
// in-memory Supabase shim. The REAL requireAction gate, stamper, detector and
// linker run; the LLM pipeline, the PDF readers and storage are stubbed.

import { describe, it, expect, vi, beforeEach } from "vitest";

const TENANT = "00000000-0000-0000-0000-0000000000aa";
const OTHER = "00000000-0000-0000-0000-0000000000bb";
const USER = "00000000-0000-0000-0000-0000000000cc";

const H = vi.hoisted(() => ({
  ctx: null, tables: {}, pages: [], pageCount: 1, extract: null, runs: 0, runParams: null,
  // G-7 OCR stubs: the pages each call returns, the calls, the budget.
  ocrPages: () => [], ocrCalls: [], ocrError: null, budgetOk: true, recorded: [], chunked: null,
  // G-8 vision stubs: tenant settings, the Gemini answer, the calls.
  settings: {}, gemini: null, geminiCalls: [],
  audits: [],
}));

const makeSvc = () => ({
  from(table) {
    const ds = H.tables[table] || (H.tables[table] = []);
    const filters = [];
    let mode = "select";
    let payload = null;
    let single = false;
    const hit = () => ds.filter((r) => filters.every((f) => f(r)));
    const b = {
      select: () => b,
      eq: (c, v) => { filters.push((r) => String(r[c]) === String(v)); return b; },
      neq: (c, v) => { filters.push((r) => String(r[c]) !== String(v)); return b; },
      in: (c, vals) => { const s = new Set(vals.map(String)); filters.push((r) => s.has(String(r[c]))); return b; },
      not: () => b,
      order: () => b,
      maybeSingle: () => { single = true; return b; },
      single: () => { single = true; return b; },
      update: (p) => { mode = "update"; payload = p; return b; },
      insert: (p) => { mode = "insert"; payload = p; return b; },
      delete: () => { mode = "delete"; return b; },
      then: (fn) => Promise.resolve(fn(run())),
    };
    const run = () => {
      if (mode === "update") { const rs = hit(); for (const r of rs) Object.assign(r, payload); return { data: single ? rs[0] || null : rs, error: null }; }
      if (mode === "insert") {
        const arr = (Array.isArray(payload) ? payload : [payload]).map((r, i) => ({ id: table + "-" + (ds.length + i + 1), ...r }));
        ds.push(...arr);
        return { data: single ? arr[0] : arr, error: null };
      }
      if (mode === "delete") { for (const r of hit()) ds.splice(ds.indexOf(r), 1); return { data: null, error: null }; }
      const rs = hit();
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
vi.mock("../api/_lib/docai/run.js", () => ({
  // The real pipeline stores its run; the index reuses it on a re-index.
  runExtractionPipeline: async (params) => {
    H.runs++;
    H.runParams = params;
    H.tables.extraction_runs.push({ id: H.extract.runId, tenant_id: H.ctx.tenantId, normalized_extract: H.extract.normalized });
    return H.extract;
  },
}));
vi.mock("../api/_lib/docai/text_layer.js", () => ({
  extractTextItems: async () => (H.pages.length ? { raw_pages: H.pages, source: "text_layer_items" } : null),
}));
vi.mock("../api/_lib/docai/pdf-chunker.js", () => ({
  probePdfPageCount: async () => H.pageCount,
  chunkPdf: async (_bytes, { keepPages }) => { H.chunked = keepPages; return { chunks: [{ buffer: new Uint8Array([1]) }] }; },
}));
vi.mock("../api/_lib/mistral.js", () => ({
  ocrDocument: async ({ mimeType, opts }) => {
    const pages = H.chunked;
    H.ocrCalls.push({ mimeType, blocks: opts?.blocks, pages });
    H.chunked = null;
    if (H.ocrError) throw new Error(H.ocrError);
    return { pages: H.ocrPages(pages), model: "ocr-test" };
  },
}));
vi.mock("../api/_lib/cost_guard.js", async (importOriginal) => ({
  mistralOcrCostUsd: (await importOriginal()).mistralOcrCostUsd,
  allowedToCall: async () => (H.budgetOk ? { allowed: true } : { allowed: false, reason: "over_daily_budget" }),
  recordCall: async (_svc, x) => { H.recorded.push(x); },
  __consts__: { DEFAULT_COST_USD: { gemini: 0.0035 } },
}));
vi.mock("../api/_lib/gemini.js", async (importOriginal) => ({
  ...(await importOriginal()),
  callGemini: async (args) => { H.geminiCalls.push(args); return H.gemini(args); },
}));
vi.mock("../api/_lib/docai/gemini.js", async (importOriginal) => ({ ...(await importOriginal()), geminiApiKey: (s) => s?.gemini_key || null }));

import indexRoute from "../api/spare_matrix/drawings/index.js";
import calloutsRoute from "../api/spare_matrix/drawings/callouts.js";
import { SERVER_ACTIONS } from "../api/_lib/auth.js";
import { ACTIONS } from "./lib/rbac";

const post = async (body) => {
  const res = { setHeader() {}, _status: 0, _json: null };
  await indexRoute({ method: "POST", query: {}, _body: body }, res);
  return res;
};
const get = async (query) => {
  const res = { setHeader() {}, _status: 0, _json: null };
  await calloutsRoute({ method: "GET", query, _body: null }, res);
  return res;
};

const item = (text, x0, x1, yBottom, h = 8) => ({ text, bbox: [x0, yBottom - h, x1, yBottom], height: h });
// Balloons 1, 2, 3 on the drawing (one "1" on row 1's baseline, far left), a
// 3-row parts list at the bottom right, and the gun number in the title block.
const drawingPage = (gunText = "GUN-12") => ({
  index: 0, width: 1000, height: 700, rotation: 0,
  items: [
    item("1", 200, 206, 210, 10), item("2", 300, 306, 160, 10), item("3", 250, 256, 330, 10), item("1", 100, 106, 599, 10),
    item("1", 700, 706, 600), item("AB-1001", 730, 790, 600), item("BOLT M8", 820, 870, 600), item("2", 950, 956, 600),
    item("2", 700, 706, 615), item("AB-1002", 730, 790, 615), item("NUT M8", 820, 860, 615), item("4", 950, 956, 615),
    item("3", 700, 706, 630), item("AB-1003", 730, 790, 630), item("WASHER", 820, 868, 630), item("1", 950, 956, 630),
    item(gunText, 850, 900, 680),
  ],
});
const extract = () => ({
  runId: "run-1", status: "ok", statusReason: "ok", costSummary: { total_usd: 0.022 },
  normalized: {
    title_block: { drawing_no: "DRG-1", revision: "B", asset_code: null, title: "GUN ASSEMBLY" },
    lines: [
      { balloon_no: "1", partNumber: "AB-1001", description: "BOLT M8", quantity: 2, _evidence: { page: 1, bbox: [0, 0, 1000, 10] } },
      { balloon_no: "2", partNumber: "AB-1002", description: "NUT M8", quantity: 4 },
      { balloon_no: "3", partNumber: "AB-1003", description: "WASHER", quantity: 1 },
    ],
  },
});

const seed = () => {
  H.ctx = { tenantId: TENANT, user: { id: USER }, role: "design_engineer" };
  H.pages = [drawingPage()];
  H.pageCount = 1;
  H.extract = extract();
  H.runs = 0;
  H.runParams = null;
  H.ocrPages = () => [];
  H.ocrCalls = [];
  H.ocrError = null;
  H.budgetOk = true;
  H.recorded = [];
  H.chunked = null;
  H.settings = {};
  H.gemini = null;
  H.geminiCalls = [];
  H.audits = [];
  H.tables = {
    spare_matrix_rows: [
      { id: "g1", tenant_id: TENANT, matrix_id: "m1", gun_no: "GUN-12", bom_asset_id: "a1" },
      { id: "g2", tenant_id: TENANT, matrix_id: "m1", gun_no: "GUN-13", bom_asset_id: "a2" },
    ],
    bom_assets: [
      { id: "a1", tenant_id: TENANT, asset_code: "GUN-12", drawing_no: null },
      { id: "a2", tenant_id: TENANT, asset_code: "GUN-13", drawing_no: null },
    ],
    bom_lines: [
      { tenant_id: TENANT, asset_id: "a1", part_no: "AB-1001", balloon_no: "1" },
      { tenant_id: TENANT, asset_id: "a1", part_no: "AB-1002", balloon_no: "2" },
      { tenant_id: TENANT, asset_id: "a1", part_no: "AB-1003", balloon_no: "3" },
      { tenant_id: TENANT, asset_id: "a2", part_no: "AB-1001", balloon_no: "1" },
    ],
    documents: [
      { id: "d1", tenant_id: TENANT, storage_bucket: "b", storage_path: "p", mime_type: "application/pdf", filename: "GUN-12.pdf", scan_status: "clean" },
    ],
    gun_drawings: [
      { id: "w1", tenant_id: TENANT, matrix_id: "m1", row_id: "g1", gun_no: "GUN-12", kind: "drawing_2d", format: "pdf", document_id: "d1",
        status: "committed", match_status: "matched", bom_asset_id: "a1", extraction_run_id: null, index_status: "not_indexed", index_detail: {} },
    ],
    extraction_runs: [],
    drawing_callouts: [],
    item_master: [],
  };
};
beforeEach(seed);

const callouts = () => H.tables.drawing_callouts;
const drawing = (id = "w1") => H.tables.gun_drawings.find((r) => r.id === id);

describe("drawing.index action", () => {
  it("is design roles + admin, the same in both lists", () => {
    expect([...SERVER_ACTIONS["drawing.index"]].sort()).toEqual([...ACTIONS["drawing.index"]].sort());
    expect([...SERVER_ACTIONS["drawing.index"]].sort()).toEqual(["admin", "design_engineer", "design_manager"]);
  });

  it("refuses a sales role", async () => {
    H.ctx.role = "sales_engineer";
    const res = await post({ id: "w1" });
    expect(res._status).toBe(403);
    expect(H.runs).toBe(0);
  });
});

describe("POST /spare_matrix/drawings/index (full)", () => {
  it("reads the parts list, finds the balloons, links them, and marks the drawing indexed", async () => {
    const res = await post({ id: "w1" });
    expect(res._json).toMatchObject({ index_status: "indexed" });
    expect(res._status).toBe(200);
    const d = drawing();
    expect(d).toMatchObject({ index_status: "indexed", extraction_run_id: "run-1", drawing_no: "DRG-1", revision: "B" });
    expect(d.index_detail).toMatchObject({ rows: 3, rows_located: 3, labels: 3, located: 3, coverage: 1, reasons: [], cost_usd: 0.022 });

    const balloons = callouts().filter((c) => c.kind === "balloon");
    // Four balloons: the far-left "1" on row 1's baseline counts; the table's
    // ITEM and QTY cells do not.
    expect(balloons.map((c) => c.label).sort()).toEqual(["1", "1", "2", "3"]);
    expect(balloons.every((c) => c.bbox.x1 < 690)).toBe(true);
    expect(balloons.every((c) => c.link_status === "auto" && c.part_key)).toBe(true);
    expect(balloons.find((c) => c.label === "2")).toMatchObject({ part_no: "AB-1002", detect_score: 0.9, match_score: 1, tenant_id: TENANT, document_id: "d1" });

    // Parts-list rows: the box is the whole table row, not the run's own _evidence.
    const row1 = callouts().find((c) => c.kind === "parts_list_row" && c.label === "1");
    expect(row1.bbox).toEqual({ x0: 700, y0: 592, x1: 956, y1: 600, page_width: 1000, page_height: 700 });
    expect(row1.link_detail.bom_asset_id).toBe("a1");
  });

  it("re-index reuses the run, keeps a confirmed callout and replaces the rest", async () => {
    await post({ id: "w1" });
    const c = callouts().find((x) => x.kind === "balloon" && x.label === "2");
    c.link_status = "confirmed";
    const before = callouts().length;
    const res = await post({ id: "w1" });
    expect(res._status).toBe(200);
    expect(H.runs).toBe(1);
    expect(drawing().index_detail.run_reused).toBe(true);
    expect(callouts().length).toBe(before);
    expect(callouts().filter((x) => x.kind === "balloon" && x.label === "2")).toHaveLength(1);
    expect(callouts().find((x) => x.kind === "balloon" && x.label === "2").link_status).toBe("confirmed");
  });

  it("reread runs the extraction again", async () => {
    await post({ id: "w1" });
    await post({ id: "w1", reread: true });
    expect(H.runs).toBe(2);
  });

  it("flags a BOM conflict for review", async () => {
    H.tables.bom_lines.find((l) => l.balloon_no === "2" && l.asset_id === "a1").part_no = "ZZ-9";
    const res = await post({ id: "w1" });
    expect(res._json.index_status).toBe("needs_review");
    expect(callouts().find((c) => c.kind === "balloon" && c.label === "2")).toMatchObject({ link_status: "needs_review", match_score: 0.4 });
  });

  it("links against every gun that uses the file; the lower score wins", async () => {
    H.tables.gun_drawings.push({ id: "w2", tenant_id: TENANT, matrix_id: "m1", row_id: "g2", gun_no: "GUN-13", kind: "drawing_2d",
      format: "pdf", document_id: "d1", status: "committed", bom_asset_id: "a2", index_status: "not_indexed", index_detail: {} });
    await post({ id: "w1" });
    // GUN-13's BOM has only part 1: parts 2 and 3 are not in it.
    expect(callouts().find((c) => c.kind === "balloon" && c.label === "3")).toMatchObject({ link_status: "needs_review", match_score: 0.4 });
    expect(callouts().find((c) => c.kind === "balloon" && c.label === "2" )).toMatchObject({ link_status: "needs_review" });
  });

  it("flags a title block that names another gun", async () => {
    H.pages = [drawingPage("GUN-13")];
    const res = await post({ id: "w1" });
    expect(res._json.index_status).toBe("needs_review");
    expect(drawing().index_detail).toMatchObject({ reasons: ["gun_mismatch"], guns: ["GUN-13"] });
  });

  it("refuses an unscanned or quarantined file", async () => {
    H.tables.documents[0].scan_status = "pending";
    expect((await post({ id: "w1" }))._json.error.code).toBe("DOCUMENT_NOT_SCANNED");
    H.tables.documents[0].scan_status = "quarantined";
    const res = await post({ id: "w1" });
    expect(res._status).toBe(409);
    expect(res._json.error.code).toBe("DOCUMENT_QUARANTINED");
    expect(H.runs).toBe(0);
  });

  it("stops before the LLM when migration 275 is missing", async () => {
    delete drawing().index_status;
    const res = await post({ id: "w1" });
    expect(res._status).toBe(409);
    expect(res._json.error.code).toBe("NEEDS_MIGRATION");
    expect(H.runs).toBe(0);
  });

  it("marks DXF files and books over 40 pages as unsupported, before any paid call", async () => {
    drawing().format = "dxf";
    expect((await post({ id: "w1" }))._json.index_detail).toEqual({ reason: "format", format: "dxf" });
    drawing().format = "pdf";
    H.pageCount = 41;
    expect((await post({ id: "w1" }))._json).toMatchObject({ index_status: "unsupported", index_detail: { reason: "too_many_pages" } });
    expect(H.runs).toBe(0);
    expect(H.ocrCalls).toEqual([]);
  });

  it("records a failure when the drawing has no parts list", async () => {
    H.extract = { runId: "run-2", status: "failed", statusReason: "non_drawing", normalized: { lines: [] } };
    const res = await post({ id: "w1" });
    expect(res._json.index_status).toBe("failed");
    expect(drawing()).toMatchObject({ index_status: "failed", extraction_run_id: "run-2" });
    expect(drawing().index_detail).toMatchObject({ reason: "no_parts_list", run_status: "non_drawing" });
  });

  it("needs a committed drawing of this tenant", async () => {
    drawing().status = "staged";
    expect((await post({ id: "w1" }))._status).toBe(400);
    drawing().tenant_id = OTHER;
    expect((await post({ id: "w1" }))._status).toBe(404);
  });
});

describe("POST /spare_matrix/drawings/index (identify)", () => {
  beforeEach(() => {
    H.tables.gun_drawings.push({ id: "s1", tenant_id: TENANT, matrix_id: "m1", row_id: null, gun_no: null, kind: "drawing_2d", format: "pdf",
      document_id: "d1", status: "staged", match_status: "unmatched", match_detail: { filename: "scan001.pdf" } });
    H.pages = [drawingPage("GUN-13")];
  });

  it("sets the gun named in the title block", async () => {
    const res = await post({ id: "s1", mode: "identify" });
    expect(res._json.found).toEqual(["GUN-13"]);
    expect(drawing("s1")).toMatchObject({ gun_no: "GUN-13", row_id: "g2", match_status: "matched" });
    expect(drawing("s1").match_detail).toMatchObject({ source: "title_block_text", filename: "scan001.pdf" });
    expect(H.runs).toBe(0);
  });

  it("makes it a duplicate when that gun already has a committed drawing", async () => {
    H.tables.gun_drawings.push({ id: "c13", tenant_id: TENANT, matrix_id: "m1", gun_no: "GUN-13", kind: "drawing_2d", status: "committed", document_id: "d9" });
    await post({ id: "s1", mode: "identify" });
    expect(drawing("s1")).toMatchObject({ match_status: "duplicate" });
    expect(drawing("s1").match_detail).toMatchObject({ committed_id: "c13", reason: "committed_exists" });
  });

  it("lists the candidates when several guns are named, and changes nothing when none is", async () => {
    H.pages = [{ ...drawingPage("GUN-13"), items: [...drawingPage("GUN-13").items, item("GUN-12", 850, 900, 690)] }];
    await post({ id: "s1", mode: "identify" });
    expect(drawing("s1")).toMatchObject({ match_status: "ambiguous", gun_no: null });
    expect(drawing("s1").match_detail.candidates.sort()).toEqual(["GUN-12", "GUN-13"]);

    drawing("s1").match_status = "unmatched";
    H.pages = [drawingPage("NONE")];
    const res = await post({ id: "s1", mode: "identify" });
    expect(res._json.found).toEqual([]);
    expect(drawing("s1").match_status).toBe("unmatched");
  });

  it("works on unclear staged PDFs only", async () => {
    drawing("s1").match_status = "matched";
    expect((await post({ id: "s1", mode: "identify" }))._status).toBe(400);
  });
});

// G-7: the same drawing as OCR sees it, at twice the size (pixels). Balloons
// are text blocks; the parts list and the title block are table blocks.
const ocrBlock = (text, x0, y0, x1, y1, type = "text", confidence = 0.97) => ({ text, bbox: [x0, y0, x1, y1], type, confidence });
const ocrDrawingPage = (index = 0, gun = "GUN-12", balloons = true) => ({
  index, width: 2000, height: 1400,
  blocks: [
    ...(balloons ? [ocrBlock("1", 400, 400, 412, 420), ocrBlock("2", 600, 300, 612, 320), ocrBlock("3", 500, 640, 512, 660)] : []),
    ocrBlock("| 1 | AB-1001 | BOLT M8 | 2 |\n| 2 | AB-1002 | NUT M8 | 4 |\n| 3 | AB-1003 | WASHER | 1 |", 1400, 1180, 1912, 1260, "table"),
    ocrBlock(gun, 1700, 1340, 1800, 1360, "table"),
  ],
});
const balloons = () => callouts().filter((c) => c.kind === "balloon");

describe("POST /spare_matrix/drawings/index (G-7 OCR)", () => {
  it("indexes a scanned PDF through one OCR call, and the run reads that text", async () => {
    H.pages = [];
    H.ocrPages = (pageNos) => pageNos.map((n) => ocrDrawingPage(n - 1));
    const res = await post({ id: "w1" });
    expect(res._json.index_status).toBe("indexed");
    expect(H.ocrCalls).toEqual([{ mimeType: "application/pdf", blocks: true, pages: [1] }]);
    expect(H.runParams.hints.bodyText).toContain("AB-1002");
    expect(H.runParams.sourceType).toBe("pdf");
    // Balloons from OCR blocks, in OCR pixels; the table's own numbers are not balloons.
    expect(balloons().map((c) => c.label).sort()).toEqual(["1", "2", "3"]);
    expect(balloons().every((c) => c.source === "ocr" && c.link_status === "auto")).toBe(true);
    expect(balloons().find((c) => c.label === "2").bbox).toEqual({ x0: 600, y0: 300, x1: 612, y1: 320, page_width: 2000, page_height: 1400 });
    expect(drawing().index_detail).toMatchObject({
      source: "ocr", coverage: 1, cost_usd: 0.026,
      ocr: [{ pages: [1], cost_usd: 0.004, model: "ocr-test" }],
    });
    expect(H.recorded).toEqual([{ tenantId: TENANT, adapter: "mistral_ocr", costUsd: 0.004 }]);
  });

  it("indexes an image the same way", async () => {
    drawing().format = "image";
    H.tables.documents[0].mime_type = "image/png";
    H.ocrPages = () => [ocrDrawingPage(0)];
    const res = await post({ id: "w1" });
    expect(res._json.index_status).toBe("indexed");
    expect(H.ocrCalls).toEqual([{ mimeType: "image/png", blocks: true, pages: null }]);
    expect(H.runParams).toMatchObject({ sourceType: "image", mime: "image/png" });
    expect(balloons()).toHaveLength(3);
  });

  it("fails without an LLM call when OCR fails or the OCR budget is spent", async () => {
    H.pages = [];
    H.ocrError = "Mistral API key not set";
    let res = await post({ id: "w1" });
    expect(res._json).toMatchObject({ index_status: "failed", index_detail: { reason: "ocr_failed", message: "Mistral API key not set" } });
    H.ocrError = null;
    H.budgetOk = false;
    res = await post({ id: "w1" });
    expect(res._json.index_detail).toMatchObject({ reason: "ocr_failed", message: "over_daily_budget" });
    expect(H.ocrCalls).toHaveLength(1);
    expect(H.runs).toBe(0);
  });

  it("OCRs a text page whose balloons are not text, and adds them in page units", async () => {
    // CAD SHX: the parts list is text, the balloons are drawn as lines.
    H.pages = [{ ...drawingPage(), items: drawingPage().items.slice(4) }];
    H.ocrPages = (pageNos) => pageNos.map((n) => ocrDrawingPage(n - 1));
    const res = await post({ id: "w1" });
    expect(H.runs).toBe(1);
    expect(H.ocrCalls).toEqual([{ mimeType: "application/pdf", blocks: true, pages: [1] }]);
    expect(H.runParams.hints).toEqual({});
    expect(balloons().map((c) => c.label).sort()).toEqual(["1", "2", "3"]);
    // OCR pixels scaled to the text layer's page (1000 x 700).
    expect(balloons().find((c) => c.label === "2").bbox).toEqual({ x0: 300, y0: 150, x1: 306, y1: 160, page_width: 1000, page_height: 700 });
    expect(res._json.index_detail).toMatchObject({ source: "text_layer+ocr", coverage: 1, low_coverage_pages: [] });
  });

  it("keeps the text-layer balloons and adds only the labels OCR found that the text missed", async () => {
    // Text layer finds balloon 1 only; OCR finds 1, 2, 3.
    const items = drawingPage().items;
    H.pages = [{ ...drawingPage(), items: [items[0], ...items.slice(4)] }];
    H.ocrPages = (pageNos) => pageNos.map((n) => ocrDrawingPage(n - 1));
    await post({ id: "w1" });
    const byLabel = Object.fromEntries(balloons().map((c) => [c.label, c.source]));
    expect(byLabel).toEqual({ 1: "text_layer", 2: "ocr", 3: "ocr" });
  });

  it("keeps the text-layer result when the page OCR fails, and says so", async () => {
    H.pages = [{ ...drawingPage(), items: drawingPage().items.slice(4) }];
    H.ocrError = "Mistral 500";
    const res = await post({ id: "w1" });
    expect(res._json.index_status).toBe("needs_review");
    expect(res._json.index_detail.reasons).toEqual(expect.arrayContaining(["low_coverage", "ocr_failed"]));
  });

  it("reads the title block of a scanned staged file through OCR of page 1", async () => {
    H.tables.gun_drawings.push({ id: "s1", tenant_id: TENANT, matrix_id: "m1", row_id: null, gun_no: null, kind: "drawing_2d", format: "pdf",
      document_id: "d1", status: "staged", match_status: "unmatched", match_detail: {} });
    H.pages = [];
    H.pageCount = 3;
    H.ocrPages = () => [ocrDrawingPage(0, "GUN-13", false)];
    const res = await post({ id: "s1", mode: "identify" });
    expect(res._json.found).toEqual(["GUN-13"]);
    expect(H.ocrCalls).toEqual([{ mimeType: "application/pdf", blocks: true, pages: [1] }]);
    expect(drawing("s1")).toMatchObject({ gun_no: "GUN-13", match_status: "matched" });
    expect(H.runs).toBe(0);
  });
});

describe("GET /spare_matrix/drawings/callouts", () => {
  it("returns the callouts of the drawing's file, for this tenant only", async () => {
    await post({ id: "w1" });
    callouts().push({ id: "x", tenant_id: OTHER, document_id: "d1", kind: "balloon", label: "9" });
    const res = await get({ drawing_id: "w1" });
    expect(res._status).toBe(200);
    expect(res._json.callouts.length).toBe(callouts().length - 1);
    expect(res._json.callouts.every((c) => c.tenant_id === TENANT)).toBe(true);
    expect((await get({ drawing_id: "nope" }))._status).toBe(404);
  });
});

// G-8: a page still under 60 % after OCR goes to the vision model, only when
// the tenant turned the switch on.
describe("POST /spare_matrix/drawings/index (G-8 vision)", () => {
  // The balloons are drawn as lines, and OCR reads only the parts list.
  const lowPage = () => {
    H.pages = [{ ...drawingPage(), items: drawingPage().items.slice(4) }];
    H.ocrPages = (pageNos) => pageNos.map((n) => ocrDrawingPage(n - 1, "GUN-12", false));
  };
  const geminiSays = (balloonList) => {
    H.gemini = async () => ({ ok: true, model: "gemini-test", data: { candidates: [{ content: { parts: [{ text: JSON.stringify({ balloons: balloonList }) }] } }] } });
  };

  it("adds the labels vision finds, and every vision box goes to review", async () => {
    lowPage();
    H.settings = { drawing_vision_enabled: true, gemini_key: "k" };
    // Balloon 2 sits at x 300..306, y 150..160 on the 1000 x 700 page; 9 is not in the parts list.
    geminiSays([{ label: "2", box_2d: [200, 295, 240, 312] }, { label: "03", box_2d: [440, 245, 480, 262] }, { label: "9", box_2d: [10, 10, 20, 20] }]);
    const res = await post({ id: "w1" });
    expect(H.geminiCalls).toHaveLength(1);
    expect(H.geminiCalls[0].messages[0].content[0].type).toBe("document");
    expect(balloons().map((c) => [c.label, c.source, c.detect_score, c.link_status])).toEqual([
      ["2", "vision", 0.6, "needs_review"], ["3", "vision", 0.6, "needs_review"],
    ]);
    const b2 = balloons()[0].bbox;
    expect([b2.x0, b2.y0, b2.x1, b2.y1].map(Math.round)).toEqual([295, 140, 312, 168]);
    expect(res._json.index_status).toBe("needs_review");
    expect(res._json.index_detail).toMatchObject({ coverage: 0.667, vision: [{ page: 1, found: 2, cost_usd: 0.0035 }], cost_usd: 0.0295 });
  });

  it("never calls vision with the switch off", async () => {
    lowPage();
    H.settings = { gemini_key: "k" };
    const res = await post({ id: "w1" });
    expect(H.geminiCalls).toHaveLength(0);
    expect(balloons()).toHaveLength(0);
    expect(res._json.index_detail.vision).toBeUndefined();
  });

  it("says so when the switch is on and no Gemini key is set", async () => {
    lowPage();
    H.settings = { drawing_vision_enabled: true };
    const res = await post({ id: "w1" });
    expect(H.geminiCalls).toHaveLength(0);
    expect(res._json.index_detail.reasons).toEqual(expect.arrayContaining(["low_coverage", "vision_failed"]));
    expect(res._json.index_detail.vision).toEqual([{ error: "not_configured" }]);
  });
});

// G-9: a new revision of a gun drawing (section 7).
describe("POST /spare_matrix/drawings/index (G-9 revisions)", () => {
  const page = (x0, y0, x1, y1) => ({ x0, y0, x1, y1, page_width: 1000, page_height: 700 });
  const oldCallout = (id, over) => ({ id, tenant_id: TENANT, document_id: "d0", page_no: 1, qty: null, link_status: "confirmed", source: "text_layer", ...over });
  const newRevision = () => {
    H.tables.documents.push({ id: "d0", tenant_id: TENANT, storage_bucket: "b", storage_path: "p0", mime_type: "application/pdf", filename: "GUN-12-A.pdf", scan_status: "clean" });
    H.tables.gun_drawings.push({ id: "w0", tenant_id: TENANT, matrix_id: "m1", row_id: "g1", gun_no: "GUN-12", kind: "drawing_2d", format: "pdf",
      document_id: "d0", status: "superseded", revision: "A", original_filename: "GUN-12-A.pdf" });
    Object.assign(H.tables.gun_drawings[0], { supersedes_id: "w0", revision: "B" });
    H.tables.spare_matrix_rows[0].spare_values = { Nozzle: "AB-1009", Tip: "AB-1001" };
    H.tables.drawing_callouts.push(
      // Balloon 1 at the spot the new text layer finds it: carries over.
      oldCallout("o1", { kind: "balloon", label: "1", part_no: "AB-1001", part_key: "AB1001", bbox: page(200, 200, 206, 210) }),
      // Balloon 2 somewhere else: moved, does not carry over.
      oldCallout("o2", { kind: "balloon", label: "2", part_no: "AB-1002", part_key: "AB1002", bbox: page(600, 150, 606, 160) }),
      oldCallout("o3", { kind: "parts_list_row", label: "1", part_no: "AB-1001", part_key: "AB1001", qty: 2 }),
      oldCallout("o4", { kind: "parts_list_row", label: "2", part_no: "AB-1002", part_key: "AB1002", qty: 3, link_status: "auto" }),
      oldCallout("o5", { kind: "parts_list_row", label: "9", part_no: "AB-1009", part_key: "AB1009", qty: 1, link_status: "auto" }),
    );
  };

  it("carries confirmations over, lists the changes, and keeps the old file's callouts", async () => {
    newRevision();
    const res = await post({ id: "w1" });
    const mine = callouts().filter((c) => c.document_id === "d1");
    const b1 = mine.find((c) => c.kind === "balloon" && c.label === "1" && c.bbox.x0 === 200);
    expect(b1).toMatchObject({ link_status: "confirmed", link_detail: expect.objectContaining({ carried_from: "o1" }) });
    expect(mine.find((c) => c.kind === "balloon" && c.label === "2").link_status).not.toBe("confirmed");
    expect(mine.find((c) => c.kind === "parts_list_row" && c.label === "1").link_detail.carried_from).toBe("o3");
    expect(callouts().filter((c) => c.document_id === "d0")).toHaveLength(5);

    const diff = res._json.index_detail.revision_diff;
    expect(diff).toMatchObject({
      from_id: "w0", from_revision: "A", to_revision: "B", carried: 2,
      added: [{ part_no: "AB-1003", labels: ["3"] }],
      removed: [{ part_no: "AB-1009", labels: ["9"], matrix: ["Nozzle"] }],
      renumbered: [],
      moved: [{ part_no: "AB-1002", label: "2", page_no: 1 }],
      qty_changed: [{ part_no: "AB-1002", from: 3, to: 4 }],
    });
    expect(H.audits.find((a) => a.action === "gun_drawing_revision_diff")).toMatchObject({ objectId: "w1" });
    expect(res._json.index_detail.bom_check).toBeUndefined();
  });

  it("compares the drawing revision with the BOM revision when they differ", async () => {
    H.tables.bom_assets[0].revision = "A";
    H.tables.bom_lines[1].qty = 3;
    const res = await post({ id: "w1" });
    expect(res._json.index_detail.bom_check).toEqual({
      drawing_revision: "B", bom_revision: "A", added: [], removed: [],
      qty_changed: [{ part_no: "AB-1002", bom: 3, drawing: 4 }],
      counts: { added: 0, removed: 0, qty_changed: 1 },
    });
    expect(res._json.index_detail.revision_diff).toBeUndefined();
  });

  it("gives the viewer the revision, the one it replaced, the diff and the BOM check", async () => {
    newRevision();
    H.tables.bom_assets[0].revision = "A";
    await post({ id: "w1" });
    const res = await get({ drawing_id: "w1" });
    expect(res._json.revision).toMatchObject({
      revision: "B",
      replaces: { id: "w0", revision: "A", original_filename: "GUN-12-A.pdf" },
      diff: { counts: { added: 1, removed: 1, moved: 1, qty_changed: 1, renumbered: 0 } },
      bom_check: { drawing_revision: "B", bom_revision: "A" },
    });
    // The old revision's own view: no replaces, no diff.
    expect((await get({ drawing_id: "w0" }))._json.revision).toEqual({ revision: "A", replaces: null, diff: null, bom_check: null });
  });
});

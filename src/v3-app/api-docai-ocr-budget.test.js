// Mistral OCR cost: the PO OCR layer's daily budget and cost record
// (getOrExtractOcrLayer in docai/run.js), no reuse of a cached failed OCR, and
// one per-page price ($0.004, OCR 4.1) for PO OCR, drawing OCR and the
// per-call fallback in cost_guard.js.

import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ ocrLayer: null, ocrCalls: 0, mistralPages: 2 }));
vi.mock("../api/_lib/docai/ocr_layer.js", async (orig) => ({
  ...(await orig()),
  extractOcrLayer: async () => { H.ocrCalls++; return H.ocrLayer; },
}));
vi.mock("../api/_lib/mistral.js", () => ({
  ocrDocument: async () => ({
    model: "mistral-ocr-4-1",
    pages: Array.from({ length: H.mistralPages }, (_, i) => ({ index: i, width: 100, height: 100, blocks: [] })),
  }),
}));

import { getOrExtractOcrLayer } from "../api/_lib/docai/run.js";
import { mistralOcrCostUsd, recordCall, __consts__ } from "../api/_lib/cost_guard.js";
import { ocrDrawing } from "../api/_lib/drawing-ocr.js";

const TENANT = "t-1";
const DOC = "11111111-1111-4111-8111-111111111111";
const today = () => new Date().toISOString().slice(0, 10);

// Chainable fake of the supabase calls these paths make. Every query is
// logged with its filters so the tests can check the tenant filter.
const makeSvc = (rows = {}) => {
  const log = [];
  const svc = {
    from(table) {
      const q = { table, op: "select", filters: {}, row: null };
      log.push(q);
      const b = {
        select: () => b,
        eq: (k, v) => { q.filters[k] = v; return b; },
        is: (k, v) => { q.filters[k] = v; return b; },
        update: (row) => { q.op = "update"; q.row = row; return b; },
        maybeSingle: async () => ({
          data: (rows[table] || []).find((r) => Object.entries(q.filters).every(([k, v]) => r[k] === v)) || null,
        }),
        upsert: async (row) => { q.op = "upsert"; q.row = row; return { error: null }; },
        insert: async (row) => { q.op = "insert"; q.row = row; return { error: null }; },
      };
      return b;
    },
  };
  return { svc, log };
};

const okLayer = (pages) => ({
  ok: true, status: "ok", page_count: pages, char_count: 120, body_text: "x".repeat(120),
  page_breakdown: [], bbox_count: 3, provider: "mistral", provider_model: "mistral-ocr-4-1",
  latency_ms: 5, raw_pages: [], error: null,
});
const call = (svc, settings = {}) => getOrExtractOcrLayer({
  svc, tenantId: TENANT, documentId: DOC, bytes: Buffer.from("%PDF"), mime: "application/pdf",
  filename: "po.pdf", hash: "h1", settings,
});
const usageWrites = (log) => log.filter((q) => q.table === "docai_daily_usage" && q.op !== "select");
const cacheWrites = (log) => log.filter((q) => q.table === "extraction_ocr_layer" && q.op === "upsert");

beforeEach(() => { H.ocrLayer = okLayer(2); H.ocrCalls = 0; H.mistralPages = 2; });

describe("PO OCR layer: daily budget (item 1)", () => {
  it("skips the OCR when the mistral_ocr budget is spent, gives the reason, and caches nothing", async () => {
    const { svc, log } = makeSvc({
      docai_daily_usage: [{ tenant_id: TENANT, usage_date: today(), adapter: "mistral_ocr", call_count: 5 }],
    });
    const got = await call(svc, { docai_daily_limits: { mistral_ocr: 5 } });
    expect(H.ocrCalls).toBe(0);
    expect(got.cached).toBe(false);
    expect(got.layer).toMatchObject({ ok: false, status: "failed", body_text: null, error: "over_daily_budget" });
    expect(cacheWrites(log)).toHaveLength(0);
    expect(usageWrites(log)).toHaveLength(0);
    // The budget read is scoped to this tenant.
    expect(log.find((q) => q.table === "docai_daily_usage").filters.tenant_id).toBe(TENANT);
  });

  it("runs the OCR under budget, records pages x $0.004, and caches the result", async () => {
    const { svc, log } = makeSvc();
    const got = await call(svc, { docai_daily_limits: { mistral_ocr: 5 } });
    expect(H.ocrCalls).toBe(1);
    expect(got.layer.ok).toBe(true);
    const [w] = usageWrites(log);
    expect(w).toMatchObject({ op: "insert", row: { tenant_id: TENANT, adapter: "mistral_ocr", call_count: 1, estimated_cost_usd: 0.008 } });
    expect(cacheWrites(log)).toHaveLength(1);
    expect(cacheWrites(log)[0].row).toMatchObject({ tenant_id: TENANT, document_id: DOC, ocr_status: "ok" });
  });

  it("records no cost when Mistral gave no answer", async () => {
    H.ocrLayer = { ...okLayer(0), ok: false, status: "failed", error: "Mistral network error: reset" };
    const { svc, log } = makeSvc();
    await call(svc);
    expect(usageWrites(log)).toHaveLength(0);
  });

  it("keeps the tenant filter on every read and update", async () => {
    const { svc, log } = makeSvc({
      extraction_ocr_layer: [{ tenant_id: TENANT, document_id: DOC, ocr_status: "failed" }],
      docai_daily_usage: [{ tenant_id: TENANT, usage_date: today(), adapter: "mistral_ocr", call_count: 1, estimated_cost_usd: 0.004 }],
    });
    await call(svc, { docai_daily_limits: { mistral_ocr: 5 } });
    const scoped = log.filter((q) => q.op === "select" || q.op === "update");
    expect(scoped.length).toBeGreaterThan(3);
    for (const q of scoped) expect(q.filters.tenant_id).toBe(TENANT);
    expect(usageWrites(log)[0]).toMatchObject({ op: "update", row: { call_count: 2, estimated_cost_usd: 0.012 } });
  });
});

describe("PO OCR layer: cached failures (item 4)", () => {
  it("runs the OCR again when the cached row for the document failed", async () => {
    const { svc, log } = makeSvc({
      extraction_ocr_layer: [{ tenant_id: TENANT, document_id: DOC, ocr_status: "failed", page_count: 0 }],
    });
    const got = await call(svc);
    expect(H.ocrCalls).toBe(1);
    expect(got).toMatchObject({ cached: false, layer: { ok: true } });
    expect(cacheWrites(log)).toHaveLength(1);
  });

  it("runs the OCR again when the cached row for the content hash failed", async () => {
    const { svc } = makeSvc({
      extraction_ocr_layer: [{ tenant_id: TENANT, document_id: null, content_hash: "h1", ocr_status: "failed" }],
    });
    await getOrExtractOcrLayer({ svc, tenantId: TENANT, documentId: null, bytes: Buffer.from("%PDF"), mime: "application/pdf", filename: "po.pdf", hash: "h1", settings: {} });
    expect(H.ocrCalls).toBe(1);
  });

  it("still reuses a cached successful OCR without a Mistral call", async () => {
    const { svc, log } = makeSvc({
      extraction_ocr_layer: [{ tenant_id: TENANT, document_id: DOC, ocr_status: "ok", page_count: 2, body_text: "cached text" }],
    });
    const got = await call(svc);
    expect(H.ocrCalls).toBe(0);
    expect(got).toMatchObject({ cached: true, layer: { ok: true, body_text: "cached text" } });
    expect(usageWrites(log)).toHaveLength(0);
  });

  it("still reuses a cached partial OCR", async () => {
    const { svc } = makeSvc({
      extraction_ocr_layer: [{ tenant_id: TENANT, document_id: DOC, ocr_status: "partial", body_text: "some" }],
    });
    expect((await call(svc)).cached).toBe(true);
    expect(H.ocrCalls).toBe(0);
  });
});

describe("one Mistral OCR page price (item 3)", () => {
  it("is $0.004 a page for PO OCR and the per-call fallback", () => {
    expect(mistralOcrCostUsd(1)).toBe(0.004);
    expect(mistralOcrCostUsd(3)).toBe(0.012);
    expect(mistralOcrCostUsd(0)).toBe(0);
    expect(__consts__.DEFAULT_COST_USD.mistral_ocr).toBe(0.004);
  });

  it("uses one page as the fallback when a call gives no cost", async () => {
    const { svc, log } = makeSvc();
    await recordCall(svc, { tenantId: TENANT, adapter: "mistral_ocr" });
    expect(usageWrites(log)[0].row.estimated_cost_usd).toBe(0.004);
  });

  it("records drawing OCR at the same page price", async () => {
    H.mistralPages = 3;
    const { svc, log } = makeSvc();
    const r = await ocrDrawing({ svc, settings: { tenant_id: TENANT }, tenantId: TENANT, bytes: Buffer.from("png"), mime: "image/png", filename: "d.png" });
    expect(r.cost_usd).toBe(0.012);
    expect(usageWrites(log)[0].row.estimated_cost_usd).toBe(0.012);
  });

  it("takes the COST_USD_MISTRAL_OCR override and ignores the old OCR 3 variable", async () => {
    vi.stubEnv("COST_USD_MISTRAL_OCR_3", "0.001");
    vi.stubEnv("COST_USD_MISTRAL_OCR", "0.01");
    vi.resetModules();
    try {
      const m = await import("../api/_lib/cost_guard.js");
      expect(m.mistralOcrCostUsd(2)).toBe(0.02);
      expect(m.__consts__.DEFAULT_COST_USD.mistral_ocr).toBe(0.01);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

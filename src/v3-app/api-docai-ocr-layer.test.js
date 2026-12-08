// Phase B: L2 OCR layer tests.
//
// Covers the parts that don't need a real Mistral round-trip:
//   - block-to-text reading order
//   - per-page summary
//   - status classification (ok/partial/failed)
//   - threshold table is exported
//   - extractOcrLayer fail-soft on empty bytes / OCR throw

import { describe, it, expect, vi, afterEach } from "vitest";

const H = vi.hoisted(() => ({ calls: [], status: 200, resp: null }));
vi.mock("../api/_lib/safe-fetch.js", () => ({
  safeFetch: async (url, init) => {
    H.calls.push({ url, body: JSON.parse(init.body) });
    return { status: H.status, headers: { get: () => null }, text: async () => JSON.stringify(H.resp) };
  },
}));

import { extractOcrLayer, OCR_LAYER_THRESHOLDS, __test__ } from "../api/_lib/docai/ocr_layer.js";

// The PO pipeline's L2 call, as run.js getOrExtractOcrLayer makes it.
describe("ocr_layer / Mistral request from the PO pipeline", () => {
  afterEach(() => { vi.unstubAllEnvs(); H.calls = []; H.status = 200; });
  const pdf = Buffer.from("%PDF-1.4 scanned");
  const line = "Item 10  Bracket assembly  Qty 4  Rate 120.00";

  it("sends the documented block request on the realtime endpoint and keeps the layer shape", async () => {
    vi.stubEnv("MISTRAL_API_KEY", "test-key");
    H.resp = {
      model: "mistral-ocr-4-1",
      pages: [{
        index: 0, markdown: line, dimensions: { dpi: 200, width: 1700, height: 2200 },
        blocks: [{ type: "text", content: line, top_left_x: 100, top_left_y: 400, bottom_right_x: 1500, bottom_right_y: 440,
          confidence_scores: { average_content_confidence_score: 0.97 } }],
      }],
    };
    const out = await extractOcrLayer({ buffer: pdf, filename: "po.pdf", mimeType: "application/pdf", opts: { settings: {} } });
    expect(H.calls).toHaveLength(1);
    expect(H.calls[0].url).toBe("https://api.mistral.ai/v1/ocr");
    expect(H.calls[0].body).toEqual({
      model: "mistral-ocr-latest",
      document: { type: "document_url", document_url: "data:application/pdf;base64," + pdf.toString("base64") },
      include_image_base64: false,
      include_blocks: true,
      confidence_scores_granularity: "block",
    });
    expect(out).toMatchObject({
      ok: true, status: "ok", page_count: 1, char_count: line.length, body_text: line,
      bbox_count: 1, provider: "mistral", provider_model: "mistral-ocr-4-1", error: null,
      page_breakdown: [{ page: 1, blocks: 1, chars: line.length, has_text: true, confidence: 0.97 }],
    });
    expect(out.raw_pages[0]).toMatchObject({ width: 1700, height: 2200 });
    expect(out.raw_pages[0].blocks[0].bbox).toEqual([100, 400, 1500, 440]);
  });

  it("fails with Mistral's reason when the request is rejected", async () => {
    vi.stubEnv("MISTRAL_API_KEY", "test-key");
    H.status = 422;
    H.resp = { object: "error", message: "invalid document", type: "invalid_request_error" };
    const out = await extractOcrLayer({ buffer: pdf, filename: "po.pdf", mimeType: "application/pdf", opts: {} });
    expect(out).toMatchObject({ ok: false, status: "failed", body_text: null });
    expect(out.error).toMatch(/HTTP 422.*invalid document/);
  });
});

describe("ocr_layer / blocksToText", () => {
  it("orders blocks top-to-bottom then left-to-right by bbox", () => {
    const blocks = [
      { text: "lower", bbox: [10, 200, 100, 220] },
      { text: "upper-right", bbox: [200, 50, 300, 70] },
      { text: "upper-left", bbox: [10, 50, 100, 70] },
    ];
    expect(__test__.blocksToText(blocks)).toBe("upper-left\nupper-right\nlower");
  });

  it("falls back to insertion order when bboxes are missing", () => {
    const blocks = [{ text: "first" }, { text: "second" }, { text: "third" }];
    expect(__test__.blocksToText(blocks)).toBe("first\nsecond\nthird");
  });

  it("drops empty / whitespace-only blocks", () => {
    const blocks = [{ text: "real" }, { text: "   " }, { text: "" }];
    expect(__test__.blocksToText(blocks)).toBe("real");
  });
});

describe("ocr_layer / summarisePages", () => {
  it("counts blocks + chars + has_text per page", () => {
    const summary = __test__.summarisePages([
      { index: 0, blocks: [{ text: "hello" }, { text: "world" }] },
      { index: 1, blocks: [] },
    ]);
    expect(summary).toEqual([
      // Phase E3 added a per-page `confidence` field (null when
      // the upstream OCR did not report block-level confidences,
      // which is the case for these synthetic test blocks).
      { page: 1, blocks: 2, chars: "hello\nworld".length, has_text: false, confidence: null },
      { page: 2, blocks: 0, chars: 0, has_text: false, confidence: null },
    ]);
  });

  it("flags has_text when chars >= 30", () => {
    const longText = "x".repeat(40);
    const summary = __test__.summarisePages([{ index: 0, blocks: [{ text: longText }] }]);
    expect(summary[0].has_text).toBe(true);
  });
});

describe("ocr_layer / classifyOcr", () => {
  it("returns failed on no usable text", () => {
    expect(__test__.classifyOcr(0, [])).toBe("failed");
  });

  it("returns ok when every page has text", () => {
    expect(__test__.classifyOcr(500, [
      { has_text: true }, { has_text: true },
    ])).toBe("ok");
  });

  it("returns partial when some pages lack text", () => {
    expect(__test__.classifyOcr(500, [
      { has_text: true }, { has_text: false },
    ])).toBe("partial");
  });
});

describe("ocr_layer / thresholds", () => {
  it("exposes the constants", () => {
    expect(OCR_LAYER_THRESHOLDS.perPage).toBeGreaterThan(0);
    expect(OCR_LAYER_THRESHOLDS.bodyTextBytes).toBeGreaterThan(0);
  });
});

describe("ocr_layer / fail-soft paths", () => {
  it("returns failed when no bytes", async () => {
    const out = await extractOcrLayer({ buffer: null });
    expect(out.ok).toBe(false);
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/no bytes/);
  });

  it("returns failed when ocrDocument throws", async () => {
    // The mistral.js module reads MISTRAL_API_KEY at call time.
    // Without it the helper throws synchronously, which our wrapper
    // catches and surfaces as status='failed'.
    const saved = process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    try {
      const out = await extractOcrLayer({
        buffer: Buffer.from([0x25, 0x50, 0x44, 0x46]),       // "%PDF"
        filename: "test.pdf",
        mimeType: "application/pdf",
      });
      expect(out.ok).toBe(false);
      expect(out.status).toBe("failed");
      expect(out.body_text).toBeNull();
    } finally {
      if (saved) process.env.MISTRAL_API_KEY = saved;
    }
  });
});

describe("ocr_layer / per-page confidence (Phase E3)", () => {
  it("summarisePages computes chars-weighted mean confidence per page", () => {
    const summary = __test__.summarisePages([
      { index: 0, blocks: [
        { text: "longer text here", confidence: 0.9 },
        { text: "short", confidence: 0.5 },
      ] },
    ]);
    // weighted mean: (16*0.9 + 5*0.5) / (16+5) = 16.9/21 ≈ 0.805
    expect(summary[0].confidence).toBeGreaterThan(0.79);
    expect(summary[0].confidence).toBeLessThan(0.82);
  });
  it("returns null when blocks have no confidence at all", () => {
    const summary = __test__.summarisePages([
      { index: 0, blocks: [{ text: "abc" }, { text: "def" }] },
    ]);
    expect(summary[0].confidence).toBeNull();
  });
});

describe("ocr_layer / lowConfidencePages (Phase E3)", () => {
  it("returns pages below the threshold with their confidence", async () => {
    const { lowConfidencePages } = await import("../api/_lib/docai/ocr_layer.js");
    const out = lowConfidencePages([
      { page: 1, confidence: 0.9, chars: 100 },
      { page: 2, confidence: 0.5, chars: 80 },
      { page: 3, confidence: null, chars: 0 },
      { page: 4, confidence: 0.6, chars: 50 },
    ], 0.65);
    expect(out.map((p) => p.page)).toEqual([2, 4]);
  });
});

describe("ocr_layer / shape contract", () => {
  it("matches the contract documented in the module", async () => {
    const out = await extractOcrLayer({ buffer: null });
    // Even on the failure path the shape stays stable so the
    // dispatcher / pipeline can read it without conditionals.
    expect(out).toMatchObject({
      ok: false,
      status: expect.any(String),
      page_count: expect.any(Number),
      char_count: expect.any(Number),
      body_text: null,
      page_breakdown: expect.any(Array),
      bbox_count: expect.any(Number),
      provider: "mistral",
      latency_ms: expect.any(Number),
    });
  });
});

// G-7: drawing OCR helpers (drawing-ocr.js) and the block request in the
// Mistral client. The request shape follows Mistral's OCR docs: include_blocks
// (OCR 4 or newer), block confidences, a data-URI document, and block corners
// in top_left_x .. bottom_right_y with the text in "content".

import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ calls: [], resp: null }));
vi.mock("../api/_lib/safe-fetch.js", () => ({
  safeFetch: async (url, init) => {
    H.calls.push({ url, body: JSON.parse(init.body) });
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(H.resp) };
  },
}));

import { blockItems, ocrPage, ocrText } from "../api/_lib/drawing-ocr.js";
import { ocrDocument } from "../api/_lib/mistral.js";

beforeEach(() => {
  H.calls = [];
  H.resp = { model: "mistral-ocr-4-0", pages: [] };
  vi.stubEnv("MISTRAL_API_KEY", "test-key");
});

describe("blockItems", () => {
  it("keeps a block that holds one balloon number as one exact item", () => {
    expect(blockItems({ text: "12", bbox: [100, 50, 120, 70], confidence: 0.9 }))
      .toEqual([{ text: "12", bbox: [100, 50, 120, 70], height: 20, confidence: 0.9 }]);
  });

  it("splits words by character position and lines by height, and strips markup", () => {
    const items = blockItems({ text: "12 (13)\n**4**", bbox: [0, 0, 70, 40], confidence: null });
    expect(items.map((i) => i.text)).toEqual(["12", "13", "4"]);
    // "12 (13)" is 7 characters over 70 units: "12" at 0..20, "(13)" at 30..70.
    expect(items[0].bbox).toEqual([0, 0, 20, 20]);
    expect(items[1].bbox).toEqual([30, 0, 70, 20]);
    expect(items[2].bbox[1]).toBe(20);
  });

  it("skips a block with no box or no text", () => {
    expect(blockItems({ text: "12", bbox: null })).toEqual([]);
    expect(blockItems({ text: " | --- | ", bbox: [0, 0, 10, 10] })).toEqual([]);
  });
});

describe("ocrPage and ocrText", () => {
  const page = {
    width: 2000, height: 1400,
    blocks: [
      { text: "7", bbox: [200, 100, 220, 140], type: "text", confidence: 0.95 },
      { text: "| 7 | AB-1 |", bbox: [1000, 1000, 1800, 1100], type: "table", confidence: 0.9 },
      { text: "PAGE 1", bbox: [0, 1350, 200, 1400], type: "footer" },
      { text: "no box", bbox: null, type: "text" },
    ],
  };

  it("scales OCR pixels to the text layer's page, and makes tables, headers and footers exclusion areas", () => {
    const p = ocrPage(page, 2, { width: 1000, height: 700 });
    expect(p).toMatchObject({ index: 2, width: 1000, height: 700, box_count: 3 });
    expect(p.items[0]).toEqual({ text: "7", bbox: [100, 50, 110, 70], height: 20, confidence: 0.95 });
    expect(p.exclude).toEqual([[500, 500, 900, 550], [0, 675, 100, 700]]);
  });

  it("keeps OCR pixels when the page has no text layer", () => {
    expect(ocrPage(page, 0)).toMatchObject({ width: 2000, height: 1400 });
  });

  it("joins block text in reading order, pages apart", () => {
    expect(ocrText([{ blocks: [{ text: "A" }, { text: " B " }] }, { blocks: [{ text: "C" }] }])).toBe("A\nB\n\nC");
  });
});

describe("ocrDocument with blocks", () => {
  it("asks for blocks the documented way, on the realtime endpoint, and reads the block corners", async () => {
    H.resp = {
      model: "mistral-ocr-4-0",
      pages: [{
        index: 0, dimensions: { dpi: 200, width: 1700, height: 2200 },
        blocks: [{ type: "text", content: "12", top_left_x: 10, top_left_y: 20, bottom_right_x: 30, bottom_right_y: 44,
          confidence_scores: { average_content_confidence_score: 0.93, minimum_content_confidence_score: 0.8 } }],
      }],
    };
    const r = await ocrDocument({ buffer: Buffer.from("%PDF"), filename: "d.pdf", mimeType: "application/pdf", opts: { blocks: true, batch: true } });
    expect(H.calls[0].url).toBe("https://api.mistral.ai/v1/ocr");
    expect(H.calls[0].body).toMatchObject({ model: "mistral-ocr-latest", include_blocks: true, confidence_scores_granularity: "block" });
    expect(H.calls[0].body.document.type).toBe("document_url");
    expect(H.calls[0].body.document.document_url.startsWith("data:application/pdf;base64,")).toBe(true);
    expect(r.pages[0]).toMatchObject({ width: 1700, height: 2200 });
    expect(r.pages[0].blocks[0]).toEqual({ text: "12", bbox: [10, 20, 30, 44], confidence: 0.93, type: "text" });
  });

  it("sends an image as image_url", async () => {
    await ocrDocument({ buffer: Buffer.from("png"), mimeType: "image/png", opts: { blocks: true } });
    expect(H.calls[0].body.document.type).toBe("image_url");
    expect(H.calls[0].body.document.image_url.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("sends the same documented request without opts.blocks, and ignores opts.batch and MISTRAL_OCR_MODEL", async () => {
    vi.stubEnv("MISTRAL_OCR_MODEL", "mistral-ocr-3");
    await ocrDocument({ buffer: Buffer.from("%PDF"), filename: "po.pdf", mimeType: "application/pdf", opts: { batch: true } });
    expect(H.calls[0].url).toBe("https://api.mistral.ai/v1/ocr");
    expect(H.calls[0].body).toEqual({
      model: "mistral-ocr-latest",
      document: { type: "document_url", document_url: "data:application/pdf;base64," + Buffer.from("%PDF").toString("base64") },
      include_image_base64: false,
      include_blocks: true,
      confidence_scores_granularity: "block",
    });
  });
});

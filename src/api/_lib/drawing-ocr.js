// G-7: OCR for gun drawings (docs/GUN_DRAWING_PART_HIGHLIGHT.md, 4.2 and 4.4).
//
// Scanned pages, images, and text pages where the text layer found too few
// balloons go to Mistral OCR with block boxes. Blocks are paragraph-level, so
// ocrPage splits each block into word items with estimated boxes (the G-3
// detector reads items, as from the G-2 text layer). Table, header and footer
// blocks become exclusion areas: the parts list and the title block are
// usually tables, and their numbers are not balloons.

import { ocrDocument } from "./mistral.js";
import { chunkPdf } from "./docai/pdf-chunker.js";
import { allowedToCall, recordCall } from "./cost_guard.js";

// Realtime page price (cost_guard.js notes ~$0.002 a realtime page).
export const OCR_USD_PER_PAGE = 0.002;
const EXCLUDE_TYPES = new Set(["table", "header", "footer"]);

const strip = (t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");

// One block -> word items. Lines share the block height evenly; words share a
// line's width by character position.
// shortcut: the boxes are estimates inside the block; a block that holds one balloon number is exact, which is the usual case.
export const blockItems = (block, kx = 1, ky = 1) => {
  if (!Array.isArray(block?.bbox) || block.bbox.length < 4) return [];
  const [x0, y0, x1, y1] = block.bbox.map(Number);
  const lines = String(block.text || "").split(/\r?\n/).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
  if (!lines.length) return [];
  const lh = (y1 - y0) / lines.length;
  const items = [];
  lines.forEach((line, li) => {
    for (const m of line.matchAll(/\S+/g)) {
      const text = strip(m[0]);
      if (!text) continue;
      const a = x0 + ((x1 - x0) * m.index) / line.length;
      const b = x0 + ((x1 - x0) * (m.index + m[0].length)) / line.length;
      const top = y0 + li * lh;
      items.push({ text, bbox: [a * kx, top * ky, b * kx, (top + lh) * ky], height: lh * ky, confidence: block.confidence ?? null });
    }
  });
  return items;
};

// One OCR page -> { index, width, height, items, exclude } in the target units
// (the text layer's page size when the page has one, else OCR pixels).
export const ocrPage = (page, index, target = null) => {
  const W = Number(page?.width) || 0, H = Number(page?.height) || 0;
  const kx = target?.width && W ? target.width / W : 1;
  const ky = target?.height && H ? target.height / H : 1;
  const blocks = (page?.blocks || []).filter((b) => Array.isArray(b?.bbox));
  return {
    index,
    width: target?.width || W,
    height: target?.height || H,
    items: blocks.flatMap((b) => blockItems(b, kx, ky)),
    exclude: blocks.filter((b) => EXCLUDE_TYPES.has(b.type)).map((b) => [b.bbox[0] * kx, b.bbox[1] * ky, b.bbox[2] * kx, b.bbox[3] * ky]),
    box_count: blocks.length,
  };
};

// The OCR text in reading order, for the assembly_bom run (hints.bodyText),
// so the pipeline does not OCR the same pages again.
export const ocrText = (pages) => (pages || []).map((p) => (p.blocks || []).map((b) => String(b.text || "").trim()).filter(Boolean).join("\n")).join("\n\n").trim();

// OCR the given 1-based pages of a PDF (all when pageNos is empty), or an
// image. Checks the tenant's mistral_ocr daily budget first and records the
// call. Never throws: { ok, pages: [{ index (0-based in the file), width,
// height, blocks }], page_nos, model, cost_usd, error }.
export async function ocrDrawing({ svc, settings, tenantId, bytes, mime, filename, pageNos = [] }) {
  const fail = (error) => ({ ok: false, pages: [], page_nos: pageNos, model: null, cost_usd: 0, error });
  try {
    const guard = await allowedToCall(svc, settings, "mistral_ocr");
    if (!guard.allowed) return fail("over_daily_budget");
    const isImage = String(mime || "").startsWith("image/");
    let buffer = bytes;
    let map = null;
    if (!isImage && pageNos.length) {
      const c = await chunkPdf(bytes, { keepPages: pageNos, maxPagesPerChunk: pageNos.length });
      if (!c.chunks.length) return fail("no_pages");
      buffer = Buffer.from(c.chunks[0].buffer);
      map = pageNos;
    }
    const r = await ocrDocument({ buffer, filename, mimeType: isImage ? mime : "application/pdf", opts: { settings, blocks: true } });
    const pages = (r.pages || []).map((p, i) => ({ ...p, index: map ? map[i] - 1 : Number(p.index ?? i) }));
    const cost = Math.round(pages.length * OCR_USD_PER_PAGE * 10000) / 10000;
    await recordCall(svc, { tenantId, adapter: "mistral_ocr", costUsd: cost });
    return { ok: true, pages, page_nos: pages.map((p) => p.index + 1), model: r.model || null, cost_usd: cost, error: null };
  } catch (err) {
    return fail(String(err?.message || err).slice(0, 200));
  }
}

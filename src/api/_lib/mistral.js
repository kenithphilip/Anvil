import { safeFetch } from "./safe-fetch.js";
import { decryptField } from "./secrets.js";

// Issue #210: per-tenant Mistral key first (docai_mistral_api_key_enc, shared
// docai_creds_iv envelope, set via the admin DocAI-Providers panel), else the
// MISTRAL_API_KEY env var. opts.settings carries the tenant settings row.
const resolveMistralKey = (opts) => {
  const s = opts && opts.settings;
  if (s && s.docai_mistral_api_key_enc && s.docai_creds_iv) {
    try { const k = decryptField(s.docai_mistral_api_key_enc, s.docai_creds_iv); if (k) return k; } catch (_e) { /* fall through to env */ }
  }
  return process.env.MISTRAL_API_KEY || null;
};
// Mistral OCR client.
// Wraps https://docs.mistral.ai/capabilities/document/ for Vercel functions.
// Returns normalized pages with bounding boxes per text block.

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504, 529]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const arrayBufferToBase64 = (buffer) => Buffer.from(buffer).toString("base64");

// OCR 4 blocks (include_blocks) carry top_left_x .. bottom_right_y, the text
// in "content", and confidence_scores.average_content_confidence_score.
const hasCorners = (b) => b.top_left_x != null && b.bottom_right_x != null;
const normalizeBlock = (block) => {
  if (!block) return null;
  const bbox = block.bbox || block.bounding_box || block.box || null;
  const coords = hasCorners(block)
    ? [block.top_left_x, block.top_left_y, block.bottom_right_x, block.bottom_right_y].map((n) => Number(n) || 0)
    : Array.isArray(bbox)
      ? bbox.map((n) => Number(n) || 0)
      : (bbox && typeof bbox === "object")
        ? [Number(bbox.x0 || bbox.left || 0), Number(bbox.y0 || bbox.top || 0), Number(bbox.x1 || bbox.right || 0), Number(bbox.y1 || bbox.bottom || 0)]
        : null;
  const cs = block.confidence_scores;
  const conf = block.confidence ?? block.score ?? cs?.average_content_confidence_score ?? (cs ? null : 1);
  return {
    text: block.text || block.markdown || block.content || "",
    bbox: coords,
    confidence: conf == null ? null : Number(conf),
    type: block.type || "text",
  };
};

const normalizePage = (page, index) => {
  const pageBlocks = page.blocks || page.elements || page.text_blocks || [];
  return {
    index: Number(page.index != null ? page.index : page.page_number || index),
    width: Number(page.width || (page.dimensions && page.dimensions.width) || 0),
    height: Number(page.height || (page.dimensions && page.dimensions.height) || 0),
    blocks: pageBlocks.map(normalizeBlock).filter(Boolean),
  };
};

// Every caller (PO OCR layer, document OCR, gun drawings) needs text with
// block boxes, and the response carries text only in blocks (page markdown is
// not read). So every request is the documented one: a data-URI document,
// include_blocks on an OCR 4 or newer model ("latest" points there), block
// confidences, and the realtime endpoint. There is no synchronous
// /v1/ocr/batch endpoint (Mistral batch is an async job API), and the old
// document_base64 / bbox_format / mistral-ocr-3 request was not documented.
// MISTRAL_OCR_MODEL is not read: Bet 1 set it to an OCR 3 id, which rejects
// include_blocks. opts.blocks and opts.batch are accepted and ignored.
const BLOCKS_OCR_MODEL = "mistral-ocr-latest";
const REALTIME_OCR_URL = "https://api.mistral.ai/v1/ocr";

export const ocrDocument = async ({ buffer, mimeType, opts }) => {
  const apiKey = resolveMistralKey(opts);
  if (!apiKey) throw new Error("Mistral API key not set (tenant docai_mistral_api_key_enc or MISTRAL_API_KEY env)");
  const model = (opts && opts.model) || process.env.MISTRAL_OCR_BLOCKS_MODEL || BLOCKS_OCR_MODEL;
  const headers = {
    "Content-Type": "application/json",
    "Authorization": "Bearer " + apiKey,
  };
  const isImage = String(mimeType || "").startsWith("image/");
  const dataUri = "data:" + (mimeType || "application/pdf") + ";base64," + arrayBufferToBase64(buffer);
  const document = isImage ? { type: "image_url", image_url: dataUri } : { type: "document_url", document_url: dataUri };
  const body = JSON.stringify({ model, document, include_image_base64: false, include_blocks: true, confidence_scores_granularity: "block" });
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let resp;
    try {
      resp = await safeFetch(REALTIME_OCR_URL, { method: "POST", headers, body });
    } catch (networkErr) {
      lastErr = new Error("Mistral network error: " + networkErr.message);
      if (attempt < 3) { await sleep(Math.min(8000, 600 * Math.pow(2, attempt - 1))); continue; }
      throw lastErr;
    }
    if (RETRYABLE.has(resp.status) && attempt < 3) {
      const retry = Number(resp.headers.get("retry-after")) * 1000;
      await sleep(Number.isFinite(retry) && retry > 0 ? retry : Math.min(8000, 600 * Math.pow(2, attempt - 1)));
      continue;
    }
    const text = await resp.text();
    // Mistral's error bodies have no "error" key, so without this a rejected
    // request read as zero pages and the OCR failed with no reason given.
    if (resp.status >= 400) throw new Error("Mistral OCR HTTP " + resp.status + ": " + text.slice(0, 300));
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (_) { throw new Error("Mistral returned non-JSON (status " + resp.status + "): " + text.slice(0, 300)); }
    if (parsed && parsed.error) throw new Error("Mistral OCR error: " + (parsed.error.message || parsed.error));
    const pages = (parsed.pages || []).map((page, idx) => normalizePage(page, idx));
    return {
      pages,
      raw: parsed,
      model: parsed.model || model,
      mimeType: mimeType || null,
    };
  }
  throw lastErr || new Error("Mistral OCR failed after retries");
};

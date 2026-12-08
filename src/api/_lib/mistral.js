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

// Bet 1: default model bumped to mistral-ocr-3 (released Dec 2025).
// Per https://mistral.ai/news/mistral-ocr-3 :
//   - $2 / 1k pages standard, $1 / 1k pages batch (50% off)
//   - 79.75 OmniDocBench, 88.9% handwriting, 96.6% tables
//   - 35+ languages incl. Hindi/Chinese/Arabic/Cyrillic
//
// `opts.batch === true` switches the call to the /v1/ocr/batch
// endpoint for the 50% discount on non-realtime traffic.
const DEFAULT_OCR_MODEL = "mistral-ocr-3";
// include_blocks needs OCR 4 or newer; "latest" points there.
const BLOCKS_OCR_MODEL = "mistral-ocr-latest";
const REALTIME_OCR_URL = "https://api.mistral.ai/v1/ocr";
const BATCH_OCR_URL    = "https://api.mistral.ai/v1/ocr/batch";

// opts.blocks: ask for block boxes (gun drawings, G-7). The request then uses
// the documented data-URI document, an OCR 4 model, block confidences, and
// the realtime endpoint (the docs do not say the batch endpoint takes blocks).
export const ocrDocument = async ({ buffer, filename, mimeType, opts }) => {
  const apiKey = resolveMistralKey(opts);
  if (!apiKey) throw new Error("Mistral API key not set (tenant docai_mistral_api_key_enc or MISTRAL_API_KEY env)");
  const blocks = opts?.blocks === true;
  const model = (opts && opts.model)
    || (blocks ? process.env.MISTRAL_OCR_BLOCKS_MODEL || BLOCKS_OCR_MODEL : null)
    || process.env.MISTRAL_OCR_MODEL
    || DEFAULT_OCR_MODEL;
  const useBatch = opts?.batch === true && !blocks;
  const ocrUrl = useBatch ? BATCH_OCR_URL : REALTIME_OCR_URL;
  const headers = {
    "Content-Type": "application/json",
    "Authorization": "Bearer " + apiKey,
  };
  const isImage = String(mimeType || "").startsWith("image/");
  const dataUri = "data:" + (mimeType || "application/pdf") + ";base64," + arrayBufferToBase64(buffer);
  const document = !blocks
    ? { type: "document_base64", document_name: filename || "document", document_base64: arrayBufferToBase64(buffer) }
    : isImage ? { type: "image_url", image_url: dataUri } : { type: "document_url", document_url: dataUri };
  const body = JSON.stringify(blocks
    ? { model, document, include_image_base64: false, include_blocks: true, confidence_scores_granularity: "block" }
    : { model, document, include_image_base64: false, bbox_format: "xyxy" });
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let resp;
    try {
      resp = await safeFetch(ocrUrl, { method: "POST", headers, body });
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
      batch: useBatch,
    };
  }
  throw lastErr || new Error("Mistral OCR failed after retries");
};

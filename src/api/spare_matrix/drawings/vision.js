// /api/spare_matrix/drawings/vision
//
// G-8 of docs/GUN_DRAWING_PART_HIGHLIGHT.md: measure the vision fallback, then
// turn it on per tenant (GD-5).
//
//   GET                  -> { enabled, min_truths, summary, drawings }
//                           drawings: committed drawings with reviewed balloons
//                           (the golden set) and their last measurement.
//   POST { id }          -> measure one drawing (one request per file, as the
//                           index route): vision on the pages with reviewed
//                           balloons, scored by scoreVision, saved to
//                           gun_drawings.vision_eval. Paid call, admin only.
//   POST { enabled }     -> the switch. Turning it on needs a measurement of at least
//                           MIN_TRUTHS reviewed balloons. Admin only.
//
// The golden set is the tenant's own reviewed balloons: confirmed callouts
// (manual boxes included) are the truth, rejected callouts are known wrong
// spots. A confirmed vision box is left out of the truth, because vision
// would be measured against itself. Needs migration 277.

import { applyCors, handlePreflight, json, readBody, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";
import { recordAudit } from "../../_lib/audit.js";
import { tenantSettings } from "../../_lib/stripe-client.js";
import { visionBalloons, scoreVision, sumEvals, MAX_VISION_PAGES } from "../../_lib/drawing-vision.js";

export const MIN_TRUTHS = 30;
const MIGRATION_RE = /schema cache|does not exist|column/i;
const NEEDS_MIGRATION = { error: { code: "NEEDS_MIGRATION", message: "The vision fallback needs migrations 276 and 277. Ask an admin to apply it." } };
const BUDGET_MS = 55000;

class NeedsMigration extends Error {}
const check = (r) => {
  if (r.error && MIGRATION_RE.test(r.error.message || "")) throw new NeedsMigration();
  if (r.error) throw new Error(r.error.message);
  return r.data;
};

// The golden set: one committed drawing per file with confirmed balloons.
// Supabase returns at most 1000 rows a read, so both reads go in pages.
const PAGE = 1000;
const goldenSet = async (svc, tenantId) => {
  const truths = new Map();
  for (let from = 0; ; from += PAGE) {
    const cs = check(await svc.from("drawing_callouts").select("id, document_id, source")
      .eq("tenant_id", tenantId).eq("kind", "balloon").eq("link_status", "confirmed")
      .order("id").range(from, from + PAGE - 1)) || [];
    for (const c of cs) if (c.source !== "vision") truths.set(c.document_id, (truths.get(c.document_id) || 0) + 1);
    if (cs.length < PAGE) break;
  }
  if (!truths.size) return [];
  const docs = [...truths.keys()];
  const gd = [];
  for (let i = 0; i < docs.length; i += 200) {
    gd.push(...(check(await svc.from("gun_drawings").select("id, gun_no, kind, format, document_id, original_filename, vision_eval")
      .eq("tenant_id", tenantId).eq("status", "committed").in("document_id", docs.slice(i, i + 200))) || []));
  }
  const byDoc = new Map();
  for (const d of gd) {
    if (!["pdf", "image"].includes(d.format)) continue;
    const had = byDoc.get(d.document_id);
    if (!had || (!had.vision_eval && d.vision_eval)) byDoc.set(d.document_id, d);
  }
  return [...byDoc.values()].map((d) => ({
    id: d.id, gun_no: d.gun_no, kind: d.kind, filename: d.original_filename, truths: truths.get(d.document_id), vision_eval: d.vision_eval || null,
  }));
};

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);
  const deadlineAt = Date.now() + BUDGET_MS;
  try {
    const ctx = await resolveContext(req);
    const svc = serviceClient();

    if (req.method === "GET") {
      requirePermission(ctx, "read");
      const flag = check(await svc.from("tenant_settings").select("drawing_vision_enabled").eq("tenant_id", ctx.tenantId).maybeSingle());
      const drawings = await goldenSet(svc, ctx.tenantId);
      return json(res, 200, { enabled: !!flag?.drawing_vision_enabled, min_truths: MIN_TRUTHS, summary: sumEvals(drawings.map((d) => d.vision_eval)), drawings });
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return json(res, 405, { error: { message: "Method not allowed" } });
    }
    // Paid calls and a tenant switch: admin config.
    requirePermission(ctx, "admin");
    const body = await readBody(req);

    if (typeof body?.enabled === "boolean") {
      const summary = sumEvals((await goldenSet(svc, ctx.tenantId)).map((d) => d.vision_eval));
      if (body.enabled && summary.truths < MIN_TRUTHS) {
        return json(res, 400, { error: { code: "NOT_MEASURED", message: `Measure vision against at least ${MIN_TRUTHS} reviewed balloons first (now ${summary.truths}).` } });
      }
      const up = check(await svc.from("tenant_settings")
        .upsert({ tenant_id: ctx.tenantId, drawing_vision_enabled: body.enabled }, { onConflict: "tenant_id" })
        .select("drawing_vision_enabled").maybeSingle());
      await recordAudit(ctx, {
        action: "drawing_vision_toggle", objectType: "tenant_settings", objectId: null,
        after: { enabled: body.enabled, precision: summary.precision, recall: summary.recall, truths: summary.truths },
      });
      return json(res, 200, { enabled: !!up?.drawing_vision_enabled, summary });
    }

    if (!body?.id) return json(res, 400, { error: { message: "id or enabled required" } });
    const row = check(await svc.from("gun_drawings").select("id, document_id, format, status, vision_eval")
      .eq("tenant_id", ctx.tenantId).eq("id", body.id).maybeSingle());
    if (!row) return json(res, 404, { error: { message: "drawing not found" } });
    if (row.status !== "committed" || !["pdf", "image"].includes(row.format) || !row.document_id) {
      return json(res, 400, { error: { message: "Vision is measured on committed PDF and image drawings only." } });
    }
    // Scan gate: the bytes go to an LLM (as the index route).
    const doc = check(await svc.from("documents").select("id, storage_bucket, storage_path, mime_type, scan_status")
      .eq("tenant_id", ctx.tenantId).eq("id", row.document_id).maybeSingle());
    if (!doc) return json(res, 404, { error: { message: "drawing file not found" } });
    if (["quarantined", "rejected", "pending", "unverified"].includes(doc.scan_status) || !doc.scan_status) {
      return json(res, 409, { error: { code: "DOCUMENT_NOT_SCANNED", message: "The file has not passed the scan." } });
    }

    const cs = check(await svc.from("drawing_callouts").select("kind, page_no, label, bbox, link_status, source")
      .eq("tenant_id", ctx.tenantId).eq("document_id", doc.id));
    const balloons = (cs || []).filter((c) => c.kind === "balloon" && c.bbox && c.page_no);
    const truths = balloons.filter((c) => c.link_status === "confirmed" && c.source !== "vision");
    const negatives = balloons.filter((c) => c.link_status === "rejected");
    if (!truths.length) return json(res, 400, { error: { message: "This drawing has no reviewed balloons to measure against." } });
    const pageNos = [...new Set(truths.map((t) => t.page_no))].sort((a, b) => a - b).slice(0, MAX_VISION_PAGES);
    const rowLabels = (cs || []).filter((c) => c.kind === "parts_list_row" && c.label).map((c) => c.label);
    const labels = [...new Set(rowLabels.length ? rowLabels : truths.map((t) => t.label))];
    const pages = pageNos.map((n) => {
      const b = truths.find((t) => t.page_no === n).bbox;
      return { page_no: n, width: Number(b.page_width), height: Number(b.page_height), items: [] };
    });

    const dl = await svc.storage.from(doc.storage_bucket).download(doc.storage_path);
    if (dl.error || !dl.data) return json(res, 502, { error: { message: "Could not read the file from storage." } });
    const bytes = Buffer.from(await dl.data.arrayBuffer());
    const mime = row.format === "image" ? (doc.mime_type || "image/png") : "application/pdf";
    const settings = await tenantSettings(svc, ctx.tenantId);
    const v = await visionBalloons({ svc, settings, tenantId: ctx.tenantId, bytes, mime, pages, labels, deadlineAt });
    if (!v.ok) return json(res, 502, { error: { code: "VISION_FAILED", message: "The vision call failed: " + v.error }, runs: v.runs });

    // Score only the pages the model answered.
    const ok = new Set(v.runs.filter((r) => !r.error).map((r) => r.page));
    const on = (c) => ok.has(c.page_no);
    const evalRow = {
      ...scoreVision(v.callouts.filter(on), truths.filter(on), negatives.filter(on)),
      pages: [...ok],
      model: v.runs.find((r) => !r.error)?.model || null,
      cost_usd: v.cost_usd,
      measured_at: new Date().toISOString(),
    };
    check(await svc.from("gun_drawings").update({ vision_eval: evalRow }).eq("tenant_id", ctx.tenantId).eq("id", row.id).select("id").maybeSingle());
    await recordAudit(ctx, {
      action: "gun_drawing_vision_measure", objectType: "gun_drawing", objectId: row.id,
      detail: `tp ${evalRow.tp} fp ${evalRow.fp} truths ${evalRow.truths}`,
    });
    return json(res, 200, { vision_eval: evalRow, errors: v.runs.filter((r) => r.error) });
  } catch (err) {
    if (err instanceof NeedsMigration) return json(res, 409, NEEDS_MIGRATION);
    sendError(res, err);
  }
}

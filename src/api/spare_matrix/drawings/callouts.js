// GET /api/spare_matrix/drawings/callouts?drawing_id=<gun_drawings.id>
//
// The balloons and parts-list rows the index (G-4) read from one drawing,
// for the viewer and review mode (G-5). Callouts belong to the file, so the
// drawing row is read first (tenant-scoped), then the callouts of its
// document. Every link status is returned; the viewer decides what to draw
// (GD-1: auto and confirmed by default).
//
// categories (G-6, section 8.3): for each part_key, the spare-matrix columns
// whose cell for this gun's row holds the part.
//
// revision (G-9, section 7): this drawing's revision, the revision it replaced
// (id, revision, file name, for a link to the old file), and the index's
// revision_diff and bom_check.

import { applyCors, handlePreflight, json, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";
import { normPart } from "../../_lib/line-compare.js";

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return json(res, 405, { error: { message: "Method not allowed" } });
  }
  try {
    const ctx = await resolveContext(req);
    requirePermission(ctx, "read");
    const id = req.query.drawing_id;
    if (!id) return json(res, 400, { error: { message: "drawing_id required" } });
    const svc = serviceClient();

    // "*": a database without migration 275 has no revision columns yet.
    const row = await svc.from("gun_drawings").select("*")
      .eq("tenant_id", ctx.tenantId).eq("id", id).maybeSingle();
    if (row.error) throw new Error(row.error.message);
    if (!row.data) return json(res, 404, { error: { message: "drawing not found" } });
    if (!row.data.document_id) return json(res, 200, { drawing_id: id, document_id: null, callouts: [], categories: {} });

    const q = await svc.from("drawing_callouts").select("*")
      .eq("tenant_id", ctx.tenantId).eq("document_id", row.data.document_id)
      .order("page_no", { ascending: true }).order("label", { ascending: true });
    if (q.error && /schema cache|does not exist|relation/i.test(q.error.message || "")) {
      return json(res, 409, { error: { code: "NEEDS_MIGRATION", message: "Drawing callouts need migration 276. Ask an admin to apply it." } });
    }
    if (q.error) throw new Error(q.error.message);
    const categories = await gunCategories(svc, ctx.tenantId, row.data.row_id);
    let replaces = null;
    if (row.data.supersedes_id) {
      const o = await svc.from("gun_drawings").select("id, revision, original_filename")
        .eq("tenant_id", ctx.tenantId).eq("id", row.data.supersedes_id).maybeSingle();
      if (o.error) throw new Error(o.error.message);
      replaces = o.data || null;
    }
    const det = row.data.index_detail || {};
    const revision = { revision: row.data.revision ?? null, replaces, diff: det.revision_diff || null, bom_check: det.bom_check || null };
    return json(res, 200, { drawing_id: id, document_id: row.data.document_id, callouts: q.data || [], categories, revision });
  } catch (err) {
    sendError(res, err);
  }
}

// { part_key: [column names] } from the gun's spare-matrix row cells
// ("PART1\nPART2", the same split as the cell picker).
export async function gunCategories(svc, tenantId, rowId) {
  if (!rowId) return {};
  const r = await svc.from("spare_matrix_rows").select("spare_values")
    .eq("tenant_id", tenantId).eq("id", rowId).maybeSingle();
  if (r.error) throw new Error(r.error.message);
  const out = {};
  for (const [col, cell] of Object.entries(r.data?.spare_values || {})) {
    for (const p of String(cell ?? "").split(/[\n,]/)) {
      const k = normPart(p);
      if (k && !(out[k] ||= []).includes(col)) out[k].push(col);
    }
  }
  return out;
}

// GET /api/spare_matrix/drawings/callouts?drawing_id=<gun_drawings.id>
//
// The balloons and parts-list rows the index (G-4) read from one drawing,
// for the viewer and review mode (G-5). Callouts belong to the file, so the
// drawing row is read first (tenant-scoped), then the callouts of its
// document. Every link status is returned; the viewer decides what to draw
// (GD-1: auto and confirmed by default).

import { applyCors, handlePreflight, json, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";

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

    const row = await svc.from("gun_drawings").select("id, document_id")
      .eq("tenant_id", ctx.tenantId).eq("id", id).maybeSingle();
    if (row.error) throw new Error(row.error.message);
    if (!row.data) return json(res, 404, { error: { message: "drawing not found" } });
    if (!row.data.document_id) return json(res, 200, { drawing_id: id, document_id: null, callouts: [] });

    const q = await svc.from("drawing_callouts").select("*")
      .eq("tenant_id", ctx.tenantId).eq("document_id", row.data.document_id)
      .order("page_no", { ascending: true }).order("label", { ascending: true });
    if (q.error && /schema cache|does not exist|relation/i.test(q.error.message || "")) {
      return json(res, 409, { error: { code: "NEEDS_MIGRATION", message: "Drawing callouts need migration 276. Ask an admin to apply it." } });
    }
    if (q.error) throw new Error(q.error.message);
    return json(res, 200, { drawing_id: id, document_id: row.data.document_id, callouts: q.data || [] });
  } catch (err) {
    sendError(res, err);
  }
}

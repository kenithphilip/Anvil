// GET /api/spare_matrix/drawings/locate?part_no=A,B&row_id=|bom_asset_id=&include_unconfirmed=1
//
// Part to drawing (G-6, section 8.2 of docs/GUN_DRAWING_PART_HIGHLIGHT.md):
// the committed gun drawings that show a part, with the callouts that show it.
//
//  - part_no: one or more part numbers, comma-separated (a spare-matrix cell
//    can hold two). Matched on part_key (normPart), the key the index wrote.
//  - row_id or bom_asset_id: only the drawings of that gun. With a scope and no
//    part_no, every linked callout of those drawings comes back (the gun BOM
//    drawer marks the lines that have one).
//
// GD-1: auto and confirmed links only, unless include_unconfirmed=1.
// Callouts belong to the file; a file several guns share comes back once per
// gun drawing row.

import { applyCors, handlePreflight, json, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";
import { normPart } from "../../_lib/line-compare.js";

const MAX_PARTS = 20;
const MAX_CALLOUTS = 2000;
const KIND_RANK = { drawing_2d: 0, eg_sheet: 1, drawing_3d: 2 };
const DRAWING_COLS = "id, matrix_id, row_id, gun_no, kind, format, document_id, original_filename, revision, drawing_no, index_status, bom_asset_id";
const CALLOUT_COLS = "id, document_id, kind, page_no, label, part_no, part_key, link_status";
const needsMigration = (e) => /schema cache|does not exist|relation|column/i.test(e?.message || "");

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
    const keys = [...new Set(String(req.query.part_no || "").split(",").map(normPart).filter(Boolean))].slice(0, MAX_PARTS);
    const rowId = req.query.row_id || null;
    const assetId = req.query.bom_asset_id || null;
    if (!keys.length && !rowId && !assetId) {
      return json(res, 400, { error: { message: "part_no, row_id or bom_asset_id required" } });
    }
    const statuses = ["auto", "confirmed"].concat(req.query.include_unconfirmed === "1" ? ["needs_review"] : []);
    const svc = serviceClient();

    const drawingsQuery = () => svc.from("gun_drawings").select(DRAWING_COLS)
      .eq("tenant_id", ctx.tenantId).eq("status", "committed").not("document_id", "is", null);

    // With a scope, read that gun's drawings first; else start from the callouts.
    let drawings = null;
    if (rowId || assetId) {
      let q = drawingsQuery();
      if (rowId) q = q.eq("row_id", rowId);
      if (assetId) q = q.eq("bom_asset_id", assetId);
      const d = await q;
      if (d.error && needsMigration(d.error)) return migration(res);
      if (d.error) throw new Error(d.error.message);
      drawings = d.data || [];
      if (!drawings.length) return json(res, 200, { part_keys: keys, drawings: [] });
    }

    let cq = svc.from("drawing_callouts").select(CALLOUT_COLS)
      .eq("tenant_id", ctx.tenantId).in("link_status", statuses);
    cq = keys.length ? cq.in("part_key", keys) : cq.not("part_key", "is", null);
    if (drawings) cq = cq.in("document_id", [...new Set(drawings.map((d) => d.document_id))]);
    const c = await cq.order("page_no", { ascending: true }).order("label", { ascending: true }).limit(MAX_CALLOUTS);
    if (c.error && needsMigration(c.error)) return migration(res);
    if (c.error) throw new Error(c.error.message);
    const callouts = c.data || [];
    if (!callouts.length) return json(res, 200, { part_keys: keys, drawings: [] });

    if (!drawings) {
      const d = await drawingsQuery().in("document_id", [...new Set(callouts.map((x) => x.document_id))]);
      if (d.error && needsMigration(d.error)) return migration(res);
      if (d.error) throw new Error(d.error.message);
      drawings = d.data || [];
    }

    const byDoc = new Map();
    for (const x of callouts) {
      if (!byDoc.has(x.document_id)) byDoc.set(x.document_id, []);
      byDoc.get(x.document_id).push(x);
    }
    const out = drawings
      .filter((d) => byDoc.has(d.document_id))
      .map((d) => ({ ...d, callouts: byDoc.get(d.document_id) }))
      .sort((a, b) => String(a.gun_no || "").localeCompare(String(b.gun_no || ""), undefined, { numeric: true })
        || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9));
    return json(res, 200, { part_keys: keys, drawings: out, truncated: callouts.length >= MAX_CALLOUTS });
  } catch (err) {
    sendError(res, err);
  }
}

function migration(res) {
  return json(res, 409, { error: { code: "NEEDS_MIGRATION", message: "Drawing lookup needs migrations 275 and 276. Ask an admin to apply them." } });
}

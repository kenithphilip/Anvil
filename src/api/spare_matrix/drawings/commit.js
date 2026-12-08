// POST /api/spare_matrix/drawings/commit
// Body: { matrix_id, ids?: [drawingId,...] }
//
// Commit reviewed drawings: flip status staged -> committed. Only rows that
// bound to a gun (matched | matched_suffix | resolved | new_revision) with a
// gun_no and a payload (document_id or link_url) are eligible. Enforces one
// committed artifact per (matrix, gun, kind) — a row whose gun+kind is already
// committed is left staged and flagged 'duplicate' rather than committed,
// UNLESS the reviewer chose "Replace (new revision)" (match_status
// 'new_revision'): then the old row becomes 'superseded' and the new row
// records supersedes_id (migration 275).
//
// Also copies the gun's BOM asset (spare_matrix_rows.bom_asset_id, else the
// gun_no -> bom_assets resolution) onto the committed row, so the item master
// can find the drawing without going through a matrix.

import { applyCors, handlePreflight, json, readBody, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";
import { recordAudit } from "../../_lib/audit.js";
import { normGun } from "../../_lib/gun-drawing-match.js";
import { resolveGunAssets } from "../../_lib/gun-asset-link.js";

const COMMITTABLE = new Set(["matched", "matched_suffix", "resolved", "new_revision"]);

// The match_status a committed row keeps.
const committedMatchStatus = (s) => (s === "matched" || s === "new_revision" ? s : "resolved");

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);
  if (req.method !== "POST") return json(res, 405, { error: { message: "Method not allowed" } });
  try {
    const ctx = await resolveContext(req);
    requirePermission(ctx, "write");
    const body = await readBody(req);
    const matrixId = body.matrix_id;
    if (!matrixId) return json(res, 400, { error: { message: "matrix_id required" } });
    const ids = Array.isArray(body.ids) ? body.ids : null;

    const svc = serviceClient();

    // Candidate staged rows.
    let q = svc.from("gun_drawings").select("*").eq("tenant_id", ctx.tenantId).eq("matrix_id", matrixId).eq("status", "staged");
    if (ids) q = q.in("id", ids);
    const staged = await q;
    if (staged.error) throw new Error(staged.error.message);

    // Existing committed (matrix, gun, kind) keys to block duplicates, with the
    // row id a new revision supersedes.
    const committed = await svc.from("gun_drawings").select("id, gun_no, kind")
      .eq("tenant_id", ctx.tenantId).eq("matrix_id", matrixId).eq("status", "committed");
    if (committed.error) throw new Error(committed.error.message);
    const takenKey = (gun, kind) => normGun(gun) + "::" + kind;
    const taken = new Map((committed.data || []).map((r) => [takenKey(r.gun_no, r.kind), r.id]));

    // The gun's BOM asset: the matrix row's durable link first, then the
    // gun_no resolution (best-effort; an empty map never blocks a commit).
    const stagedRows = staged.data || [];
    const rowIds = [...new Set(stagedRows.map((r) => r.row_id).filter(Boolean))];
    const assetByRow = new Map();
    if (rowIds.length) {
      const gr = await svc.from("spare_matrix_rows").select("id, bom_asset_id").eq("tenant_id", ctx.tenantId).in("id", rowIds);
      for (const g of (gr.data || [])) if (g.bom_asset_id) assetByRow.set(g.id, g.bom_asset_id);
    }
    const assetByGun = await resolveGunAssets(svc, ctx.tenantId, stagedRows.map((r) => r.gun_no));
    const bomAssetOf = (r) => assetByRow.get(r.row_id) || assetByGun.get(String(r.gun_no || "").trim().toUpperCase()) || null;

    const committedIds = [];
    const superseded = [];
    const skipped = [];
    for (const r of stagedRows) {
      const hasPayload = !!(r.document_id || r.link_url);
      if (!COMMITTABLE.has(r.match_status) || !r.gun_no || !hasPayload) {
        skipped.push({ id: r.id, reason: !r.gun_no ? "no gun" : !hasPayload ? "no file/link" : "unresolved (" + r.match_status + ")" });
        continue;
      }
      const key = takenKey(r.gun_no, r.kind);
      let oldId = null;
      if (taken.has(key)) {
        if (r.match_status !== "new_revision") {
          // Already committed for this gun+kind — flag and leave staged.
          await svc.from("gun_drawings").update({ match_status: "duplicate" }).eq("tenant_id", ctx.tenantId).eq("id", r.id);
          skipped.push({ id: r.id, reason: "duplicate — a " + r.kind + " is already committed for gun " + r.gun_no });
          continue;
        }
        // New revision: free the slot by superseding the committed row first.
        oldId = taken.get(key);
        const sup = await svc.from("gun_drawings").update({ status: "superseded" })
          .eq("tenant_id", ctx.tenantId).eq("id", oldId).eq("status", "committed").select("id");
        if (sup.error) {
          skipped.push({ id: r.id, reason: "could not supersede the committed drawing (" + sup.error.message + "); migration 275 may not be applied" });
          continue;
        }
      }

      const patch = { status: "committed", match_status: committedMatchStatus(r.match_status) };
      if (oldId) patch.supersedes_id = oldId;
      const assetId = bomAssetOf(r);
      if (assetId) patch.bom_asset_id = assetId;
      let upd = await svc.from("gun_drawings").update(patch).eq("tenant_id", ctx.tenantId).eq("id", r.id).select("id");
      // bom_asset_id is a nullable attribute (migration 275); a database that
      // lags it still commits, without the link.
      if (upd.error && !oldId && patch.bom_asset_id && /bom_asset_id|schema cache/i.test(upd.error.message || "")) {
        delete patch.bom_asset_id;
        upd = await svc.from("gun_drawings").update(patch).eq("tenant_id", ctx.tenantId).eq("id", r.id).select("id");
      }
      if (upd.error) {
        // Put the old revision back so the gun never loses its drawing.
        if (oldId) await svc.from("gun_drawings").update({ status: "committed" }).eq("tenant_id", ctx.tenantId).eq("id", oldId);
        // Unique-index race backstop: another concurrent commit won.
        skipped.push({ id: r.id, reason: "commit conflict" });
        continue;
      }
      if (oldId) superseded.push({ id: oldId, by: r.id });
      taken.set(key, r.id);
      committedIds.push(r.id);
    }

    await recordAudit(ctx, {
      action: "gun_drawings_commit",
      objectType: "spare_matrix",
      objectId: matrixId,
      detail: { committed: committedIds.length, skipped: skipped.length, superseded },
    });

    return json(res, 200, { committed: committedIds, superseded, skipped });
  } catch (err) {
    sendError(res, err);
  }
}

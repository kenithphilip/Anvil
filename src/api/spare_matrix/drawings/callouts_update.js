// POST /api/spare_matrix/drawings/callouts/update
//
// Review actions on the callouts the index (G-4) read from a gun drawing.
// G-5 of docs/GUN_DRAWING_PART_HIGHLIGHT.md (sections 5.4, 8.4). Body, one of:
//   { id, link_status: 'confirmed' | 'rejected' | 'needs_review' }
//       decide one callout ('needs_review' undoes a decision)
//   { id, part_no, description? }      give it another part; that confirms it
//   { id, bbox, page_no? }             move its box
//   { drawing_id, create: { page_no, bbox, part_no, label?, description? } }
//       a box a person drew (source 'manual', confirmed)
//   { drawing_id, confirm_all: true }  confirm every 'auto' callout of the file
//
// A decision records confirmed_by (ctx.user.id) and confirmed_at. A re-index
// keeps confirmed, rejected and manual callouts. After each change, the
// committed drawings of the file get fresh counts and index_status.

import { applyCors, handlePreflight, json, readBody, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission, requireAction } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";
import { recordAudit } from "../../_lib/audit.js";
import { normPart } from "../../_lib/line-compare.js";
import { normLabel } from "../../_lib/drawing-callouts.js";

const DECISIONS = new Set(["confirmed", "rejected", "needs_review"]);
const BOX_KEYS = ["x0", "y0", "x1", "y1", "page_width", "page_height"];

// The EvidenceBbox shape, page units, a real area.
export const cleanBox = (b) => {
  if (!b || typeof b !== "object") return null;
  const n = Object.fromEntries(BOX_KEYS.map((k) => [k, Number(b[k])]));
  if (!BOX_KEYS.every((k) => Number.isFinite(n[k]))) return null;
  if (!(n.x1 > n.x0) || !(n.y1 > n.y0) || !(n.page_width > 0) || !(n.page_height > 0)) return null;
  return n;
};
const cleanText = (s, max = 120) => {
  const t = typeof s === "string" ? s.trim() : "";
  return t ? t.slice(0, max) : null;
};

// Fresh counts on every committed, indexed drawing of the file. A drawing
// with a reason (gun_mismatch, multi_gun, low_coverage) stays in review.
const refresh = async (svc, tenantId, documentId) => {
  const cs = await svc.from("drawing_callouts").select("link_status").eq("tenant_id", tenantId).eq("document_id", documentId);
  if (cs.error) throw new Error(cs.error.message);
  const counts = (cs.data || []).reduce((a, c) => { a[c.link_status] = (a[c.link_status] || 0) + 1; return a; }, {});
  const ds = await svc.from("gun_drawings").select("id, index_status, index_detail")
    .eq("tenant_id", tenantId).eq("document_id", documentId).eq("status", "committed").in("index_status", ["indexed", "needs_review"]);
  if (ds.error) throw new Error(ds.error.message);
  for (const d of ds.data || []) {
    const detail = { ...(d.index_detail || {}), counts };
    const status = detail.reasons?.length || counts.needs_review ? "needs_review" : "indexed";
    const u = await svc.from("gun_drawings").update({ index_status: status, index_detail: detail }).eq("tenant_id", tenantId).eq("id", d.id);
    if (u.error) throw new Error(u.error.message);
  }
  return counts;
};

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);
  if (req.method !== "POST") return json(res, 405, { error: { message: "Method not allowed" } });
  try {
    const ctx = await resolveContext(req);
    requirePermission(ctx, "write");
    requireAction(ctx, "drawing.index");
    const body = await readBody(req);
    const svc = serviceClient();
    const decided = () => ({ confirmed_by: ctx.user?.id || null, confirmed_at: new Date().toISOString() });
    const audit = (objectId, detail) => recordAudit(ctx, { action: "drawing_callout_review", objectType: "drawing_callout", objectId, detail });

    // File-level actions name the drawing; the callouts belong to its file.
    if (body.drawing_id) {
      const d = await svc.from("gun_drawings").select("id, document_id").eq("tenant_id", ctx.tenantId).eq("id", body.drawing_id).maybeSingle();
      if (d.error) throw new Error(d.error.message);
      if (!d.data?.document_id) return json(res, 404, { error: { message: "drawing not found" } });
      const documentId = d.data.document_id;

      if (body.confirm_all === true) {
        const u = await svc.from("drawing_callouts").update({ link_status: "confirmed", ...decided() })
          .eq("tenant_id", ctx.tenantId).eq("document_id", documentId).eq("link_status", "auto").select("id");
        if (u.error) throw new Error(u.error.message);
        await audit(body.drawing_id, "confirm_all " + (u.data || []).length);
        return json(res, 200, { confirmed: (u.data || []).length, counts: await refresh(svc, ctx.tenantId, documentId) });
      }

      if (body.create) {
        const c = body.create;
        const bbox = cleanBox(c.bbox);
        const pageNo = Number(c.page_no);
        const partNo = cleanText(c.part_no);
        if (!bbox || !Number.isInteger(pageNo) || pageNo < 1) return json(res, 400, { error: { message: "create needs page_no and a box with x0 < x1, y0 < y1 and the page size" } });
        if (!partNo) return json(res, 400, { error: { message: "create needs part_no" } });
        const label = cleanText(c.label, 20);
        const ins = await svc.from("drawing_callouts").insert({
          tenant_id: ctx.tenantId, document_id: documentId, page_no: pageNo, kind: "balloon",
          label: label ? normLabel(label) : null, label_raw: label, bbox,
          part_no: partNo, part_key: normPart(partNo) || null, description: cleanText(c.description, 300), qty: null,
          source: "manual", detect_score: 1, match_score: null, link_score: 1, link_status: "confirmed",
          link_detail: { rule: "manual" }, ...decided(),
        }).select("*").single();
        if (ins.error) throw new Error(ins.error.message);
        await audit(ins.data.id, "create " + partNo);
        return json(res, 200, { callout: ins.data, counts: await refresh(svc, ctx.tenantId, documentId) });
      }
      return json(res, 400, { error: { message: "drawing_id needs confirm_all or create" } });
    }

    if (!body.id) return json(res, 400, { error: { message: "id or drawing_id required" } });
    const cur = await svc.from("drawing_callouts").select("*").eq("tenant_id", ctx.tenantId).eq("id", body.id).maybeSingle();
    if (cur.error) throw new Error(cur.error.message);
    if (!cur.data) return json(res, 404, { error: { message: "callout not found" } });
    const row = cur.data;

    const patch = {};
    if (body.link_status !== undefined) {
      if (!DECISIONS.has(body.link_status)) return json(res, 400, { error: { message: "link_status must be confirmed, rejected or needs_review" } });
      patch.link_status = body.link_status;
      Object.assign(patch, body.link_status === "needs_review" ? { confirmed_by: null, confirmed_at: null } : decided());
    }
    if (body.part_no !== undefined) {
      const partNo = cleanText(body.part_no);
      if (!partNo) return json(res, 400, { error: { message: "part_no must not be empty" } });
      Object.assign(patch, {
        part_no: partNo, part_key: normPart(partNo) || null, description: cleanText(body.description, 300),
        link_status: "confirmed", ...decided(),
        link_detail: { ...(row.link_detail || {}), rule: "manual_part", reassigned_from: row.part_no || null },
      });
    }
    if (body.bbox !== undefined) {
      const bbox = cleanBox(body.bbox);
      if (!bbox) return json(res, 400, { error: { message: "bbox needs x0 < x1, y0 < y1 and the page size" } });
      patch.bbox = bbox;
      if (body.page_no !== undefined) {
        const p = Number(body.page_no);
        if (!Number.isInteger(p) || p < 1) return json(res, 400, { error: { message: "page_no must be 1 or more" } });
        patch.page_no = p;
      }
      patch.link_detail = { ...(patch.link_detail || row.link_detail || {}), moved: true };
    }
    if (!Object.keys(patch).length) return json(res, 400, { error: { message: "nothing to change" } });

    const upd = await svc.from("drawing_callouts").update(patch).eq("tenant_id", ctx.tenantId).eq("id", row.id).select("*").single();
    if (upd.error) throw new Error(upd.error.message);
    await audit(row.id, Object.keys(patch).filter((k) => !k.startsWith("confirmed_")).join(",") + (patch.link_status ? " " + patch.link_status : ""));
    return json(res, 200, { callout: upd.data, counts: await refresh(svc, ctx.tenantId, row.document_id) });
  } catch (err) {
    sendError(res, err);
  }
}

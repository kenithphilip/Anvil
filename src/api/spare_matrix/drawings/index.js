// POST /api/spare_matrix/drawings/index
// Body: { id, mode?: 'full' | 'identify', reread?: boolean }
//
// G-4 of docs/GUN_DRAWING_PART_HIGHLIGHT.md (sections 3.3, 4, 5, 6.5). One
// file per request, because the dispatcher allows 60 s; the Drawings panel
// drives the loop.
//
// mode 'full' (default), a committed text PDF:
//   scan gate -> page count (40 at most) -> G-2 text items -> assembly_bom
//   run (or this file's earlier run, unless reread) -> parts-list row boxes
//   -> balloons -> links and scores -> drawing_callouts -> the gun_drawings
//   index columns. A re-index keeps confirmed, rejected and manual callouts.
// mode 'identify', a staged unmatched or ambiguous PDF ("Read title blocks"):
//   reads the text layer for the matrix's gun numbers and asset codes, then
//   sets the gun (one found), lists the candidates (several), or changes
//   nothing (none). No LLM call.
//
// Scanned PDFs and images get index_status 'unsupported', reason 'needs_ocr',
// until G-7. Other formats get reason 'format'.

import { applyCors, handlePreflight, json, readBody, sendError } from "../../_lib/cors.js";
import { resolveContext, requirePermission, requireAction } from "../../_lib/auth.js";
import { serviceClient } from "../../_lib/supabase.js";
import { recordAudit } from "../../_lib/audit.js";
import { tenantSettings } from "../../_lib/stripe-client.js";
import { runExtractionPipeline } from "../../_lib/docai/run.js";
import { extractTextItems } from "../../_lib/docai/text_layer.js";
import { probePdfPageCount } from "../../_lib/docai/pdf-chunker.js";
import { stampEvidenceOnLines } from "../../_lib/docai/bbox-evidence.js";
import { loadSupersessionMap, resolveReplacement } from "../../_lib/part-supersession.js";
import { resolveGunAssets } from "../../_lib/gun-asset-link.js";
import { normGun } from "../../_lib/gun-drawing-match.js";
import { normPart } from "../../_lib/line-compare.js";
import {
  normLabel, partsListArea, detectBalloons, linkCallouts, lowerScoreWins,
  lineBlocks, growRowsToTable, gunsNamedOnPages, gunCheck,
} from "../../_lib/drawing-callouts.js";

const MAX_PAGES = 40;          // the extractor reads page 1 only above this (docai/extract.js)
const LOW_COVERAGE = 0.6;      // section 4.3: below this, the page needs OCR (G-7)
const REPLACEABLE = ["auto", "needs_review", "unlinked"];
const MIGRATION_RE = /schema cache|does not exist|column|relation/i;

const round3 = (n) => Math.round(n * 1000) / 1000;
const centreIn = (a, b) => !!(a && b)
  && (a.x0 + a.x1) / 2 >= b.x0 && (a.x0 + a.x1) / 2 <= b.x1
  && (a.y0 + a.y1) / 2 >= b.y0 && (a.y0 + a.y1) / 2 <= b.y1;
// A kept callout (confirmed, rejected, manual) already covers this new one.
const sameSpot = (k, c) => k.kind === c.kind && (k.page_no ?? null) === (c.page_no ?? null) && k.label === c.label
  && (c.kind === "parts_list_row" || centreIn(k.bbox, c.bbox) || centreIn(c.bbox, k.bbox));

// The matrix's guns with every code a title block may carry for them.
const gunCandidates = async (svc, tenantId, matrixId) => {
  const g = await svc.from("spare_matrix_rows").select("id, gun_no, bom_asset_id").eq("tenant_id", tenantId).eq("matrix_id", matrixId);
  if (g.error) throw new Error(g.error.message);
  const guns = (g.data || []).filter((r) => r.gun_no);
  const ids = [...new Set(guns.map((r) => r.bom_asset_id).filter(Boolean))];
  const assets = new Map();
  if (ids.length) {
    const a = await svc.from("bom_assets").select("id, asset_code, drawing_no").eq("tenant_id", tenantId).in("id", ids);
    for (const r of (a.data || [])) assets.set(r.id, r);
  }
  return guns.map((r) => {
    const a = assets.get(r.bom_asset_id) || {};
    return { gun_no: r.gun_no, row_id: r.id, codes: [r.gun_no, a.asset_code, a.drawing_no].filter(Boolean) };
  });
};

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);
  if (req.method !== "POST") return json(res, 405, { error: { message: "Method not allowed" } });
  let failed = null; // set once a full index starts: an error then leaves index_status 'failed' (Re-index retries)
  try {
    const ctx = await resolveContext(req);
    requirePermission(ctx, "write");
    requireAction(ctx, "drawing.index");
    const body = await readBody(req);
    const mode = body.mode || "full";
    if (!body.id) return json(res, 400, { error: { message: "id required" } });
    if (mode !== "full" && mode !== "identify") return json(res, 400, { error: { message: "mode must be full or identify" } });

    const svc = serviceClient();
    const cur = await svc.from("gun_drawings").select("*").eq("tenant_id", ctx.tenantId).eq("id", body.id).maybeSingle();
    if (cur.error) throw new Error(cur.error.message);
    if (!cur.data) return json(res, 404, { error: { message: "drawing not found" } });
    const row = cur.data;

    if (mode === "identify") {
      if (row.status !== "staged" || !["unmatched", "ambiguous"].includes(row.match_status)) {
        return json(res, 400, { error: { message: "Read title blocks works on staged files with no clear gun." } });
      }
      if (row.format !== "pdf" || !row.document_id) return json(res, 400, { error: { message: "Read title blocks works on PDF files only." } });
    } else {
      if (row.status !== "committed") return json(res, 400, { error: { message: "Commit the drawing before indexing it." } });
      // select("*") has no index_status on a database without migration 275;
      // stop before any paid call.
      if (!("index_status" in row)) return json(res, 409, { error: { code: "NEEDS_MIGRATION", message: "Indexing drawings needs migration 275. Ask an admin to apply it." } });
      failed = { svc, tenantId: ctx.tenantId, id: row.id };
    }

    const finish = async (indexStatus, detail, extra = {}) => {
      const patch = { index_status: indexStatus, index_detail: detail, indexed_at: new Date().toISOString(), ...extra };
      const upd = await svc.from("gun_drawings").update(patch).eq("tenant_id", ctx.tenantId).eq("id", row.id).select("*").single();
      if (upd.error) throw new Error(upd.error.message);
      await recordAudit(ctx, {
        action: "gun_drawing_index", objectType: "gun_drawing", objectId: row.id,
        detail: indexStatus + (detail.reasons?.length ? " " + detail.reasons.join(",") : "") + (detail.reason ? " " + detail.reason : ""),
      });
      return json(res, 200, { drawing: upd.data, index_status: indexStatus, index_detail: detail });
    };

    if (row.format !== "pdf" || !row.document_id) {
      return finish("unsupported", { reason: row.format === "image" ? "needs_ocr" : "format", format: row.format || null });
    }

    // Scan gate: the bytes go to a parser and an LLM (as documents/ocr.js).
    const d = await svc.from("documents").select("id, storage_bucket, storage_path, mime_type, filename, scan_status")
      .eq("tenant_id", ctx.tenantId).eq("id", row.document_id).maybeSingle();
    if (d.error) throw new Error(d.error.message);
    if (!d.data) return json(res, 404, { error: { message: "drawing file not found" } });
    const doc = d.data;
    if (doc.scan_status === "quarantined" || doc.scan_status === "rejected") {
      return json(res, 409, { error: { code: "DOCUMENT_QUARANTINED", message: "The file failed the scan; it cannot be indexed." } });
    }
    if (doc.scan_status === "pending" || doc.scan_status === "unverified" || !doc.scan_status) {
      return json(res, 409, { error: { code: "DOCUMENT_NOT_SCANNED", message: "Scan the file before indexing it." } });
    }

    // Callouts of this file that a re-index keeps. Read before any paid call,
    // so a database without migration 276 stops here.
    let kept = [];
    if (mode === "full") {
      const ex = await svc.from("drawing_callouts").select("id, kind, page_no, label, bbox, link_status, source")
        .eq("tenant_id", ctx.tenantId).eq("document_id", doc.id);
      if (ex.error && MIGRATION_RE.test(ex.error.message || "")) {
        return json(res, 409, { error: { code: "NEEDS_MIGRATION", message: "Indexing drawings needs migration 276. Ask an admin to apply it." } });
      }
      if (ex.error) throw new Error(ex.error.message);
      kept = (ex.data || []).filter((c) => !REPLACEABLE.includes(c.link_status) || c.source === "manual");
    }

    const dl = await svc.storage.from(doc.storage_bucket).download(doc.storage_path);
    if (dl.error || !dl.data) {
      if (mode === "identify") return json(res, 502, { error: { message: "Could not read the file from storage." } });
      return finish("failed", { reason: "download_failed" });
    }
    const bytes = Buffer.from(await dl.data.arrayBuffer());
    let pageCount = 0;
    try { pageCount = await probePdfPageCount(bytes); } catch (_e) { pageCount = 0; }
    const pages = (await extractTextItems({ bytes, maxPages: MAX_PAGES }))?.raw_pages || [];
    const candidates = await gunCandidates(svc, ctx.tenantId, row.matrix_id);
    const perPage = gunsNamedOnPages(pages, candidates);

    if (mode === "identify") {
      const found = [...new Set(perPage.flat())];
      if (!found.length) return json(res, 200, { drawing: row, found });
      const detail = { ...(row.match_detail || {}), source: "title_block_text", candidates: found };
      let patch = { match_status: "ambiguous", match_detail: detail };
      if (found.length === 1) {
        // One gun: the same duplicate rule as stage.
        const pr = await svc.from("gun_drawings").select("id, gun_no, document_id")
          .eq("tenant_id", ctx.tenantId).eq("matrix_id", row.matrix_id).eq("kind", row.kind).eq("status", "committed");
        if (pr.error) throw new Error(pr.error.message);
        const prior = (pr.data || []).find((p) => normGun(p.gun_no) === normGun(found[0]));
        patch = {
          gun_no: found[0],
          row_id: candidates.find((c) => c.gun_no === found[0])?.row_id || null,
          match_status: prior ? "duplicate" : "matched",
          match_detail: prior
            ? { ...detail, duplicate_of: "committed", committed_id: prior.id, reason: prior.document_id === row.document_id ? "same_file" : "committed_exists" }
            : detail,
        };
      }
      const upd = await svc.from("gun_drawings").update(patch).eq("tenant_id", ctx.tenantId).eq("id", row.id).select("*").single();
      if (upd.error) throw new Error(upd.error.message);
      await recordAudit(ctx, { action: "gun_drawing_identify", objectType: "gun_drawing", objectId: row.id, detail: patch.match_status + " " + found.join(",") });
      return json(res, 200, { drawing: upd.data, found });
    }

    if (pageCount > MAX_PAGES) return finish("unsupported", { reason: "too_many_pages", page_count: pageCount });
    if (!pages.length) return finish("unsupported", { reason: "needs_ocr", page_count: pageCount });

    // b. Title block and parts list: this file's earlier run, else a new one.
    let normalized = null;
    let runId = null;
    let reused = false;
    let cost = null;
    if (!body.reread) {
      const sib = await svc.from("gun_drawings").select("extraction_run_id")
        .eq("tenant_id", ctx.tenantId).eq("document_id", doc.id).eq("status", "committed");
      const ids = [...new Set([row.extraction_run_id, ...((sib.data || []).map((s) => s.extraction_run_id))].filter(Boolean))];
      if (ids.length) {
        const runs = await svc.from("extraction_runs").select("id, normalized_extract").eq("tenant_id", ctx.tenantId).in("id", ids);
        const hit = (runs.data || []).find((r) => r.normalized_extract?.lines?.length);
        if (hit) { normalized = hit.normalized_extract; runId = hit.id; reused = true; }
      }
    }
    if (!normalized) {
      const result = await runExtractionPipeline({
        ctx, svc, settings: await tenantSettings(svc, ctx.tenantId),
        bytes, filename: doc.filename || row.original_filename || null, mime: "application/pdf", sourceType: "pdf",
        documentId: doc.id, kind: "assembly_bom", triggeredBy: ctx.user?.id || null,
      });
      runId = result.runId || null;
      normalized = result.normalized;
      cost = result.costSummary?.total_usd ?? null;
      if (!normalized?.lines?.length) {
        return finish("failed", { reason: "no_parts_list", run_status: result.statusReason || result.status || null, cost_usd: cost },
          runId ? { extraction_run_id: runId } : {});
      }
    }

    // c. Row boxes from the G-2 items, not the run's own _evidence (SF-1).
    const rows = normalized.lines.map(({ _evidence, ...l }) => l);
    stampEvidenceOnLines({ lines: rows }, {
      raw_pages: pages.map((p) => ({ index: p.index, width: p.width, height: p.height, blocks: lineBlocks(p) })),
    });
    growRowsToTable(rows, pages);

    // d. Balloons, with the parts list as the dictionary.
    const labels = rows.map((r) => r.balloon_no).filter((l) => l != null && String(l).trim());
    const det = pages.map((p) => detectBalloons({ page: p, labels, exclude: [partsListArea(rows, Number(p.index) + 1)].filter(Boolean) }));
    const callouts = det.flatMap((x) => x.callouts);
    const labelSet = new Set(labels.map(normLabel));
    const located = new Set(det.flatMap((x) => x.located));
    const coverage = labelSet.size ? round3(located.size / labelSet.size) : 0;

    // e. Link against this gun's BOM, and against every other gun that uses
    // the same file; the lower match score wins (section 5.5).
    const sameFile = await svc.from("gun_drawings").select("id, row_id, gun_no, bom_asset_id")
      .eq("tenant_id", ctx.tenantId).eq("document_id", doc.id).eq("status", "committed");
    const users = (sameFile.data || []).some((s) => s.id === row.id) ? sameFile.data : [row, ...(sameFile.data || [])];
    const rowIds = users.filter((u) => !u.bom_asset_id && u.row_id).map((u) => u.row_id);
    const byRow = new Map();
    if (rowIds.length) {
      const gr = await svc.from("spare_matrix_rows").select("id, bom_asset_id").eq("tenant_id", ctx.tenantId).in("id", rowIds);
      for (const g of (gr.data || [])) if (g.bom_asset_id) byRow.set(g.id, g.bom_asset_id);
    }
    const byGun = await resolveGunAssets(svc, ctx.tenantId, users.map((u) => u.gun_no));
    const assetOf = (u) => u.bom_asset_id || byRow.get(u.row_id) || byGun.get(String(u.gun_no || "").trim().toUpperCase()) || null;
    const ownAsset = assetOf(row);
    const assets = [ownAsset, ...users.filter((u) => u.id !== row.id).map(assetOf).filter((a) => a && a !== ownAsset)];

    const supersessionMap = await loadSupersessionMap(svc, ctx.tenantId);
    const partNos = [...new Set(rows.flatMap((r) => {
      const p = r.partNumber || r.part_no;
      return p ? [p, resolveReplacement(supersessionMap, p).part_no] : [];
    }))].slice(0, 300);
    const itemPartKeys = new Set();
    if (partNos.length) {
      const im = await svc.from("item_master").select("part_no").eq("tenant_id", ctx.tenantId).in("part_no", partNos);
      for (const r of (im.data || [])) itemPartKeys.add(normPart(r.part_no));
    }

    let linked = null;
    for (const assetId of [...new Set(assets)]) {
      let bomLines = [];
      if (assetId) {
        const bl = await svc.from("bom_lines").select("part_no, balloon_no").eq("tenant_id", ctx.tenantId).eq("asset_id", assetId);
        if (bl.error) throw new Error(bl.error.message);
        bomLines = bl.data || [];
      }
      const out = linkCallouts({ callouts, partsListRows: rows, bomLines, supersessionMap, itemPartKeys, pages });
      linked = linked ? linked.map((c, i) => lowerScoreWins(c, out[i])) : out;
    }

    // Write: drop the replaceable callouts, insert the new ones that a kept
    // callout does not already cover.
    const del = await svc.from("drawing_callouts").delete().eq("tenant_id", ctx.tenantId).eq("document_id", doc.id)
      .in("link_status", REPLACEABLE).neq("source", "manual");
    if (del.error) throw new Error(del.error.message);
    const fresh = linked.filter((c) => !kept.some((k) => sameSpot(k, c)))
      .map((c) => ({ ...c, tenant_id: ctx.tenantId, document_id: doc.id, link_detail: { ...c.link_detail, bom_asset_id: ownAsset } }));
    for (let i = 0; i < fresh.length; i += 500) {
      const ins = await svc.from("drawing_callouts").insert(fresh.slice(i, i + 500));
      if (ins.error) throw new Error(ins.error.message);
    }

    const counts = linked.reduce((a, c) => { a[c.link_status] = (a[c.link_status] || 0) + 1; return a; }, {});
    const tb = normalized.title_block || {};
    const titleNamed = gunsNamedOnPages([{ items: [tb.asset_code, tb.drawing_no, tb.title].filter(Boolean).map((text) => ({ text })) }], candidates)[0];
    const gun = gunCheck(perPage, row.gun_no, titleNamed);
    const reasons = [];
    if (gun) reasons.push(gun.reason);
    if (labelSet.size && coverage < LOW_COVERAGE) reasons.push("low_coverage");
    const detail = {
      source: "text_layer",
      page_count: pageCount || pages.length,
      rows: rows.length,
      rows_located: rows.filter((r) => r._evidence).length,
      labels: labelSet.size,
      located: located.size,
      coverage,
      low_coverage_pages: det.map((x, i) => ({ page: Number(pages[i].index) + 1, coverage: x.coverage }))
        .filter((x) => partsListArea(rows, x.page) && x.coverage < LOW_COVERAGE).map((x) => x.page),
      counts,
      kept: kept.length,
      reasons,
      ...(gun ? { guns: gun.guns } : {}),
      bom_asset_id: ownAsset,
      run_reused: reused,
      cost_usd: cost,
    };
    const status = reasons.length || counts.needs_review ? "needs_review" : "indexed";
    return finish(status, detail, {
      extraction_run_id: runId,
      drawing_no: tb.drawing_no || row.drawing_no || null,
      revision: tb.revision || row.revision || null,
    });
  } catch (err) {
    if (failed) {
      try {
        await failed.svc.from("gun_drawings").update({
          index_status: "failed", index_detail: { reason: "error", message: String(err?.message || err).slice(0, 300) }, indexed_at: new Date().toISOString(),
        }).eq("tenant_id", failed.tenantId).eq("id", failed.id);
      } catch (_e) { /* the error below still reaches the caller */ }
    }
    sendError(res, err);
  }
}

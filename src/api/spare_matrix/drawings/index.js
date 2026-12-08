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
// G-7: scanned pages and images go to OCR with block boxes (drawing-ocr.js)
// before the run, and the run reads that text, so a page is read once. A text
// page with a parts list and balloon coverage under 60 % goes to OCR after
// detection, and OCR adds the labels the text layer missed. 'identify' reads
// page 1 through OCR when the file has no text layer. DXF, DWG and STEP get
// reason 'format'.
//
// G-8: with tenant_settings.drawing_vision_enabled (off by default, GD-5), a
// page still under 60 % after OCR goes to the vision model (drawing-vision.js).
// Vision adds only labels OCR and the text layer missed, and every vision box
// goes to review. index_detail.vision lists each call with its cost.
//
// G-9: a new revision (supersedes_id) is compared with the revision it
// replaced (index_detail.revision_diff, and an audit row), and the old
// revision's confirmations carry over to the same part and label at the same
// spot. When the title-block revision differs from the gun's BOM revision,
// index_detail.bom_check holds both and the parts-list difference.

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
import { ocrDrawing, ocrPage, ocrText } from "../../_lib/drawing-ocr.js";
import { visionBalloons } from "../../_lib/drawing-vision.js";
import { revisionDiff, carryOver, bomCheck } from "../../_lib/drawing-revisions.js";
import { gunCategories } from "./callouts.js";
import {
  normLabel, partsListArea, detectBalloons, linkCallouts, lowerScoreWins,
  lineBlocks, growRowsToTable, gunsNamedOnPages, gunCheck,
} from "../../_lib/drawing-callouts.js";

const MAX_PAGES = 40;          // the extractor reads page 1 only above this (docai/extract.js)
const LOW_COVERAGE = 0.6;      // section 4.3: below this, the page needs OCR (G-7)
const REPLACEABLE = ["auto", "needs_review", "unlinked"];
const MIGRATION_RE = /schema cache|does not exist|column|relation/i;
const BUDGET_MS = 55000;       // the dispatcher allows 60 s; vision skips a page it cannot finish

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
  const deadlineAt = Date.now() + BUDGET_MS;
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
      if (!["pdf", "image"].includes(row.format) || !row.document_id) return json(res, 400, { error: { message: "Read title blocks works on PDF and image files only." } });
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

    const isImage = row.format === "image";
    if ((row.format !== "pdf" && !isImage) || !row.document_id) {
      return finish("unsupported", { reason: "format", format: row.format || null });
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
      const ex = await svc.from("drawing_callouts").select("id, kind, page_no, label, bbox, link_status, source, part_no, part_key, qty")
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
    const mime = isImage ? (doc.mime_type || "image/png") : "application/pdf";
    let pageCount = isImage ? 1 : 0;
    if (!isImage) try { pageCount = await probePdfPageCount(bytes); } catch (_e) { pageCount = 0; }
    const pages = isImage ? [] : (await extractTextItems({ bytes, maxPages: MAX_PAGES }))?.raw_pages || [];
    const candidates = await gunCandidates(svc, ctx.tenantId, row.matrix_id);
    const settings = await tenantSettings(svc, ctx.tenantId);

    // OCR with block boxes; every call is listed in index_detail.ocr with its cost.
    const ocrRuns = [];
    const runOcr = async (pageNos) => {
      const r = await ocrDrawing({ svc, settings, tenantId: ctx.tenantId, bytes, mime, filename: doc.filename || row.original_filename || null, pageNos: isImage ? [] : pageNos });
      ocrRuns.push({ pages: r.ok ? r.page_nos : pageNos, cost_usd: r.cost_usd, model: r.model, ...(r.error ? { error: r.error } : {}) });
      return r;
    };

    if (mode === "identify") {
      let found = [...new Set(gunsNamedOnPages(pages, candidates).flat())];
      let ocrError = null;
      if (!found.length && !pages.length) {
        // No text layer: read page 1 (the title block) through OCR.
        const r = await runOcr([1]);
        ocrError = r.error;
        if (r.ok) found = [...new Set(gunsNamedOnPages(r.pages.map((p) => ocrPage(p, p.index)), candidates).flat())];
      }
      if (!found.length) return json(res, 200, { drawing: row, found, ...(ocrError ? { ocr_error: ocrError } : {}) });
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

    // Scanned pages (no text layer) and images: OCR now, because the run needs their text.
    const textNos = new Set(pages.map((p) => Number(p.index) + 1));
    const total = isImage ? 1 : (pageCount || pages.length);
    const scanNos = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !textNos.has(n));
    const rawOcr = [];
    const ocrPages = [];
    if (scanNos.length) {
      const r = await runOcr(scanNos);
      if (r.ok) { rawOcr.push(...r.pages); ocrPages.push(...r.pages.map((p) => ocrPage(p, p.index))); }
      else if (!pages.length) return finish("failed", { reason: "ocr_failed", message: r.error, page_count: total, ocr: ocrRuns });
    }
    if (!pages.length && !ocrPages.some((p) => p.items.length)) {
      return finish("failed", { reason: "no_text", page_count: total, ocr: ocrRuns, cost_usd: ocrRuns.reduce((a, o) => a + (o.cost_usd || 0), 0) });
    }
    const allPages = [...pages, ...ocrPages].sort((a, b) => a.index - b.index);
    const perPage = gunsNamedOnPages(allPages, candidates);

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
        ctx, svc, settings,
        bytes, filename: doc.filename || row.original_filename || null, mime, sourceType: isImage ? "image" : "pdf",
        documentId: doc.id, kind: "assembly_bom", triggeredBy: ctx.user?.id || null,
        // A file with no text layer: the run reads the OCR text above, not a second OCR.
        hints: pages.length ? {} : { bodyText: ocrText(rawOcr) },
      });
      runId = result.runId || null;
      normalized = result.normalized;
      cost = result.costSummary?.total_usd ?? null;
      if (!normalized?.lines?.length) {
        return finish("failed", { reason: "no_parts_list", run_status: result.statusReason || result.status || null, cost_usd: cost },
          runId ? { extraction_run_id: runId } : {});
      }
    }

    // c. Row boxes from the G-2 items (or OCR items), not the run's own _evidence (SF-1).
    const rows = normalized.lines.map(({ _evidence, ...l }) => l);
    stampEvidenceOnLines({ lines: rows }, {
      raw_pages: allPages.map((p) => ({ index: p.index, width: p.width, height: p.height, blocks: lineBlocks(p) })),
    });
    growRowsToTable(rows, allPages);

    // d. Balloons, with the parts list as the dictionary. OCR pages also
    // exclude their table, header and footer blocks.
    const labels = rows.map((r) => r.balloon_no).filter((l) => l != null && String(l).trim());
    const detect = (p, source) => detectBalloons({
      page: p, labels, source, exclude: [partsListArea(rows, Number(p.index) + 1), ...(p.exclude || [])].filter(Boolean),
    });
    const byPage = new Map(); // page_no -> { callouts, located }
    const add = (pageNo, got) => {
      const cur = byPage.get(pageNo) || { callouts: [], located: new Set() };
      const fresh = got.callouts.filter((c) => !cur.located.has(c.label));
      cur.callouts.push(...fresh);
      for (const c of fresh) cur.located.add(c.label);
      byPage.set(pageNo, cur);
    };
    for (const p of pages) add(Number(p.index) + 1, detect(p, "text_layer"));
    for (const p of ocrPages) add(Number(p.index) + 1, detect(p, "ocr"));
    const labelSet = new Set(labels.map(normLabel));
    const pageCoverage = (n) => (labelSet.size ? round3((byPage.get(n)?.located.size || 0) / labelSet.size) : 0);
    // A text page with a parts list and few balloons: CAD SHX text is often
    // drawn as lines, so OCR reads the labels the text layer missed.
    const lowNos = pages.map((p) => Number(p.index) + 1).filter((n) => partsListArea(rows, n) && pageCoverage(n) < LOW_COVERAGE);
    const lateOcr = new Map(); // page_no -> OCR page in text-page units
    if (lowNos.length && labelSet.size) {
      const r = await runOcr(lowNos);
      if (r.ok) {
        for (const raw of r.pages) {
          const op = ocrPage(raw, raw.index, pages.find((p) => p.index === raw.index));
          lateOcr.set(raw.index + 1, op);
          add(raw.index + 1, detect(op, "ocr"));
        }
      }
    }
    // G-8: pages still under the line go to the vision model, when the tenant turned it on.
    let vision = null;
    const visionNos = settings?.drawing_vision_enabled && labelSet.size
      ? allPages.map((p) => Number(p.index) + 1).filter((n) => partsListArea(rows, n) && pageCoverage(n) < LOW_COVERAGE)
      : [];
    if (visionNos.length) {
      const visionPages = visionNos.map((n) => {
        const own = allPages.filter((p) => Number(p.index) + 1 === n);
        return { page_no: n, width: own[0].width, height: own[0].height, items: [...own, lateOcr.get(n)].flatMap((p) => p?.items || []) };
      });
      vision = await visionBalloons({ svc, settings, tenantId: ctx.tenantId, bytes, mime, pages: visionPages, labels, deadlineAt });
      for (const n of visionNos) add(n, { callouts: vision.callouts.filter((c) => c.page_no === n) });
    }
    const callouts = [...byPage.values()].flatMap((x) => x.callouts);
    const located = new Set([...byPage.values()].flatMap((x) => [...x.located]));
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
    let ownLines = [];
    for (const assetId of [...new Set(assets)]) {
      let bomLines = [];
      if (assetId) {
        const bl = await svc.from("bom_lines").select("part_no, balloon_no, qty").eq("tenant_id", ctx.tenantId).eq("asset_id", assetId);
        if (bl.error) throw new Error(bl.error.message);
        bomLines = bl.data || [];
      }
      if (assetId === ownAsset) ownLines = bomLines;
      const out = linkCallouts({ callouts, partsListRows: rows, bomLines, supersessionMap, itemPartKeys, pages: allPages, rowSource: pages.length ? "text_layer" : "ocr" });
      linked = linked ? linked.map((c, i) => lowerScoreWins(c, out[i])) : out;
    }

    // G-9: the revision this one replaced. Its callouts stay with its own file.
    let before = null;
    if (row.supersedes_id) {
      const old = await svc.from("gun_drawings").select("id, document_id, revision")
        .eq("tenant_id", ctx.tenantId).eq("id", row.supersedes_id).maybeSingle();
      if (old.error) throw new Error(old.error.message);
      if (old.data?.document_id && old.data.document_id !== doc.id) {
        const oc = await svc.from("drawing_callouts").select("id, kind, page_no, label, bbox, part_no, part_key, qty, link_status")
          .eq("tenant_id", ctx.tenantId).eq("document_id", old.data.document_id);
        if (oc.error) throw new Error(oc.error.message);
        before = { row: old.data, callouts: oc.data || [] };
        linked = carryOver(linked, before.callouts);
      }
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
    const revision = tb.revision || row.revision || null;
    let revisionDetail = null;
    if (before) {
      const diff = revisionDiff({ oldCallouts: before.callouts, newCallouts: [...kept, ...fresh], matrix: await gunCategories(svc, ctx.tenantId, row.row_id) });
      const carried = fresh.filter((c) => c.link_detail?.carried_from).length;
      revisionDetail = { from_id: before.row.id, from_revision: before.row.revision || null, to_revision: revision, carried, ...diff };
      await recordAudit(ctx, {
        action: "gun_drawing_revision_diff", objectType: "gun_drawing", objectId: row.id,
        detail: Object.entries(diff.counts).map(([k, v]) => k + " " + v).join(", ") + ", carried " + carried,
      });
    }
    let bomRevision = null;
    if (ownAsset) {
      const ba = await svc.from("bom_assets").select("revision").eq("tenant_id", ctx.tenantId).eq("id", ownAsset).maybeSingle();
      bomRevision = ba.data?.revision || null;
    }
    const bomDiff = bomCheck({ drawingRevision: revision, bomRevision, rows, bomLines: ownLines });
    const titleNamed = gunsNamedOnPages([{ items: [tb.asset_code, tb.drawing_no, tb.title].filter(Boolean).map((text) => ({ text })) }], candidates)[0];
    const gun = gunCheck(perPage, row.gun_no, titleNamed);
    const reasons = [];
    if (gun) reasons.push(gun.reason);
    if (labelSet.size && coverage < LOW_COVERAGE) reasons.push("low_coverage");
    if (ocrRuns.some((o) => o.error)) reasons.push("ocr_failed");
    if (vision?.error) reasons.push("vision_failed");
    const callCost = ocrRuns.reduce((a, o) => a + (o.cost_usd || 0), 0) + (vision?.cost_usd || 0);
    const detail = {
      source: !ocrRuns.length ? "text_layer" : pages.length ? "text_layer+ocr" : "ocr",
      page_count: total,
      rows: rows.length,
      rows_located: rows.filter((r) => r._evidence).length,
      labels: labelSet.size,
      located: located.size,
      coverage,
      low_coverage_pages: allPages.map((p) => Number(p.index) + 1)
        .filter((n) => partsListArea(rows, n) && pageCoverage(n) < LOW_COVERAGE),
      counts,
      kept: kept.length,
      reasons,
      ...(gun ? { guns: gun.guns } : {}),
      bom_asset_id: ownAsset,
      run_reused: reused,
      ...(ocrRuns.length ? { ocr: ocrRuns } : {}),
      ...(vision ? { vision: vision.error === "not_configured" ? [{ error: "not_configured" }] : vision.runs } : {}),
      ...(revisionDetail ? { revision_diff: revisionDetail } : {}),
      ...(bomDiff ? { bom_check: bomDiff } : {}),
      cost_usd: cost == null && !callCost ? null : Math.round(((cost || 0) + callCost) * 1e4) / 1e4,
    };
    const status = reasons.length || counts.needs_review ? "needs_review" : "indexed";
    return finish(status, detail, {
      extraction_run_id: runId,
      drawing_no: tb.drawing_no || row.drawing_no || null,
      revision,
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

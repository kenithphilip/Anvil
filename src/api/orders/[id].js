import { applyCors, handlePreflight, json, readBody, sendError } from "../_lib/cors.js";
import { resolveContext, requirePermission } from "../_lib/auth.js";
import { serviceClient } from "../_lib/supabase.js";
import { recordAudit, recordEvent } from "../_lib/audit.js";
import { evaluateApprovalsForOrder } from "../_lib/approval-evaluator.js";
import { approvalExpiryBlocks, approvalClearedByReturn } from "../_lib/order-status-actions.js";
import { lineCandidates, lineSapCandidates } from "../_lib/item-mapper.js";
import { upsertCustomerPart } from "../_lib/item-customer-parts.js";
import { promoteApprovedOrder } from "../eval/promote.js";
import { requireOrderPatchAction } from "../_lib/order-write-gate.js";
import { computeOrderPayloadHash, payloadHashAfterWrite } from "../_lib/payload-hash.js";
import { autoReconcileOrder, hasReconcilableLines, AUTO_RECONCILE_STATUSES } from "../_lib/order-reconcile.js";
import { hasUnresolvedBlocker, firstUnresolvedBlocker, mergeBlockersForward, resolveFinding } from "../_lib/blocking-findings.js";
import { IDENTITY_KEYS, planIdentityEdit } from "../_lib/order-identity.js";
import { checkMoveBlockers } from "../_lib/order-move-gate.js";

// payload_hash is not here. It is what an approver's hash is checked against,
// so the server is its only writer (the stamp below, the quote reconcile, the
// background writeback). A client that sent one could reset it to the value a
// stale view loaded, and the STALE_APPROVAL check would never fire. No screen
// sends it.
const APPROVE_INPUTS = [
  "status", "approval", "result",
  "rule_findings", "anomaly_flags", "evidence_by_field", "line_edits",
  "blocker_summary", "format_change_summary", "cost_avoided_reason",
  "api_usage", "token_estimate",
  // Audit fix May 2026: preflight_payload was silently dropped by
  // the PATCH allow-list, so so-workspace's runExtraction +
  // runValidation calls (which stamp extraction_run_id,
  // last_validated_at, adapter_used into preflight_payload) never
  // persisted. The workspace stepper lit green based on stale
  // values that survived only in memory.
  "preflight_payload",
  // Corpus-derived columns (migration 006).
  "order_mode", "parent_order_id", "contract_id", "customer_location_id",
  "forward_fx_rate", "forward_contract_ref", "internal_so_type", "project_phase",
  "lost_reason", "competitor_name",
  // Return-for-correction columns (migration 104). Manager-initiated
  // exit path that flips status to DRAFT with a free-text note.
  "correction_reason", "correction_requested_by", "correction_requested_at",
  // Header columns added by migration 106. Without these in the
  // allowlist the Header fields tab's PATCH silently dropped
  // dispatch_mode / vendor_code / etc.: the operator saw a green
  // success toast but the value never persisted.
  "vendor_code", "dispatch_mode", "registration_serial_no",
  "incoterm_code", "delivery_terms", "delivery_point_contact_id",
  "template_id",
  // Logistics P3: the date promised to the customer (drives outbound OTD).
  "committed_delivery_date",
];

const buildPatch = (body) => {
  const patch = {};
  for (const key of APPROVE_INPUTS) if (key in body) patch[key] = body[key];
  return patch;
};

// Audit P1.5 (May 2026). Order status transitions used to be
// completely unguarded: any role with WRITE permission could PATCH
// status from DRAFT directly to EXPORTED_TO_TALLY (skipping
// PENDING_REVIEW + APPROVED) because the only guards were
// conditioned on prev.approval being truthy. With this table the
// PATCH refuses any transition not listed below.
//
// Same-state transitions ("DRAFT -> DRAFT") are allowed so a PATCH
// that doesn't touch status is unaffected. The APPROVED transition
// keeps the existing payload-hash + approve-permission gate.
const ALLOWED_TRANSITIONS = {
  DRAFT:               new Set(["DRAFT", "PENDING_REVIEW", "BLOCKED", "DUPLICATE", "REUSED", "CANCELLED"]),
  PENDING_REVIEW:      new Set(["PENDING_REVIEW", "APPROVED", "BLOCKED", "CANCELLED", "DRAFT"]),
  APPROVED:            new Set(["APPROVED", "EXPORTED_TO_TALLY", "FAILED_TALLY_IMPORT", "CANCELLED", "DRAFT"]),
  EXPORTED_TO_TALLY:   new Set(["EXPORTED_TO_TALLY", "RECONCILED", "FAILED_TALLY_IMPORT"]),
  FAILED_TALLY_IMPORT: new Set(["FAILED_TALLY_IMPORT", "EXPORTED_TO_TALLY", "CANCELLED", "APPROVED"]),
  RECONCILED:          new Set(["RECONCILED", "CANCELLED"]),
  CANCELLED:           new Set(["CANCELLED"]),
  BLOCKED:             new Set(["BLOCKED", "DRAFT", "PENDING_REVIEW", "CANCELLED"]),
  DUPLICATE:           new Set(["DUPLICATE", "CANCELLED", "DRAFT"]),
  REUSED:              new Set(["REUSED", "CANCELLED", "DRAFT"]),
};

const isTransitionAllowed = (from, to) => {
  if (!from || !to) return true;
  if (from === to) return true;
  const allowed = ALLOWED_TRANSITIONS[from];
  return !!(allowed && allowed.has(to));
};

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  applyCors(req, res);
  try {
    const ctx = await resolveContext(req);
    const id = req.query.id || req.url.split("/").pop().split("?")[0];
    if (!id) return json(res, 400, { error: { message: "Order id required" } });
    const svc = serviceClient();

    if (req.method === "GET") {
      requirePermission(ctx, "read");
      const { data, error } = await svc.from("orders").select("*").eq("tenant_id", ctx.tenantId).eq("id", id).single();
      if (error || !data) return json(res, 404, { error: { message: "Order not found" } });
      // Perf: the order workspace + approvals only consume `order` itself.
      // The child rows (evidence is bbox-heavy - can be hundreds of rows per
      // order) were fetched sequentially on EVERY open and then discarded by
      // the client - a big part of the slow draft-open. They are now opt-in
      // via ?include=findings,evidence,sourcePos and fetched in parallel.
      // Response shape is unchanged (keys present, empty unless requested).
      const include = new Set(String(req.query.include || "").split(",").map((s) => s.trim()).filter(Boolean));
      let findings = [];
      let evidence = [];
      let sourcePos = [];
      if (include.size) {
        const [f, e, s] = await Promise.all([
          include.has("findings") ? svc.from("validation_findings").select("*").eq("tenant_id", ctx.tenantId).eq("order_id", id) : Promise.resolve({ data: [] }),
          include.has("evidence") ? svc.from("evidence").select("*").eq("tenant_id", ctx.tenantId).eq("order_id", id) : Promise.resolve({ data: [] }),
          include.has("sourcePos") ? svc.from("source_pos").select("*").eq("tenant_id", ctx.tenantId).eq("order_id", id) : Promise.resolve({ data: [] }),
        ]);
        findings = f.data || [];
        evidence = e.data || [];
        sourcePos = s.data || [];
      }
      // The order's customer, by name. The workspace header reads
      // order.customer.customer_name, and nothing ever set it: the row is
      // select("*") with no join, so every order showed its customer_id prefix
      // ("a1b2c3d4 · created ...") unless the extracted PO block happened to
      // carry a name. A separate lookup rather than an embed, so a missing or
      // renamed relationship can never turn this GET into a 404. Best-effort.
      // Same columns the orders list embeds, so a label built from them (the
      // draft label) reads the same on the list and in the workspace.
      if (data.customer_id) {
        try {
          const c = await svc.from("customers").select("customer_name, state_code")
            .eq("tenant_id", ctx.tenantId).eq("id", data.customer_id).maybeSingle();
          if (c?.data) data.customer = c.data;
        } catch { /* the header falls back to the id prefix */ }
      }
      return json(res, 200, { order: data, findings, evidence, sourcePos });
    }

    if (req.method === "PATCH") {
      requirePermission(ctx, "write");
      const body = await readBody(req);
      const patch = buildPatch(body);
      // so.write for an edit, so.cancel for a cancel; an approver's decision
      // needs only the approve verb, checked below (_lib/order-write-gate.js).
      requireOrderPatchAction(ctx, body, patch);
      const { data: prev, error: prevErr } = await svc.from("orders").select("*").eq("tenant_id", ctx.tenantId).eq("id", id).single();
      if (prevErr || !prev) return json(res, 404, { error: { message: "Order not found" } });

      // CM P3b: explicit operator resolve of a blocking finding (e.g. a
      // false-positive line-count shortfall — stated_line_count is model-
      // reported and can hallucinate). Approve-gated + audit-logged; the finding
      // is kept for the audit trail but marked resolved so the push/approve
      // gates pass. This is the escape hatch that guarantees no stuck order.
      if (body.resolve_finding && body.resolve_finding.code) {
        requirePermission(ctx, "approve");
        const { findings: nextFindings, resolved } = resolveFinding(prev.rule_findings, body.resolve_finding.code, {
          by: ctx.user ? ctx.user.id : null,
          at: new Date().toISOString(),
          note: body.resolve_finding.note || null,
        });
        if (!resolved) return json(res, 404, { error: { message: "No unresolved finding '" + body.resolve_finding.code + "' on this order" } });
        const { data: rf, error: rfErr } = await svc.from("orders").update({ rule_findings: nextFindings }).eq("tenant_id", ctx.tenantId).eq("id", id).select("*").single();
        if (rfErr) throw new Error(rfErr.message);
        await recordAudit(ctx, { action: "order_finding_resolved", objectType: "order", objectId: id, detail: { code: body.resolve_finding.code, note: body.resolve_finding.note || null } });
        return json(res, 200, { order: rf });
      }

      // CM P3b: a routine rule_findings overwrite (e.g. the "Re-run checks"
      // step) must NOT silently drop an unresolved blocker (the extraction
      // shortfall, the -MOD finding): carry it forward so the only way to
      // clear it is the explicit resolve above.
      if ("rule_findings" in body) patch.rule_findings = mergeBlockersForward(body.rule_findings, prev.rule_findings);

      // Audit P1.5 (May 2026): block transitions that skip the
      // approval flow. Without this, a DRAFT could PATCH directly
      // to EXPORTED_TO_TALLY because the existing approval-
      // expiry guard only fires when prev.approval already exists.
      if (body.status && body.status !== prev.status && !isTransitionAllowed(prev.status, body.status)) {
        return json(res, 409, {
          error: {
            code: "INVALID_STATUS_TRANSITION",
            message: "Cannot move order from " + prev.status + " to " + body.status + " directly. See ALLOWED_TRANSITIONS in src/api/orders/[id].js.",
            from: prev.status,
            to: body.status,
          },
        });
      }

      const intendedAction = body.intendedAction || (body.status === "APPROVED" ? "approve" : body.status === "EXPORTED_TO_TALLY" ? "export_tally" : null);
      // A cancel or a return for fix passes an expired approval (it withdraws
      // the order from it); every other status change is refused as before.
      if (approvalExpiryBlocks({ prev, body, intendedAction })) {
        return json(res, 409, { error: { message: "Approval expired. Re-approve before updating." } });
      }
      if (prev.approval && Array.isArray(prev.approval_actions) && prev.approval_actions.length && intendedAction && !prev.approval_actions.includes(intendedAction) && body.status && body.status !== prev.status) {
        return json(res, 409, { error: { message: "Action '" + intendedAction + "' not in approval allowlist " + prev.approval_actions.join(",") } });
      }

      // Plan PR 7: the customer, the PO number and the PO date, fixable while
      // the order is DRAFT or PENDING_REVIEW and refused after. They are not
      // in APPROVE_INPUTS: planIdentityEdit checks the status, that the
      // customer is this tenant's, and the date, and re-maps the lines for a
      // new customer. See _lib/order-identity.js.
      let identity = null;
      if (IDENTITY_KEYS.some((k) => k in body)) {
        identity = await planIdentityEdit(svc, ctx, prev, body);
        if (identity.error) return json(res, identity.error.status, identity.error.body);
        Object.assign(patch, identity.patch);
      }
      const identityChanged = !!identity && Object.keys(identity.changes).length > 0;

      if (body.status === "APPROVED") {
        if (!body.approval || !body.approval.payloadHash) return json(res, 400, { error: { message: "Approval requires payload hash" } });
        requirePermission(ctx, "approve");
        // The approval is bound to the order the approver saw. The hash
        // they send is the one their screen read; if the stored hash has
        // moved since (an engineer saved a line, or the reconcile filled
        // one), they are approving an order that no longer exists. It used
        // to be enough that a hash was present. Nothing is written.
        if (String(body.approval.payloadHash) !== String(prev.payload_hash || "")) {
          return json(res, 409, {
            error: {
              code: "STALE_APPROVAL",
              message: "This order changed since you opened it. Reload it and review it again before you approve.",
            },
          });
        }
        // An approval binds to lines that are already stored and that the
        // approver loaded. One PATCH that approves and changes the lines would
        // approve lines nobody reviewed, and the hash would move off the one
        // the approval names in the same write. Save, reload, then approve.
        // Re-sending the same lines is not a change. (planIdentityEdit above
        // already refuses identity keys in an approve.)
        if ("result" in patch && computeOrderPayloadHash({ ...prev, ...patch }) !== computeOrderPayloadHash(prev)) {
          return json(res, 409, {
            error: {
              code: "APPROVE_WITH_CHANGES",
              message: "This request changes the order's lines and approves it at once. Save the changes, reload the order, then approve it.",
            },
          });
        }
        // CM P3b: refuse to approve an order that still has an unresolved
        // blocking finding. Evaluate the INCOMING findings (the merged patch
        // when the body sets them, else prev) so a single save+approve PATCH
        // passes once the array is clean/resolved.
        const effFindings = ("rule_findings" in body) ? patch.rule_findings : prev.rule_findings;
        if (hasUnresolvedBlocker(effFindings)) {
          const b = firstUnresolvedBlocker(effFindings);
          return json(res, 409, { error: { code: "ORDER_HAS_UNRESOLVED_BLOCKER", message: "Cannot approve: unresolved blocking finding (" + b.code + "): " + (b.detail || "extraction incomplete") + " Resolve it first.", finding: b } });
        }
        patch.approval = { ...body.approval, approvedBy: ctx.user ? ctx.user.id : null };
        patch.approved_at = new Date().toISOString();
        patch.approved_by = ctx.user ? ctx.user.id : null;
        const ttlHours = Number(body.approval.ttlHours || 24);
        patch.approval_expires_at = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
        patch.approval_actions = Array.isArray(body.approval.approvedActions) && body.approval.approvedActions.length
          ? body.approval.approvedActions
          : ["approve", "export_tally", "create_source_pos", "send_customer_ack"];
      }
      // Plan R-F1 (c): a move to PENDING_REVIEW or APPROVED is refused while
      // an open exception blocks it, so the Kanban, the Approvals queue and a
      // direct call meet the rule the workspace's button shows. The list is
      // built from the order as this PATCH leaves it, with the builder and
      // the input reader the workspace's list uses. Nothing is written. Every
      // approve is gated, a re-approval from FAILED_TALLY_IMPORT or of an
      // APPROVED order included; a send only when the status changes. See
      // _lib/order-move-gate.js.
      const gatedMove = body.status === "APPROVED"
        || (body.status === "PENDING_REVIEW" && prev.status !== "PENDING_REVIEW");
      if (gatedMove) {
        const refused = await checkMoveBlockers(svc, ctx, { order: { ...prev, ...patch }, to: body.status });
        if (refused) return json(res, refused.status, refused.body);
      }
      // Editing a critical field invalidates approval. rule_findings
      // was added May 2026 (audit P0): an approved order that the
      // operator later re-validates produces new findings, and the
      // pre-validation approval no longer reflects the order's
      // current risk profile. Re-approval is required.
      // A changed customer, PO number or PO date is a different document too.
      const editKeys = ["result", "line_edits", "rule_findings"];
      if ((editKeys.some((k) => k in body) || identityChanged) && prev.approval) {
        patch.approval = null;
        patch.approval_expires_at = null;
        patch.approval_actions = [];
      }
      // A return to DRAFT withdraws the approval too: the order must be
      // approved again, and an old approval must not refuse the resubmit.
      const returnClears = approvalClearedByReturn(prev, body);
      if (returnClears) Object.assign(patch, returnClears);

      // Stamp orders.payload_hash so a SCANNED PO can be approved at all.
      // Approve refuses without approval.payloadHash, and the workspace reads
      // it from this column, but it was only ever written on the quote path,
      // so an order created from a scanned PO could never be approved and
      // therefore never reach Tally.
      //
      // It moves on every content edit, quote-priced or not, and is filled on
      // send-for-review, so the approve check above refuses an approver who
      // loaded the order before an edit. A write that leaves the content as it
      // was keeps the stored hash, including one carried over from a quote
      // (payloadHashAfterWrite in payload-hash.js).
      //
      // An identity change counts as a content edit: the hash covers the
      // customer (payload-hash.js), so an approver who loaded the order
      // before the customer moved is refused as stale.
      const movingToReview = body.status === "PENDING_REVIEW" && prev.status !== "PENDING_REVIEW";
      const resultEdited = "result" in patch;
      if (movingToReview || resultEdited || identityChanged) {
        const hash = payloadHashAfterWrite(prev, { ...prev, ...patch });
        if (hash) patch.payload_hash = hash;
      }

      const { data, error } = await svc.from("orders").update(patch).eq("tenant_id", ctx.tenantId).eq("id", id).select("*").single();
      if (error) throw new Error(error.message);

      // Layer A + Layer C learning loop. When the recon-table
      // manual map stamps _mapped_item.match_via on a line as
      // "manual" or "llm_suggest", persist the (customer,
      // customer_part_number) -> item_master.id mapping into
      // item_customer_parts so future POs from the same customer
      // resolve via the customer_part tier without operator
      // intervention. Best-effort: per-line failures log but do
      // not abort the PATCH. The upsert helper's preserve-manual
      // rule means re-saving the same order is idempotent and
      // cheap.
      try {
        const customerId = data.customer_id;
        const newLines = (data && data.result && data.result.salesOrder && Array.isArray(data.result.salesOrder.lineItems))
          ? data.result.salesOrder.lineItems : [];
        const actor = ctx.user && ctx.user.id ? ctx.user.id : null;
        const nowIso = new Date().toISOString();
        if (customerId && newLines.length) {
          let writes = 0;
          for (const line of newLines) {
            const mi = line && line._mapped_item;
            if (!mi || !mi.id) continue;
            if (mi.match_via !== "manual" && mi.match_via !== "llm_suggest") continue;
            const cands = lineCandidates(line);
            // CM P2b: the buyer's SAP item code (line.customerItemCode),
            // captured distinctly so tier-0 can auto-resolve future POs.
            const sapCode = lineSapCandidates(line).find((c) => c && c.length) || null;
            // Prefer a real buyer part label for the PK slot; fall back
            // to the SAP code so a SAP-only line (blank part column) is
            // still learnable.
            const customerPart = cands.find((c) => c && c.length) || sapCode;
            if (!customerPart) continue;
            try {
              await upsertCustomerPart(svc, {
                tenantId: ctx.tenantId,
                itemId: mi.id,
                customerId,
                customerPartNumber: customerPart,
                customerItemCode: sapCode,
                customerPartDescription: line.raw_description || line.description || line.name || null,
                createdVia: mi.match_via,
                createdBy: actor,
                confidencePct: mi.confidence_pct != null
                  ? Number(mi.confidence_pct)
                  : (mi.match_via === "manual" ? 100 : null),
                confirmedAt: nowIso,
                confirmedBy: actor,
              });
              writes++;
            } catch (e) {
              // eslint-disable-next-line no-console
              console.warn("[orders/[id] item-map write-back] line failed: " + (e && e.message));
            }
          }
          if (writes > 0) {
            await recordAudit(ctx, {
              action: "item_customer_part_confirmed",
              objectType: "order",
              objectId: id,
              detail: { writes, customer_id: customerId },
            });
            await recordEvent(ctx, {
              caseId: id,
              eventType: "item_customer_part_confirmed",
              objectType: "order",
              objectId: id,
              detail: { writes, customer_id: customerId },
            });
          }
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn("[orders/[id] item-map write-back] failed: " + (e && e.message));
      }

      // CM P4: harvest every approval into the golden set. An APPROVED order
      // with a matching payload_hash is human-verified ground truth — snapshot
      // it into a golden eval_case so the accuracy harness measures the
      // pipeline against real corrected output. Best-effort: never block the
      // approval. Routes to the shared regression corpus (EVAL_GOLDEN_TENANT_ID)
      // when configured, else the order's own tenant.
      if (data.status === "APPROVED" && data.approval && data.payload_hash) {
        try {
          const targetTenantId = process.env.EVAL_GOLDEN_TENANT_ID || ctx.tenantId;
          const promo = await promoteApprovedOrder(svc, data, { targetTenantId });
          if (promo.promoted) {
            await recordEvent(ctx, {
              caseId: id,
              eventType: "eval_golden_promoted",
              objectType: "order",
              objectId: id,
              detail: { case_id: promo.case_id, tenant_id: promo.tenant_id },
            });
          }
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn("[orders/[id] eval-promote] failed: " + (e && e.message));
        }
      }

      // Return-for-correction audit shape (migration 104). When the
      // manager flips status to DRAFT with a correction_reason, log a
      // distinct action so the Activity tab + ThreadDrawer can render
      // the manager's note next to the operator's edits.
      const isReturnForCorrection =
        body.status === "DRAFT" &&
        prev.status !== "DRAFT" &&
        typeof body.correction_reason === "string" &&
        body.correction_reason.trim().length > 0;
      const auditAction = isReturnForCorrection
        ? "manager_requested_correction"
        : (body.status === "APPROVED" ? "approve_order" : "update_order");
      await recordAudit(ctx, { action: auditAction, objectType: "order", objectId: id, before: prev, after: data, payloadHash: data.payload_hash, reason: body.reason || (isReturnForCorrection ? body.correction_reason : undefined) });
      await recordEvent(ctx, { caseId: id, eventType: isReturnForCorrection ? "correction_requested" : (body.status === "APPROVED" ? "manager_approved" : "order_updated"), objectType: "order", objectId: id, detail: { status: data.status, intendedAction, correctionReason: isReturnForCorrection ? body.correction_reason : undefined } });

      // Plan PR 7: every identity change has its own audit row, with each
      // field's old and new value and any link it cut.
      if (identityChanged) {
        const fields = Object.keys(identity.changes);
        const pick = (row) => Object.fromEntries(fields.map((k) => [k, k === "po_date" && row[k] ? String(row[k]).slice(0, 10) : (row[k] ?? null)]));
        const detail = { changes: identity.changes, unlinked: identity.unlinked };
        await recordAudit(ctx, { action: "order_identity_changed", objectType: "order", objectId: id, before: pick(prev), after: pick(data), payloadHash: data.payload_hash, reason: body.reason || undefined, detail });
        await recordEvent(ctx, { caseId: id, eventType: "order_identity_changed", objectType: "order", objectId: id, detail });
      }

      // Audit P2.6: when an order enters PENDING_REVIEW, evaluate
      // the tenant's quote_approval_thresholds and create the
      // matching pending quote_approvals rows. The thresholds had
      // been a configuration table with no evaluator since
      // migration 006; this closes the loop. Best-effort: failures
      // here log but do not abort the user-visible PATCH.
      let approvalsCreated = null;
      if (body.status === "PENDING_REVIEW" && prev.status !== "PENDING_REVIEW") {
        const ev = await evaluateApprovalsForOrder(svc, ctx.tenantId, data);
        approvalsCreated = ev.created || [];
        if (ev.error) {
          // eslint-disable-next-line no-console
          console.warn("[orders/[id]] approval evaluator failed: " + ev.error);
        }
        if (approvalsCreated.length) {
          await recordAudit(ctx, {
            action: "approval_thresholds_evaluated",
            objectType: "order",
            objectId: id,
            detail: "created=" + approvalsCreated.length,
          });
        }
      }

      // The lines may have changed (an extraction in the workspace, which is
      // how an inbound email, WhatsApp or voice order gets its lines, or an
      // operator edit), so reconcile against the quotes on the server. After
      // the write, never before it: autoReconcileOrder never throws, skips an
      // approved order, and does nothing when the payload hash is the one it
      // last reconciled.
      // A new customer means new quotes to reconcile against (plan PR 7). The
      // hash covers the customer, so the reconcile's once-per-hash guard
      // lets it run.
      const customerChanged = !!identity?.customerChanged;
      let order = data;
      if (("result" in body || customerChanged) && AUTO_RECONCILE_STATUSES.has(data.status) && hasReconcilableLines(data)) {
        const rec = await autoReconcileOrder(svc, ctx, data.id, { trigger: customerChanged ? "customer_changed" : "lines_changed" });
        // A reconcile that filled a line moved the hash after the write above.
        // Return the order as it now stands, so a caller that approves from
        // this response (an agent following order-next-step) sends the stored
        // hash, not one that is already stale. Best-effort: on a failed read
        // the written row stands, and an approve from it fails closed (409).
        if (rec?.status === "reconciled") {
          try {
            const fresh = await svc.from("orders").select("*").eq("tenant_id", ctx.tenantId).eq("id", id).maybeSingle();
            if (!fresh.error && fresh.data) order = fresh.data;
          } catch { /* the written row stands */ }
        }
      }

      return json(res, 200, { order, approvals_created: approvalsCreated });
    }

    if (req.method === "DELETE") {
      requirePermission(ctx, "admin");
      const { data: prev } = await svc.from("orders").select("*").eq("tenant_id", ctx.tenantId).eq("id", id).single();
      const { error } = await svc.from("orders").delete().eq("tenant_id", ctx.tenantId).eq("id", id);
      if (error) throw new Error(error.message);
      await recordAudit(ctx, { action: "delete_order", objectType: "order", objectId: id, before: prev || null });
      return json(res, 200, { ok: true });
    }

    return json(res, 405, { error: { message: "Method not allowed" } });
  } catch (err) {
    sendError(res, err);
  }
}

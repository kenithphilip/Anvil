// Quote reconciliation for one order: the PO's lines and terms against the
// customer's quotes.
//
// Moved out of orders/reconcile_quotes.js so the server can run it as well as
// the screen. Only the intake screen used to run it, right after it created a
// draft. An order whose lines landed any other way (lines extracted in the
// workspace for an inbound email, WhatsApp or voice order, or written back by
// the background large-PO job) was never analysed until someone clicked
// reconcile.
//
// Two entry points:
//   reconcileOrderQuotes  the reconciliation itself. The endpoint calls it.
//   autoReconcileOrder    the server trigger, after an order's lines are
//                         written. It never throws, it runs once per payload
//                         hash, and it never touches an approved order.
//
// Both end with the terms check (terms/check.js,
// docs/SO_TERMS_AND_HANDOFF_SCOPE.md 5.4). It runs after the reconcile is
// stored, never fails it, does nothing while the tenant's mode is off, and is
// skipped cleanly on a database without migration 250.
//
// The server trigger then runs the anomaly rule library (plan PR 8,
// order-anomaly-check.js): the same rules as the workspace's "Re-run checks",
// once per payload hash, before approval only, within its own budget.

import { recordAudit, recordEvent } from "./audit.js";
import { reconcilePoAgainstQuotes, comparePaymentTerms, compareIncoterms, parseIncoterm } from "./quote-reconcile.js";
import { modBomFinding, provisionalParts, MOD_BOM_FINDING_CODE } from "./mod-parts.js";
import { mergeBlockersForward, isUnresolvedBlocker } from "./blocking-findings.js";
import { computeOrderPayloadHash, payloadHashAfterWrite, approvalClearedByContentChange } from "./payload-hash.js";
import { linkOrderOpportunityFromQuotes } from "./order-opportunity.js";
import { runTermsAfterReconcile } from "./terms/check.js";
import { autoAnomalyCheck } from "./order-anomaly-check.js";

// Quotes in these states can't have priced this PO.
// DRAFT is excluded as well as CANCELLED.
//
// spare_matrix/to_quote.js creates DRAFT quotes with listed_unit_price: 0 by
// design ("priced downstream in price_composition"). Pooling those let an
// internal, unpriced, never-sent recommended-spares sheet price and judge a
// customer PO, which is where the 411 zero-rupee gap rows came from.
const EXCLUDED_QUOTE_STATUSES = ["CANCELLED", "DRAFT"];

// The quote's own terms, as an uploaded quotation prints them (migration 250).
// Read here for the terms check that runs at the end of this reconcile
// (docs/SO_TERMS_AND_HANDOFF_SCOPE.md 5.4).
export const QUOTE_TERM_COLUMNS = ["incoterm", "delivery_terms", "validity_text"];

// True only for a read refused because one of those columns does not exist
// yet: 42703 from Postgres, PGRST204 or "schema cache" from PostgREST, and the
// message must name the column. A missing column of any other name is a
// different fault and is not swallowed.
export const isMissingQuoteTermColumn = (err) => {
  if (!err) return false;
  const msg = String(err.message || "");
  if (!QUOTE_TERM_COLUMNS.some((c) => new RegExp("\\b" + c + "\\b").test(msg))) return false;
  return err.code === "42703" || err.code === "PGRST204" || /does not exist|schema cache/i.test(msg);
};

// The server trigger runs only before approval. An approved order's lines are
// what the approver signed off, and rewriting them afterwards (the reconciler
// fills HSN and tax from the quote) would change an approved document behind
// the approval.
export const AUTO_RECONCILE_STATUSES = new Set(["DRAFT", "PENDING_REVIEW", "BLOCKED"]);

// Upper bound on how long a trigger waits. The order is already written by
// then; this only caps how long the caller's response waits for the analysis.
export const AUTO_RECONCILE_BUDGET_MS = 8000;

export const orderLinesOf = (order) =>
  (Array.isArray(order?.result?.salesOrder?.lineItems) ? order.result.salesOrder.lineItems : []);

// Cheap pre-check for a caller that already holds the row, so an order with no
// lines or no customer costs no extra read.
export const hasReconcilableLines = (order) => !!order?.customer_id && orderLinesOf(order).length > 0;

const reportOf = (orderId, recon) => ({
  order_id: orderId,
  summary: recon.summary,
  quotes_used: recon.quotes_used,
  ambiguous_parts: recon.ambiguous_parts,
  payment_terms: recon.payment_terms,
  incoterms: recon.incoterms,
  flags: recon.flags,
  quotes_available: recon.quotes_available ?? null,
});

// Returns { status, report?, order? }:
//   reconciled   the reconciliation ran and was stored
//   unchanged    opts.ifChanged, and the stored one is for this exact payload
//   superseded   opts.guardConcurrent, and a newer write landed meanwhile
//   skipped      opts.statuses excludes the order's status
//   not_found / no_customer / no_lines
// A reconciled result also carries opportunity_link (order-opportunity.js).
// Throws on a database error. Every query is scoped to ctx.tenantId, and
// there is no query at all without one.
export const reconcileOrderQuotes = async (svc, ctx, orderId, opts = {}) => {
  if (!ctx || !ctx.tenantId) throw new Error("reconcile: tenant required");
  if (!orderId) return { status: "not_found" };
  const trigger = opts.trigger || "manual";

  const orderQ = await svc.from("orders")
    // incoterm_code + delivery_terms feed the header incoterm check, and
    // rule_findings is read-modify-written for the -MOD blocker. All three
    // were absent from this select, so the incoterm comparison silently read
    // undefined off the order and fell through to the extracted payload.
    // status and updated_at serve the server trigger; po_number keeps the
    // payload hash the same one payload-hash.js computes everywhere else.
    // payload_hash is the stored one this run moves when it changes a line,
    // and approval is the one it clears then (approvalClearedByContentChange).
    .select("id, status, updated_at, po_number, customer_id, result, quote_id, quote_number, rule_findings, incoterm_code, delivery_terms, payload_hash, approval")
    .eq("tenant_id", ctx.tenantId).eq("id", orderId).maybeSingle();
  if (orderQ.error) throw new Error("orders read: " + orderQ.error.message);
  if (!orderQ.data) return { status: "not_found" };
  const order = orderQ.data;
  if (opts.statuses && !opts.statuses.has(order.status)) return { status: "skipped", reason: "status " + order.status };
  if (!order.customer_id) return { status: "no_customer" };
  const orderLines = orderLinesOf(order);
  if (!orderLines.length) return { status: "no_lines" };

  // Once per payload. The hash is the one the approval gate uses, so it moves
  // when a line, a price, a quantity or the customer moves, and not when a
  // status or a note does. The stored hash is taken AFTER enrichment (the
  // reconciler can fill a line's HSN), so a re-run on the order it wrote
  // matches and does nothing.
  const prior = order.result?.quoteReconciliation || null;
  if (opts.ifChanged && prior?.payload_hash && prior.payload_hash === computeOrderPayloadHash(order)) {
    return { status: "unchanged", report: reportOf(orderId, prior) };
  }

  // 1. All the customer's quotes (most recent first = preferred price).
  //
  // incoterm, delivery_terms and validity_text are the terms an uploaded
  // quote prints (migration 250, applied by hand). They are nullable
  // attributes, so a database without them reads the quotes exactly as
  // before. Only an error that names one of them is retried; any other read
  // error still fails the reconcile.
  const readQuotes = (cols) => svc.from("quotes")
    .select(cols)
    .eq("tenant_id", ctx.tenantId).eq("customer_id", order.customer_id)
    .not("status", "in", "(" + EXCLUDED_QUOTE_STATUSES.join(",") + ")")
    .order("created_at", { ascending: false });
  let quotesQ = await readQuotes("id, quote_number, created_at, status, terms, " + QUOTE_TERM_COLUMNS.join(", "));
  if (isMissingQuoteTermColumn(quotesQ.error)) quotesQ = await readQuotes("id, quote_number, created_at, status, terms");
  if (quotesQ.error) throw new Error("quotes read: " + quotesQ.error.message);
  const quotes = quotesQ.data || [];
  const quoteMeta = new Map(quotes.map((q) => [q.id, q]));

  // 2. Their quote lines, tagged with quote provenance, in preferred order.
  let quoteLines = [];
  if (quotes.length) {
    const qlQ = await svc.from("quote_lines")
      .select("quote_id, line_index, part_no, description, qty, uom, hsn_sac, customer_part_number, source_country, listed_unit_price, discount_pct, discounted_unit_price, line_amount, cgst_pct, sgst_pct, igst_pct")
      .eq("tenant_id", ctx.tenantId).in("quote_id", quotes.map((q) => q.id));
    if (qlQ.error) throw new Error("quote_lines read: " + qlQ.error.message);
    quoteLines = (qlQ.data || []).map((ql) => {
      const m = quoteMeta.get(ql.quote_id);
      return { ...ql, _quote_id: ql.quote_id, _quote_number: m?.quote_number || null, _quote_created_at: m?.created_at || null };
    }).sort((a, b) => String(b._quote_created_at || "").localeCompare(String(a._quote_created_at || "")));
  }

  // 3. Reconcile.
  // The dual-code map for THIS customer: their part number -> ours.
  //
  // The reconciler's first two tiers can only match a buyer code that some
  // quote line happens to carry. item_customer_parts is the canonical
  // mapping, grown by the ingest each time an operator confirms a part, so
  // it knows codes no quote ever recorded. A PO naming a part we have sold
  // this customer for years used to come back unmatched purely because the
  // code was absent from the quote rows.
  //
  // valid_to IS NULL is load-bearing, not hygiene. Migration 129's partial
  // unique index enforces one ACTIVE row per (tenant, customer, code);
  // superseded mappings stay in the table with a stamped valid_to, so
  // omitting the filter would resolve a buyer code to a part it USED to mean.
  //
  // Two queries rather than an embedded select: item_customer_parts keys to
  // item_id and the part number lives on item_master, and PostgREST embedded
  // FKs are fragile enough here that promote.js already avoids them.
  const customerPartMap = new Map();
  try {
    const icp = await svc.from("item_customer_parts")
      .select("item_id, customer_part_number")
      .eq("tenant_id", ctx.tenantId).eq("customer_id", order.customer_id)
      .is("valid_to", null);
    const itemIds = [...new Set((icp.data || []).map((r) => r.item_id).filter(Boolean))];
    if (!icp.error && itemIds.length) {
      const byId = new Map();
      for (let i = 0; i < itemIds.length; i += 100) {
        const im = await svc.from("item_master").select("id, part_no")
          .eq("tenant_id", ctx.tenantId).in("id", itemIds.slice(i, i + 100));
        if (im.error) break;
        for (const r of im.data || []) byId.set(r.id, r.part_no);
      }
      for (const r of icp.data || []) {
        const ourPart = byId.get(r.item_id);
        if (r.customer_part_number && ourPart) customerPartMap.set(r.customer_part_number, ourPart);
      }
    }
  } catch (_e) {
    // Best-effort. A reconciliation on the two direct tiers is worth more
    // than none, and this map only ever ADDS matches.
  }

  const rec = reconcilePoAgainstQuotes(orderLines, quoteLines, {
    priceTolerancePct: opts.priceTolerancePct != null ? Number(opts.priceTolerancePct) : 0.5,
    customerPartMap,
  });

  // 3b. Header-level payment-terms check: the PO's payment terms
  // (extracted verbatim) vs the primary matched quote's terms.
  const primary = rec.quotes_used[0] || null;
  const poPayTerms = order.result?.salesOrder?.customer?.payment_terms
    || order.result?.salesOrder?.payment_terms || null;
  const primaryQuoteTerms = primary ? (quoteMeta.get(primary.quote_id)?.terms || null) : null;
  const paymentTerms = comparePaymentTerms(poPayTerms, primaryQuoteTerms);
  if (primary) paymentTerms.source_quote_number = primary.quote_number;
  if (paymentTerms.verdict === "mismatch") {
    rec.flags.push({
      line_no: null, part_no: null, verdict: "payment_terms_mismatch",
      po_rate: null, quote_rate: null, price_delta_pct: null,
      source_quote_number: primary?.quote_number || null,
      po_terms: paymentTerms.po_terms, quote_terms: paymentTerms.quote_terms,
    });
  }

  // 3c. Header-level INCOTERM check. The delivery rule was never compared,
  // so a PO switching FOB to CIF (who pays the freight and carries the risk)
  // passed reconciliation silently.
  //
  // Incoterm against incoterm. `quotes` has no incoterm column, so the quote
  // side is the rule written in its terms text ("FOB Busan, 30 days net").
  // That text is usually just the payment terms, and compareIncoterms only
  // compares a parsed rule code, so "30 days credit" reads as "quote has no
  // incoterm" and never as a mismatch.
  //
  // The PO side is the first of its sources that names a rule. Header
  // "terms of delivery" is often a schedule ("within 4 weeks"), and must not
  // shadow a rule written in a later source.
  const poIncotermSources = [
    order.incoterm_code,
    order.result?.salesOrder?.incoterms,
    order.result?.salesOrder?.incoterm_code,
    order.delivery_terms,
  ];
  const poIncoterm = poIncotermSources.find((v) => parseIncoterm(v).code) || null;
  const primaryQuoteRow = primary ? quoteMeta.get(primary.quote_id) : null;
  const incoterms = compareIncoterms(poIncoterm, primaryQuoteRow?.terms || null);
  // No quote priced any line, so there is no quote to be silent. Saying
  // "quote has no incoterm" here would blame a quote nobody matched.
  if (!primary && incoterms.verdict === "quote_missing") incoterms.verdict = "unknown";
  if (primary) incoterms.source_quote_number = primary.quote_number;
  // place_differs is reported too: the rule is the same but the named place
  // moved, which still changes who pays for what leg. quote_missing is not a
  // discrepancy and raises no flag; it rides on `incoterms` for the screen.
  if (incoterms.verdict === "mismatch" || incoterms.verdict === "place_differs") {
    rec.flags.push({
      line_no: null, part_no: null, verdict: "incoterms_" + incoterms.verdict,
      po_rate: null, quote_rate: null, price_delta_pct: null,
      source_quote_number: primary?.quote_number || null,
      po_incoterm: incoterms.po_incoterm, quote_incoterm: incoterms.quote_incoterm,
    });
  }

  // 3d. GUN-MODIFICATION QUOTES.
  //
  // A modification quote is priced before engineering has issued the real
  // part numbers, so its lines carry provisional -MOD codes. Derived from the
  // parts rather than declared: order_mode 'SPARES_ASSEMBLY' exists but is
  // picked by hand on intake BEFORE extraction runs, so it cannot answer
  // this, and a hand-set flag would go stale the moment the lines changed.
  //
  // Both sides are checked. A -MOD part can reach the order from the quote
  // (priced provisionally) or from the PO itself (the customer ordered the
  // provisional number), and either way the order is committed to a part that
  // does not yet exist.
  const modFromOrder = provisionalParts(orderLines);
  const modFromQuotes = provisionalParts(quoteLines);
  const modFinding = modBomFinding([...orderLines, ...quoteLines], {
    sourceQuoteNumber: primary?.quote_number || null,
  });
  const modBom = {
    is_modification_quote: !!modFinding,
    pending_parts: modFinding ? modFinding.pending_parts : [],
    from_order: modFromOrder,
    from_quotes: modFromQuotes,
    // A final BOM is one with NO provisional parts. Until design supplies it
    // the order is blocked; the finding below is what enforces that.
    final_bom_present: !modFinding,
  };

  // 4. Persist enriched lines + report; link the primary quote (most lines).
  const nowIso = new Date().toISOString();

  // Raise or clear the blocking finding.
  //
  // mergeBlockersForward is what stops a routine rule_findings overwrite from
  // dropping an unresolved blocker; reconciliation is exactly such a routine
  // overwrite, so it must go through it rather than assigning the array.
  // When the provisional parts are gone the finding is dropped outright: the
  // condition genuinely cleared, so it should not linger as resolved noise
  // the operator has to read past.
  const priorFindings = Array.isArray(order.rule_findings) ? order.rule_findings : [];
  const withoutMod = priorFindings.filter((f) => (f?.code || f?.rule_id) !== MOD_BOM_FINDING_CODE);
  let nextFindings;
  if (modFinding) {
    // Preserve an existing RESOLVED one rather than re-raising it: the
    // operator has already said the provisional numbers are intentional.
    const existing = priorFindings.find((f) => (f?.code || f?.rule_id) === MOD_BOM_FINDING_CODE);
    // (incoming, prior): the new array first, so the fresh finding stands
    // in for an old unresolved copy of the same code.
    nextFindings = existing && !isUnresolvedBlocker(existing)
      ? priorFindings
      : mergeBlockersForward([...withoutMod, modFinding], priorFindings);
  } else {
    // The condition cleared. mergeBlockersForward carries every unresolved
    // blocker forward, the -MOD finding included, so it is given the prior
    // findings without it: any other blocker stays, this one goes.
    nextFindings = mergeBlockersForward(withoutMod, withoutMod);
  }
  const quoteReconciliation = {
    as_of: nowIso,
    // What ran it: "manual" (the screen), or the server trigger's name.
    trigger,
    summary: rec.summary,
    quotes_used: rec.quotes_used,
    quotes_available: quotes.length,
    // Lines the customer was quoted and did NOT order. Surfaced so the
    // operator can decide whether it is a deliberate partial order or an
    // omission worth chasing a PO amendment for.
    quoted_not_ordered: rec.quoted_not_ordered,
    ambiguous_parts: rec.ambiguous_parts,
    payment_terms: paymentTerms,
    incoterms,
    mod_bom: modBom,
    flags: rec.flags,
  };
  const newResult = {
    ...(order.result || {}),
    salesOrder: { ...(order.result?.salesOrder || {}), lineItems: rec.lines },
    quoteReconciliation,
  };
  // The hash of the order as this run leaves it. See the ifChanged check.
  quoteReconciliation.payload_hash = computeOrderPayloadHash({ ...order, result: newResult });

  // The approval hash moves when this run changed what the approver approves
  // (it filled a line's HSN from the quote), so an approver who loaded the
  // order before is refused as stale. A run that changed nothing leaves it.
  const stamp = payloadHashAfterWrite(order, { ...order, result: newResult });
  // The manual reconcile runs at any status. When it changes an approved
  // order's lines, the approval goes, as it does for an edit in the PATCH, in
  // the same write: the order must be approved again before it is pushed.
  const approvalCleared = approvalClearedByContentChange(order, { ...order, result: newResult });
  let write = svc.from("orders")
    .update({
      result: newResult,
      rule_findings: nextFindings,
      quote_id: primary?.quote_id || order.quote_id || null,
      quote_number: primary?.quote_number || order.quote_number || null,
      ...(stamp ? { payload_hash: stamp } : {}),
      ...(approvalCleared || {}),
    })
    .eq("tenant_id", ctx.tenantId).eq("id", orderId);
  // Compare-and-set for the server trigger. The trigger reads the order after
  // a write and writes it back a moment later; a save that landed in between
  // would otherwise be overwritten with the older lines. updated_at is bumped
  // by a trigger on every write (001_init), so it changing means the order
  // moved, and that newer write runs its own trigger.
  if (opts.guardConcurrent && order.updated_at) write = write.eq("updated_at", order.updated_at);
  const upd = await write.select("id");
  if (upd.error) throw new Error("orders update: " + upd.error.message);
  if (opts.guardConcurrent && Array.isArray(upd.data) && upd.data.length === 0) return { status: "superseded" };

  // The opportunity the quotes that priced this PO imply. Written once, only
  // while the order has none, and never on ambiguity. See order-opportunity.js.
  const opportunityLink = await linkOrderOpportunityFromQuotes(
    svc, ctx, orderId, rec.quotes_used.map((q) => q.quote_id), { source: "reconcile" });

  await recordAudit(ctx, {
    action: "order_reconcile_quotes", objectType: "order", objectId: orderId,
    detail: (trigger !== "manual" ? "auto (" + trigger + "): " : "")
      + rec.summary.matched + "/" + rec.summary.total + " matched, " + rec.summary.price_mismatch + " price-mismatch, " + rec.summary.unmatched + " unmatched across " + rec.quotes_used.length + " quote(s)" + (paymentTerms.verdict === "mismatch" ? "; PAYMENT-TERMS MISMATCH (PO " + paymentTerms.po_terms + " vs quote " + paymentTerms.quote_terms + ")" : "")
      + (approvalCleared ? "; approval cleared: the lines changed after approval" : ""),
  });

  // The terms check reads the quotes this run just found (quotes_used). The
  // server trigger runs it after its own budget instead (skipTerms), so a
  // slow terms read never turns a stored reconcile into a "timeout".
  if (!opts.skipTerms) await runTermsAfterReconcile(svc, ctx, orderId, { trigger: "reconcile" });

  return { status: "reconciled", report: reportOf(orderId, quoteReconciliation), opportunity_link: opportunityLink };
};

// The server trigger. Call it AFTER the order write has succeeded.
//
// It never throws and never fails the caller: a reconciliation that errors or
// runs long is recorded as an event on the order, and the order stands as
// written. It runs only before approval, only when the payload changed since
// the last reconciliation, and only if no newer write landed while it ran.
//
// It is awaited rather than fired and forgotten. A serverless function may be
// frozen as soon as it responds, so work left running after the response is
// not reliably finished. The budget caps the wait instead.
export const autoReconcileOrder = async (svc, ctx, orderId, opts = {}) => {
  const trigger = opts.trigger || "server";
  if (!ctx || !ctx.tenantId || !orderId) return { status: "skipped", reason: "no tenant or order" };
  const budgetMs = opts.budgetMs != null ? opts.budgetMs : AUTO_RECONCILE_BUDGET_MS;
  const started = Date.now();
  let timer = null;
  let out;
  try {
    const run = reconcileOrderQuotes(svc, ctx, orderId, {
      ifChanged: true, guardConcurrent: true, statuses: AUTO_RECONCILE_STATUSES, trigger, skipTerms: true,
    });
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: "timeout" }), budgetMs); });
    // A rejection before the budget lands in the catch below. One after it is
    // still handled: race subscribed to `run`, so it is never unhandled.
    out = await Promise.race([run, late]);
  } catch (err) {
    out = { status: "failed", error: err?.message || String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (out.status === "failed" || out.status === "timeout") {
    console.warn("[order-reconcile] " + trigger + " " + out.status + " for order " + orderId + (out.error ? ": " + out.error : ""));
    try {
      await recordEvent(ctx, {
        caseId: orderId, eventType: "quote_reconcile_" + out.status, objectType: "order", objectId: orderId,
        detail: { trigger, error: out.error || null, budget_ms: budgetMs, severity: "warn" },
        durationMs: Date.now() - started,
      });
    } catch { /* the console line above is the fallback record */ }
  }
  // Once per payload hash: only a run that reconciled (the payload moved)
  // checks the terms. Never throws; it has its own budget.
  if (out.status === "reconciled") await runTermsAfterReconcile(svc, ctx, orderId, { trigger: "reconcile" });
  // Plan PR 8: the anomaly rules, on the order as the reconcile left it.
  // "unchanged" runs it too: an order reconciled before this shipped has
  // never been checked, and the check keeps its own once-per-hash record.
  // A timeout, a failure or a newer write skips it: the order is not settled.
  if (out.status === "reconciled" || out.status === "unchanged") {
    const anomaly = await autoAnomalyCheck(svc, ctx, orderId, { trigger });
    return { ...out, anomaly_check: anomaly.status };
  }
  return out;
};

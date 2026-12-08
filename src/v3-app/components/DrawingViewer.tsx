// Gun drawing viewer and review mode (G-5 of docs/GUN_DRAWING_PART_HIGHLIGHT.md,
// sections 5.4 and 8).
//
// The file comes through the gated download route (drawing.download), the
// callouts through drawings/callouts. A callout's bbox already has the
// EvidenceBbox shape, so PdfPagePreview draws it as is. field_path is
// "part:<part_key>": every balloon of a part and its parts-list row share it
// and light up together. A callout with no part gets "callout:<id>".
//
// View mode draws auto and confirmed links only (GD-1); "Show unconfirmed"
// adds needs_review ones, dashed. Review mode draws every callout, coloured
// by link_status, and offers confirm, reject, change part, draw a box and
// confirm all auto. Review actions need drawing.index.
//
// G-6: partKeys gives a switch between the parts of one spare-matrix cell, and
// the side panel lists the spare-matrix categories that hold the selected part
// for this gun (section 8.3).
//
// G-9: RevisionNotes shows "Revision B, replaces A", the parts that changed,
// and the drawing revision against the BOM revision (section 7).

import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { Banner, Btn, Chip } from "../lib/primitives";
import { AnvilBackend } from "../lib/api";
import { canDo } from "../lib/rbac";
import { ReviewPaneSelectionProvider, useReviewPaneSelection } from "./ReviewPaneContext";
import { PdfErrorBoundary } from "./ReviewPane";
import { BboxOverlay } from "./BboxOverlay";
import type { DrawnBox, EvidenceBbox } from "./PdfPagePreview";
import { RevisionNotes, type RevisionInfo } from "./DrawingRevisionNotes";

const PdfPagePreview = lazy(() => import("./PdfPagePreview"));

export interface Callout {
  id: string;
  kind: "balloon" | "parts_list_row";
  page_no: number | null;
  label: string | null;
  bbox: EvidenceBbox["bbox"];
  part_no: string | null;
  part_key: string | null;
  description: string | null;
  qty: number | null;
  source: string;
  link_score: number | null;
  link_status: "auto" | "needs_review" | "confirmed" | "rejected" | "unlinked";
  link_detail?: Record<string, any>;
}

const STATUS_COLOUR: Record<string, string> = {
  auto: "var(--accent-2)", confirmed: "var(--sage)", needs_review: "var(--amber)", unlinked: "var(--rust)", rejected: "var(--ink-4)",
};
const STATUS_CHIP: Record<string, "good" | "warn" | "bad" | "ghost" | "info"> = {
  auto: "info", confirmed: "good", needs_review: "warn", unlinked: "bad", rejected: "ghost",
};
const STATUS_RANK: Record<string, number> = { needs_review: 0, unlinked: 1, auto: 2, confirmed: 3, rejected: 4 };
const STATUS_TEXT: Record<string, string> = { needs_review: "unconfirmed", unlinked: "no part", auto: "auto", confirmed: "confirmed", rejected: "rejected" };

export const pathOf = (c: Callout) => (c.part_key ? "part:" + c.part_key : "callout:" + c.id);
const nameOf = (c: Callout) => (c.kind === "balloon" ? "balloon" : "row") + (c.label ? " " + c.label : "") + (c.page_no ? ` · p${c.page_no}` : "");

// GD-1: view mode draws auto and confirmed links; needs_review only on request.
export const visibleCallouts = (cs: Callout[], review: boolean, showUnconfirmed: boolean) =>
  cs.filter((c) => review || c.link_status === "auto" || c.link_status === "confirmed" || (showUnconfirmed && c.link_status === "needs_review"));

export const toEvidence = (c: Callout): EvidenceBbox => ({
  id: c.id,
  page_number: c.page_no,
  field_path: pathOf(c),
  value: [c.part_no, STATUS_TEXT[c.link_status]].filter(Boolean).join(" · "),
  confidence: c.link_score,
  bbox: c.bbox,
  colour: STATUS_COLOUR[c.link_status],
  dashed: c.link_status !== "auto" && c.link_status !== "confirmed",
});

export interface DrawingViewerProps {
  drawing: { id: string; format?: string | null; gun_no?: string | null; original_filename?: string | null };
  review?: boolean;
  /** Open on this part (normPart key). */
  partKey?: string | null;
  /** The parts of one spare-matrix cell: a switch when there are two or more. */
  partKeys?: string[];
  onClose: () => void;
  /** After a review action, so the caller can reload the drawing's state. */
  onChanged?: () => void;
}

export const DrawingViewer: React.FC<DrawingViewerProps> = (props) => (
  <ReviewPaneSelectionProvider>
    <ViewerBody {...props} />
  </ReviewPaneSelectionProvider>
);

const ViewerBody: React.FC<DrawingViewerProps> = ({ drawing, review = false, partKey, partKeys, onClose, onChanged }) => {
  const { selectedField, setSelectedField } = useReviewPaneSelection();
  const [url, setUrl] = useState<string | null>(null);
  const [callouts, setCallouts] = useState<Callout[]>([]);
  const [categories, setCategories] = useState<Record<string, string[]>>({});
  const [revision, setRevision] = useState<RevisionInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showUnconfirmed, setShowUnconfirmed] = useState(false);
  const [pdfFailed, setPdfFailed] = useState(false);
  const [drawFor, setDrawFor] = useState<Callout | null>(null);
  const [newPart, setNewPart] = useState("");
  const canReview = review && canDo("drawing.index");
  const format = drawing.format || "pdf";

  const loadCallouts = useCallback(async () => {
    const r = await AnvilBackend.spareMatrix.drawings.callouts(drawing.id);
    setCallouts(r?.callouts || []);
    setCategories(r?.categories || {});
    setRevision(r?.revision || null);
  }, [drawing.id]);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [dl] = await Promise.all([AnvilBackend.spareMatrix.drawings.download(drawing.id), loadCallouts()]);
        if (live) setUrl(dl?.downloadUrl || null);
      } catch (e: any) { if (live) setErr(e?.message || String(e)); }
    })();
    return () => { live = false; };
  }, [drawing.id, loadCallouts]);

  useEffect(() => { if (partKey) setSelectedField("part:" + partKey); }, [partKey, setSelectedField]);

  useEffect(() => {
    // Capture phase, stopped here: Escape closes the viewer only, not the
    // drawer or modal under it that also listens on window.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (drawFor) setDrawFor(null); else onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drawFor, onClose]);

  const shown = useMemo(() => visibleCallouts(callouts, review, showUnconfirmed), [callouts, review, showUnconfirmed]);
  const rows = useMemo(() => shown.filter((c) => c.bbox && c.page_no).map(toEvidence), [shown]);
  const selected = useMemo(() => callouts.filter((c) => pathOf(c) === selectedField), [callouts, selectedField]);
  const part = selected.find((c) => c.part_no) || null;
  const listParts = useMemo(() => {
    const m = new Map<string, Callout>();
    for (const c of callouts) if (c.kind === "parts_list_row" && c.part_key && !m.has(c.part_key)) m.set(c.part_key, c);
    return [...m.values()];
  }, [callouts]);
  const sorted = useMemo(() => [...shown].sort((a, b) =>
    (STATUS_RANK[a.link_status] - STATUS_RANK[b.link_status]) || ((a.page_no || 0) - (b.page_no || 0))
    || String(a.label || "").localeCompare(String(b.label || ""), undefined, { numeric: true })), [shown]);
  const autoCount = callouts.filter((c) => c.link_status === "auto").length;

  const act = async (payload: any) => {
    setBusy(true); setErr(null);
    try {
      await AnvilBackend.spareMatrix.drawings.calloutsUpdate(payload);
      await loadCallouts();
      onChanged?.();
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const onDrawBox = useCallback((pageNumber: number, box: DrawnBox) => {
    const c = drawFor;
    if (!c) return;
    setDrawFor(null);
    act({ drawing_id: drawing.id, create: { page_no: pageNumber, bbox: box, part_no: c.part_no, label: c.label, description: c.description } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawFor, drawing.id]);

  const changePart = (c: Callout) => {
    const p = newPart.trim();
    if (!p) return;
    const row = listParts.find((x) => x.part_no === p);
    setNewPart("");
    act({ id: c.id, part_no: p, description: row?.description ?? null });
  };

  let pane: React.ReactNode;
  if (!url) pane = <div className="mono-sm" style={{ padding: 16, opacity: 0.6 }}>{err ? "" : "Loading drawing…"}</div>;
  // G-7: image drawings get their OCR callouts on the image.
  else if (format === "image") pane = (
    <div style={{ overflow: "auto", padding: 8 }}>
      <BboxOverlay src={url} alt={drawing.original_filename || "drawing"} rows={rows} selectedPath={selectedField} onSelect={setSelectedField} />
    </div>
  );
  else if (format !== "pdf") pane = <div className="mono-sm" style={{ padding: 16 }}>No viewer for {format} files. <a href={url} target="_blank" rel="noopener noreferrer">Download it</a>.</div>;
  else if (pdfFailed) pane = <embed src={url} type="application/pdf" style={{ width: "100%", height: "100%" }} />;
  else pane = (
    <PdfErrorBoundary onError={() => setPdfFailed(true)}>
      <Suspense fallback={<div className="mono-sm" style={{ padding: 16 }}>Loading viewer…</div>}>
        <PdfPagePreview url={url} filename={drawing.original_filename} evidenceRows={rows} onDrawBox={drawFor ? onDrawBox : undefined} />
      </Suspense>
    </PdfErrorBoundary>
  );

  return (
    <div role="dialog" aria-modal="true" aria-label={`Drawing for gun ${drawing.gun_no || ""}`}
      style={{ position: "fixed", inset: 0, background: "rgba(8,10,12,0.6)", zIndex: 210, display: "flex" }}>
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", background: "var(--paper-3)" }}>{pane}</div>
      <aside style={{ width: 340, overflowY: "auto", background: "var(--surface-0)", borderLeft: "1px solid var(--hairline-2)", padding: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start", gap: 8 }}>
          <div>
            <div className="h-eyebrow">{review ? "Review drawing" : "Drawing"}{drawing.gun_no ? ` · ${drawing.gun_no}` : ""}</div>
            <div className="mono-sm" style={{ marginTop: 2, wordBreak: "break-all" }}>{drawing.original_filename || ""}</div>
          </div>
          <Btn sm kind="ghost" onClick={onClose}>close</Btn>
        </div>
        {err && <Banner kind="bad">{err}</Banner>}
        <RevisionNotes info={revision} />
        {drawFor && <Banner kind="info">Drag on the drawing to place a box for {drawFor.part_no}. Press Escape to stop.</Banner>}
        {partKeys && partKeys.length > 1 && (
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 10 }} role="group" aria-label="Parts in this cell">
            {partKeys.map((k) => (
              <Btn key={k} sm kind={selectedField === "part:" + k ? "primary" : "ghost"} onClick={() => setSelectedField("part:" + k)}>
                {callouts.find((c) => c.part_key === k && c.part_no)?.part_no || k}
              </Btn>
            ))}
          </div>
        )}
        {!review && (
          <label className="mono-sm" style={{ display: "flex", gap: 6, alignItems: "center", margin: "10px 0" }}>
            <input type="checkbox" checked={showUnconfirmed} onChange={(e) => setShowUnconfirmed(e.target.checked)} />
            Show unconfirmed (dashed)
          </label>
        )}

        {selected.length > 0 ? (
          <div style={{ marginTop: 10 }}>
            {part && (
              <div style={{ marginBottom: 8 }}>
                <div className="h3"><a href={"#/items?q=" + encodeURIComponent(part.part_no || "")}>{part.part_no}</a></div>
                <div className="mono-sm" style={{ opacity: 0.75 }}>{part.description || ""}{part.qty != null ? ` · qty ${part.qty}` : ""}</div>
                {(categories[part.part_key || ""] || []).length > 0 && (
                  <div className="mono-sm" style={{ marginTop: 2 }}>In spare matrix: {categories[part.part_key || ""].join(", ")}</div>
                )}
              </div>
            )}
            {selected.map((c) => (
              <div key={c.id} style={{ borderTop: "1px solid var(--hairline-2)", padding: "6px 0" }}>
                <div className="mono-sm" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <Chip k={STATUS_CHIP[c.link_status]}>{STATUS_TEXT[c.link_status]}</Chip>
                  <span>{nameOf(c)}</span>
                  {c.link_score != null && <span style={{ opacity: 0.6 }}>score {Number(c.link_score).toFixed(2)}</span>}
                  {c.link_detail?.rule && <span style={{ opacity: 0.6 }}>{String(c.link_detail.rule).replace(/_/g, " ")}</span>}
                  {c.link_detail?.not_located && <span style={{ opacity: 0.6 }}>no balloon found</span>}
                </div>
                {canReview && (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 }}>
                    {c.link_status !== "confirmed" && <Btn sm kind="ghost" disabled={busy} onClick={() => act({ id: c.id, link_status: "confirmed" })}>confirm</Btn>}
                    {c.link_status !== "rejected" && <Btn sm kind="ghost" disabled={busy} onClick={() => act({ id: c.id, link_status: "rejected" })}>reject</Btn>}
                    {(c.link_status === "confirmed" || c.link_status === "rejected") && <Btn sm kind="ghost" disabled={busy} onClick={() => act({ id: c.id, link_status: "needs_review" })}>undo</Btn>}
                    {c.kind === "balloon" && (
                      <span style={{ display: "inline-flex", gap: 4 }}>
                        <input className="input" list="dv-parts" aria-label="Another part number" placeholder="other part…"
                          value={newPart} onChange={(e) => setNewPart(e.target.value)} style={{ width: 120 }} />
                        <Btn sm kind="ghost" disabled={busy || !newPart.trim()} onClick={() => changePart(c)}>set part</Btn>
                      </span>
                    )}
                  </div>
                )}
              </div>
            ))}
            {canReview && part && format === "pdf" && (
              <Btn sm kind="ghost" disabled={busy} onClick={() => setDrawFor(part)}>draw a box for {part.part_no}</Btn>
            )}
            <div style={{ marginTop: 8 }}><Btn sm kind="ghost" onClick={() => setSelectedField(null)}>back to the list</Btn></div>
          </div>
        ) : (
          <div style={{ marginTop: 10 }}>
            {canReview && autoCount > 0 && (
              <Btn sm kind="primary" disabled={busy} onClick={() => act({ drawing_id: drawing.id, confirm_all: true })}>Confirm all auto ({autoCount})</Btn>
            )}
            {sorted.length === 0 && <div className="mono-sm" style={{ opacity: 0.6, marginTop: 8 }}>{callouts.length ? "No confirmed parts on this drawing yet." : "This drawing is not indexed yet."}</div>}
            <ul style={{ listStyle: "none", padding: 0, margin: "8px 0 0" }}>
              {sorted.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => setSelectedField(pathOf(c))}
                    style={{ all: "unset", cursor: "pointer", display: "flex", gap: 6, alignItems: "center", padding: "3px 0", width: "100%" }}>
                    <Chip k={STATUS_CHIP[c.link_status]}>{STATUS_TEXT[c.link_status]}</Chip>
                    <span className="mono-sm">{nameOf(c)}</span>
                    <span className="mono-sm" style={{ opacity: 0.75 }}>{c.part_no || ""}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <datalist id="dv-parts">
          {listParts.map((c) => <option key={c.id} value={c.part_no || ""}>{[c.label, c.description].filter(Boolean).join(" · ")}</option>)}
        </datalist>
      </aside>
    </div>
  );
};

export default DrawingViewer;

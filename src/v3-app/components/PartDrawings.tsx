// Part to drawing (G-6, section 8.2 of docs/GUN_DRAWING_PART_HIGHLIGHT.md).
//
// Lists the committed gun drawings that show one or more parts (from
// drawings/locate) and opens DrawingViewer on the part. Inline it is the item
// master's Drawings tab. With onClose it is a modal ("Show on drawing" in the
// spare matrix and the gun BOM): a single hit opens the viewer at once, and
// closing that viewer closes the modal.

import React, { useEffect, useState } from "react";
import { Banner, Btn, Chip } from "../lib/primitives";
import { AnvilBackend } from "../lib/api";
import { canDo } from "../lib/rbac";
import { normPart } from "../../api/_lib/line-compare.js";
import { DrawingViewer } from "./DrawingViewer";

export interface LocateCallout {
  id: string; kind: "balloon" | "parts_list_row"; page_no: number | null; label: string | null;
  part_no: string | null; part_key: string | null; link_status: string;
}
export interface LocateHit {
  id: string; gun_no: string | null; kind: string; format: string | null; revision: string | null;
  original_filename: string | null; index_status?: string | null; callouts: LocateCallout[];
}

const KIND_TEXT: Record<string, string> = { eg_sheet: "EG sheet", drawing_2d: "2D", drawing_3d: "3D" };

// The located parts on a hit, in the order the caller asked for them.
export const keysOnHit = (hit: LocateHit, partNos: string[]) => {
  const on = new Set(hit.callouts.map((c) => c.part_key));
  const asked = partNos.map((p) => normPart(p)).filter((k) => on.has(k));
  return asked.length ? [...new Set(asked)] : [...on].filter(Boolean) as string[];
};

const where = (c: LocateCallout) => (c.kind === "balloon" ? "balloon " + (c.label || "?") : "parts list") + (c.page_no ? ` p${c.page_no}` : "");

export const PartDrawings: React.FC<{
  partNos: string[];
  rowId?: string | null;
  bomAssetId?: string | null;
  onClose?: () => void;
}> = ({ partNos, rowId, bomAssetId, onClose }) => {
  const [hits, setHits] = useState<LocateHit[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<{ hit: LocateHit; auto: boolean } | null>(null);
  const canOpen = canDo("drawing.download");
  const query = partNos.join(",");

  useEffect(() => {
    let live = true;
    setHits(null); setErr(null);
    AnvilBackend.spareMatrix.drawings.locate({ part_no: query, row_id: rowId, bom_asset_id: bomAssetId })
      .then((r: any) => {
        if (!live) return;
        const hs: LocateHit[] = r?.drawings || [];
        setHits(hs);
        if (onClose && canOpen && hs.length === 1) setOpen({ hit: hs[0], auto: true });
      })
      .catch((e: any) => { if (live) setErr(e?.message || String(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, rowId, bomAssetId]);

  useEffect(() => {
    if (!onClose || open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, open]);

  const viewer = open && (() => {
    const keys = keysOnHit(open.hit, partNos);
    return (
      <DrawingViewer drawing={open.hit} partKey={keys[0]} partKeys={keys}
        onClose={() => { const auto = open.auto; setOpen(null); if (auto) onClose?.(); }} />
    );
  })();
  if (open?.auto) return viewer;

  const body = (
    <div>
      {err && <Banner kind="bad">{err}</Banner>}
      {!err && !hits && <div className="mono-sm" style={{ opacity: 0.6 }}>Finding drawings…</div>}
      {hits && hits.length === 0 && (
        <div className="mono-sm" style={{ opacity: 0.75 }}>
          No indexed drawing shows {partNos.join(", ") || "this part"}. Index the gun's drawing in the Drawings panel of the spare matrix.
        </div>
      )}
      {hits && hits.length > 0 && !canOpen && <Banner kind="info">Your role cannot open drawings.</Banner>}
      {hits && hits.length > 0 && (
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {hits.map((h) => (
            <li key={h.id} style={{ display: "flex", gap: 8, alignItems: "center", padding: "6px 0", borderTop: "1px solid var(--hairline-2)" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="mono-sm">
                  Gun {h.gun_no || "?"} · {KIND_TEXT[h.kind] || h.kind}{h.revision ? ` · rev ${h.revision}` : ""}
                  {h.index_status === "needs_review" && <> <Chip k="warn">in review</Chip></>}
                </div>
                <div className="mono-sm" style={{ opacity: 0.7, overflowWrap: "anywhere" }}>
                  {h.callouts.slice(0, 4).map(where).join(", ")}{h.callouts.length > 4 ? ` +${h.callouts.length - 4}` : ""}
                </div>
              </div>
              {canOpen && <Btn sm kind="ghost" onClick={() => setOpen({ hit: h, auto: false })}>open</Btn>}
            </li>
          ))}
        </ul>
      )}
      {viewer}
    </div>
  );
  if (!onClose) return body;

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 200, display: "flex", justifyContent: "center", alignItems: "center", padding: 20 }}>
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={"Drawings for " + partNos.join(", ")}
        style={{ width: "min(560px, 94vw)", maxHeight: "80vh", overflow: "auto", background: "var(--paper)", borderRadius: 12, boxShadow: "0 12px 40px rgba(0,0,0,0.28)", padding: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
          <div className="mono" style={{ flex: 1, fontWeight: 600 }}>Show on drawing · {partNos.join(", ")}</div>
          <Btn sm kind="ghost" onClick={onClose}>close</Btn>
        </div>
        {body}
      </div>
    </div>
  );
};

export default PartDrawings;

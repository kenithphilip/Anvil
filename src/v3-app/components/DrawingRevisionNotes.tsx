// G-9 (docs/GUN_DRAWING_PART_HIGHLIGHT.md, section 7): what the viewer says
// about revisions. "Revision B, replaces A" with a link to the old file, the
// parts that changed against the old revision, and the drawing revision
// against the BOM revision with the parts-list difference.
//
// removedByRow feeds the spare-matrix warning: a cell that still holds a part
// a new revision removed.

import React from "react";
import { AnvilBackend } from "../lib/api";
import { normPart } from "../../api/_lib/line-compare.js";

export interface RevisionInfo {
  revision: string | null;
  replaces: { id: string; revision: string | null; original_filename: string | null } | null;
  diff: {
    from_revision: string | null; to_revision: string | null; carried?: number;
    added: { part_no: string; labels: string[] }[];
    removed: { part_no: string; labels: string[]; matrix: string[] }[];
    renumbered: { part_no: string; from: string[]; to: string[] }[];
    moved: { part_no: string; label: string; page_no: number | null }[];
    qty_changed: { part_no: string; from: number; to: number }[];
    counts: Record<string, number>;
  } | null;
  bom_check: {
    drawing_revision: string; bom_revision: string;
    added: string[]; removed: string[];
    qty_changed: { part_no: string; bom: number | null; drawing: number | null }[];
    counts: Record<string, number>;
  } | null;
}

const balloons = (ls: string[]) => (ls.length ? ` (balloon ${ls.join(", ")})` : "");
const linkStyle: React.CSSProperties = { border: "none", background: "none", padding: 0, cursor: "pointer", color: "var(--accent-2)", textDecoration: "underline", font: "inherit" };

const openOld = async (id: string) => {
  try {
    const r: any = await AnvilBackend.spareMatrix.drawings.download(id);
    const url = r?.downloadUrl || r?.url;
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  } catch (e: any) { window.notifyError?.("Download failed", String(e?.message || e)); }
};

export const RevisionNotes: React.FC<{ info: RevisionInfo | null }> = ({ info }) => {
  if (!info || (!info.replaces && !info.bom_check)) return null;
  const d = info.diff;
  const b = info.bom_check;
  const changes = d ? Object.entries(d.counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`) : [];
  const bomCount = b ? b.counts.added + b.counts.removed + b.counts.qty_changed : 0;
  return (
    <div className="mono-sm" data-testid="revision-notes" style={{ marginTop: 8, padding: 8, border: "1px solid var(--hairline-2)", borderRadius: 6 }}>
      {info.replaces && (
        <div>
          Revision {info.revision || "?"}, replaces {info.replaces.revision || "an earlier file"}.{" "}
          <button type="button" style={linkStyle} onClick={() => openOld(info.replaces!.id)}>Open the old file</button>
        </div>
      )}
      {d && (
        <details style={{ marginTop: 4 }}>
          <summary>{changes.length ? "Changes: " + changes.join(", ") : "No part changes"}{d.carried ? ` · ${d.carried} confirmation(s) carried over` : ""}</summary>
          <ul style={{ margin: "4px 0", paddingLeft: 16 }}>
            {d.added.map((x) => <li key={"a" + x.part_no}>Added {x.part_no}{balloons(x.labels)}</li>)}
            {d.removed.map((x) => (
              <li key={"r" + x.part_no}>
                Removed {x.part_no}{balloons(x.labels)}
                {x.matrix.length > 0 && <span style={{ color: "var(--warn, #b45309)" }}>; still in the spare matrix: {x.matrix.join(", ")}</span>}
              </li>
            ))}
            {d.renumbered.map((x) => <li key={"n" + x.part_no}>Renumbered {x.part_no}: balloon {x.from.join(", ")} to {x.to.join(", ")}</li>)}
            {d.moved.map((x) => <li key={"m" + x.part_no + x.label}>Moved {x.part_no}, balloon {x.label}{x.page_no ? ` on page ${x.page_no}` : ""}</li>)}
            {d.qty_changed.map((x) => <li key={"q" + x.part_no}>Quantity of {x.part_no}: {x.from} to {x.to}</li>)}
          </ul>
        </details>
      )}
      {b && (
        <details style={{ marginTop: 4 }}>
          <summary style={{ color: "var(--warn, #b45309)" }}>
            Drawing revision {b.drawing_revision}, BOM revision {b.bom_revision}: {bomCount ? `${bomCount} parts-list difference(s)` : "same parts list"}
          </summary>
          <ul style={{ margin: "4px 0", paddingLeft: 16 }}>
            {b.added.map((p) => <li key={"a" + p}>Only on the drawing: {p}</li>)}
            {b.removed.map((p) => <li key={"r" + p}>Only in the BOM: {p}</li>)}
            {b.qty_changed.map((x) => <li key={"q" + x.part_no}>Quantity of {x.part_no}: BOM {x.bom ?? "?"}, drawing {x.drawing ?? "?"}</li>)}
          </ul>
          <div style={{ opacity: 0.7 }}>The drawing never changes the BOM.</div>
        </details>
      )}
    </div>
  );
};

// { row_id: { part_key: "AB-1 (removed in revision B)" } } from committed
// drawings' index_detail.revision_diff.
export const removedByRow = (drawings: any[]): Record<string, Record<string, string>> => {
  const out: Record<string, Record<string, string>> = {};
  for (const d of drawings || []) {
    const diff = d?.index_detail?.revision_diff;
    if (!d?.row_id || !diff?.removed?.length) continue;
    for (const x of diff.removed) {
      const k = normPart(x.part_no);
      if (k) (out[d.row_id] ||= {})[k] = `${x.part_no} was removed in drawing revision ${diff.to_revision || "?"}`;
    }
  }
  return out;
};

// The warnings for one cell ("PART1\nPART2").
export const removedInCell = (byRow: Record<string, Record<string, string>>, rowId: string, cell: string): string[] => {
  const m = byRow[rowId];
  if (!m) return [];
  return String(cell || "").split(/[\n,]/).map((p) => m[normPart(p)]).filter(Boolean);
};

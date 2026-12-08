// Gun Drawings panel — bulk upload of EG sheets (PDF) + 2D drawings (PDF, DXF,
// DWG or an image) + 3D models (STEP file OR external link) per spare-matrix
// gun, with a correct-after-upload review step and an upload track. A ZIP is
// unpacked in the browser and its files upload one by one.
//
// Mounts as a right-side drawer over the Spare Matrix worksheet. Files upload
// straight to storage (documents.upload → signed URL), then the batch is
// filename-matched to guns server-side (spareMatrix.drawings.stage); the
// operator fixes any flagged rows and commits. Each committed PDF is then
// indexed, one request per file (G-4): its parts list and balloons are read
// and linked to the gun's parts.

import React, { useEffect, useMemo, useState } from "react";
import { Banner, Btn, Card, Chip } from "../lib/primitives";
import { Icon } from "../lib/icons";
import { AnvilBackend } from "../lib/api";
import { canDo, isAdmin } from "../lib/rbac";
import { DrawingViewer } from "./DrawingViewer";
import { DrawingVisionCard } from "./DrawingVisionCard";

const KINDS: { id: string; label: string; accept: string }[] = [
  { id: "eg_sheet",   label: "EG sheet (PDF)",     accept: ".pdf,.zip" },
  { id: "drawing_2d", label: "2D drawing (PDF/DXF/DWG/image)", accept: ".pdf,.dxf,.dwg,.png,.jpg,.jpeg,.tif,.tiff,.webp,.zip" },
  { id: "drawing_3d", label: "3D model (STEP)",     accept: ".step,.stp,.stpz,.zip" },
];
const KIND_LABEL: Record<string, string> = { eg_sheet: "EG", drawing_2d: "2D", drawing_3d: "3D" };
const STATUS_CHIP: Record<string, "good" | "warn" | "bad" | "info"> = {
  matched: "good", matched_suffix: "good", resolved: "good", new_revision: "good",
  ambiguous: "warn", unmatched: "warn", duplicate: "warn", wrong_type: "bad",
};
const CLEAN = new Set(["matched", "matched_suffix", "resolved", "new_revision"]);
const INDEX_CHIP: Record<string, "good" | "warn" | "bad" | "ghost"> = {
  indexed: "good", needs_review: "warn", failed: "bad", unsupported: "ghost", not_indexed: "ghost",
};
const indexLabel = (d: any) => {
  const det = d.index_detail || {};
  if (d.index_status === "needs_review") return "review" + (det.counts?.needs_review ? ` (${det.counts.needs_review})` : "") + (det.reasons?.length ? " · " + det.reasons.join(", ") : "");
  if (d.index_status === "unsupported") return String(det.reason || "not indexed").replace(/_/g, " ");
  if (d.index_status === "failed") return "index failed" + (det.reason ? " · " + String(det.reason).replace(/_/g, " ") : "");
  return String(d.index_status || "").replace(/_/g, " ");
};
// G-7: scanned PDFs and images index through OCR.
const OCR_FORMATS = new Set(["pdf", "image"]);
const indexable = (d: any) => d.status === "committed" && OCR_FORMATS.has(d.format) && d.kind !== "drawing_3d";

const MIME: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  tif: "image/tiff", tiff: "image/tiff", webp: "image/webp",
};
const extOf = (name: string) => (name.split(".").pop() || "").toLowerCase();

// Unpack any ZIP into its files, keeping only the extensions this kind
// accepts (no nested ZIPs, no folders, no macOS metadata). Files keep their
// base name, because the gun match reads the file name.
export const expandZips = async (files: File[], accept: string): Promise<File[]> => {
  const allowed = new Set(accept.split(",").map((a) => a.replace(".", "").trim()).filter((e) => e && e !== "zip"));
  const out: File[] = [];
  for (const f of files) {
    if (extOf(f.name) !== "zip") { out.push(f); continue; }
    const mod: any = await import("jszip");
    const zip = await (mod.default || mod).loadAsync(f);
    for (const entry of Object.values(zip.files) as any[]) {
      const base = String(entry.name).split("/").pop() || "";
      if (entry.dir || !base || base.startsWith("._") || String(entry.name).startsWith("__MACOSX/")) continue;
      if (!allowed.has(extOf(base))) continue;
      const blob: Blob = await entry.async("blob");
      out.push(new File([blob], base, { type: MIME[extOf(base)] || "" }));
    }
  }
  return out;
};

export const GunDrawingsPanel: React.FC<{ matrixId: string; guns: string[]; onClose: () => void }> = ({ matrixId, guns, onClose }) => {
  const [kind, setKind] = useState("eg_sheet");
  const [rows, setRows] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [linkGun, setLinkGun] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null);
  const [viewer, setViewer] = useState<{ drawing: any; review: boolean } | null>(null);

  const load = async (): Promise<any[]> => {
    try {
      const r = await AnvilBackend.spareMatrix.drawings.list({ matrix_id: matrixId });
      setRows(r?.drawings || []);
      return r?.drawings || [];
    } catch (e: any) { setErr(e?.message || String(e)); return []; }
  };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [matrixId]);
  useEffect(() => {
    // With the viewer open, Escape belongs to the viewer.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !viewer) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, viewer]);

  const staged = rows.filter((r) => r.status === "staged");
  const committed = rows.filter((r) => r.status === "committed");
  const needsReview = staged.filter((r) => !CLEAN.has(r.match_status));
  const canDownload = canDo("drawing.download");   // data-download control
  const canIndex = canDo("drawing.index");          // index + title-block read (GD-4)
  const unclear = staged.filter((r) => (r.match_status === "unmatched" || r.match_status === "ambiguous") && OCR_FORMATS.has(r.format));
  // Drawings committed before migration 275, or whose index never started.
  const notIndexed = committed.filter((d) => indexable(d) && d.index_status === "not_indexed");
  const activeKind = KINDS.find((k) => k.id === kind)!;

  const onFiles = async (files: FileList | null) => {
    if (!files || !files.length) return;
    setBusy(true); setErr(null); setMsg(null);
    try {
      const uploaded: any[] = [];
      for (const f of await expandZips(Array.from(files), activeKind.accept)) {
        // Scanned on upload: the drawing index (G-4) parses these files, and
        // it refuses a file that has not passed the scan.
        const up = await AnvilBackend.documents.upload(f, "gun_drawing");
        uploaded.push({ document_id: up.documentId, filename: f.name, size: f.size });
      }
      if (!uploaded.length) { setMsg("No " + activeKind.accept + " files found."); return; }
      const res = await AnvilBackend.spareMatrix.drawings.stage({ matrix_id: matrixId, kind, files: uploaded });
      const s = res?.summary || {};
      setMsg(`Staged ${uploaded.length} file(s): ` + (Object.entries(s).map(([k, v]) => `${v} ${k}`).join(", ") || "—"));
      await load();
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const addLink = async () => {
    if (!linkGun || !linkUrl) return;
    setBusy(true); setErr(null);
    try {
      await AnvilBackend.spareMatrix.drawings.stage({ matrix_id: matrixId, kind: "drawing_3d", files: [{ link_url: linkUrl, filename: linkGun + ".step" }] });
      setLinkGun(""); setLinkUrl(""); setMsg("3D link staged."); await load();
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const correct = async (id: string, patch: any) => {
    setBusy(true); setErr(null);
    try { await AnvilBackend.spareMatrix.drawings.update({ id, ...patch }); await load(); }
    catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  // One request per file (the API allows 60 s each). A file uploaded before
  // scanning was switched on is scanned once, then indexed.
  const indexOne = async (d: any, mode: "full" | "identify") => {
    try { return await AnvilBackend.spareMatrix.drawings.index({ id: d.id, mode }); }
    catch (e: any) {
      if (e?.body?.error?.code !== "DOCUMENT_NOT_SCANNED" || !d.document_id) throw e;
      await AnvilBackend.documents.scan(d.document_id);
      return AnvilBackend.spareMatrix.drawings.index({ id: d.id, mode });
    }
  };
  const runEach = async (ds: any[], mode: "full" | "identify", label: string) => {
    const problems: string[] = [];
    let found = 0;
    for (let i = 0; i < ds.length; i++) {
      setProgress({ done: i, total: ds.length, label });
      try { const r = await indexOne(ds[i], mode); if (r?.found?.length) found++; }
      catch (e: any) { problems.push(`${ds[i].original_filename || ds[i].id}: ${e?.message || e}`); }
    }
    setProgress(null);
    if (problems.length) setErr(problems.join(" · "));
    return found;
  };

  const commit = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await AnvilBackend.spareMatrix.drawings.commit({ matrix_id: matrixId });
      setMsg(`Committed ${r.committed?.length || 0}, skipped ${r.skipped?.length || 0}.`);
      const fresh = await load();
      // GD-8: index right after commit. Before migration 275 there is no
      // index_status, so nothing qualifies.
      const ids = new Set(r.committed || []);
      const todo = canIndex ? fresh.filter((d) => ids.has(d.id) && indexable(d) && d.index_status === "not_indexed") : [];
      if (todo.length) { await runEach(todo, "full", "Indexing"); await load(); }
    } catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const reindex = async (d: any) => {
    setBusy(true); setErr(null);
    try { await runEach([d], "full", "Indexing"); await load(); }
    finally { setBusy(false); }
  };

  const indexAll = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try { await runEach(notIndexed, "full", "Indexing"); await load(); }
    finally { setBusy(false); }
  };

  const readTitleBlocks = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const found = await runEach(unclear, "identify", "Reading title blocks");
      setMsg(`Title blocks: a gun was found for ${found} of ${unclear.length} file(s).`);
      await load();
    } finally { setBusy(false); }
  };

  const byGun = useMemo(() => {
    const m = new Map<string, any[]>();
    for (const r of committed) { const g = r.gun_no || "—"; const a = m.get(g); if (a) a.push(r); else m.set(g, [r]); }
    // Guns with links to review come first (section 5.4).
    const open = (ds: any[]) => ds.some((d) => d.index_status === "needs_review") ? 0 : 1;
    return Array.from(m.entries()).sort((a, b) => (open(a[1]) - open(b[1])) || a[0].localeCompare(b[0]));
  }, [committed]);

  return (
    <div role="dialog" aria-modal="true" aria-label="Gun drawings"
      style={{ position: "fixed", inset: 0, background: "rgba(8,10,12,0.55)", display: "flex", justifyContent: "flex-end", zIndex: 200 }}
      onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}
        style={{ width: "min(940px, 96vw)", height: "100%", overflowY: "auto", background: "var(--surface-0)", borderLeft: "1px solid var(--hairline-2)", padding: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <div><div className="h-eyebrow">Spare matrix</div><div className="h2" style={{ marginTop: 2 }}>Gun drawings</div></div>
          <Btn sm kind="ghost" onClick={onClose}>close</Btn>
        </div>
        {err && <Banner kind="bad">{err}</Banner>}
        {msg && <Banner kind="info">{msg}</Banner>}
        {progress && (
          <div role="status" aria-live="polite" className="mono-sm" style={{ margin: "8px 0" }}>
            {progress.label} {progress.done + 1} of {progress.total}…
            <progress value={progress.done} max={progress.total} style={{ width: "100%", display: "block", marginTop: 4 }} />
          </div>
        )}

        <Card title="Bulk upload">
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span className="mono-sm" style={{ opacity: 0.7 }}>Kind</span>
            {KINDS.map((k) => <Btn key={k.id} sm kind={kind === k.id ? "primary" : "ghost"} onClick={() => setKind(k.id)}>{k.label}</Btn>)}
          </div>
          <div style={{ marginTop: 10 }}>
            <label className="mono-sm" style={{ display: "inline-block", padding: "8px 12px", border: "1px dashed var(--hairline-2)", borderRadius: 8, cursor: busy ? "wait" : "pointer" }}>
              {Icon.upload} {busy ? "Uploading…" : `Choose ${activeKind.accept} files…`}
              <input type="file" multiple accept={activeKind.accept} style={{ display: "none" }} disabled={busy}
                onChange={(e) => { onFiles(e.target.files); e.currentTarget.value = ""; }} />
            </label>
            <span className="mono-sm" style={{ opacity: 0.6, marginLeft: 8 }}>Filenames are matched to guns; fix any flagged rows below before committing.</span>
          </div>
          <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span className="mono-sm" style={{ opacity: 0.7 }}>{Icon.link} or link a 3D model</span>
            <select value={linkGun} onChange={(e) => setLinkGun(e.target.value)} className="input" style={{ maxWidth: 160 }}>
              <option value="">gun…</option>{guns.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
            <input className="input" placeholder="https://…/model.step" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} style={{ minWidth: 240 }} />
            <Btn sm kind="ghost" disabled={!linkGun || !linkUrl || busy} onClick={addLink}>add link</Btn>
          </div>
        </Card>

        <Card title={`Review${needsReview.length ? ` — ${needsReview.length} need attention` : ""}`}>
          {staged.length === 0 ? <div className="mono-sm" style={{ opacity: 0.6 }}>No staged files. Upload a batch above.</div> : (
            <>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                  <thead><tr style={{ textAlign: "left", opacity: 0.6 }}>
                    <th>File</th><th>Kind</th><th>Status</th><th>Gun</th><th></th>
                  </tr></thead>
                  <tbody>
                    {staged.map((r) => (
                      <tr key={r.id} style={{ borderTop: "1px solid var(--hairline-2)" }}>
                        <td className="mono-sm">{r.original_filename || (r.link_url ? "(link)" : "—")}</td>
                        <td><Chip k="info">{KIND_LABEL[r.kind] || r.kind}{r.format ? ` · ${r.format}` : ""}</Chip></td>
                        <td><Chip k={STATUS_CHIP[r.match_status] || "info"}>{r.match_status === "new_revision" ? "new revision" : r.match_status}{r.match_detail?.reason === "same_file" ? " · same file" : ""}</Chip></td>
                        <td>
                          <select className="input" value={r.gun_no || ""} onChange={(e) => correct(r.id, { gun_no: e.target.value })} style={{ maxWidth: 150 }}>
                            <option value="">— pick gun —</option>{guns.map((g) => <option key={g} value={g}>{g}</option>)}
                          </select>
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {r.match_status === "duplicate" && r.gun_no && r.match_detail?.reason !== "same_file" && (
                            <Btn sm kind="ghost" title="Commit this file as the new revision; the committed one is kept as superseded"
                              onClick={() => correct(r.id, { replace: true })}>replace (new revision)</Btn>
                          )}
                          <Btn sm kind="ghost" onClick={() => correct(r.id, { status: "discarded" })}>discard</Btn>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{ marginTop: 10 }}>
                <Btn sm kind="primary" disabled={busy} onClick={commit}>{Icon.check} Commit reviewed</Btn>
                {canIndex && unclear.length > 0 && (
                  <Btn sm kind="ghost" disabled={busy} title="Search each PDF's text for this matrix's gun numbers"
                    onClick={readTitleBlocks}>Read title blocks ({unclear.length})</Btn>
                )}
              </div>
            </>
          )}
        </Card>

        <Card title={`Stored drawings (${committed.length})`}>
          {canIndex && notIndexed.length > 0 && (
            <div style={{ marginBottom: 8 }}>
              <Btn sm kind="ghost" disabled={busy} title="Index each stored drawing that is not indexed yet, one at a time"
                onClick={indexAll}>Index all ({notIndexed.length})</Btn>
            </div>
          )}
          {byGun.length === 0 ? <div className="mono-sm" style={{ opacity: 0.6 }}>Nothing committed yet.</div> :
            byGun.map(([gun, ds]) => (
              <div key={gun} className="mono-sm" style={{ padding: "5px 0", borderTop: "1px solid var(--hairline-2)", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <strong style={{ minWidth: 120 }}>{gun}</strong>
                {ds.map((d) => {
                  // Data-download control: roles without `drawing.download` see
                  // that a drawing exists but cannot open the file or link. The
                  // list endpoint also redacts the file/link for them.
                  if (!canDownload) {
                    return <span key={d.id} title="Download not permitted for your role"><Chip k="ghost">{KIND_LABEL[d.kind]}</Chip></span>;
                  }
                  return d.link_url
                    ? <a key={d.id} href={d.link_url} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}><Chip k="good">{KIND_LABEL[d.kind]} ↗</Chip></a>
                    : (
                      // File-backed drawing (EG PDF / 2D / uploaded 3D): fetch a
                      // short-lived signed URL via the gated endpoint and open it.
                      <button key={d.id} type="button" title="Open / download"
                        onClick={async () => {
                          try {
                            const resp: any = await AnvilBackend?.spareMatrix?.drawings?.download?.(d.id);
                            const url = resp?.downloadUrl || resp?.url;
                            if (url) window.open(url, "_blank", "noopener,noreferrer");
                            else window.notifyError?.("No file", "This drawing has no downloadable file.");
                          } catch (e: any) { window.notifyError?.("Download failed", String((e && e.message) || e)); }
                        }}
                        style={{ border: "none", background: "none", padding: 0, cursor: "pointer" }}>
                        <Chip k="good">{KIND_LABEL[d.kind]} · {d.original_filename || "file"} ↓</Chip>
                      </button>
                    );
                })}
                {ds.filter((d) => indexable(d) && d.index_status).map((d) => (
                  <span key={d.id + "-ix"} style={{ display: "inline-flex", gap: 4, alignItems: "center" }}
                    title={d.index_detail?.message || d.index_detail?.reason || ""}>
                    <Chip k={INDEX_CHIP[d.index_status] || "ghost"}>{KIND_LABEL[d.kind]} {indexLabel(d)}</Chip>
                    {canDownload && <Btn sm kind="ghost" onClick={() => setViewer({ drawing: d, review: false })}>view</Btn>}
                    {canDownload && canIndex && d.index_status === "needs_review" && (
                      <Btn sm kind="primary" onClick={() => setViewer({ drawing: d, review: true })}>review</Btn>
                    )}
                    {canIndex && <Btn sm kind="ghost" disabled={busy} onClick={() => reindex(d)}>{d.index_status === "not_indexed" ? "index" : "re-index"}</Btn>}
                  </span>
                ))}
              </div>
            ))}
        </Card>

        {isAdmin() && <DrawingVisionCard />}

        {viewer && (
          <DrawingViewer drawing={viewer.drawing} review={viewer.review}
            onClose={() => setViewer(null)} onChanged={load} />
        )}

        <Card title="Upload track">
          {rows.length === 0 ? <div className="mono-sm" style={{ opacity: 0.6 }}>No uploads yet.</div> : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                <thead><tr style={{ textAlign: "left", opacity: 0.6 }}><th>File</th><th>Kind</th><th>Gun</th><th>Status</th><th>By (role)</th></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} style={{ borderTop: "1px solid var(--hairline-2)" }}>
                      <td className="mono-sm">{r.original_filename || (r.link_url ? "(link)" : "—")}</td>
                      <td>{KIND_LABEL[r.kind] || r.kind}</td>
                      <td>{r.gun_no || "—"}</td>
                      <td><Chip k={r.status === "committed" ? "good" : r.status === "discarded" ? "bad" : "info"}>{r.status}</Chip></td>
                      <td className="mono-sm" style={{ opacity: 0.7 }}>{r.uploader_role || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
};

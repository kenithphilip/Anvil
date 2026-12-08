// G-8: measure the vision fallback on the tenant's reviewed balloons, then
// turn it on (docs/GUN_DRAWING_PART_HIGHLIGHT.md, GD-5). Admin only. The
// switch is per tenant, so it applies to every matrix.

import React, { useEffect, useState } from "react";
import { Banner, Btn, Card } from "../lib/primitives";
import { AnvilBackend } from "../lib/api";

const pct = (n: number | null | undefined) => (n == null ? "n/a" : Math.round(n * 100) + " %");

export const DrawingVisionCard = () => {
  const [data, setData] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const load = async () => {
    try { setData(await AnvilBackend.spareMatrix.drawings.vision()); }
    catch (e: any) { setErr(e?.message || String(e)); }
  };
  useEffect(() => { load(); }, []);

  // One request per drawing (the API allows 60 s each).
  const measure = async () => {
    setBusy(true); setErr(null);
    const ds = data?.drawings || [];
    const problems: string[] = [];
    for (let i = 0; i < ds.length; i++) {
      setProgress(`Measuring ${i + 1} of ${ds.length}…`);
      try { await AnvilBackend.spareMatrix.drawings.visionMeasure(ds[i].id); }
      catch (e: any) { problems.push(`${ds[i].filename || ds[i].id}: ${e?.message || e}`); }
    }
    setProgress(null);
    if (problems.length) setErr(problems.join(" · "));
    await load();
    setBusy(false);
  };

  const toggle = async () => {
    setBusy(true); setErr(null);
    try { await AnvilBackend.spareMatrix.drawings.visionSet(!data.enabled); await load(); }
    catch (e: any) { setErr(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  if (!data) return err ? <Card title="Vision fallback"><Banner kind="bad">{err}</Banner></Card> : null;
  const s = data.summary || {};
  const ready = (s.truths || 0) >= data.min_truths;
  return (
    <Card title={`Vision fallback · ${data.enabled ? "on" : "off"}`}>
      {err && <Banner kind="bad">{err}</Banner>}
      <div className="mono-sm" style={{ opacity: 0.75 }}>
        For pages where the text layer and OCR find few balloons. Every vision box goes to review. The switch applies to every matrix.
      </div>
      <div className="mono-sm" style={{ marginTop: 8 }} data-testid="vision-summary">
        Golden set: {data.drawings.length} drawing(s) with reviewed balloons. Measured: {s.drawings || 0} drawing(s), {s.truths || 0} balloon(s).
        {" "}Precision {pct(s.precision)} · recall {pct(s.recall)} · {s.unscored || 0} box(es) not scored · cost ${s.cost_usd || 0}
      </div>
      {progress && <div role="status" aria-live="polite" className="mono-sm" style={{ marginTop: 6 }}>{progress}</div>}
      <div style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <Btn sm kind="ghost" disabled={busy || !data.drawings.length} onClick={measure}>Measure vision ({data.drawings.length})</Btn>
        <Btn sm kind={data.enabled ? "ghost" : "primary"} disabled={busy || (!data.enabled && !ready)} onClick={toggle}>
          {data.enabled ? "Turn off" : "Turn on"}
        </Btn>
        {!data.enabled && !ready && (
          <span className="mono-sm" style={{ opacity: 0.6 }}>Turn on needs a measurement of at least {data.min_truths} reviewed balloons.</span>
        )}
      </div>
    </Card>
  );
};

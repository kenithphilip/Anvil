// G-5: POST /api/spare_matrix/drawings/callouts/update against an in-memory
// Supabase shim, with the REAL requireAction gate (drawing.index).

import { describe, it, expect, vi, beforeEach } from "vitest";

const TENANT = "00000000-0000-0000-0000-0000000000aa";
const OTHER = "00000000-0000-0000-0000-0000000000bb";
const USER = "00000000-0000-0000-0000-0000000000cc";

const H = vi.hoisted(() => ({ ctx: null, tables: {} }));

const makeSvc = () => ({
  from(table) {
    const ds = H.tables[table] || (H.tables[table] = []);
    const filters = [];
    let mode = "select";
    let payload = null;
    let single = false;
    const hit = () => ds.filter((r) => filters.every((f) => f(r)));
    const b = {
      select: () => b,
      eq: (c, v) => { filters.push((r) => String(r[c]) === String(v)); return b; },
      in: (c, vals) => { const s = new Set(vals.map(String)); filters.push((r) => s.has(String(r[c]))); return b; },
      maybeSingle: () => { single = true; return b; },
      single: () => { single = true; return b; },
      update: (p) => { mode = "update"; payload = p; return b; },
      insert: (p) => { mode = "insert"; payload = p; return b; },
      then: (fn) => Promise.resolve(fn(run())),
    };
    const run = () => {
      if (mode === "update") { const rs = hit(); for (const r of rs) Object.assign(r, payload); return { data: single ? rs[0] || null : rs, error: null }; }
      if (mode === "insert") {
        const arr = (Array.isArray(payload) ? payload : [payload]).map((r, i) => ({ id: "new-" + (ds.length + i + 1), ...r }));
        ds.push(...arr);
        return { data: single ? arr[0] : arr, error: null };
      }
      const rs = hit();
      return { data: single ? rs[0] || null : rs, error: null };
    };
    return b;
  },
});

vi.mock("../api/_lib/cors.js", () => ({
  applyCors: () => {},
  handlePreflight: () => false,
  readBody: async (req) => req._body,
  json: (res, status, body) => { res._status = status; res._json = body; return res; },
  sendError: (res, err) => { res._status = err.status || 500; res._json = { error: { message: err.message } }; return res; },
}));
vi.mock("../api/_lib/auth.js", async (importOriginal) => ({ ...(await importOriginal()), resolveContext: async () => H.ctx }));
vi.mock("../api/_lib/supabase.js", () => ({ serviceClient: () => makeSvc() }));
vi.mock("../api/_lib/audit.js", () => ({ recordAudit: async () => {}, recordEvent: async () => {} }));

import route, { cleanBox } from "../api/spare_matrix/drawings/callouts_update.js";

const post = async (body) => {
  const res = { setHeader() {}, _status: 0, _json: null };
  await route({ method: "POST", query: {}, _body: body }, res);
  return res;
};
const box = { x0: 10, y0: 20, x1: 30, y1: 40, page_width: 1000, page_height: 700 };
const callout = (id, over = {}) => ({
  id, tenant_id: TENANT, document_id: "d1", kind: "balloon", page_no: 1, label: "2", bbox: box,
  part_no: "AB-1002", part_key: "AB1002", description: "NUT M8", source: "text_layer",
  link_status: "auto", link_detail: { rule: "bom_balloon_and_part" }, confirmed_by: null, confirmed_at: null, ...over,
});
const c = (id) => H.tables.drawing_callouts.find((x) => x.id === id);
const drawing = () => H.tables.gun_drawings[0];

beforeEach(() => {
  H.ctx = { tenantId: TENANT, user: { id: USER }, role: "design_engineer" };
  H.tables = {
    gun_drawings: [{ id: "w1", tenant_id: TENANT, document_id: "d1", status: "committed", index_status: "needs_review", index_detail: { reasons: [], counts: { auto: 2, needs_review: 1 } } }],
    drawing_callouts: [
      callout("c1"),
      callout("c2", { label: "3", part_no: "AB-1003", part_key: "AB1003" }),
      callout("c3", { label: "9", link_status: "needs_review", link_detail: { rule: "not_in_bom", conflict: true } }),
      callout("x1", { tenant_id: OTHER }),
    ],
  };
});

describe("callouts/update", () => {
  it("needs drawing.index", async () => {
    H.ctx.role = "sales_manager";
    expect((await post({ id: "c1", link_status: "confirmed" }))._status).toBe(403);
  });

  it("confirms, rejects and undoes one callout, and records who decided", async () => {
    let res = await post({ id: "c3", link_status: "confirmed" });
    expect(res._status).toBe(200);
    expect(c("c3")).toMatchObject({ link_status: "confirmed", confirmed_by: USER });
    expect(c("c3").confirmed_at).toBeTruthy();
    // No callout needs review now: the drawing leaves review.
    expect(drawing()).toMatchObject({ index_status: "indexed" });
    expect(drawing().index_detail.counts).toEqual({ auto: 2, confirmed: 1 });

    res = await post({ id: "c3", link_status: "needs_review" });
    expect(c("c3")).toMatchObject({ link_status: "needs_review", confirmed_by: null, confirmed_at: null });
    expect(drawing().index_status).toBe("needs_review");

    await post({ id: "c3", link_status: "rejected" });
    expect(c("c3")).toMatchObject({ link_status: "rejected", confirmed_by: USER });
    expect((await post({ id: "c3", link_status: "auto" }))._status).toBe(400);
  });

  it("keeps a drawing in review while it has a reason", async () => {
    drawing().index_detail.reasons = ["gun_mismatch"];
    await post({ id: "c3", link_status: "confirmed" });
    expect(drawing().index_status).toBe("needs_review");
  });

  it("gives a callout another part, which confirms it", async () => {
    const res = await post({ id: "c3", part_no: " AB-1001 ", description: "BOLT M8" });
    expect(res._status).toBe(200);
    expect(c("c3")).toMatchObject({ part_no: "AB-1001", part_key: "AB1001", description: "BOLT M8", link_status: "confirmed", confirmed_by: USER });
    expect(c("c3").link_detail).toMatchObject({ rule: "manual_part", reassigned_from: "AB-1002", conflict: true });
    expect((await post({ id: "c3", part_no: "  " }))._status).toBe(400);
  });

  it("moves a box, and refuses a box with no area", async () => {
    const res = await post({ id: "c1", bbox: { ...box, x0: 50, x1: 60 }, page_no: 2 });
    expect(res._status).toBe(200);
    expect(c("c1")).toMatchObject({ page_no: 2, bbox: { x0: 50, x1: 60 }, link_detail: { moved: true } });
    expect((await post({ id: "c1", bbox: { ...box, x1: 10 } }))._status).toBe(400);
    expect(cleanBox({ ...box, page_width: 0 })).toBeNull();
    expect(cleanBox({ ...box, y0: "x" })).toBeNull();
  });

  it("creates a manual box on the drawing's file", async () => {
    const res = await post({ drawing_id: "w1", create: { page_no: 1, bbox: box, part_no: "AB-1003", label: "03", description: "WASHER" } });
    expect(res._status).toBe(200);
    expect(res._json.callout).toMatchObject({
      tenant_id: TENANT, document_id: "d1", kind: "balloon", source: "manual", label: "3", label_raw: "03",
      part_key: "AB1003", link_status: "confirmed", link_score: 1, confirmed_by: USER,
    });
    expect((await post({ drawing_id: "w1", create: { page_no: 0, bbox: box, part_no: "A" } }))._status).toBe(400);
    expect((await post({ drawing_id: "w1", create: { page_no: 1, bbox: box } }))._status).toBe(400);
  });

  it("confirms every auto callout of the file, and nothing else", async () => {
    const res = await post({ drawing_id: "w1", confirm_all: true });
    expect(res._json.confirmed).toBe(2);
    expect(c("c1").link_status).toBe("confirmed");
    expect(c("c2").link_status).toBe("confirmed");
    expect(c("c3").link_status).toBe("needs_review");
    expect(c("x1").link_status).toBe("auto");
  });

  it("fails closed on tenancy", async () => {
    expect((await post({ id: "x1", link_status: "confirmed" }))._status).toBe(404);
    expect(c("x1").link_status).toBe("auto");
    drawing().tenant_id = OTHER;
    expect((await post({ drawing_id: "w1", confirm_all: true }))._status).toBe(404);
    expect(c("c1").link_status).toBe("auto");
  });

  it("refuses an empty change", async () => {
    expect((await post({ id: "c1" }))._status).toBe(400);
    expect((await post({ drawing_id: "w1" }))._status).toBe(400);
    expect((await post({}))._status).toBe(400);
  });
});

// G-6: GET /api/spare_matrix/drawings/locate (part to drawing) and the
// categories the callouts route adds (section 8.3), against an in-memory
// Supabase shim.

import { describe, it, expect, vi, beforeEach } from "vitest";

const TENANT = "00000000-0000-0000-0000-0000000000aa";
const OTHER = "00000000-0000-0000-0000-0000000000bb";

const H = vi.hoisted(() => ({ ctx: null, tables: {} }));

const makeSvc = () => ({
  from(table) {
    const ds = H.tables[table] || (H.tables[table] = []);
    const filters = [];
    let single = false;
    const b = {
      select: () => b,
      eq: (c, v) => { filters.push((r) => String(r[c]) === String(v)); return b; },
      in: (c, vals) => { const s = new Set(vals.map(String)); filters.push((r) => s.has(String(r[c]))); return b; },
      not: (c, op, v) => { filters.push((r) => (op === "is" && v === null ? r[c] != null : true)); return b; },
      order: () => b,
      limit: () => b,
      maybeSingle: () => { single = true; return b; },
      then: (fn) => {
        const rs = ds.filter((r) => filters.every((f) => f(r)));
        return Promise.resolve(fn({ data: single ? rs[0] || null : rs, error: null }));
      },
    };
    return b;
  },
});

vi.mock("../api/_lib/cors.js", () => ({
  applyCors: () => {},
  handlePreflight: () => false,
  json: (res, status, body) => { res._status = status; res._json = body; return res; },
  sendError: (res, err) => { res._status = err.status || 500; res._json = { error: { message: err.message } }; return res; },
}));
vi.mock("../api/_lib/auth.js", async (importOriginal) => ({ ...(await importOriginal()), resolveContext: async () => H.ctx }));
vi.mock("../api/_lib/supabase.js", () => ({ serviceClient: () => makeSvc() }));

import locate from "../api/spare_matrix/drawings/locate.js";
import callouts from "../api/spare_matrix/drawings/callouts.js";

const get = async (route, query) => {
  const res = { setHeader() {}, _status: 0, _json: null };
  await route({ method: "GET", query }, res);
  return res;
};
const drawing = (id, over = {}) => ({
  id, tenant_id: TENANT, matrix_id: "m1", row_id: "r1", gun_no: "G1", kind: "drawing_2d", format: "pdf",
  document_id: "d1", original_filename: id + ".pdf", revision: "A", drawing_no: null, index_status: "indexed",
  bom_asset_id: "a1", status: "committed", ...over,
});
const callout = (id, over = {}) => ({
  id, tenant_id: TENANT, document_id: "d1", kind: "balloon", page_no: 1, label: "2",
  part_no: "AB-1002", part_key: "AB1002", link_status: "auto", ...over,
});
const ids = (res) => res._json.drawings.map((d) => d.id + ":" + d.callouts.map((c) => c.id).join("+"));

beforeEach(() => {
  H.ctx = { tenantId: TENANT, user: { id: "u1" }, role: "viewer" };
  H.tables = {
    gun_drawings: [
      drawing("w1"),
      // Another gun that shares the same file.
      drawing("w2", { row_id: "r2", gun_no: "G2", bom_asset_id: "a2" }),
      drawing("w3", { row_id: "r3", gun_no: "G3", document_id: "d3", bom_asset_id: "a3" }),
      drawing("staged", { document_id: "d3", status: "staged" }),
      drawing("w9", { tenant_id: OTHER, document_id: "d9", row_id: "r9", bom_asset_id: "a9" }),
    ],
    drawing_callouts: [
      callout("c1"),
      callout("c2", { kind: "parts_list_row", label: null }),
      callout("c3", { label: "3", part_no: "AB-1003", part_key: "AB1003", link_status: "needs_review" }),
      callout("c4", { document_id: "d3", label: "5", part_no: "AB-1003", part_key: "AB1003", link_status: "confirmed" }),
      callout("c5", { document_id: "d3", label: "6", link_status: "rejected" }),
      callout("c6", { document_id: "d3", label: "7", part_no: null, part_key: null, link_status: "auto" }),
      callout("c9", { tenant_id: OTHER, document_id: "d9" }),
    ],
    spare_matrix_rows: [
      { id: "r1", tenant_id: TENANT, spare_values: { "TIP": "ab-1002\nZZ-1", "CAP": "AB-1002", "SHANK": "AB-1003" } },
      { id: "r2", tenant_id: OTHER, spare_values: { "TIP": "AB-1002" } },
    ],
  };
});

describe("drawings/locate", () => {
  it("needs a part or a gun", async () => {
    const res = await get(locate, {});
    expect(res._status).toBe(400);
  });

  it("finds a part on every gun drawing of its file, auto and confirmed only (GD-1)", async () => {
    const res = await get(locate, { part_no: "ab-1002" });
    expect(res._status).toBe(200);
    expect(res._json.part_keys).toEqual(["AB1002"]);
    // c5 (rejected) is not a hit; the other tenant's c9 and w9 never show.
    expect(ids(res)).toEqual(["w1:c1+c2", "w2:c1+c2"]);
  });

  it("takes two part numbers from one cell, and shows unconfirmed links on request", async () => {
    let res = await get(locate, { part_no: "AB-1002, AB-1003" });
    expect(ids(res)).toEqual(["w1:c1+c2", "w2:c1+c2", "w3:c4"]);
    res = await get(locate, { part_no: "AB-1003", include_unconfirmed: "1" });
    expect(ids(res)).toEqual(["w1:c3", "w2:c3", "w3:c4"]);
  });

  it("limits to one gun by row_id, and skips drawings that are not committed", async () => {
    const res = await get(locate, { part_no: "AB-1003", row_id: "r3" });
    expect(ids(res)).toEqual(["w3:c4"]);
    expect((await get(locate, { part_no: "AB-1002", row_id: "r9" }))._json.drawings).toEqual([]);
  });

  it("with only bom_asset_id, returns every linked callout of that gun's drawings", async () => {
    const res = await get(locate, { bom_asset_id: "a3" });
    expect(ids(res)).toEqual(["w3:c4"]);
    expect(res._json.part_keys).toEqual([]);
  });

  it("never reads another tenant's drawings by scope", async () => {
    H.ctx = { tenantId: OTHER, user: { id: "u2" }, role: "viewer" };
    expect((await get(locate, { bom_asset_id: "a1" }))._json.drawings).toEqual([]);
    expect(ids(await get(locate, { part_no: "AB-1002" }))).toEqual(["w9:c9"]);
  });
});

describe("drawings/callouts categories (8.3)", () => {
  it("lists the spare-matrix columns whose cell holds each part, for this gun", async () => {
    const res = await get(callouts, { drawing_id: "w1" });
    expect(res._status).toBe(200);
    expect(res._json.categories).toEqual({ AB1002: ["TIP", "CAP"], ZZ1: ["TIP"], AB1003: ["SHANK"] });
  });

  it("reads the row only in the caller's tenant", async () => {
    H.tables.gun_drawings[1].row_id = "r2";
    const res = await get(callouts, { drawing_id: "w2" });
    expect(res._json.categories).toEqual({});
  });
});

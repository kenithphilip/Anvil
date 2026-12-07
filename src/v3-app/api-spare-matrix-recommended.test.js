// PR4: recompute_recommended (installed_qty = guns per part: each row counts
// L-QTY + R-QTY, else QTY, else 1; human edits preserved) + recommended PATCH.
// In-memory Supabase fake.

import { describe, it, expect, beforeEach, vi } from "vitest";

const H = vi.hoisted(() => ({ store: {}, seq: 0 }));

vi.mock("../api/_lib/auth.js", () => ({
  resolveContext: vi.fn(async () => ({ user: { id: "u-1" }, tenantId: "t-1", role: "admin" })),
  requirePermission: vi.fn(() => {}),
}));
vi.mock("../api/_lib/audit.js", () => ({ recordAudit: async () => {}, recordEvent: async () => {} }));
vi.mock("../api/_lib/supabase.js", () => ({
  serviceClient: () => ({
    from(table) {
      H.store[table] = H.store[table] || [];
      const rowsRef = () => H.store[table];
      const q = {
        _op: "select", _filters: [], _payload: null, _select: false,
        select(cols) { this._select = true; if (this._op === "select" && cols && cols !== "*") this._cols = String(cols).split(",").map((c) => c.trim()); return this; },
        insert(p) { this._op = "insert"; this._payload = p; return this; },
        update(p) { this._op = "update"; this._payload = p; return this; },
        upsert(p, opts) { this._op = "upsert"; this._payload = p; this._onConflict = (opts && opts.onConflict) ? String(opts.onConflict).split(",").map((s) => s.trim()) : null; return this; },
        delete() { this._op = "delete"; return this; },
        eq(col, val) { this._filters.push({ t: "eq", col, val }); return this; },
        in(col, arr) { this._filters.push({ t: "in", col, arr }); return this; },
        order() { return this; },
        _match(r) { return this._filters.every((f) => (f.t === "eq" ? r[f.col] === f.val : f.arr.includes(r[f.col]))); },
        _exec(single) {
          const store = rowsRef();
          let data = null;
          if (this._op === "select") {
            const pick = (r) => (this._cols ? Object.fromEntries(this._cols.filter((c) => c in r).map((c) => [c, r[c]])) : r);
            const hit = store.filter((r) => this._match(r)).map(pick);
            data = single ? (hit[0] || null) : hit;
          }
          else if (this._op === "insert" || this._op === "upsert") {
            const items = Array.isArray(this._payload) ? this._payload : [this._payload];
            const out = items.map((it) => {
              // Model PostgREST: match existing rows by the onConflict key
              // (composite), else by id. New rows get a generated id (the
              // real table's uuid default) — the payload must NOT carry a
              // null id, which would violate NOT NULL.
              let ex = null;
              if (this._op === "upsert" && this._onConflict) ex = store.find((r) => this._onConflict.every((c) => r[c] === it[c]));
              else if (this._op === "upsert" && it.id) ex = store.find((r) => r.id === it.id);
              if (ex) { Object.assign(ex, it); return ex; }
              if (Object.prototype.hasOwnProperty.call(it, "id") && it.id == null) throw new Error('null value in column "id" of relation "recommended_spares" violates not-null constraint');
              const rec = { id: it.id || "id-" + (++H.seq), ...it }; store.push(rec); return rec;
            });
            data = this._select ? (single ? out[0] : out) : null;
          } else if (this._op === "update") { const hit = store.filter((r) => this._match(r)); hit.forEach((r) => Object.assign(r, this._payload)); data = this._select ? (single ? (hit[0] || null) : hit) : null; }
          else if (this._op === "delete") { H.store[table] = store.filter((r) => !this._match(r)); data = null; }
          return Promise.resolve({ data, error: null });
        },
        single() { const self = this; return { then: (res, rej) => self._exec(1).then(res, rej) }; },
        maybeSingle() { const self = this; return { then: (res, rej) => self._exec(1).then(res, rej) }; },
        then(resolve, reject) { return this._exec(0).then(resolve, reject); },
      };
      return q;
    },
  }),
}));

const { default: recompute } = await import("../api/spare_matrix/recompute_recommended.js");
const { default: patchRec } = await import("../api/spare_matrix/recommended.js");

const run = async (handler, { method = "POST", query = {}, body } = {}) => {
  const res = { statusCode: 200, body: null, setHeader() { return this; }, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, send(p) { this.body = p; return this; }, end(p) { if (p != null) this.body = p; return this; } };
  const req = { method, headers: {}, url: "/api/spare_matrix", query };
  if (body !== undefined) req.body = body;
  await handler(req, res);
  return { statusCode: res.statusCode, body: typeof res.body === "string" ? JSON.parse(res.body) : res.body };
};

beforeEach(() => {
  H.seq = 0;
  H.store = {
    spare_matrix: [{ id: "m1", tenant_id: "t-1" }],
    spare_matrix_columns: [
      { id: "c1", tenant_id: "t-1", matrix_id: "m1", col_name: "CAP TIP", category: "Consumable" },
      { id: "c2", tenant_id: "t-1", matrix_id: "m1", col_name: "SHUNT", category: "Consumable" },
    ],
    spare_matrix_rows: [
      { id: "r1", tenant_id: "t-1", matrix_id: "m1", position: 0, gun_no: "G1", spare_values: { "CAP TIP": "4-TP2109-1", "SHUNT": "SHN-1" } },
      { id: "r2", tenant_id: "t-1", matrix_id: "m1", position: 1, gun_no: "G2", spare_values: { "CAP TIP": "4-TP2109-1" } },
      { id: "r3", tenant_id: "t-1", matrix_id: "m1", position: 2, gun_no: "G3", spare_values: { "CAP TIP": "CT-16-D", "SHUNT": "SHN-1" } },
    ],
    // A pre-existing human edit that recompute MUST preserve.
    recommended_spares: [{ id: "e1", tenant_id: "t-1", matrix_id: "m1", part_no: "4-TP2109-1", description: "CAP TIP", recommended_qty: 500, priority: "High", installed_qty: 0 }],
  };
});

describe("recompute_recommended (PR4)", () => {
  it("installed_qty = COUNT of guns per (category, part); preserves human edits; seeds item_type", async () => {
    const out = await run(recompute, { method: "POST", query: { id: "m1" } });
    expect(out.statusCode).toBe(200);
    const byKey = Object.fromEntries((out.body.recommended || []).map((r) => [r.description + "|" + r.part_no, r]));

    // 4-TP2109-1 in CAP TIP appears in G1 + G2 -> installed 2; human 500/High preserved.
    expect(byKey["CAP TIP|4-TP2109-1"].installed_qty).toBe(2);
    expect(byKey["CAP TIP|4-TP2109-1"].recommended_qty).toBe(500);
    expect(byKey["CAP TIP|4-TP2109-1"].priority).toBe("High");
    // CT-16-D in CAP TIP only G3 -> installed 1; item_type seeded Consumable.
    expect(byKey["CAP TIP|CT-16-D"].installed_qty).toBe(1);
    expect(byKey["CAP TIP|CT-16-D"].item_type).toBe("Consumable");
    // SHN-1 in SHUNT appears in G1 + G3 -> installed 2.
    expect(byKey["SHUNT|SHN-1"].installed_qty).toBe(2);
    // representative gun is set.
    expect(byKey["SHUNT|SHN-1"].gun_number).toBeTruthy();
    // Regression (null-id upsert): existing row updated in place (id kept),
    // new computed rows get a generated id — never a null id.
    expect(byKey["CAP TIP|4-TP2109-1"].id).toBe("e1");
    expect(byKey["CAP TIP|CT-16-D"].id).toBeTruthy();
    expect(byKey["SHUNT|SHN-1"].id).toBeTruthy();
    // min/max policy seeded: consumables held in bulk near installed qty.
    expect(byKey["SHUNT|SHN-1"].recommended_min).toBe(2);  // installed 2
    expect(byKey["SHUNT|SHN-1"].recommended_max).toBe(3);  // ceil(2*1.5)
    expect(byKey["CAP TIP|CT-16-D"].recommended_max).toBe(2); // installed 1 -> ceil(1.5)
  });

  it("404 for an unknown matrix", async () => {
    const out = await run(recompute, { method: "POST", query: { id: "nope" } });
    expect(out.statusCode).toBe(404);
  });
});

describe("recommended PATCH (PR4)", () => {
  it("edits an editable field and returns the row", async () => {
    const out = await run(patchRec, { method: "PATCH", query: { id: "m1" }, body: { row_id: "e1", recommended_qty: 750, priority: "Medium" } });
    expect(out.statusCode).toBe(200);
    expect(out.body.row.recommended_qty).toBe(750);
    expect(out.body.row.priority).toBe("Medium");
  });
  it("404 when the row is missing", async () => {
    const out = await run(patchRec, { method: "PATCH", query: { id: "m1" }, body: { row_id: "zzz", recommended_qty: 1 } });
    expect(out.statusCode).toBe(404);
  });
});

describe("recommended bulk auto-fill", () => {
  it("sets recommended_qty from Max across all rows in one call", async () => {
    await run(recompute, { method: "POST", query: { id: "m1" } });   // seeds installed + min/max
    const out = await run(patchRec, { method: "PATCH", query: { id: "m1" }, body: { bulk: { source: "max" } } });
    expect(out.statusCode).toBe(200);
    expect(out.body.updated).toBeGreaterThan(0);
    for (const r of out.body.recommended) {
      if (r.recommended_max != null) expect(r.recommended_qty).toBe(r.recommended_max);
    }
  });

  it("only_blank leaves rows that already have a qty untouched", async () => {
    await run(recompute, { method: "POST", query: { id: "m1" } });
    // e1 (CAP TIP|4-TP2109-1) carries a human recommended_qty of 500.
    const out = await run(patchRec, { method: "PATCH", query: { id: "m1" }, body: { bulk: { source: "max", only_blank: true } } });
    expect(out.statusCode).toBe(200);
    const e1 = out.body.recommended.find((r) => r.part_no === "4-TP2109-1");
    expect(e1.recommended_qty).toBe(500); // preserved, not overwritten
  });

  it("source=installed fills qty from installed_qty", async () => {
    await run(recompute, { method: "POST", query: { id: "m1" } });
    const out = await run(patchRec, { method: "PATCH", query: { id: "m1" }, body: { bulk: { source: "installed" } } });
    expect(out.statusCode).toBe(200);
    for (const r of out.body.recommended) {
      if (r.installed_qty != null && r.recommended_qty != null) expect(r.recommended_qty).toBe(r.installed_qty);
    }
  });
});

// Spare matrix iteration (docs/SPARE_MATRIX_ITERATION.md): a category split
// into ADAPTER-1 / ADAPTER-2 (one part number per column) must produce the
// SAME Recommended rows as the unsplit column did: description = category,
// installed_qty = COUNT of guns, human edits carried over.
describe("recompute_recommended with split columns", () => {
  const splitStore = (recommended) => ({
    spare_matrix: [{ id: "m2", tenant_id: "t-1" }],
    spare_matrix_columns: [
      { id: "s1", tenant_id: "t-1", matrix_id: "m2", col_name: "ADAPTER-1", category: "consumable" },
      { id: "s2", tenant_id: "t-1", matrix_id: "m2", col_name: "ADAPTER-2", category: "consumable" },
      { id: "s3", tenant_id: "t-1", matrix_id: "m2", col_name: "M-8", category: "spare" },
    ],
    spare_matrix_rows: [
      { id: "q1", tenant_id: "t-1", matrix_id: "m2", position: 0, gun_no: "G1", spare_values: { "ADAPTER-1": "PN-1001", "ADAPTER-2": "PN-1002", "M-8": "BLT-1" } },
      { id: "q2", tenant_id: "t-1", matrix_id: "m2", position: 1, gun_no: "G2", spare_values: { "ADAPTER-1": "PN-1001" } },
      // A stray duplicate of PN-1001 in the other split column still counts G3 once.
      { id: "q3", tenant_id: "t-1", matrix_id: "m2", position: 2, gun_no: "G3", spare_values: { "ADAPTER-1": "PN-1001", "ADAPTER-2": "PN-1001" } },
    ],
    recommended_spares: recommended,
  });

  it("reports the category, counts guns once, and keeps edits made before the split", async () => {
    // Edited while ADAPTER was still ONE column.
    H.store = splitStore([{ id: "pre", tenant_id: "t-1", matrix_id: "m2", part_no: "PN-1001", description: "ADAPTER", recommended_qty: 40, priority: "High", lead_time_days: "6 weeks", installed_qty: 0 }]);
    const out = await run(recompute, { method: "POST", query: { id: "m2" } });
    expect(out.statusCode).toBe(200);
    const byKey = Object.fromEntries(out.body.recommended.map((r) => [r.description + "|" + r.part_no, r]));
    expect(Object.keys(byKey).sort()).toEqual(["ADAPTER|PN-1001", "ADAPTER|PN-1002", "M-8|BLT-1"]);
    expect(byKey["ADAPTER|PN-1001"].installed_qty).toBe(3);      // G1, G2, G3 (G3 once)
    expect(byKey["ADAPTER|PN-1002"].installed_qty).toBe(1);
    expect(byKey["ADAPTER|PN-1001"]).toMatchObject({ id: "pre", recommended_qty: 40, priority: "High", lead_time_days: "6 weeks" });
    // A hand-made column that merely ends in "-<digit>" keeps its own name.
    expect(byKey["M-8|BLT-1"].installed_qty).toBe(1);
  });

  it("a lone split column keeps edits made under its category", async () => {
    H.store = splitStore([{ id: "pre", tenant_id: "t-1", matrix_id: "m2", part_no: "PN-1002", description: "ADAPTER", recommended_qty: 7, installed_qty: 0 }]);
    H.store.spare_matrix_columns = H.store.spare_matrix_columns.filter((c) => c.col_name !== "ADAPTER-1");
    H.store.spare_matrix_rows = [{ id: "q1", tenant_id: "t-1", matrix_id: "m2", position: 0, gun_no: "G1", spare_values: { "ADAPTER-2": "PN-1002" } }];
    const out = await run(recompute, { method: "POST", query: { id: "m2" } });
    const rows = out.body.recommended.filter((r) => r.part_no === "PN-1002");
    // Replaced, not duplicated: the old row was not quoted.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ description: "ADAPTER-2", recommended_qty: 7 });
  });
});

// Installed qty counts GUNS, not rows: a row stands for L-QTY + R-QTY guns
// when either is filled, else QTY guns, else 1 (gunQty in
// _lib/spare-matrix-columns.js). A stale typed QTY loses to L + R.
describe("recompute_recommended counts guns per row", () => {
  const qtyStore = (cols, rows, recommended = []) => ({
    spare_matrix: [{ id: "m3", tenant_id: "t-1" }],
    spare_matrix_columns: cols.map((c, i) => ({ id: "g" + i, tenant_id: "t-1", matrix_id: "m3", category: "Consumable", ...c })),
    spare_matrix_rows: rows.map((r, i) => ({ id: "w" + i, tenant_id: "t-1", matrix_id: "m3", position: i, gun_no: "G" + i, ...r })),
    recommended_spares: recommended,
  });

  it("sums L-QTY + R-QTY, else QTY, else 1; scales Min/Max; keeps the human qty", async () => {
    H.store = qtyStore([{ col_name: "TIP" }, { col_name: "SHUNT" }], [
      { qty: 9, l_qty: 2, r_qty: 3, spare_values: { TIP: "TIP-X", SHUNT: "SHN-Z" } },  // 5 guns, stale QTY 9
      { qty: 4, spare_values: { TIP: "TIP-X" } },                                          // 4 guns
      { r_qty: 1, spare_values: { TIP: "TIP-Y", SHUNT: "SHN-Z" } },                       // 1 gun (R only)
      { spare_values: { SHUNT: "SHN-Z" } },                                                 // nothing -> 1
    ], [{ id: "h1", tenant_id: "t-1", matrix_id: "m3", part_no: "TIP-X", description: "TIP", recommended_qty: 12, installed_qty: 0 }]);
    const out = await run(recompute, { method: "POST", query: { id: "m3" } });
    expect(out.statusCode).toBe(200);
    const byKey = Object.fromEntries(out.body.recommended.map((r) => [r.description + "|" + r.part_no, r]));
    expect(byKey["TIP|TIP-X"].installed_qty).toBe(9);      // 5 + 4
    expect(byKey["TIP|TIP-Y"].installed_qty).toBe(1);
    expect(byKey["SHUNT|SHN-Z"].installed_qty).toBe(7);    // 5 + 1 + 1
    expect(byKey["SHUNT|SHN-Z"].recommended_min).toBe(7);
    expect(byKey["SHUNT|SHN-Z"].recommended_max).toBe(Math.ceil(7 * 1.5));
    expect(byKey["TIP|TIP-X"]).toMatchObject({ id: "h1", recommended_qty: 12 });
  });

  it("counts a row once even when two legacy split columns of one category name the part", async () => {
    H.store = qtyStore([{ col_name: "CAP TIP-1" }, { col_name: "CAP TIP-2" }], [
      { l_qty: 1, r_qty: 2, spare_values: { "CAP TIP-1": "CT-1", "CAP TIP-2": "CT-1" } },
    ]);
    const out = await run(recompute, { method: "POST", query: { id: "m3" } });
    expect(out.body.recommended).toHaveLength(1);
    expect(out.body.recommended[0]).toMatchObject({ description: "CAP TIP", part_no: "CT-1", installed_qty: 3 });
  });
});

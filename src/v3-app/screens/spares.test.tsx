// Auto-generated smoke test for screens/spares.jsx.
// Hand-edit if a screen needs a more specific assertion; the generator
// only overwrites files that match the auto-generated header below.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { installBackend, installRbac, renderScreen } from "../test-utils";

beforeEach(() => {
  installBackend();
  installRbac("admin");
  // jsdom's confirm/alert/prompt are no-ops by default; stub them so
  // accidental click handlers can't pop dialogs during a smoke render.
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("alert", () => undefined);
  vi.stubGlobal("prompt", () => null);
});

describe("Spares", () => {
  it("warns on a cell that still holds a part a new drawing revision removed (G-9)", async () => {
    installBackend({
      customers: { list: async () => [{ id: "c1", customer_name: "Customer A" }] },
      spareMatrix: {
        list: async () => ({ matrices: [{ id: "m1", customer_id: "c1", project_name: "P", name: "Matrix A", updated_at: "2026-01-23T00:00:00Z" }] }),
        get: async () => ({
          matrix: { id: "m1", customer_id: "c1", project_name: "P", name: "Matrix A" },
          columns: [{ id: "col1", col_name: "TIP", category: "Consumable", locked: false }],
          rows: [{ id: "r1", gun_no: "G-1", qty: 1, spare_values: { TIP: "AB-1\nAB-2" } }],
          recommended: [],
        }),
        update: async () => ({}),
        drawings: {
          list: async () => ({ drawings: [{ id: "w1", row_id: "r1", index_detail: { revision_diff: { to_revision: "B", removed: [{ part_no: "AB-2" }] } } }] }),
        },
      },
    });
    const mod = await import("./spares");
    const { container } = renderScreen(mod.default);
    for (let i = 0; i < 120 && !container.querySelector("[data-sm-removed]"); i++) await new Promise((r) => setTimeout(r, 5));
    const cell = container.querySelector("[data-sm-removed]");
    expect(cell?.getAttribute("title")).toBe("AB-2 was removed in drawing revision B");
  });

  it("renders without throwing", async () => {
    const mod = await import("./spares");
    const Screen = mod.default;
    expect(typeof Screen).toBe("function");
    const { container } = renderScreen(Screen);
    expect(container).toBeTruthy();
    // Wait one tick so any useEffect-triggered fetches resolve.
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML.length).toBeGreaterThan(0);
  });

  it("loads matrices from the server and renders the selected matrix (PR2a cutover)", async () => {
    installBackend({
      customers: { list: async () => [{ id: "c1", customer_name: "Hyundai Pune" }] },
      spareMatrix: {
        list: async () => ({ matrices: [{ id: "m1", customer_id: "c1", project_name: "Pune", name: "Hyundai Pune Servo", updated_at: "2026-01-23T00:00:00Z" }] }),
        get: async () => ({
          matrix: { id: "m1", customer_id: "c1", project_name: "Pune", name: "Hyundai Pune Servo" },
          columns: [{ id: "col1", col_name: "CAP TIP", category: "Consumable", locked: false }],
          rows: [{ id: "r1", gun_no: "SRTX-K16792", qty: 1, spare_values: { "CAP TIP": "4-TP2109-1" } }],
          recommended: [],
        }),
        update: async () => ({}),
      },
    });
    const mod = await import("./spares");
    const { container } = renderScreen(mod.default);
    // The screen chains async effects: list() -> setActiveId -> get() ->
    // render pane. Poll until the loaded matrix's column renders rather
    // than assuming a fixed number of ticks (fixed ticks flaked in CI).
    const waitForHtml = async (needle: string, tries = 120) => {
      for (let i = 0; i < tries; i++) {
        if (container.innerHTML.includes(needle)) return;
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    await waitForHtml("CAP TIP");
    const html = container.innerHTML;
    expect(html).toContain("Hyundai Pune Servo"); // rail header from server list
    expect(html).toContain("CAP TIP");            // spare-category column from the loaded matrix
    // Station-identity columns (PR2b), now under the owner's export labels
    // (docs/SPARE_MATRIX_ITERATION.md section 3), the same text the export writes.
    expect(html).toContain("STATION");
    expect(html).toContain("ROBOT");
  });
});

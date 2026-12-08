// "Index all" in the Gun drawings panel: indexes every stored drawing that is
// not indexed yet (for example, drawings committed before migration 275).

import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { installBackend, installRbac } from "../test-utils";
import { GunDrawingsPanel } from "./GunDrawingsPanel";

const drawing = (id: string, over: any = {}) => ({
  id, gun_no: "G1", kind: "eg_sheet", format: "pdf", status: "committed",
  index_status: "not_indexed", original_filename: id + ".pdf", ...over,
});

const setup = (role: string) => {
  installRbac(role);
  let indexed = new Set<string>();
  const rows = () => [
    drawing("a"), drawing("b", { gun_no: "G2" }),
    drawing("c", { index_status: "indexed" }),
    drawing("d", { format: "dwg" }),                        // not indexable
    drawing("e", { kind: "drawing_3d", format: "step" }),   // not indexable
    drawing("s", { status: "staged", match_status: "matched" }),
  ].map((d) => (indexed.has(d.id) ? { ...d, index_status: "indexed" } : d));
  const list = vi.fn(async () => ({ drawings: rows() }));
  const index = vi.fn(async ({ id }: { id: string; mode: string }) => { indexed.add(id); return { ok: true }; });
  installBackend({ spareMatrix: { drawings: { list, index } } });
  render(<GunDrawingsPanel matrixId="m1" guns={["G1", "G2"]} onClose={() => {}} />);
  return { index };
};

describe("GunDrawingsPanel Index all", () => {
  it("indexes only the committed, indexable drawings that are not indexed, then hides the button", async () => {
    const { index } = setup("design_engineer");
    fireEvent.click(await screen.findByRole("button", { name: "Index all (2)" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Index all/ })).toBeNull());
    expect(index.mock.calls.map((c) => c[0])).toEqual([{ id: "a", mode: "full" }, { id: "b", mode: "full" }]);
  });

  it("is not shown to a role that cannot index", async () => {
    setup("sales_engineer");
    await screen.findByText("Stored drawings (5)");
    expect(screen.queryByRole("button", { name: /Index all/ })).toBeNull();
  });
});

// G-9 RevisionNotes and the spare-matrix warning helpers.

import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { installBackend, installRbac } from "../test-utils";
import { RevisionNotes, removedByRow, removedInCell, type RevisionInfo } from "./DrawingRevisionNotes";

const info = (over: Partial<RevisionInfo> = {}): RevisionInfo => ({
  revision: "B",
  replaces: { id: "w0", revision: "A", original_filename: "old.pdf" },
  diff: {
    from_revision: "A", to_revision: "B", carried: 3,
    added: [{ part_no: "AB-5", labels: ["6"] }],
    removed: [{ part_no: "AB-2", labels: ["2"], matrix: ["Nozzle"] }],
    renumbered: [{ part_no: "AB-3", from: ["3"], to: ["5"] }],
    moved: [{ part_no: "AB-4", label: "4", page_no: 1 }],
    qty_changed: [{ part_no: "AB-3", from: 4, to: 6 }],
    counts: { added: 1, removed: 1, renumbered: 1, moved: 1, qty_changed: 1 },
  },
  bom_check: {
    drawing_revision: "B", bom_revision: "A", added: ["AB-5"], removed: [], qty_changed: [{ part_no: "AB-3", bom: 4, drawing: 6 }],
    counts: { added: 1, removed: 0, qty_changed: 1 },
  },
  ...over,
});

describe("RevisionNotes (G-9)", () => {
  it("says which revision this replaces, lists the changes and the BOM check, and opens the old file", async () => {
    installRbac("design_engineer");
    const download = vi.fn(async () => ({ downloadUrl: "https://files/old.pdf" }));
    installBackend({ spareMatrix: { drawings: { download } } });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<RevisionNotes info={info()} />);
    const text = screen.getByTestId("revision-notes").textContent || "";
    expect(text).toContain("Revision B, replaces A.");
    expect(text).toContain("Changes: 1 added, 1 removed, 1 renumbered, 1 moved, 1 qty changed · 3 confirmation(s) carried over");
    expect(text).toContain("Removed AB-2 (balloon 2); still in the spare matrix: Nozzle");
    expect(text).toContain("Renumbered AB-3: balloon 3 to 5");
    expect(text).toContain("Drawing revision B, BOM revision A: 2 parts-list difference(s)");
    expect(text).toContain("Quantity of AB-3: BOM 4, drawing 6");
    fireEvent.click(screen.getByRole("button", { name: "Open the old file" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://files/old.pdf", "_blank", "noopener,noreferrer"));
    expect(download).toHaveBeenCalledWith("w0");
    open.mockRestore();
  });

  it("shows nothing for a first revision whose BOM revision agrees", () => {
    const { container } = render(<RevisionNotes info={info({ replaces: null, diff: null, bom_check: null })} />);
    expect(container.textContent).toBe("");
  });
});

describe("spare-matrix warning helpers", () => {
  it("maps removed parts to gun rows, and finds them in a cell", () => {
    const byRow = removedByRow([
      { row_id: "g1", index_detail: { revision_diff: { to_revision: "B", removed: [{ part_no: "AB-2" }] } } },
      { row_id: "g2", index_detail: {} },
      { row_id: null, index_detail: { revision_diff: { removed: [{ part_no: "AB-9" }] } } },
    ]);
    expect(byRow).toEqual({ g1: { AB2: "AB-2 was removed in drawing revision B" } });
    expect(removedInCell(byRow, "g1", "AB-1\nab 2")).toEqual(["AB-2 was removed in drawing revision B"]);
    expect(removedInCell(byRow, "g2", "AB-2")).toEqual([]);
  });
});

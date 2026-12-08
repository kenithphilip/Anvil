// G-5 DrawingViewer: which callouts it draws (GD-1), and the review actions it
// sends to drawings/callouts/update. PdfPagePreview is stubbed: it lists the
// evidence rows it gets and can report a drawn box.

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { installBackend, installRbac } from "../test-utils";

vi.mock("./PdfPagePreview", async () => {
  const R = await import("react");
  const { useReviewPaneSelection } = await import("./ReviewPaneContext");
  return {
    default: ({ evidenceRows, onDrawBox }: any) => {
      const { setSelectedField } = useReviewPaneSelection();
      return R.createElement("div", { "data-testid": "pdf" },
        evidenceRows.map((r: any) => R.createElement("button", {
          key: r.id, "data-row": r.id, "data-dashed": String(!!r.dashed), onClick: () => setSelectedField(r.field_path),
        }, r.id)),
        onDrawBox && R.createElement("button", {
          onClick: () => onDrawBox(2, { x0: 1, y0: 2, x1: 30, y1: 40, page_width: 1000, page_height: 700 }),
        }, "stub-draw"));
    },
  };
});

import DrawingViewer, { type Callout } from "./DrawingViewer";

const box = { x0: 10, y0: 10, x1: 20, y1: 20, page_width: 1000, page_height: 700 };
const c = (id: string, kind: Callout["kind"], status: Callout["link_status"], part: string | null, label: string): Callout => ({
  id, kind, page_no: 1, label, bbox: box, part_no: part, part_key: part, description: part ? "desc " + part : null,
  qty: kind === "parts_list_row" ? 2 : null, source: "text_layer", link_score: 0.9, link_status: status,
});
const CALLOUTS = [
  c("r1", "parts_list_row", "auto", "P-100", "1"),
  c("b1", "balloon", "auto", "P-100", "1"),
  c("b2", "balloon", "needs_review", "P-200", "2"),
  c("b3", "balloon", "confirmed", "P-300", "3"),
  c("b4", "balloon", "unlinked", null, "9"),
];
const drawing = { id: "d1", format: "pdf", gun_no: "G1", original_filename: "g1.pdf" };

let calloutsUpdate: ReturnType<typeof vi.fn>;
beforeEach(() => {
  calloutsUpdate = vi.fn(async () => ({ ok: true }));
  installBackend({
    spareMatrix: { drawings: {
      download: vi.fn(async () => ({ downloadUrl: "blob:x" })),
      callouts: vi.fn(async () => ({ callouts: CALLOUTS, categories: { "P-100": ["TIP", "CAP"] } })),
      calloutsUpdate,
    } },
  });
});

const drawn = () => [...document.querySelectorAll("[data-row]")].map((e) => e.getAttribute("data-row")).sort();

describe("DrawingViewer (G-5)", () => {
  it("view mode draws auto and confirmed links; the checkbox adds unconfirmed ones, dashed", async () => {
    installRbac("sales");
    render(<DrawingViewer drawing={drawing} onClose={() => {}} />);
    await waitFor(() => expect(drawn()).toEqual(["b1", "b3", "r1"]));
    fireEvent.click(screen.getByLabelText(/Show unconfirmed/));
    await waitFor(() => expect(drawn()).toEqual(["b1", "b2", "b3", "r1"]));
    expect(document.querySelector("[data-row='b2']")!.getAttribute("data-dashed")).toBe("true");
    expect(document.querySelector("[data-row='b1']")!.getAttribute("data-dashed")).toBe("false");
    expect(screen.queryByText(/Confirm all auto/)).toBeNull();
  });

  it("opens on a part and shows its balloon and row together", async () => {
    installRbac("sales");
    render(<DrawingViewer drawing={drawing} partKey="P-100" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("link", { name: "P-100" })).toBeTruthy());
    expect(screen.getByText(/desc P-100 · qty 2/)).toBeTruthy();
    expect(screen.getByText(/balloon 1/)).toBeTruthy();
    expect(screen.getByText(/row 1/)).toBeTruthy();
  });

  it("review mode confirms one callout, then reloads and tells the caller", async () => {
    installRbac("design_engineer");
    const onChanged = vi.fn();
    render(<DrawingViewer drawing={drawing} review onClose={() => {}} onChanged={onChanged} />);
    await waitFor(() => expect(drawn()).toEqual(["b1", "b2", "b3", "b4", "r1"]));
    fireEvent.click(document.querySelector("[data-row='b2']")!);
    fireEvent.click(await screen.findByRole("button", { name: "confirm" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calloutsUpdate).toHaveBeenCalledWith({ id: "b2", link_status: "confirmed" });
  });

  it("review mode confirms all auto links", async () => {
    installRbac("design_engineer");
    render(<DrawingViewer drawing={drawing} review onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm all auto (2)" }));
    await waitFor(() => expect(calloutsUpdate).toHaveBeenCalledWith({ drawing_id: "d1", confirm_all: true }));
  });

  it("review mode places a drawn box for the selected part", async () => {
    installRbac("design_engineer");
    render(<DrawingViewer drawing={drawing} review partKey="P-200" onClose={() => {}} />);
    expect(screen.queryByText("stub-draw")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "draw a box for P-200" }));
    fireEvent.click(await screen.findByText("stub-draw"));
    await waitFor(() => expect(calloutsUpdate).toHaveBeenCalledWith({
      drawing_id: "d1",
      create: { page_no: 2, bbox: { x0: 1, y0: 2, x1: 30, y1: 40, page_width: 1000, page_height: 700 }, part_no: "P-200", label: "2", description: "desc P-200" },
    }));
  });

  it("review mode without drawing.index shows no actions", async () => {
    installRbac("sales");
    render(<DrawingViewer drawing={drawing} review partKey="P-200" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("link", { name: "P-200" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "confirm" })).toBeNull();
    expect(screen.queryByRole("button", { name: /draw a box/ })).toBeNull();
  });
});

describe("DrawingViewer (G-6)", () => {
  it("switches between the parts of one cell and lists the part's spare-matrix categories", async () => {
    installRbac("sales_engineer");
    render(<DrawingViewer drawing={drawing} partKey="P-100" partKeys={["P-100", "P-300"]} onClose={() => {}} />);
    expect(await screen.findByText("In spare matrix: TIP, CAP")).toBeTruthy();
    const group = screen.getByRole("group", { name: "Parts in this cell" });
    fireEvent.click(within(group).getByRole("button", { name: "P-300" }));
    await waitFor(() => expect(screen.getByRole("link", { name: "P-300" })).toBeTruthy());
    expect(screen.queryByText(/In spare matrix/)).toBeNull();
  });

  it("Escape closes the viewer only, not a drawer under it", async () => {
    installRbac("sales_engineer");
    const onClose = vi.fn();
    const under = vi.fn();
    window.addEventListener("keydown", under);
    try {
      render(<DrawingViewer drawing={drawing} onClose={onClose} />);
      await waitFor(() => expect(drawn().length).toBeGreaterThan(0));
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(under).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", under);
    }
  });
});

describe("DrawingViewer (G-7)", () => {
  it("draws the callouts of an image drawing, and a click on a box selects its part", async () => {
    installRbac("sales_engineer");
    const { container } = render(<DrawingViewer drawing={{ ...drawing, format: "image" }} onClose={() => {}} />);
    await waitFor(() => expect(container.querySelectorAll("rect[data-field-path]").length).toBe(3));
    // View mode: auto (r1, b1) and confirmed (b3) only.
    expect([...container.querySelectorAll("rect")].map((r) => r.getAttribute("data-field-path")).sort())
      .toEqual(["part:P-100", "part:P-100", "part:P-300"]);
    fireEvent.click(container.querySelector("rect[data-field-path='part:P-300']")!);
    await waitFor(() => expect(screen.getByRole("link", { name: "P-300" })).toBeTruthy());
    expect(container.querySelector("rect[data-field-path='part:P-300']")!.getAttribute("stroke-width")).toBe("3");
  });
});

// G-6 PartDrawings: the locate call it makes, and how it opens the viewer.
// DrawingViewer is stubbed: it shows the part keys it got and a close button.

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { installBackend, installRbac } from "../test-utils";

vi.mock("./DrawingViewer", async () => {
  const R = await import("react");
  return {
    DrawingViewer: ({ drawing, partKey, partKeys, onClose }: any) => R.createElement("div", { "data-testid": "viewer" },
      `${drawing.id} ${partKey} [${(partKeys || []).join(",")}]`,
      R.createElement("button", { onClick: onClose }, "close viewer")),
  };
});

import { PartDrawings, keysOnHit, type LocateHit } from "./PartDrawings";

const hit = (id: string, keys: string[]): LocateHit => ({
  id, gun_no: "G1", kind: "drawing_2d", format: "pdf", revision: "B", original_filename: id + ".pdf", index_status: "indexed",
  callouts: keys.map((k, i) => ({ id: id + i, kind: "balloon", page_no: 2, label: String(i + 1), part_no: k, part_key: k.replace(/[^A-Z0-9]/g, ""), link_status: "auto" })),
});

let locate: ReturnType<typeof vi.fn>;
const withHits = (hits: LocateHit[]) => {
  locate = vi.fn(async () => ({ drawings: hits }));
  installBackend({ spareMatrix: { drawings: { locate } } });
};
beforeEach(() => installRbac("sales_engineer"));

describe("PartDrawings (G-6)", () => {
  it("as a modal, opens the only hit at once and closes with the viewer", async () => {
    withHits([hit("w1", ["AB-2", "AB-1"])]);
    const onClose = vi.fn();
    render(<PartDrawings partNos={["ab-1", "ab-2"]} rowId="r1" onClose={onClose} />);
    // The cell's order, not the drawing's.
    expect((await screen.findByTestId("viewer")).textContent).toContain("w1 AB1 [AB1,AB2]");
    expect(locate).toHaveBeenCalledWith({ part_no: "ab-1,ab-2", row_id: "r1", bom_asset_id: undefined });
    fireEvent.click(screen.getByText("close viewer"));
    expect(onClose).toHaveBeenCalled();
  });

  it("lists several hits; a viewer opened from the list returns to the list", async () => {
    withHits([hit("w1", ["AB-1"]), hit("w2", ["AB-1"])]);
    const onClose = vi.fn();
    render(<PartDrawings partNos={["AB-1"]} bomAssetId="a1" onClose={onClose} />);
    const opens = await screen.findAllByRole("button", { name: "open" });
    expect(opens).toHaveLength(2);
    expect(screen.getAllByText(/balloon 1 p2/)).toHaveLength(2);
    fireEvent.click(opens[1]);
    expect(screen.getByTestId("viewer").textContent).toContain("w2 AB1");
    fireEvent.click(screen.getByText("close viewer"));
    expect(screen.queryByTestId("viewer")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: "open" })).toHaveLength(2);
  });

  it("inline, says when no indexed drawing shows the part", async () => {
    withHits([]);
    render(<PartDrawings partNos={["AB-1"]} />);
    expect(await screen.findByText(/No indexed drawing shows AB-1/)).toBeTruthy();
  });

  it("without drawing.download it lists the hits but opens nothing", async () => {
    installRbac("viewer");
    withHits([hit("w1", ["AB-1"])]);
    render(<PartDrawings partNos={["AB-1"]} onClose={() => {}} />);
    expect(await screen.findByText(/Your role cannot open drawings/)).toBeTruthy();
    expect(screen.queryByTestId("viewer")).toBeNull();
    expect(screen.queryByRole("button", { name: "open" })).toBeNull();
  });

  it("keysOnHit falls back to every part on the drawing when none was asked", () => {
    expect(keysOnHit(hit("w1", ["AB-1", "AB-2"]), [])).toEqual(["AB1", "AB2"]);
  });
});

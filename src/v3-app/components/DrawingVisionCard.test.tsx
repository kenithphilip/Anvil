// G-8 DrawingVisionCard: measure each golden drawing, then the switch, which
// stays off until the measurement covers min_truths reviewed balloons.

import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { installBackend, installRbac } from "../test-utils";
import { DrawingVisionCard } from "./DrawingVisionCard";

const state = (over: any = {}) => ({
  enabled: false, min_truths: 30,
  summary: { drawings: 0, tp: 0, fp: 0, unscored: 0, truths: 0, cost_usd: 0, precision: null, recall: null },
  drawings: [{ id: "w1", filename: "a.pdf", truths: 20 }, { id: "w2", filename: "b.pdf", truths: 15 }],
  ...over,
});

describe("DrawingVisionCard (G-8)", () => {
  it("measures every golden drawing, then lets an admin turn vision on", async () => {
    installRbac("admin");
    let current = state();
    const vision = vi.fn(async () => current);
    const visionMeasure = vi.fn(async (_id: string) => ({}));
    const visionSet = vi.fn(async (on: boolean) => { current = { ...current, enabled: on }; return { enabled: on }; });
    installBackend({ spareMatrix: { drawings: { vision, visionMeasure, visionSet } } });
    render(<DrawingVisionCard />);

    const on = await screen.findByRole("button", { name: "Turn on" });
    expect((on as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/needs a measurement of at least 30/)).toBeTruthy();

    current = state({ summary: { drawings: 2, tp: 30, fp: 2, unscored: 1, truths: 35, cost_usd: 0.007, precision: 0.938, recall: 0.857 } });
    fireEvent.click(screen.getByRole("button", { name: "Measure vision (2)" }));
    await waitFor(() => expect(screen.getByTestId("vision-summary").textContent).toContain("Precision 94 % · recall 86 %"));
    expect(visionMeasure.mock.calls.map((c) => c[0])).toEqual(["w1", "w2"]);

    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await screen.findByRole("button", { name: "Turn off" });
    expect(visionSet).toHaveBeenCalledWith(true);
  });

  it("shows the route's error, such as a missing migration", async () => {
    installRbac("admin");
    installBackend({ spareMatrix: { drawings: { vision: vi.fn(async () => { throw new Error("The vision fallback needs migrations 276 and 277."); }) } } });
    render(<DrawingVisionCard />);
    expect(await screen.findByText(/needs migrations 276 and 277/)).toBeTruthy();
  });
});

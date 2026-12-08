// G-5 changes in PdfPagePreview, with react-pdf stubbed:
//  - a selection made before its page renders scrolls there once the page
//    paints (the viewer opens on a part);
//  - onDrawBox turns a drag into a box in page units (the callout units);
//  - a row's own colour and dashed outline win.

import React, { useEffect } from "react";
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, fireEvent, waitFor, act } from "@testing-library/react";

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "worker.js" }));
vi.mock("react-pdf/dist/Page/AnnotationLayer.css", () => ({}));
vi.mock("react-pdf/dist/Page/TextLayer.css", () => ({}));
vi.mock("react-pdf", () => {
  const R = require("react");
  return {
    pdfjs: { GlobalWorkerOptions: {} },
    Document: ({ children, onLoadSuccess }: any) => {
      R.useEffect(() => { onLoadSuccess({ numPages: 2 }); }, []);
      return R.createElement("div", null, children);
    },
    // Page 2 paints late, after the selection is already set.
    Page: ({ pageNumber, onLoadSuccess, onRenderSuccess }: any) => {
      R.useEffect(() => {
        onLoadSuccess?.({ getViewport: () => ({ width: 1000, height: 700 }) });
        const t = setTimeout(() => onRenderSuccess?.(), pageNumber === 2 ? 30 : 0);
        return () => clearTimeout(t);
      }, []);
      return R.createElement("canvas");
    },
  };
});

import PdfPagePreview, { type EvidenceBbox } from "./PdfPagePreview";
import { ReviewPaneSelectionProvider, useReviewPaneSelection } from "./ReviewPaneContext";

const row = (id: string, page: number, fp: string, extra: Partial<EvidenceBbox> = {}): EvidenceBbox => ({
  id, page_number: page, field_path: fp, value: null, confidence: null,
  bbox: { x0: 100, y0: 70, x1: 200, y1: 140, page_width: 1000, page_height: 700 }, ...extra,
});

const Select: React.FC<{ path: string }> = ({ path }) => {
  const { setSelectedField } = useReviewPaneSelection();
  useEffect(() => { setSelectedField(path); }, [path, setSelectedField]);
  return null;
};

beforeAll(() => {
  // The canvas paints at half the page size: 500 x 350 px for 1000 x 700 units.
  Object.defineProperty(HTMLCanvasElement.prototype, "clientWidth", { configurable: true, get: () => 500 });
  Object.defineProperty(HTMLCanvasElement.prototype, "clientHeight", { configurable: true, get: () => 350 });
  if (!(window as any).PointerEvent) (window as any).PointerEvent = class extends MouseEvent {};
});
beforeEach(() => { (Element.prototype as any).scrollIntoView = vi.fn(); });

describe("PdfPagePreview (G-5)", () => {
  it("scrolls to a selection once its page has rendered", async () => {
    const { container } = render(
      <ReviewPaneSelectionProvider>
        <Select path="part:B" />
        <PdfPagePreview url="x.pdf" evidenceRows={[row("a", 1, "part:A"), row("b", 2, "part:B")]} />
      </ReviewPaneSelectionProvider>,
    );
    await waitFor(() => expect(container.querySelector("[data-field-path='part:B']")).toBeTruthy());
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1));
    expect((Element.prototype.scrollIntoView as any).mock.contexts[0].getAttribute("data-field-path")).toBe("part:B");
  });

  it("uses a row's own colour and dashed outline", async () => {
    const { container } = render(
      <ReviewPaneSelectionProvider>
        <PdfPagePreview url="x.pdf" evidenceRows={[row("a", 1, "part:A", { colour: "var(--amber)", dashed: true })]} />
      </ReviewPaneSelectionProvider>,
    );
    await waitFor(() => expect(container.querySelector("rect[data-field-path='part:A']")).toBeTruthy());
    const r = container.querySelector("rect[data-field-path='part:A']") as SVGRectElement;
    expect(r.style.stroke).toBe("var(--amber)");
    expect(r.style.strokeDasharray).toBe("5 3");
    // 100..200 units at half scale: 50..100 px.
    expect(r.getAttribute("x")).toBe("50");
    expect(r.getAttribute("width")).toBe("50");
  });

  it("turns a drag into a box in page units", async () => {
    const onDrawBox = vi.fn();
    const { container } = render(
      <ReviewPaneSelectionProvider>
        <PdfPagePreview url="x.pdf" evidenceRows={[]} onDrawBox={onDrawBox} />
      </ReviewPaneSelectionProvider>,
    );
    await waitFor(() => expect(container.querySelector(".rp-pdf-draw")).toBeTruthy());
    const layer = container.querySelector(".rp-pdf-draw") as HTMLElement;
    const wrap = layer.parentElement as HTMLElement;
    wrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 350, right: 500, bottom: 350, x: 0, y: 0, toJSON: () => ({}) });
    await act(async () => {
      fireEvent.pointerDown(layer, { clientX: 150, clientY: 105, pointerId: 1 });
      fireEvent.pointerMove(layer, { clientX: 50, clientY: 35, pointerId: 1 });
      fireEvent.pointerUp(layer, { clientX: 50, clientY: 35, pointerId: 1 });
    });
    expect(onDrawBox).toHaveBeenCalledWith(1, { x0: 100, y0: 70, x1: 300, y1: 210, page_width: 1000, page_height: 700 });

    // A click, not a drag, draws nothing.
    onDrawBox.mockClear();
    await act(async () => {
      fireEvent.pointerDown(layer, { clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerUp(layer, { clientX: 11, clientY: 11, pointerId: 1 });
    });
    expect(onDrawBox).not.toHaveBeenCalled();
  });
});

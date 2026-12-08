// expandZips: a ZIP of drawings unpacks to its accepted files, by base name.

import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import { expandZips } from "./GunDrawingsPanel";

describe("expandZips", () => {
  it("keeps accepted files by base name and drops folders, metadata, nested ZIPs and other types", async () => {
    const zip = new JSZip();
    zip.file("set/GUN-12.pdf", "%PDF-1.4");
    zip.file("set/GUN-13.png", "png");
    zip.file("__MACOSX/set/._GUN-12.pdf", "x");
    zip.file("set/notes.txt", "x");
    zip.file("set/inner.zip", "x");
    const bytes = await zip.generateAsync({ type: "arraybuffer" });
    const plain = new File(["%PDF-1.4"], "GUN-14.pdf", { type: "application/pdf" });

    const out = await expandZips([new File([bytes], "batch.zip"), plain], ".pdf,.png,.zip");

    expect(out.map((f) => f.name).sort()).toEqual(["GUN-12.pdf", "GUN-13.png", "GUN-14.pdf"]);
    expect(out.find((f) => f.name === "GUN-13.png")!.type).toBe("image/png");
  });
});

import { describe, expect, it } from "vitest";
import { mergeNormalizedRects, sanitizePdfHighlights } from "./pdfHighlights.ts";
import {
  convertAnnotationRect,
  filterPdfOutline,
  isSafeExternalPdfUrl,
  loadPdfOutline,
  resolvePdfDestination,
} from "./pdfOutline.ts";

describe("pdfOutline helpers", () => {
  it("validates external PDF URLs and blocks unsafe schemes", () => {
    expect(isSafeExternalPdfUrl("https://arxiv.org/abs/2612.00001")).toBe(true);
    expect(isSafeExternalPdfUrl("mailto:author@example.org")).toBe(true);
    expect(isSafeExternalPdfUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalPdfUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalPdfUrl("")).toBe(false);
  });

  it("converts PDF annotation rectangles to percentage coordinates", () => {
    const viewport = {
      width: 500,
      height: 1000,
      convertToViewportRectangle: (r: number[]) => [r[0]!, 1000 - r[3]!, r[2]!, 1000 - r[1]!],
    };
    expect(convertAnnotationRect([50, 800, 250, 850], viewport)).toEqual({
      leftPct: 10,
      topPct: 15,
      widthPct: 40,
      heightPct: 5,
    });
    expect(convertAnnotationRect([0, 0, 1, 1], viewport)).toBeNull();
  });

  it("loads nested PDF bookmarks and resolves named/explicit destinations", async () => {
    const fakePdf = {
      numPages: 12,
      getOutline: async () => [
        {
          title: "1 Introduction",
          dest: [{ num: 1, gen: 0 }, { name: "XYZ" }, 0, 700, null],
          items: [{ title: "1.1 Background", dest: "sec-1-1" }],
        },
      ],
      getDestination: async (name: string) =>
        name === "sec-1-1" ? [{ num: 3, gen: 0 }, { name: "XYZ" }, 0, 500, null] : null,
      getPageIndex: async (ref: { num: number }) => ref.num,
      getPage: async () => ({
        getViewport: () => ({
          height: 1000,
          convertToViewportPoint: (_x: number, y: number) => [0, 1000 - y],
        }),
      }),
    };

    const items = await loadPdfOutline(fakePdf as never);
    expect(items).toEqual([
      {
        id: "pdf-outline-0",
        title: "1 Introduction",
        page: 2,
        level: 0,
        dest: [{ num: 1, gen: 0 }, { name: "XYZ" }, 0, 700, null],
      },
      {
        id: "pdf-outline-1",
        title: "1.1 Background",
        page: 4,
        level: 1,
        dest: "sec-1-1",
      },
    ]);
    expect(filterPdfOutline(items, "background")).toHaveLength(1);
    expect(filterPdfOutline(items, "4")).toHaveLength(1);

    const dest = await resolvePdfDestination(fakePdf as never, "sec-1-1");
    expect(dest).toEqual({ page: 4, yFraction: 0.5 });
  });
});

describe("pdfHighlights helpers", () => {
  it("merges adjacent same-line selection rects into clean highlight bars", () => {
    const merged = mergeNormalizedRects([
      { x: 0.1, y: 0.2, w: 0.15, h: 0.02 },
      { x: 0.255, y: 0.201, w: 0.2, h: 0.019 },
      { x: 0.1, y: 0.24, w: 0.3, h: 0.02 },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({ x: 0.1, y: 0.2, w: 0.355, h: 0.02 });
    expect(merged[1]).toEqual({ x: 0.1, y: 0.24, w: 0.3, h: 0.02 });
  });

  it("sanitizes stored PDF highlights and rejects malformed entries", () => {
    const clean = sanitizePdfHighlights([
      {
        id: "hl-1",
        page: 2,
        color: "blue",
        quote: "Attention is all you need",
        note: "Key theorem",
        rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.02 }],
        createdAt: "2026-12-28T00:00:00.000Z",
      },
      { id: "", page: 0, rects: [] },
      { id: "bad-rect", page: 1, rects: [{ x: -1, y: 0, w: 2, h: 1 }] },
    ]);
    expect(clean).toHaveLength(1);
    expect(clean[0]!.color).toBe("blue");
    expect(clean[0]!.note).toBe("Key theorem");
  });
});

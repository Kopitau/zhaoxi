import { describe, expect, it } from "vitest";
import { clampRatio, pageToRatio, ratioToPage, sectionLabelForPage } from "./PageScrubber.tsx";
import { classifyDragIntent } from "./useDragScroll.ts";

describe("PageScrubber helpers", () => {
  it("clamps ratios and maps cleanly between ratio and 1-based page numbers", () => {
    expect(clampRatio(-0.5)).toBe(0);
    expect(clampRatio(1.4)).toBe(1);
    expect(clampRatio(Number.NaN)).toBe(0);

    expect(ratioToPage(0, 1227)).toBe(1);
    expect(ratioToPage(0.5, 1227)).toBe(614);
    expect(ratioToPage(1, 1227)).toBe(1227);
    expect(ratioToPage(0.8, 1)).toBe(1);

    expect(pageToRatio(1, 1227)).toBe(0);
    expect(pageToRatio(1227, 1227)).toBe(1);
    expect(pageToRatio(614, 1227)).toBeCloseTo(0.5, 4);
    expect(pageToRatio(1, 1)).toBe(0);
  });

  it("finds the active section label for any dragged page", () => {
    const sections = [
      { title: "Introduction", startPage: 1 },
      { title: "2. Method", startPage: 12 },
      { title: "3. Experiments", startPage: 45 },
    ];
    expect(sectionLabelForPage(1, sections)).toBe("引言");
    expect(sectionLabelForPage(11, sections)).toBe("引言");
    expect(sectionLabelForPage(12, sections)).toBe("2. Method");
    expect(sectionLabelForPage(100, sections)).toBe("3. 实验");
    expect(sectionLabelForPage(5, [])).toBe("");
  });
});

describe("Direct page drag gesture classifier", () => {
  it("engages vertical drag-scroll on text while preserving horizontal text selection", () => {
    expect(classifyDragIntent(0, 3, { freeDrag: false, onText: true })).toBe("pending");
    expect(classifyDragIntent(2, -16, { freeDrag: false, onText: true })).toBe("scroll");
    expect(classifyDragIntent(18, 2, { freeDrag: false, onText: true })).toBe("select");
    expect(classifyDragIntent(-14, 5, { freeDrag: false, onText: true })).toBe("select");
  });

  it("allows dragging in any direction on margins, canvas, tables, or when hand mode is locked", () => {
    expect(classifyDragIntent(8, 0, { freeDrag: false, onText: false })).toBe("scroll");
    expect(classifyDragIntent(8, 0, { freeDrag: true, onText: true })).toBe("scroll");
  });
});

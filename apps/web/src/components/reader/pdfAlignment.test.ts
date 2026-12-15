import { expect, it } from "vitest";
import type { DocumentParagraph } from "../../api.ts";
import { counterpartPosition } from "./pdfAlignment.ts";
import { referenceMarker } from "./citationTarget.ts";
import { mapPdfText } from "./pdfText.ts";

function span(text: string, side: "left" | "right") {
  const left = side === "left" ? 36 : 320;
  return {
    textContent: text,
    dataset: {},
    closest: () => ({ getBoundingClientRect: () => ({ left: 0, width: 600 }) }),
    getBoundingClientRect: () => ({ left, right: left + 232, width: 232 }),
  } as unknown as HTMLElement;
}
function paragraph(anchor: string, original: string) {
  return { anchor, original } as DocumentParagraph;
}

it("keeps the reading point inside the same paragraph as translated lines reflow", () => {
  const original = { top: 50, bottom: 300 };
  const translation = { top: 150, bottom: 250 };
  expect(counterpartPosition(175, original, translation)).toBe(200);
  expect(counterpartPosition(200, translation, original)).toBe(175);
  expect(counterpartPosition(490, original, translation)).toBe(250);
  expect(counterpartPosition(-30, original, translation)).toBe(150);
});

it("maps visual columns without highlighting adjacent text from an interleaved PDF stream", () => {
  const left = ["The first experiment", "was repeated in", "three different laboratories."];
  const right = ["Results were measured", "with a carefully", "calibrated reference detector."];
  const runs = left.flatMap((line, i) => [span(line, "left"), span(right[i]!, "right")]);
  const indexed = mapPdfText(runs, [paragraph("a", left.join(" ")), paragraph("b", right.join(" "))]);
  expect(indexed.get("a")).toEqual([runs[0], runs[2], runs[4]]);
  expect(indexed.get("b")).toEqual([runs[1], runs[3], runs[5]]);
  expect(runs.map((run) => run.dataset.anchor)).toEqual(["a", "b", "a", "b", "a", "b"]);
});

it("does not make an ambiguous duplicate column into a spurious link", () => {
  const lines = ["This short experiment", "appears in both", "columns with identical words."];
  const runs = lines.flatMap((line) => [span(line, "left"), span(line, "right")]);
  expect(mapPdfText(runs, [paragraph("a", lines.join(" "))]).size).toBe(0);
});

it("preserves separate repeated phrases and normalizes ligatures and dehyphenated words", () => {
  const runs = [span("Classiﬁ-", "left"), span("cation.", "left"), span("Classification.", "right")];
  const text = "Classification.";
  const mapped = mapPdfText(runs, [paragraph("first", text), paragraph("second", text)]);
  expect(mapped.get("first")).toEqual(runs.slice(0, 2));
  expect(mapped.get("second")).toEqual(runs.slice(2));
});

it("locates a specific bibliography number even with unanchored PDF bracket runs", () => {
  const runs = ["[1] First source. ", "[", "2", "2", "]", " Second source."].map((textContent, i) => ({
    textContent,
    dataset: { anchor: [1, 4].includes(i) ? undefined : "same-paragraph" },
  }));
  const root = {
    dataset: { anchor: "same-paragraph" },
    querySelector: () => null,
    closest: () => ({ querySelectorAll: () => runs }),
  } as unknown as HTMLElement;
  expect(referenceMarker(root, 1)).toBe(runs[0]);
  expect(referenceMarker(root, 22)).toBe(runs[2]);
  expect(referenceMarker(root, 2)).toBeUndefined();
});

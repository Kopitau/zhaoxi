import { citedReferences, referenceParagraph, referenceTarget } from "./citationTarget.ts";
import { describe, expect, it } from "vitest";
import type { DocumentParagraph } from "../../api.ts";
import { firstReadingPoint, hasMargin, isReadingBody, pdfTitleParts } from "./reading.ts";

function row(index: number, fields: Partial<DocumentParagraph> = {}): DocumentParagraph {
  return {
    index, anchor: "anchor-" + index, physicalPage: 1, section: null, kind: "paragraph",
    original: "Body", translation: "", edited: false, role: "background", importance: 1,
    summary: "", points: [], explanation: "", keySentence: "", highlighted: false,
    highlightColor: "yellow", marked: false, note: "", ...fields,
  };
}

describe("PDF title presentation", () => {
  it.each([
    ["Data Selection", "and Calibration", "Data Selection and Calibration"],
    ["数据筛选", "与校准", "数据筛选与校准"],
    ["A Cross-", "Cluster Study", "A Cross-Cluster Study"],
  ])("preserves independent original anchors when displaying %s", (head, tail, section) => {
    const rows = [
      row(0, { kind: "heading", frontMatter: "title", original: head, section }),
      row(1, { kind: "heading", frontMatter: "title-part", original: tail, section }),
      row(2, { kind: "heading", original: "Abstract" }),
    ];
    const parts = pdfTitleParts(rows);
    expect(parts.map((p) => p.text).join("")).toBe(section);
    expect(parts.map((p) => p.paragraph.anchor)).toEqual(["anchor-0", "anchor-1"]);
    expect(parts[1]?.paragraph).toBe(rows[1]);
    expect(parts[1]?.paragraph.original).toBe(tail);
    expect(pdfTitleParts(rows.slice(1))).toEqual([]);
  });

  it("skips metadata for a fresh opening but restores any explicitly saved position", () => {
    const paragraphs = [
      row(0, { kind: "heading", frontMatter: "title" }),
      row(1, { kind: "heading", frontMatter: "title-part" }),
      row(2, { isAuthor: true }),
      row(3, { frontMatter: "affiliation" }),
      row(4, { frontMatter: "resources", original: "Project Website | GitHub Repository" }),
      row(5, { kind: "heading", original: "Abstract" }),
      row(6),
    ];
    const doc = { totalPages: 1, physicalPage: 1, paragraphs };
    expect(firstReadingPoint(doc)).toEqual({ page: 1, anchor: "anchor-6" });
    for (const { anchor } of paragraphs) {
      const saved = { ...doc, locationJson: JSON.stringify({ anchor }) };
      expect(firstReadingPoint(saved)).toEqual({ page: 1, anchor });
    }
    const edited = row(3, { note: "保留这条批注", edited: true, translation: "手改" });
    expect(isReadingBody(edited)).toBe(true);
    expect(hasMargin(edited)).toBe(true);
  });
});

describe("reference navigation", () => {
  const refs = [1, 2, 3, 4, 5].map((index) => ({
    index,
    key: "[" + index + "]",
    physicalPage: 7,
    rawText: "A. Writer. Paper " + index + " with a long title continued on the next page.",
    title: null,
    authors: "A. Writer",
    year: null,
    doi: null,
  }));
  it("keeps citation order and resolves a range with full-width punctuation", () => {
    expect(citedReferences("See [ 4，1–3 ] and [2].", refs).map((r) => r.index)).toEqual([4, 1, 2, 3]);
    expect(citedReferences("[1–9999] and [5]", refs).map((r) => r.index)).toEqual([1, 5]);
  });
  it("finds a split bibliography entry instead of the top of the page or an inline mention", () => {
    const rows = [
      row(0, { physicalPage: 7, original: "See [2] for more details." }),
      row(1, { physicalPage: 7, original: "[1] A. Writer. Paper 1 with a long title" }),
      row(2, { physicalPage: 7, original: "[2] A. Writer. Pa-\nper 2 with a long title" }),
    ];
    const key = referenceTarget(refs[1]!);
    expect(referenceParagraph(7, key, refs, rows)?.anchor).toBe("anchor-2");
    expect(referenceParagraph(8, key, refs, rows)).toBeUndefined();
    expect(referenceParagraph(7, "reference:9", refs, rows)).toBeUndefined();
  });
});

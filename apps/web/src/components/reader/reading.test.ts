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

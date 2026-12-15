import type { PDFPageProxy } from "pdfjs-dist";
import { describe, expect, it } from "vitest";

import type { DocumentParagraph } from "../../api.ts";
import { pdfTables } from "./pdfTables.ts";
import { pdfExcerptRect } from "./pdfText.ts";

function row(index: number, original: string, patch: Partial<DocumentParagraph> = {}): DocumentParagraph {
  return {
    index,
    anchor: `row-${index}`,
    physicalPage: 7,
    section: null,
    kind: "paragraph",
    original,
    translation: "",
    edited: false,
    role: "result",
    importance: 0,
    summary: "",
    points: [],
    explanation: "",
    keySentence: "",
    highlighted: false,
    highlightColor: "",
    marked: false,
    note: "",
    ...patch,
  };
}

describe("PDF table reading", () => {
  const header = row(0, "Method Mean (%)");
  const first = row(1, "Baseline 40.1 36.5");
  const last = row(2, "Variant 41.9 38.1 Table A18. Ablation.", {
    translation: "变体 41.9 38.1 表 A18。消融实验。",
  });

  it("keeps all source anchors and separates only the translated caption from the cells", () => {
    const rows = [header, first, last];
    const tables = pdfTables(rows);
    const table = tables.get(header.anchor);
    expect(tables.size).toBe(rows.length);
    for (const source of rows) expect(tables.get(source.anchor)).toBe(table);
    expect(table?.original).toBe(rows.map((p) => p.original).join("\n"));
    expect(table?.caption).toBe("Table A18. Ablation.");
    expect(table?.translatedCaption).toBe("表 A18。消融实验。");
    expect(table?.translation).toContain("41.9 38.1");
    expect(table?.rows[2]).toBe(last);
  });

  it("leaves a separate caption as its own paragraph regardless of its placement", () => {
    const caption = row(3, "Table 2. Results.");
    const data = row(4, "Baseline 1 2 Variant 3 4");
    for (const paragraphs of [
      [caption, data],
      [data, caption],
    ]) {
      const tables = pdfTables(paragraphs);
      expect(tables.get(data.anchor)?.caption).toBe("");
      expect(tables.has(caption.anchor)).toBe(false);
    }
  });

  it("recognizes a column label extracted as a heading without making it the selected data row", () => {
    const caption = row(10, "Table 2. Comparisons.");
    const heading = row(11, "Method", { kind: "heading" });
    const data = row(12, "Car Bus [6,424] [6,088] Baseline 41.3/57.9 18.2/37.8");
    const table = pdfTables([caption, heading, data]);
    expect(table.get(data.anchor)?.original).toBe(heading.original + "\n" + data.original);
    expect(table.get(heading.anchor)?.primary).toBe(data);
    expect(pdfTables([caption, { ...heading, note: "Keep my note" }, data]).size).toBe(0);
    expect(pdfTables([caption, { ...heading, original: "Results" }, data]).size).toBe(0);
  });

  it("does not hide an annotated or edited row inside another paragraph", () => {
    for (const patch of [{ note: "Review" }, { edited: true }, { marked: true }, { highlighted: true }]) {
      expect(pdfTables([header, { ...first, ...patch }, last]).size).toBe(0);
    }
  });

  it("does not join consecutive pages or use ordinary prose as table rows", () => {
    expect(pdfTables([first, { ...last, physicalPage: 8 }]).size).toBe(0);
    expect(
      pdfTables([row(0, "Results changed from 41.5 to 42.8 on July 4, 2026."), row(1, "Table 3. Results.")])
        .size,
    ).toBe(0);
  });
});

describe("PDF table crop", () => {
  const text = "Original table";
  function pageWithNeighbor(x: number, neighbor: string) {
    return {
      rotate: 0,
      userUnit: 1,
      getViewport: () => ({
        width: 600,
        height: 800,
        convertToViewportPoint: (x: number, y: number) => [x, y],
      }),
      getTextContent: async () => ({
        items: [text, neighbor].map((str, i) => ({
          str,
          transform: [1, 0, 0, 1, i ? x : 100, 80],
          height: 10,
          width: 100,
        })),
      }),
    } as unknown as PDFPageProxy;
  }

  it("stops the padding between adjacent columns", async () => {
    const rect = await pdfExcerptRect(pageWithNeighbor(204, "Second table"), { original: text });
    expect(rect && rect.x + rect.width).toBe(202);
  });

  it("keeps the source text when rows overlap, repeat or cannot be located", async () => {
    expect(await pdfExcerptRect(pageWithNeighbor(160, "Second table"), { original: text })).toBeNull();
    expect(await pdfExcerptRect(pageWithNeighbor(204, text), { original: text })).toBeNull();
    expect(
      await pdfExcerptRect(pageWithNeighbor(204, "Second table"), { original: "Missing label" }),
    ).toBeNull();
  });
});

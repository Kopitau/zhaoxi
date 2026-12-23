import type { PDFPageProxy } from "pdfjs-dist";
import { describe, expect, it } from "vitest";

import type { DocumentParagraph } from "../../api.ts";
import { detectPageVectorTables, pdfFigureExcerptRect } from "./pdfPageRegions.ts";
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

  it("crops a split/reordered KaTeX formula cleanly using surrounding before/after context", async () => {
    const page = {
      rotate: 0,
      userUnit: 1,
      getViewport: () => ({
        width: 600,
        height: 800,
        convertToViewportPoint: (x: number, y: number) => [x, y],
      }),
      getTextContent: async () => ({
        items: [
          { str: "Before prose paragraph explaining the loss.", transform: [1, 0, 0, 1, 60, 120], height: 12, width: 420 },
          { str: "1", transform: [1, 0, 0, 1, 240, 152], height: 10, width: 8 },
          { str: "N", transform: [1, 0, 0, 1, 240, 168], height: 10, width: 10 },
          { str: "L(θ) =", transform: [1, 0, 0, 1, 180, 160], height: 12, width: 52 },
          { str: "(3.1)", transform: [1, 0, 0, 1, 470, 160], height: 10, width: 24 },
          { str: "After prose paragraph defining symbols.", transform: [1, 0, 0, 1, 60, 210], height: 12, width: 400 },
        ],
      }),
    } as unknown as PDFPageProxy;

    const rect = await pdfExcerptRect(
      page,
      { original: "L(θ) =\n1\nN\n(3.1)" },
      {
        kind: "formula",
        rows: ["L(θ) =", "1", "N", "(3.1)"],
        before: "Before prose paragraph explaining the loss.",
        after: "After prose paragraph defining symbols.",
      },
    );
    expect(rect).not.toBeNull();
    expect(rect!.x).toBeLessThanOrEqual(180);
    expect(rect!.x + rect!.width).toBeGreaterThanOrEqual(494);
    expect(rect!.y).toBeGreaterThan(120);
    expect(rect!.y + rect!.height).toBeLessThan(200);
  });

  it("detects text comparison tables, Chinese decimal captions, and captionless vector tables", async () => {
    const caption = row(20, "表 1.2 优化器对比");
    const h = row(21, "名称 特点 适用场景");
    const r1 = row(22, "SGD 简单稳定 大批量训练");
    const r2 = row(23, "Adam 自适应学习率 Transformer 微调");
    const tables = pdfTables([caption, h, r1, r2]);
    expect(tables.get(h.anchor)?.rows.length).toBe(3);
    expect(tables.has(caption.anchor)).toBe(false);

    // Narrative English mention must not become a table caption
    expect(
      pdfTables([row(30, "Table 1 shows the difference between two approaches."), row(31, "A B"), row(32, "C D")]).size,
    ).toBe(0);

    // Captionless HTML/Chrome vector table detected via horizontal + vertical rules
    const vectorPage = {
      rotate: 0,
      userUnit: 1,
      getViewport: () => ({
        width: 600,
        height: 800,
        convertToViewportPoint: (x: number, y: number) => [x, y],
      }),
      getTextContent: async () => ({
        items: [
          { str: "Intro paragraph outside table.", transform: [1, 0, 0, 1, 60, 90], height: 12, width: 300 },
          { str: "指标", transform: [1, 0, 0, 1, 80, 155], height: 11, width: 40 },
          { str: "说明", transform: [1, 0, 0, 1, 260, 155], height: 11, width: 40 },
          { str: "延迟", transform: [1, 0, 0, 1, 80, 195], height: 11, width: 40 },
          { str: "端到端耗时", transform: [1, 0, 0, 1, 260, 195], height: 11, width: 90 },
          { str: "吞吐", transform: [1, 0, 0, 1, 80, 235], height: 11, width: 40 },
          { str: "每秒请求数", transform: [1, 0, 0, 1, 260, 235], height: 11, width: 90 },
        ],
      }),
      getOperatorList: async () => ({
        fnArray: [19, 19, 19, 19, 19, 19],
        argsArray: [
          [70, 130, 440, 1],
          [70, 170, 440, 1],
          [70, 210, 440, 1],
          [70, 250, 440, 1],
          [70, 130, 1, 120],
          [240, 130, 1, 120],
        ],
      }),
    } as unknown as PDFPageProxy;

    const pIntro = row(40, "Intro paragraph outside table.");
    const pHeader = row(41, "指标 说明");
    const pRow1 = row(42, "延迟 端到端耗时");
    const pRow2 = row(43, "吞吐 每秒请求数");
    const found = await detectPageVectorTables(vectorPage, [pIntro, pHeader, pRow1, pRow2], new Set());
    expect(found.has(pIntro.anchor)).toBe(false);
    expect(found.get(pHeader.anchor)?.rows.map((r) => r.anchor)).toEqual(["row-41", "row-42", "row-43"]);
    expect(found.get(pHeader.anchor)?.rect.height).toBeGreaterThanOrEqual(120);
  });

  it("crops a figure region above its caption", async () => {
    const page = {
      rotate: 0,
      userUnit: 1,
      getViewport: () => ({
        width: 600,
        height: 800,
        convertToViewportPoint: (x: number, y: number) => [x, y],
      }),
      getTextContent: async () => ({
        items: [
          { str: "图 1.1 系统结构示意图", transform: [1, 0, 0, 1, 180, 380], height: 11, width: 160 },
        ],
      }),
      getOperatorList: async () => ({
        fnArray: [10, 12, 85, 11],
        argsArray: [[], [320, 0, 0, 180, 120, 160], [], []],
      }),
    } as unknown as PDFPageProxy;

    const rect = await pdfFigureExcerptRect(page, "图 1.1 系统结构示意图");
    expect(rect).not.toBeNull();
    expect(rect!.width).toBeGreaterThanOrEqual(320);
    expect(rect!.height).toBeGreaterThanOrEqual(180);
  });
});

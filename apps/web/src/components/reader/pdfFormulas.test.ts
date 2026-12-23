import { describe, expect, it } from "vitest";
import type { DocumentParagraph } from "../../api.ts";
import { pdfFormulas } from "./pdfFormulas.ts";

function para(index: number, original: string, patch: Partial<DocumentParagraph> = {}): DocumentParagraph {
  return {
    index,
    anchor: `p-${index}`,
    physicalPage: 3,
    section: null,
    kind: "paragraph",
    original,
    translation: "",
    edited: false,
    role: "method",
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

describe("PDF formula grouping", () => {
  it("merges split KaTeX/LaTeX equation fragments into one visual formula group", () => {
    const proseBefore = para(0, "我们定义交叉熵损失函数如下所示，用于衡量模型预测分布的偏差。");
    const f1 = para(1, "L(θ) = -", { kind: "formula" });
    const f2 = para(2, "1");
    const f3 = para(3, "N");
    const f4 = para(4, "∑");
    const f5 = para(5, "i=1");
    const f6 = para(6, "log p_θ(x_i)");
    const f7 = para(7, "(3.12)");
    const proseAfter = para(8, "其中 N 表示训练样本总数，θ 为待优化的模型参数。");

    const groups = pdfFormulas([proseBefore, f1, f2, f3, f4, f5, f6, f7, proseAfter]);
    expect(groups.has(proseBefore.anchor)).toBe(false);
    expect(groups.has(proseAfter.anchor)).toBe(false);

    const group = groups.get(f1.anchor);
    expect(group).toBeDefined();
    expect(group?.primary).toBe(f1);
    expect(group?.rows.map((r) => r.anchor)).toEqual(["p-1", "p-2", "p-3", "p-4", "p-5", "p-6", "p-7"]);
    for (const row of [f1, f2, f3, f4, f5, f6, f7]) {
      expect(groups.get(row.anchor)).toBe(group);
    }
  });

  it("groups a split fraction even when no individual piece was flagged as kind=formula", () => {
    const before = para(0, "According to Bayes theorem, the posterior probability is given by:");
    const lhs = para(1, "P(A | B) =");
    const num = para(2, "P(B | A) P(A)");
    const den = para(3, "P(B)");
    const after = para(4, "This identity plays a central role in probabilistic inference.");

    const groups = pdfFormulas([before, lhs, num, den, after]);
    expect(groups.has(before.anchor)).toBe(false);
    expect(groups.has(after.anchor)).toBe(false);
    const group = groups.get(lhs.anchor);
    expect(group?.rows.map((r) => r.anchor)).toEqual(["p-1", "p-2", "p-3"]);
  });

  it("never merges normal prose, headings, captions, or cross-page fragments", () => {
    const heading = para(0, "3.2 损失函数", { kind: "heading" });
    const p1 = para(1, "x = 1", { physicalPage: 3 });
    const p2 = para(2, "y = 2", { physicalPage: 4 });
    const caption = para(3, "Figure 1: x = 1 comparison.", { physicalPage: 4 });
    const groups = pdfFormulas([heading, p1, p2, caption]);
    expect(groups.has(heading.anchor)).toBe(false);
    expect(groups.has(caption.anchor)).toBe(false);
    expect(groups.get(p1.anchor)).not.toBe(groups.get(p2.anchor));
  });

  it("respects claimed anchors and preserves multiple annotated paragraphs", () => {
    const f1 = para(1, "L(θ) = ∑", { kind: "formula", note: "note 1" });
    const f2 = para(2, "i=1", { note: "note 2" });
    expect(pdfFormulas([f1, f2]).size).toBe(0);

    const f3 = para(3, "y = α x + β", { kind: "formula" });
    expect(pdfFormulas([f3], new Set([f3.anchor])).size).toBe(0);
  });

  it("leaves LaTeX delimited paragraphs untouched for KaTeX rendering", () => {
    const latex = para(0, "$$\\sum_{i=1}^N x_i$$", { kind: "formula" });
    expect(pdfFormulas([latex]).size).toBe(0);
  });
});

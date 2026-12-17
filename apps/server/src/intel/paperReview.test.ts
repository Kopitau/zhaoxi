import { expect, it } from "vitest";
import { PAPER_INPUT_LIMIT, paperMaterial, reviewBullets } from "./paperReview.ts";
import { isPaperItem, paperSource } from "../../../../packages/research-library/src/paperDigest.ts";

it("preserves page references and distinguishes incomplete material from a full paper", () => {
  expect(paperMaterial([], "").scope).toBe("listing");
  expect(paperMaterial(["title"], "abstract")).toEqual({ scope: "excerpt", text: "abstract" });
  const page = "evidence ".repeat(500);
  expect(paperMaterial([page, page], "").scope).toBe("paper");
  expect(paperMaterial([page, ""], "").scope).toBe("sample");
  const long = paperMaterial(Array(30).fill(page), "");
  expect(long.scope).toBe("paper");
  expect(long.text.length).toBeGreaterThan(130000);
  expect(long.text).toContain("[p.30]");
  const sample = paperMaterial(Array(105).fill(page), "");
  expect(sample.scope).toBe("sample");
  expect(sample.text.length).toBeLessThanOrEqual(PAPER_INPUT_LIMIT);
  expect(sample.text).toContain("[p.105]");
});

it("requires full reviews to explain the method, evaluation and ideas within the reading budget", () => {
  const part = "训练细节与对照条件。".repeat(13);
  const row = {
    lead: "提出方法改进训练。",
    problem: part,
    method: part,
    design: part,
    results: part,
    contribution: part,
    critique: part,
    ideas: part,
    evidence: "图 1 展示流程",
  };
  const digest = reviewBullets(row, "paper", "zh-CN")!;
  expect(
    reviewBullets(
      { ...row, evidence: "图 1 展示流程。".repeat(60), results: part.repeat(3) },
      "paper",
      "zh-CN",
    ),
  ).not.toBeNull();
  expect(paperSource(digest)).toBe("paper");
  expect(reviewBullets(row, "paper", "zh-CN", "Figure 2. Method")!.join("")).not.toContain("图 1 展示流程");
  expect(digest[0]).toBe(row.lead);
  expect(digest.at(-2)).toContain("图表与证据");
  expect(digest.at(-1)).toContain("仅文字解读");
  const pages = [{ page: 3, jpeg: "test" }];
  const source = "[p.3] Figure 1: Accuracy\n[p.4] Table 1: Results";
  const visual = [
    { page: 4, ref: "Table 1", note: "图片没有提供给模型" },
    { page: 3, ref: "Table 1", note: "页码不对" },
    { page: 3, ref: "Figure 1", note: "折线在第五轮出现下降，与结论不一致。" },
  ];
  const reviewed = reviewBullets({ ...row, lead: "准确率达99%。", visual }, "paper", "zh-CN", source, pages)!;
  expect(reviewed.at(-1)).toContain("Figure 1 · p.3");
  expect(reviewed.at(-1)).not.toContain("Table 1");
  expect(reviewed[0]).toContain("图文差异待核实");
  expect(reviewed[0]).not.toContain("99%");
  expect(reviewBullets({ ...row, visual: [] }, "paper", "zh-CN", source, pages)?.at(-1)).toContain("未发现");
  expect(reviewBullets({ ...row, visual }, "paper", "zh-CN", source)?.at(-1)).toContain("仅文字解读");
  expect(reviewBullets({ ...row, method: null }, "paper", "zh-CN")).toBeNull();
  expect(reviewBullets({ ...row, design: null, results: null }, "paper", "zh-CN")).toBeNull();
  expect(reviewBullets(row, "excerpt", "zh-CN")!.join("")).not.toContain("图 1");
});

it("includes HF daily papers without processing model repositories as papers", () => {
  expect(isPaperItem({ category: "hf", url: "https://arxiv.org/abs/2612.12345v2" })).toBe(true);
  expect(isPaperItem({ category: "hf", url: "https://huggingface.co/org/model" })).toBe(false);
});

it("selects captioned pages across the paper including appendices", async () => {
  const { visualPages } = await import("../reading/paperVision.ts");
  expect(
    visualPages(["intro", "Figure 1: example", "See Table 3.", "Table 2. Results", "图 3：举例"]),
  ).toEqual([2, 4, 5]);
  const large = visualPages(Array(50).fill("Table 1: Results"));
  expect(large).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(visualPages(Array(30).fill("plain"))).toHaveLength(30);
  expect(large.at(-1)).toBe(50);
});

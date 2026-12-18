import { expect, it } from "vitest";
import { readingState } from "./intelReadiness.ts";

const paper = { category: "paper" as const, url: null, digestBullets: ["旧摘要"] };
const text = "对照实验的条件、误差来源和适用边界。".repeat(12);
const review = ["摘要", "研究问题 · 论文正文｜问题", "方法与原理｜" + text, "关键结果｜" + text,
  "独立评价｜" + text, "研究启发｜" + text];

it("never treats RSS snippets, headings alone or source-only reviews as completed", () => {
  expect(readingState(paper).summary).toBe(false);
  for (const [source, summary] of [["仅据摘录", false], ["仅有题录", false], ["论文正文", true], ["正文选段", true]] as const) {
    expect(readingState({ ...paper, digestBullets: ["摘要", "研究问题 · " + source + "｜问题", ...review.slice(2)] }).summary).toBe(summary);
  }
  expect(readingState({ ...paper, category: "hf", url: "https://huggingface.co/papers/2601.12345" }).summary).toBe(false);
  expect(readingState({ ...paper, category: "blog", digestBullets: ["Qwen 发布模型", "摘要截断"] }).summary).toBe(false);
  expect(readingState({ ...paper, digestBullets: review.slice(0, 2) }).summary).toBe(false);
  expect(readingState({ ...paper, category: "blog", digestBullets: [
    "导读", "核心问题 · 文章正文｜问题", "技术方案｜" + text, "证据与结果｜" + text, "独立评价｜" + text, "实践启发｜" + text,
  ] }).summary).toBe(true);
});

it("allows simultaneous summary and translation while excluding incomplete translations", () => {
  const article = { ...paper, digestBullets: review };
  const progress = { translated: 2, total: 3, complete: false };
  expect(readingState({ ...article, translationProgress: progress })).toMatchObject({
    summary: true, translated: false, translation: "已译 2/3 段",
  });
  expect(readingState({ ...article, translationProgress: { ...progress, translated: 3 } }).translated).toBe(false);
  expect(readingState({ ...article, translationProgress: { ...progress, translated: 3, complete: true } }))
    .toMatchObject({ summary: true, translated: true });
});

import { expect, it } from "vitest";
import { readingState } from "./intelReadiness.ts";

it("distinguishes a completed paper review from a legacy abstract and listing", () => {
  const paper = { category: "paper" as const, url: null, digestBullets: ["旧摘要"] };
  expect(readingState(paper).summary).toBe(false);
  for (const [source, summary] of [["仅据摘录", false], ["仅有题录", false], ["论文正文", true], ["正文选段", true]] as const) {
    expect(readingState({ ...paper, digestBullets: ["摘要", "研究问题 · " + source + "｜问题"] }).summary).toBe(summary);
  }
  expect(readingState({ ...paper, category: "hf", url: "https://huggingface.co/papers/2601.12345" }).summary).toBe(false);
  expect(readingState({ ...paper, category: "blog" }).summary).toBe(true);
});

it("allows simultaneous summary and translation while excluding incomplete translations", () => {
  const article = { category: "blog" as const, url: null, digestBullets: ["摘要"] };
  const progress = { translated: 2, total: 3, complete: false };
  expect(readingState({ ...article, translationProgress: progress })).toMatchObject({
    summary: true, translated: false, translation: "已译 2/3 段",
  });
  expect(readingState({ ...article, translationProgress: { ...progress, translated: 3 } }).translated).toBe(false);
  expect(readingState({ ...article, translationProgress: { ...progress, translated: 3, complete: true } }))
    .toMatchObject({ summary: true, translated: true });
});

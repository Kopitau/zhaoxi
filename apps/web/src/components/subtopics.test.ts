import { expect, it } from "vitest";
import { groups, groupsFor, normalizeTerm, termPredicate } from "./subtopics.ts";

it("narrows a broad subject without changing its original labels", () => {
  expect(groups).toHaveLength(7);
  expect(groupsFor("RL / Post-Training")[0]?.topics).toHaveProperty("GRPO");
  expect(groupsFor("具身智能、触觉与机器人学习")).toHaveLength(1);
  expect(groupsFor("custom")).toHaveLength(7);
  expect(termPredicate("偏好优化")(normalizeTerm("uses dpo and RLHF"))).toBe(true);
  expect(termPredicate("DPO")(normalizeTerm("endpoint"))).toBe(false);
  expect(termPredicate("JEPA")(normalizeTerm("Joint-Embedding Predictive Architecture"))).toBe(true);
  expect(termPredicate("控制 jepa")(normalizeTerm("新控制方法 · A²-JEPA"))).toBe(true);
  expect(termPredicate("控制 jepa")(normalizeTerm("A²-JEPA"))).toBe(false);
  expect(termPredicate("KV Cache")(normalizeTerm("kv–cache"))).toBe(true);
  expect(termPredicate("a(b*")(normalizeTerm("a(b*"))).toBe(true);
});

import { keywordChoices, paperTerms, subtopicText, suggestedCategories } from "./subtopics.ts";
it("uses source evidence for papers and existing analyses only for non-paper material", () => {
  const paper = {
    category: "paper" as const,
    title: "生成解读提到 GRPO",
    originalTitle: "Original method",
    url: null,
    rawExcerpt: "Keywords: JEPA, World Models · Topic: Learning · Abstract: Controls",
    whyItMatters: "GRPO",
    digestBullets: ["GRPO"],
  };
  expect(paperTerms(paper)).toEqual({ source: "论文关键词", words: ["JEPA", "World Models"] });
  expect(termPredicate("JEPA")(subtopicText(paper))).toBe(true);
  expect(termPredicate("GRPO")(subtopicText(paper))).toBe(false);
  expect(termPredicate("GRPO")(subtopicText({ ...paper, category: "blog" }))).toBe(true);
  expect(
    paperTerms({
      ...paper,
      category: "hf",
      url: "https://arxiv.org/abs/2612.28528",
      rawExcerpt: "ICLR · Topic: World Models · Abstract: text",
    })?.source,
  ).toBe("会议主题");
  expect(keywordChoices([{ ...paper, rawExcerpt: "", originalTitle: "A^2-JEPA" }])[0]?.source).toBe(
    "原题术语",
  );
  expect(suggestedCategories("book", "GRPO 与偏好优化")).toContain("GRPO");
  expect(suggestedCategories("paper", "GRPO 与偏好优化")).toEqual([]);
});

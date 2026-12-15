import { describe, expect, it } from "vitest";
import { hasOnlyListing } from "./intelPresentation.ts";

describe("presenting public-feed evidence", () => {
  it("distinguishes link counters from material the reader can evaluate", () => {
    const feed =
      "Article URL: https://example.invalid/one\nComments URL: https://example.invalid/2\nPoints: 32\nComments: 1";
    expect(hasOnlyListing({ digestBullets: ["讨论一项证明"], rawExcerpt: feed })).toBe(true);
    expect(hasOnlyListing({ digestBullets: ["公开信息仅包含链接与平台热度。"], rawExcerpt: "brief" })).toBe(
      true,
    );
    expect(
      hasOnlyListing({ digestBullets: ["实验条件见图表"], rawExcerpt: feed + "\nA paper summary." }),
    ).toBe(false);
    expect(hasOnlyListing({ digestBullets: ["实验只使用一种光源。"], rawExcerpt: "" })).toBe(false);
  });
});

import { evidenceKeys, sourceKind } from "./intelPresentation.ts";
it("links only explicit identifiers and keeps model, repository, and report kinds distinct", () => {
  const base = { title: "A model", category: "blog" as const, originalTitle: null, rawExcerpt: "" };
  const repo = {
    ...base,
    url: "https://github.com/Org/Project",
    rawExcerpt: "Companion to arXiv:2610.12345v2",
  };
  const paper = {
    ...base,
    url: "https://arxiv.org/pdf/2610.12345.pdf",
    rawExcerpt: "See https://github.com/org/project/tree/main",
  };
  expect(evidenceKeys(repo)).toEqual(evidenceKeys(paper));
  expect([
    ...evidenceKeys({
      ...base,
      url: "https://example.org/blog",
      rawExcerpt: "Same model without any shared URL",
    }),
  ]).toEqual([]);
  expect(sourceKind(repo)).toEqual("code");
  expect(sourceKind({ ...base, url: "https://huggingface.co/Org/Model" })).toEqual("model");
  expect(sourceKind({ ...base, url: "https://huggingface.co/blog/research" })).toEqual("blog");
  expect(sourceKind({ ...base, url: "https://example.org/blog", title: "A technical report" })).toEqual(
    "report",
  );
});

import { sourceFeedback } from "./intelPresentation.ts";
it("suggests a change only after repeated explicit dismissals and never counts duplicates", () => {
  const portal = { id: "one", name: "Source", enabled: true };
  const item = {
    id: "a",
    portalId: portal.id,
    dismissed: true,
    filteredOut: false,
    url: null,
    fetchedAt: "2026-04-02",
  };
  const rows = [item, item, { ...item, id: "b" }, { ...item, id: "c", filteredOut: true }];
  expect(sourceFeedback(rows, [portal])).toEqual([]);
  rows.push({ ...item, id: "d" });
  expect(sourceFeedback(rows, [portal])).toEqual([{ id: "one", name: "Source", count: 3, total: 3 }]);
  expect(sourceFeedback(rows, [{ ...portal, enabled: false }])).toEqual([]);
});

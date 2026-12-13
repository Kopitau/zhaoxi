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

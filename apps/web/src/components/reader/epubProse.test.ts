import { it, expect } from "vitest";
import { epubProse } from "./epubProse.ts";
it("keeps inline typography in a single sentence without changing code or verse", () => {
  expect(epubProse("表达式F\n =ma\n 的含义是什么？")).toBe("表达式 F = ma 的含义是什么？");
  expect(epubProse("这是较长的一段正文。".repeat(6) + "接着说一段\n 内容。")).toContain("接着说一段内容。");
  for (const s of [
    "秋月照松间\n清泉映石上",
    "| x | y |\n| --- | --- |",
    "![图](epub-asset://x.jpg)",
    "$$\nx = 1\n$$",
  ])
    expect(epubProse(s)).toBe(s);
});

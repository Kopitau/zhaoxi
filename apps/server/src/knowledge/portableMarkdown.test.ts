import { expect, it } from "vitest";
import { portableMarkdown } from "./portableMarkdown.ts";

it("rewrites actual relative links, images and quoted sources in an offline vault", () => {
  const input = [
    "# 导言",
    "![图](../图片.png) [附录](../后续.md#词表) [材料](#source-1) [已移除](#source-2)",
    "![引用图][plot]",
    "[plot]: ../图片.png",
    "![远程](https://example.invalid/cover.png)",
    "`[附录](../后续.md#词表)`",
    "~~~txt\n![图](../图片.png)\n~~~",
  ].join("\n\n");
  const result = portableMarkdown(input, {
    from: "attachments/1-text.md",
    document: "章/前言.md",
    sourceLinks: true,
    sources: new Map([[1, { file: "attachments/example.wav", fragment: "#t=5" }]]),
    destinations: new Map([
      ["图片.png", "attachments/data.png"],
      ["后续.md", "attachments/2-text.md"],
    ]),
  });
  expect(result).toContain("![图](data.png) [附录](2-text.md#词表) [材料](example.wav#t=5)");
  expect(result).toContain("![引用图](data.png)");
  expect(result).toContain("已移除（未包含出处）");
  expect(result).not.toContain("![远程]");
  expect(result).toContain("`[附录](../后续.md#词表)`");
  expect(result).toContain("~~~txt\n![图](../图片.png)\n~~~");
});

it("preserves nested image destinations and footnotes without dangling paths or remote requests", () => {
  const doc = [
    "[![文献][pic]][target]",
    "[![封面][remote]](https://reader.invalid/)",
    "正文[^1] 与 $[x](missing.md)$",
    "[^1]: [附录][target]",
    "[pic]: ../图.png",
    "[pic]: ../重名.png",
    "[target]: ../文档.md#章节",
    "[remote]: https://example.invalid/cover.png",
  ].join("\n\n");
  const out = portableMarkdown(doc, {
    from: "attachments/main.md",
    document: "书/笔记.md",
    sourceLinks: false,
    sources: new Map(),
    destinations: new Map([
      ["图.png", "attachments/fig.png"],
      ["文档.md", "attachments/next.md"],
    ]),
  });
  expect(out).toContain("[![文献](fig.png)](next.md#章节)");
  expect(out).toContain("[封面（外部图片）](https://reader.invalid/)");
  expect(out).toContain("正文[^1] 与 $[x](missing.md)$");
  expect(out).toContain("[^1]: [附录](next.md#章节)");
  expect(out).not.toContain("../");
  expect(out).not.toContain("![封面]");
});

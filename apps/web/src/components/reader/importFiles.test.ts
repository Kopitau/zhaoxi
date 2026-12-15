import { it, expect } from "vitest";
import { imageReferences } from "./importFiles.ts";

it("imports only the images the Markdown reader displays using the first definition", () => {
  const body = [
    "[![图][pic]](next.md)",
    "[pic]: ../一.png",
    "[pic]: ../未使用.png",
    "$![公式](未使用.png)$",
    "![页内](./插图.webp)",
    "![外部](https://example.invalid/pic.jpg)",
    "![无权](../../private.png)",
    "`![代码](未使用.png)`",
  ].join("\n\n");
  expect(imageReferences(body, "章节/笔记.md").sort()).toEqual(["一.png", "章节/插图.webp"]);
});

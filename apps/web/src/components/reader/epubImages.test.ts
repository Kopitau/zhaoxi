import { describe, expect, it } from "vitest";
import { captionInText, followsIllustration, epubImageParts, epubTextLabel } from "./epubImages.ts";

describe("EPUB image display", () => {
  it("decodes the stored path once and requests an archive path on the same origin", () => {
    const source = "图文 ![示意图](epub-asset://OPS/%E5%9B%BE%20%281%29%23a%2Bb.png) 后文";
    const [before, image, after] = epubImageParts("test/book", source);
    expect(before).toBe("图文 ");
    expect(after).toBe(" 后文");
    expect(typeof image).toBe("object");
    if (!image || typeof image === "string") throw Error("Missing book image");
    const url = new URL(image.src, "http://localhost");
    expect(url.origin).toBe("http://localhost");
    expect(url.pathname).toBe("/api/library/entries/test%2Fbook/epub-image");
    expect(url.searchParams.get("path")).toBe("OPS/图 (1)#a+b.png");
    expect(image.caption).toBe("示意图");
    expect(epubTextLabel(source)).toBe("图文 示意图 后文");
  });

  it("accepts legacy parentheses and keeps paths out of quotes, including missing captions", () => {
    const source = "![](epub-asset://OPS/images/plate(9).jpg)\n![图一](epub-asset://OPS/page.png)";
    expect(epubImageParts("id", source).filter((part) => typeof part !== "string")).toHaveLength(2);
    expect(epubTextLabel(source)).toBe("插图\n图一");
    expect(epubTextLabel("epub-asset://OPS/images/partial")).toBe("插图");
  });

  it("does not request malformed, absolute, escaping or remote image paths", () => {
    for (const path of [
      "OPS/%FF.png",
      "/outside.png",
      "OPS/%2e%2e/out.png",
      "OPS\\bad.png",
      "https://example.invalid/remote.png",
    ]) {
      expect(epubImageParts("book", `![插图](epub-asset://${path})`)).toEqual(["插图"]);
    }
  });
});

it("renders a physical figure caption once without losing distinct descriptions or anchors", () => {
  expect(captionInText("图 2.3", "图　２．３。")).toBe("same");
  expect(captionInText("图 2.3", "图2.3　静电场示意图")).toBe("prefix");
  expect(captionInText("Figure 2.3", "Figure 2.3. – Experimental data")).toBe("prefix");
  for (const text of ["图 2.30", "图2.3.1", "图 23", "如图2.3所示", "![图2.3](epub-asset://x.jpg)"])
    expect(captionInText("图2.3", text)).toBeNull();
  expect(captionInText("波", "波的传播")).toBeNull();
  expect(followsIllustration("![图2.3](epub-asset://a.jpg)", "图 2.3")).toBe(true);
  expect(followsIllustration("![图2.3](epub-asset://a.jpg) 后面的句子", "图 2.3")).toBe(false);
});

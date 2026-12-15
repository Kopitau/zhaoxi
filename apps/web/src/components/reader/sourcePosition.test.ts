import { expect, it } from "vitest";
import { recoverSourcePosition, sourcePosition } from "./sourcePosition.ts";

const row = (anchor: string, original: string, physicalPage = 1) => ({ anchor, original, physicalPage });

it("uses raw Markdown offsets in reading order, including repeated paragraphs and non-BMP text", () => {
  const body = "# 光学 📐\n\n观测数据。\n\n参考文献\n\n观测数据。";
  const doc = {
    entry: { kind: "web", body, revision: 2 },
    paragraphs: [
      row("heading", "光学 📐"),
      row("a", "观测数据。"),
      row("compacted", "Text not present"),
      row("b", "观测数据。"),
    ],
  };
  expect(sourcePosition(doc, 1, "a")).toMatchObject({ offset: body.indexOf("观测数据") });
  expect(sourcePosition(doc, 1, "compacted")).toBeUndefined();
  const where = sourcePosition(doc, 1, "b")!;
  expect(where).toEqual({ offset: body.lastIndexOf("观测数据"), offsetRevision: 2 });
  expect(recoverSourcePosition(doc, where)).toEqual({ page: 1, anchor: "b" });
  expect(recoverSourcePosition(doc, { offset: body.lastIndexOf("观测数据") + 2 })).toEqual({
    page: 1,
    anchor: "b",
  });
  expect(recoverSourcePosition(doc, { ...where, offsetRevision: 1 })).toBeUndefined();
  expect(recoverSourcePosition(doc, { offset: 1e9 })).toBeUndefined();
  expect(sourcePosition({ ...doc, entry: { kind: "wechat", body, revision: 2 } }, 1, "b")).toEqual(where);
});

it("uses the real EPUB spine slot and resolves a chapter fraction when a saved anchor vanished", () => {
  const cfi = "epubcfi(/6/8!)";
  const doc = {
    entry: { kind: "epub" },
    sections: [
      { startPage: 1, cfi: "epubcfi(/6/2!)" },
      { startPage: 2, cfi },
    ],
    paragraphs: [row("a", "book"), row("b", "chapter", 2), row("c", "content", 2), row("d", "closing", 2)],
  };
  const saved = sourcePosition(doc, 2, "c")!;
  expect(saved).toMatchObject({ cfi, progression: 7.5 / 21 });
  expect(recoverSourcePosition(doc, saved)).toEqual({ page: 2, anchor: "c" });
  expect(recoverSourcePosition(doc, { cfi, progression: 1 })).toEqual({ page: 2, anchor: "d" });
  expect(recoverSourcePosition(doc, { cfi: "epubcfi(/6/4!)", progression: 0 })).toBeUndefined();
  expect(recoverSourcePosition(doc, { cfi, progression: Infinity })).toBeUndefined();
  expect(sourcePosition({ ...doc, sections: [] }, 2, "c")).toBeUndefined();
  expect(sourcePosition({ ...doc, entry: { kind: "pdf" } }, 2, "c")).toBeUndefined();
});

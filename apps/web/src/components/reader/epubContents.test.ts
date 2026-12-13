import { describe, expect, it } from "vitest";
import type { DocumentSection } from "../../api.ts";
import {
  bookDestinations,
  bookHeadingTails,
  printedContents,
  bookVolumes,
  filterBookSections,
  isContentsTitle,
} from "./epubContents.ts";

function section(startPage: number, title: string): DocumentSection {
  return {
    id: "section-" + startPage,
    index: startPage - 1,
    title,
    startPage,
    endPage: startPage,
    startParagraph: startPage - 1,
    estimatedMinutes: 1,
  };
}
const sections = [
  section(1, "总目录"),
  section(2, "Cover"),
  section(3, "第一卷"),
  section(4, "目录"),
  section(5, "前言"),
  section(6, "第12章 水波"),
  section(7, "Cover"),
  section(8, "第二卷"),
  section(9, "目录"),
  section(10, "前言"),
  section(11, "第十二章 光波"),
  section(12, "第2章 引言"),
  section(13, "第120章 饱和"),
];
const volumes = bookVolumes(sections);
const headings = sections.map((s) => ({
  anchor: "h" + s.startPage,
  physicalPage: s.startPage,
  kind: "heading" as const,
  original: s.title,
}));
const row = (page: number, text: string) => ({
  anchor: "row" + page + text,
  physicalPage: page,
  kind: "paragraph" as const,
  original: text,
});

describe("EPUB contents", () => {
  it("prefers the requested chapter of this volume to the identically numbered spine slot", () => {
    for (const query of ["12", "第１２章", "第十二章", "Chapter 12"]) {
      expect(filterBookSections(sections, query, 9, volumes).map((s) => s.startPage)).toEqual([11, 6]);
      expect(filterBookSections(sections, query, 4, volumes)[0]?.startPage).toBe(6);
    }
    expect(filterBookSections(sections, "5", 9, volumes)[0]?.startPage).toBe(5);
    expect(filterBookSections(sections, "前言", 10, volumes).map((s) => s.startPage)).toEqual([10, 5]);
  });
  it("navigates the original source link even when a different volume has the same title", () => {
    const link = row(4, "前言");
    const links = bookDestinations(sections, [...headings, link], 4, [{ text: "前 言", targetPage: 10 }]);
    expect(links.get(link.anchor)?.[0]?.destination).toEqual({ page: 10, anchor: "h10", chapter: true });
  });
  it("follows a return-to-contents link to the original section start", () => {
    const back = row(4, "返回总目录");
    const links = bookDestinations(sections, [...headings, back], 4, [
      { text: back.original, targetPage: 1 },
    ]);
    expect(links.get(back.anchor)?.[0]?.destination?.anchor).toBe("h1");
  });
  it("uses an exact subheading in the destination and leaves ambiguous text unlinked", () => {
    const link = row(4, "波的传播");
    const target = { ...headings[5]!, original: "波 的 传 播", anchor: "existing-heading" };
    const rows = [...headings, link, target];
    const raw = [{ text: link.original, targetPage: 6 }];
    expect(bookDestinations(sections, rows, 4, raw).get(link.anchor)?.[0]?.destination?.anchor).toBe(
      "existing-heading",
    );
    expect(bookDestinations(sections, [...rows, { ...target, anchor: "duplicate" }], 4, raw).size).toBe(0);
    expect(
      bookDestinations(sections, rows, 4, [...raw, { text: link.original, targetPage: 11 }]).size,
    ).toBe(0);
    expect(bookDestinations(sections, rows, 4, [{ text: link.original, targetPage: 99 }]).size).toBe(0);
  });
  it("restricts text-only fallback to unique exact labels within a volume", () => {
    const first = row(4, "前言"),
      other = row(9, "前言"),
      global = row(1, "前言");
    const rows = [...headings, first, other, global, row(4, "第12章"), row(4, "第十二章 光波")];
    expect(printedContents(sections, rows, 4).size).toBe(1);
    expect(printedContents(sections, rows, 4).get(first.anchor)?.[0]?.destination?.page).toBe(5);
    expect(printedContents(sections, rows, 9).get(other.anchor)?.[0]?.destination?.page).toBe(10);
    expect(printedContents(sections, rows, 1).has(global.anchor)).toBe(false);
  });
  it("links paper TOC lines separately without changing the stored anchor or jumping to the print page", () => {
    const source = row(4, "- 第 12 章 水波 …… (310)\n12.1 波的传播 — 312\n未收录的小节 …… 313");
    const target = { ...headings[5]!, anchor: "sub", original: "12.1 波的传播" };
    const links = printedContents(sections, [...headings, source, target], 4);
    const lines = links.get(source.anchor);
    expect(lines?.map((l) => l.destination?.anchor)).toEqual(["h6", "sub", undefined]);
    expect(lines?.slice(0, 2).map((l) => l.printedPage)).toEqual(["310", "312"]);
    expect(lines?.[2]?.text).toContain("未收录");
    expect(links.size).toBe(1);
  });
  it("joins a heading split by inline typography only if the full source label agrees", () => {
    const link = row(4, "§12-1　变量 x 的变化");
    const head = { ...headings[5]!, anchor: "start", original: "§12-1　变量 x" };
    const tail = row(6, "的变化");
    const links = [{ text: link.original, targetPage: 6 }];
    const all = [...headings, link, head, tail];
    expect(bookDestinations(sections, all, 4, links).get(link.anchor)?.[0]?.destination?.anchor).toBe(
      "start",
    );
    expect([...bookHeadingTails(sections, all)]).toEqual([tail.anchor]);
    expect(bookHeadingTails(sections, [...all.slice(0, -1), { ...tail, note: "保留我的笔记" }]).size).toBe(
      0,
    );
    for (const other of [
      { ...tail, physicalPage: 7 },
      { ...tail, original: "无关文字" },
    ]) {
      const rows = [...all.slice(0, -1), other];
      expect(bookHeadingTails(sections, rows).size).toBe(0);
      expect(
        bookDestinations(sections, rows, 4, links).get(link.anchor)?.[0]?.destination?.anchor,
      ).toBeUndefined();
    }
  });

  it("finds exactly one destination even if only the printed label marks inline math", () => {
    const link = row(4, "4.4.1 自旋 $1/2$ …… 146");
    const title = { ...headings[5]!, anchor: "spin", original: "4.4.1 自旋 1/2" };
    const rows = [...headings, link, title];
    const lines = printedContents(sections, rows, 4).get(link.anchor);
    expect(lines?.[0]).toMatchObject({
      text: "4.4.1 自旋 $1/2$",
      printedPage: "146",
      destination: { anchor: "spin" },
    });
    expect(
      printedContents(
        sections,
        [...rows, { ...title, anchor: "other", original: "4.4.1 自旋 \\(1/2\\)" }],
        4,
      ).size,
    ).toBe(0);
  });

  it("accepts a leading printed page but not duplicate subsection headings", () => {
    const source = row(4, "- 042 12.1 波的传播");
    const target = { ...headings[5]!, anchor: "sub", original: "12.1 波的传播" };
    expect(
      printedContents(sections, [...headings, source, target], 4).get(source.anchor)?.[0]?.destination
        ?.anchor,
    ).toBe("sub");
    expect(
      printedContents(sections, [...headings, source, target, { ...target, anchor: "other" }], 4).size,
    ).toBe(0);
  });
  it("does not treat ordinary prose as a contents page", () => {
    for (const title of ["总目录", "目录", "Table of Contents", "目次", "第三卷 目录"])
      expect(isContentsTitle(title)).toBe(true);
    for (const title of ["目录结构与语义", "序言", "正文", "Contents of this paper"])
      expect(isContentsTitle(title)).toBe(false);
  });
});

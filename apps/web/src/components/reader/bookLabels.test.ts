import { describe, expect, it } from "vitest";
import {
  applyEntryRole,
  displayCategoryTags,
  explicitEntryRole,
  resolveEntryRole,
} from "../../../../../packages/research-library/src/entryTags.ts";
import {
  binding,
  editableBookTags,
  editableCategoryTags,
  mergeBookTags,
  mergeCategoryTags,
  shortBookTitle,
} from "./bookLabels.ts";

describe("book labels", () => {
  it("preserves the source layout when editing user tags without exposing internal flags", () => {
    const tags = ["vps-sync", "vps-layout-2", "vps-paper", "vps-bilingual", "感知", "动力学"];
    expect(editableBookTags(tags)).toBe("感知，动力学");
    expect(mergeBookTags(tags, "静电，电磁学、静电")).toEqual([...tags.slice(0, 4), "静电", "电磁学"]);
    expect(mergeBookTags(tags, "")).toEqual(tags.slice(0, 4));
    expect(editableBookTags(["vps-paper", "其他"])).toBe("vps-paper，其他");
  });
  it("keeps ordinary subtitles, shortens retail bundle labels and gives stable spine colors", () => {
    const subtitle = "动力学：在机器人控制中应用拉格朗日方法的实用研究手册";
    expect(shortBookTitle(subtitle)).toBe(subtitle);
    expect(shortBookTitle("典藏版：大学物理（套装全5册）：大学物理学系列新版本")).toBe("大学物理");
    expect(binding(subtitle)).toBe(binding(subtitle));
    expect(
      new Set(Array.from({ length: 16 }, (_, i) => binding("教材第" + i + "册"))).size,
    ).toBeGreaterThan(3);
  });
  it("lets Markdown and PDF entries switch freely between book, paper and note roles while keeping categories", () => {
    const mdBookTags = applyEntryRole(["md", "markdown", "强化学习"], "book");
    expect(explicitEntryRole(mdBookTags)).toBe("book");
    expect(resolveEntryRole({ kind: "note", tags: mdBookTags })).toBe("book");
    expect(editableCategoryTags(mdBookTags)).toBe("强化学习");
    expect(displayCategoryTags(mdBookTags)).toEqual(["强化学习"]);

    const updatedMd = mergeCategoryTags(mdBookTags, "强化学习，教材");
    expect(explicitEntryRole(updatedMd)).toBe("book");
    expect(updatedMd).toContain("markdown");
    expect(displayCategoryTags(updatedMd)).toEqual(["强化学习", "教材"]);

    const pdfAsBook = mergeCategoryTags(["pdf", "paper"], "数学基础", "book");
    expect(resolveEntryRole({ kind: "pdf", tags: pdfAsBook })).toBe("book");
    expect(pdfAsBook).not.toContain("paper");
    expect(pdfAsBook).toContain("pdf");
    expect(displayCategoryTags(pdfAsBook)).toEqual(["数学基础"]);

    const pdfAuto = mergeCategoryTags(pdfAsBook, "数学基础", "auto");
    expect(explicitEntryRole(pdfAuto)).toBeNull();
    expect(resolveEntryRole({ kind: "pdf", tags: pdfAuto })).toBe("paper");
  });
});

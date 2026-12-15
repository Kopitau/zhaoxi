import { expect, it } from "vitest";
import { bookLabelMatches, chapterPosition, indexChapters, parseChapterPositions } from "./bookReading.ts";

const rows = [1, 1, 3, 3, 3].map((physicalPage, i) => ({
  physicalPage,
  anchor: "p" + i,
  original: "Paragraph " + i,
  kind: "paragraph" as const,
}));

it("indexes chapter positions independently of missing or empty chapters", () => {
  const { byPage, progress } = indexChapters(rows);
  expect(byPage.get(1)).toEqual(rows.slice(0, 2));
  expect(byPage.has(2)).toBe(false);
  expect(progress.get("p2")).toEqual({ index: 1, count: 3 });
  expect(progress.get("p4")).toEqual({ index: 3, count: 3 });
});

it("never resumes a stale anchor in another chapter or opens an invalid saved position", () => {
  const byAnchor = new Map(rows.map((row) => [row.anchor, row]));
  const positions = parseChapterPositions('[[1,"p1"],[2,"p1"],[3,"gone"],[4,null],false,[-1,"p0"]]');
  expect(chapterPosition(positions, 1, byAnchor)).toBe("p1");
  expect(chapterPosition(positions, 2, byAnchor)).toBeUndefined();
  expect(chapterPosition(positions, 3, byAnchor)).toBeUndefined();
  expect(positions.size).toBe(3);
  expect(parseChapterPositions("broken").size).toBe(0);
  expect(parseChapterPositions("{}").size).toBe(0);
});

it("suppresses only a matching title, without losing body prose", () => {
  expect(bookLabelMatches("## Chapter　２", "Chapter 2")).toBe(true);
  expect(bookLabelMatches("Example begins here.", "Example")).toBe(false);
});

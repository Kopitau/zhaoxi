import { useCallback, useEffect, useRef } from "react";
import type { DocumentParagraph } from "../../api.ts";
import type { ReadingPoint } from "./reading.ts";

type BookRow = Pick<DocumentParagraph, "anchor" | "physicalPage" | "kind" | "original">;

export function indexChapters<T extends BookRow>(paragraphs: readonly T[]) {
  const byPage = new Map<number, T[]>();
  const progress = new Map<string, { index: number; count: number }>();
  for (const row of paragraphs) {
    const chapter = byPage.get(row.physicalPage) ?? [];
    chapter.push(row);
    byPage.set(row.physicalPage, chapter);
  }
  for (const chapter of byPage.values()) {
    for (const [index, row] of chapter.entries()) {
      progress.set(row.anchor, { index: index + 1, count: chapter.length });
    }
  }
  return { byPage, progress };
}

// These are secondary positions. A chapter change must never replace the main
// reading position with a local bookmark when the user follows a specific link.
export function parseChapterPositions(raw: string | null): Map<number, string> {
  const positions = new Map<number, string>();
  if (!raw) return positions;
  try {
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items)) return positions;
    for (const item of items) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [page, anchor] = item;
      if (
        Number.isSafeInteger(page) &&
        page > 0 &&
        typeof anchor === "string" &&
        anchor &&
        anchor.length <= 512
      )
        positions.set(page, anchor);
    }
  } catch {
    // A damaged cache cannot prevent the book from opening.
  }
  return positions;
}

export function chapterPosition(
  positions: ReadonlyMap<number, string>,
  page: number,
  byAnchor: ReadonlyMap<string, Pick<DocumentParagraph, "physicalPage">>,
) {
  const anchor = positions.get(page);
  return anchor && byAnchor.get(anchor)?.physicalPage === page ? anchor : undefined;
}

export function useChapterPositions(
  bookId: string | undefined,
  point: ReadingPoint,
  byAnchor: ReadonlyMap<string, DocumentParagraph>,
) {
  const positions = useRef(new Map<number, string>());
  useEffect(() => {
    if (!bookId) return;
    const key = "zhaoxi.reader.chapters.v1." + bookId;
    try {
      positions.current = parseChapterPositions(localStorage.getItem(key));
    } catch {
      positions.current = new Map();
    }
    // Only store page numbers and opaque paragraph identifiers on this device.
    const flush = () => {
      try {
        localStorage.setItem(key, JSON.stringify([...positions.current]));
      } catch {
        // Use session-only positions in restricted webviews.
      }
    };
    const onHidden = () => {
      if (document.hidden) flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      flush();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [bookId]);
  // The initial location can be a cloud invitation or a search result. Do
  // not replace an existing chapter bookmark before the reader moves.
  const initialPoint = useRef(point);
  useEffect(() => {
    if (
      bookId &&
      point !== initialPoint.current &&
      point.anchor &&
      byAnchor.get(point.anchor)?.physicalPage === point.page
    )
      positions.current.set(point.page, point.anchor);
  }, [bookId, point, byAnchor]);
  return useCallback(
    (page: number) => (bookId ? chapterPosition(positions.current, page, byAnchor) : undefined),
    [bookId, byAnchor],
  );
}

export function bookLabelMatches(text: string, heading: string): boolean {
  const normalize = (value: string) =>
    value
      .normalize("NFKC")
      .trim()
      .replace(/^#+\s*/u, "")
      .replace(/\s+/gu, " ")
      .toLowerCase();
  return normalize(text) === normalize(heading);
}

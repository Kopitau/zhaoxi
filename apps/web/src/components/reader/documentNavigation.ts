import type { DocumentView, OpenLocation } from "../../api.ts";
import { firstReadingPoint, isReadingBody, type ReadingPoint } from "./reading.ts";

export type OpenDocumentTarget = {
  id: string;
  fromSync: boolean;
  location?: OpenLocation;
  markdownOffset?: number;
};

export function hasDocumentPoint(location?: OpenLocation) {
  const page = location?.page;
  return Boolean(location?.anchor || (typeof page === "number" && Number.isSafeInteger(page) && page > 0));
}

export function openReadingPoint(
  doc: Pick<DocumentView, "totalPages" | "physicalPage" | "locationJson" | "paragraphs" | "media">,
  location?: OpenLocation,
): ReadingPoint {
  if (!location) return firstReadingPoint(doc);
  const seconds = location.seconds;
  const cue =
    typeof seconds === "number" && Number.isFinite(seconds)
      ? doc.media?.cues.findLast((c) => c.seconds <= seconds)
      : undefined;
  const anchor = location.anchor || cue?.anchor;
  const hit = anchor && doc.paragraphs.find((row) => row.anchor === anchor);
  if (hit) return { page: hit.physicalPage, anchor: hit.anchor };
  const page = location.page;
  if (page && Number.isSafeInteger(page) && page >= 1 && page <= doc.totalPages) {
    const rows = doc.paragraphs.filter((row) => row.physicalPage === page);
    return { page, anchor: (rows.find(isReadingBody) ?? rows[0])?.anchor ?? null };
  }
  return firstReadingPoint(doc);
}

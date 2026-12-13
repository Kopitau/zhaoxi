import { createHash } from "node:crypto";
import type { LibraryDatabase } from "@wagent/research-library/server";
import type { LibraryEntry } from "@wagent/research-library";
import { splitEntryIntoParagraphBlocks } from "../reading/readingEngine.ts";

type Row = Record<string, unknown>;

export interface SharedBook {
  sourceId: string;
  version: string;
  kind: "pdf" | "epub";
  bytes: number;
  blob: string;
  remoteAt: string;
  progress: number;
}

export function fileDigestMatches(source: Row, blob: string): boolean {
  const version = source.version as Row | undefined;
  return [source.blob_sha256, source.sha256, version?.blob_sha256, version?.sha256].every(
    (value) => value == null || (typeof value === "string" && value.toLowerCase() === blob),
  );
}

// Bind a transfer to an exact file and version. Matching a title or a link
// alone must never make a private local book eligible to send a position.
export function sharedBook(entry: LibraryEntry, source: Row, mapping: Row): SharedBook | undefined {
  const version = source.version as Row | undefined;
  if (
    (entry.kind !== "epub" && entry.kind !== "pdf") ||
    source.view !== entry.kind ||
    typeof source.id !== "string" ||
    !/^[A-Za-z0-9_-]+$/u.test(source.id) ||
    !entry.blobSha256 ||
    !entry.blobBytes ||
    entry.pageCount < 1 ||
    !version ||
    typeof version.id !== "string" ||
    !version.id ||
    mapping.entryId !== entry.id ||
    mapping.version !== version.id ||
    version.size !== entry.blobBytes ||
    !fileDigestMatches(source, entry.blobSha256)
  )
    return;
  // Legacy imports must still pass the live SHA-256 check before any PUT.
  if (
    mapping.blob !== entry.blobSha256 &&
    (mapping.blob != null || !entry.tags.includes("vps-sync") || !entry.tags.includes("vps-book"))
  )
    return;
  const progress = source.progress ?? 0;
  if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0 || progress > 1) return;
  return {
    sourceId: source.id,
    version: version.id,
    kind: entry.kind,
    bytes: entry.blobBytes,
    blob: entry.blobSha256,
    remoteAt: typeof source.last_read_at === "string" ? source.last_read_at : "",
    progress,
  };
}

export function sameRemoteBook(book: SharedBook, current: Row) {
  const version = current.version as Row | undefined;
  return (
    current.id === book.sourceId &&
    current.view === book.kind &&
    fileDigestMatches(current, book.blob) &&
    (current.status == null || current.status === "active") &&
    version?.id === book.version &&
    version.size === book.bytes &&
    (current.progress ?? 0) === book.progress &&
    (current.last_read_at ?? "") === book.remoteAt
  );
}

function readLocator(location: string | null) {
  try {
    const raw = JSON.parse(location ?? "null");
    return {
      anchor: typeof raw?.anchor === "string" ? raw.anchor : null,
      percent: typeof raw?.progressPct === "number" ? raw.progressPct : NaN,
    };
  } catch {
    return { anchor: null, percent: NaN };
  }
}

export function deliveryOption(
  db: LibraryDatabase,
  id: string,
  book: SharedBook,
  session: string,
  host: string,
) {
  const local = db.getReadingPosition(id);
  if (!local) return;
  const { percent } = readLocator(local.locationJson);
  // Do not replace an equal or further position on the phone. The user can
  // always keep reading on the desktop independently.
  const progressPct = Math.floor(percent);
  if (!Number.isFinite(percent) || progressPct > 100 || progressPct / 100 <= book.progress + 0.005) return;
  const remoteTime = Date.parse(
    book.remoteAt && !/Z$|[+-]\d\d:\d\d$/iu.test(book.remoteAt) ? book.remoteAt + "Z" : book.remoteAt,
  );
  if (book.remoteAt && (!Number.isFinite(remoteTime) || Date.parse(local.updatedAt) <= remoteTime)) return;
  const confirmation = createHash("sha256")
    .update(JSON.stringify([session, book, id, local]))
    .digest("hex");
  return {
    confirmation,
    host,
    progressPct,
    physicalPage: local.physicalPage,
    remotePct: Math.floor(book.progress * 100),
  };
}

// Create a minimal, structural locator from the library. Never copy the raw
// location JSON, book name, file path, selection, paragraph text or notes.
export function deliveryPayload(db: LibraryDatabase, id: string, book: SharedBook, progressPct: number) {
  const position = db.getReadingPosition(id);
  const entry = db.getEntry(id);
  if (
    !entry ||
    !position ||
    entry.kind !== book.kind ||
    entry.blobSha256 !== book.blob ||
    position.physicalPage < 1 ||
    position.physicalPage > entry.pageCount
  )
    return;
  const page = position.physicalPage;
  const progress = progressPct / 100;
  if (book.kind === "pdf")
    return { progress, locator: { page, physical_page: page }, label: "第 " + page + " 页" };

  const chapter = db.getEntryChapters(id).find((row) => row.chapterIndex === page);
  if (!chapter || !/^epubcfi\(\/6\/[1-9]\d*!\)$/u.test(chapter.cfi)) return;
  const { anchor } = readLocator(position.locationJson);
  let progression = 0;
  if (anchor) {
    const paragraphs = splitEntryIntoParagraphBlocks(entry, db.getEntryPages(id)).filter(
      (row) => row.physicalPage === page,
    );
    const index = paragraphs.findIndex((row) => row.anchor === anchor);
    if (index < 0) return;
    if (index > 0) {
      const total = paragraphs.reduce((sum, row) => sum + row.text.length, 0);
      const before = paragraphs.slice(0, index).reduce((sum, row) => sum + row.text.length, 0);
      // Aim inside this paragraph, so an exact boundary is never interpreted
      // as the last character of the preceding paragraph on another reader.
      progression = total ? (before + Math.min(0.5, paragraphs[index]!.text.length / 2)) / total : 0;
    }
  }
  return { progress, locator: { cfi: chapter.cfi, progression }, label: "第 " + page + " 节" };
}

// A higher book-wide percentage need not correspond to a later page. Different
// renderers count words, paragraphs or physical pages differently.
export function advancesLocation(
  db: LibraryDatabase,
  entryId: string,
  book: SharedBook,
  locator: Row,
  next: Row,
) {
  if (book.kind === "pdf") {
    const pages = [locator.physical_page, locator.page].filter((n) => n != null).map(Number);
    return (
      pages.length > 0 && pages.every((n) => Number.isSafeInteger(n) && n > 0 && n < Number(next.page))
    );
  }
  const step = (value: unknown) =>
    typeof value === "string" ? Number(/^epubcfi\(\/6\/(\d+)(?:\[.*?\])?!/u.exec(value)?.[1]) : NaN;
  const target = step(next.cfi);
  const previous = step(locator.cfi);
  const href = typeof locator.href === "string" ? locator.href.split("#")[0]?.replace(/^\.\//u, "") : "";
  let current = previous;
  if (href) {
    const matches = db.getEntryChapters(entryId).filter((chapter) => {
      const path = chapter.href.split("#")[0]?.replace(/^\.\//u, "");
      return path && (path === href || path.endsWith("/" + href) || href.endsWith("/" + path));
    });
    if (matches.length !== 1) return false;
    current = step(matches[0]!.cfi);
    if (Number.isFinite(previous) && previous !== current) return false;
  }
  if (!Number.isSafeInteger(current) || current < 2 || current % 2 !== 0) return false;
  if (target !== current) return target > current;
  const fraction = locator.progression ?? locator.frac;
  return typeof fraction === "number" && fraction >= 0 && fraction < Number(next.progression);
}

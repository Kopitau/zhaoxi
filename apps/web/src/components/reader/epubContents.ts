import type { DocumentParagraph, DocumentSection } from "../../api.ts";
import { headingTranslation } from "./reading.ts";

export interface EpubLink {
  text: string;
  targetPage: number;
}
export interface BookDestination {
  page: number;
  anchor?: string;
  chapter: boolean;
}

function key(value: string) {
  return (
    value
      .normalize("NFKC")
      // Typography sometimes differs between the printed table of contents and
      // the heading. Normalize paired inline math delimiters only in the index.
      .replace(/(?<![\\$])\$([^\s$\r\n]{1,120})\$(?!\$)/gu, "$1")
      .replace(/\\\(([^\r\n]{1,120}?)\\\)/gu, "$1")
      .trim()
      .replace(/^(?:#+|[-*•])\s+/u, "")
      .replace(/\s+/gu, "")
      .toLowerCase()
  );
}

export function isContentsTitle(title: string) {
  return /^(?:(?:第[0-9一二三四五六七八九十]+卷|分卷|总|全书)?(?:目录|目次)|(?:tableof)?contents|toc)$/iu.test(
    key(title),
  );
}

function ordinal(text: string) {
  if (/^[0-9]+$/u.test(text)) return Number(text);
  const digit = (s: string) => "零一二三四五六七八九".indexOf(s);
  let total = 0;
  let n = 0;
  for (const c of text) {
    if (c === "十" || c === "百") {
      total += (n || 1) * (c === "十" ? 10 : 100);
      n = 0;
    } else n = digit(c);
  }
  return total + n;
}

function chapterNumber(title: string) {
  const n = /^(?:第([0-9一二三四五六七八九十百零]+)章|chapter([0-9]+))/iu.exec(key(title));
  return n ? ordinal(n[1] ?? n[2]!) : undefined;
}

/** Repeated cover pages mark anthology boundaries; inner volumes may restart
 * numbering again. Otherwise use explicit volume headings, then local TOCs. */
export function bookVolumes(sections: readonly DocumentSection[]) {
  const covers = sections.filter((s) => /^(?:cover|封面|封面页)$/u.test(key(s.title)));
  const volumes = sections.filter((s) =>
    /^(?:第[0-9一二三四五六七八九十]+卷|(?:volume|vol\.)[0-9]+|卷[0-9一二三四五六七八九十]+)/iu.test(
      key(s.title),
    ),
  );
  const contents = sections.filter((s) => isContentsTitle(s.title) && !key(s.title).startsWith("总"));
  const starts = covers.length > 1 ? covers : volumes.length > 1 ? volumes : contents;
  const result = new Map<number, number>();
  if (starts.length < 2) return result;
  let volume = 0;
  for (const section of sections) {
    if (starts[volume] === section) volume++;
    if (volume) result.set(section.startPage, volume);
  }
  return result;
}

export function filterBookSections(
  sections: readonly DocumentSection[],
  query: string,
  page: number,
  volumes: ReadonlyMap<number, number>,
) {
  const q = key(query);
  if (!q) return sections;
  const number = /^\d+$/u.test(q) ? Number(q) : chapterNumber(q);
  const local = volumes.get(page);
  const prioritize = (list: DocumentSection[]) =>
    list.sort(
      (a, b) => Number(volumes.get(b.startPage) === local) - Number(volumes.get(a.startPage) === local),
    );
  if (number !== undefined && /^(?:\d+|第[0-9一二三四五六七八九十百零]+章|chapter\d+)$/iu.test(q)) {
    const chapters = sections.filter((s) => chapterNumber(s.title) === number);
    if (chapters.length) return prioritize(chapters);
    if (/^\d+$/u.test(q)) return sections.filter((s) => s.startPage === number);
  }
  return prioritize(
    sections.filter((s) => key(s.title).includes(q) || key(headingTranslation(s.title)).includes(q)),
  );
}

type BookLine = Pick<DocumentParagraph, "anchor" | "kind" | "physicalPage" | "original"> &
  Partial<
    Pick<
      DocumentParagraph,
      "translation" | "edited" | "highlighted" | "marked" | "note" | "summary" | "points" | "explanation"
    >
  >;

function joinedKey(heading: BookLine, next?: BookLine) {
  if (
    !next ||
    heading.kind !== "heading" ||
    next.kind === "heading" ||
    next.physicalPage !== heading.physicalPage ||
    !next.original.trim() ||
    next.original.length > 80 ||
    next.original.includes("epub-asset://")
  )
    return "";
  return key(heading.original + next.original);
}

/** Some older imports inserted a break after an inline variable. Join the display
 * only if the book's own contents confirms the entire heading. Retain both anchors. */
export function bookHeadingTails(sections: readonly DocumentSection[], rows: readonly BookLine[]) {
  const tocPages = new Set(sections.filter((s) => isContentsTitle(s.title)).map((s) => s.startPage));
  const labels = new Set<string>();
  const tails = new Set<string>();
  for (const row of rows) {
    if (tocPages.has(row.physicalPage) && row.original.length <= 512) labels.add(key(row.original));
  }
  for (const [i, head] of rows.entries()) {
    if (head.kind !== "heading" || head.translation || tocPages.has(head.physicalPage)) continue;
    const tail = rows[i + 1];
    if (
      !tail ||
      tail.translation ||
      tail.edited ||
      tail.highlighted ||
      tail.marked ||
      tail.note ||
      tail.summary ||
      tail.points?.length ||
      tail.explanation
    )
      continue;
    const label = joinedKey(head, tail);
    if (label && labels.has(label) && !labels.has(key(head.original))) tails.add(tail.anchor);
  }
  return tails;
}

/** Keep links separate from stored text. Match within the source chapter,
 * then refine a verified destination to its unique heading anchor. */
export function bookDestinations(
  sections: readonly DocumentSection[],
  paragraphs: readonly Pick<DocumentParagraph, "anchor" | "kind" | "physicalPage" | "original">[],
  page: number,
  links: readonly EpubLink[],
) {
  const sectionsByPage = new Map(sections.map((s) => [s.startPage, s]));
  const targets = new Map<string, number | null>();
  const headings = new Map<number, Map<string, string | null>>();
  const counts = new Map<string, number>();
  const entries: { anchor: string; label: string; text: string }[] = [];
  const add = (text: string, targetPage: number) => {
    if (!Number.isSafeInteger(targetPage) || targetPage === page || !sectionsByPage.has(targetPage)) return;
    const label = key(text);
    if (!label) return;
    if (targets.has(label) && targets.get(label) !== targetPage) targets.set(label, null);
    else targets.set(label, targetPage);
  };
  for (const item of links) if (typeof item?.text === "string") add(item.text, item.targetPage);
  const destinationPages = new Set(targets.values());
  for (const [i, row] of paragraphs.entries()) {
    if (row.physicalPage === page) {
      if (row.original.length > 512 || row.original.includes("epub-asset://")) continue;
      const label = key(row.original);
      counts.set(label, (counts.get(label) ?? 0) + 1);
      entries.push({ anchor: row.anchor, label, text: row.original });
    } else if (row.kind === "heading" && destinationPages.has(row.physicalPage)) {
      const index = headings.get(row.physicalPage) ?? new Map<string, string | null>();
      const label = key(row.original);
      index.set(label, index.has(label) ? null : row.anchor);
      const combined = joinedKey(row, paragraphs[i + 1]);
      if (combined && targets.get(combined) === row.physicalPage && combined !== label) {
        index.set(combined, index.has(combined) ? null : row.anchor);
      }
      headings.set(row.physicalPage, index);
    }
  }
  const result = new Map<string, ContentsLine[]>();
  for (const { label, anchor, text } of entries) {
    const target = targets.get(label);
    if (!target || counts.get(label) !== 1) continue;
    const section = sectionsByPage.get(target)!;
    const title = key(section.title);
    const chapter =
      title === label ||
      (isContentsTitle(title) && label.replace(/^(?:返回|回到|backto|returnto)/iu, "") === title);
    const heading = headings.get(target)?.get(label);
    const first = paragraphs[section.startParagraph];
    const exact = chapter && first?.physicalPage === target ? first.anchor : heading;
    if (!chapter && heading === null) continue;
    result.set(anchor, [{ text, destination: { page: target, anchor: exact ?? undefined, chapter } }]);
  }
  return result;
}

export interface ContentsLine {
  text: string;
  printedPage?: string;
  destination?: BookDestination;
}

function printedTitle(text: string) {
  const line = text
    .normalize("NFKC")
    .replace(/^\s*[-*•]\s+/u, "")
    .trim();
  const prefix = /^(\d{3,4})\s+(.+)/u.exec(line);
  if (prefix) return { title: prefix[2]!.trim(), printedPage: prefix[1] };
  const suffix = /(?:\s*(?:\.{2,}|[⋯·]{2,}|[—–])\s*|\s+)\(?(\d{1,5}|[ivxlcdm]{1,8})\)?$/iu.exec(line);
  return suffix ? { title: line.slice(0, suffix.index).trim(), printedPage: suffix[1] } : { title: line };
}

// Printed tables of contents often preserve several list lines in one EPUB
// paragraph. Their page numbers belong to the paper edition, never the spine.
export function printedContents(
  sections: readonly DocumentSection[],
  paragraphs: readonly Pick<DocumentParagraph, "anchor" | "kind" | "physicalPage" | "original">[],
  page: number,
) {
  const volumes = bookVolumes(sections);
  const current = volumes.get(page);
  const candidates = new Map<string, BookDestination | null>();
  const include = (n: number) => n !== page && (!current || volumes.get(n) === current);
  function add(title: string, destination: BookDestination) {
    const label = key(title);
    if (!label || /^[\d.]+$/u.test(label) || isContentsTitle(title)) return;
    if (!candidates.has(label)) candidates.set(label, destination);
    else {
      const existing = candidates.get(label);
      if (
        existing &&
        (existing.page !== destination.page ||
          (!existing.chapter && existing.anchor !== destination.anchor))
      )
        candidates.set(label, null);
    }
  }
  for (const section of sections) {
    if (!include(section.startPage)) continue;
    const first = paragraphs[section.startParagraph];
    add(section.title, {
      page: section.startPage,
      anchor: first?.physicalPage === section.startPage ? first.anchor : undefined,
      chapter: true,
    });
  }
  const records = new Map<string, ContentsLine[]>();
  const count = new Map<string, number>();
  for (const row of paragraphs) {
    if (row.kind === "heading" && include(row.physicalPage))
      add(row.original, { page: row.physicalPage, anchor: row.anchor, chapter: false });
  }
  for (const row of paragraphs) {
    if (row.physicalPage !== page || row.original.includes("epub-asset://")) continue;
    const lines = row.original
      .trim()
      .replace(/^[-*•]\s+/u, "")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const result = lines.map((text): ContentsLine => {
      const full = key(text);
      const { title, printedPage } = printedTitle(text);
      const exact = candidates.has(full);
      const label = exact ? full : key(title);
      const destination = candidates.get(label);
      if (!destination) return { text };
      count.set(label, (count.get(label) ?? 0) + 1);
      return { text: exact ? text : title, printedPage: exact ? undefined : printedPage, destination };
    });
    if (result.some((line) => line.destination)) records.set(row.anchor, result);
  }
  for (const [anchor, lines] of records) {
    for (const line of lines) {
      if (line.destination && count.get(key(line.text)) !== 1) {
        if (line.printedPage) line.text += " …… " + line.printedPage;
        delete line.destination;
      }
    }
    if (!lines.some((line) => line.destination)) records.delete(anchor);
  }
  return records;
}

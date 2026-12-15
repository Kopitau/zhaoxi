import { createHash } from "node:crypto";
import type { LibraryDatabase } from "@wagent/research-library/server";
import type { LibraryEntry, LibraryReadingParagraph } from "@wagent/research-library";
import { extractStoredTranslation, resolveReadingBlocks } from "../reading/readingEngine.ts";
import { normalized } from "./rank.ts";
import { cueTime } from "../materials/text.ts";

export type PassageKind = "text" | "note" | "highlight" | "marked" | "question" | "document" | "translation";
export interface Passage {
  key: string;
  entryId: string;
  title: string;
  kind: LibraryEntry["kind"];
  type: PassageKind;
  page: number;
  anchor: string | null;
  seconds?: number;
  section?: string;
  original: string;
  translation: string;
  note: string;
  marked: boolean;
  highlighted: boolean;
  edited: boolean;
  updatedAt: string;
  orphan?: boolean;
}

function markType(record: LibraryReadingParagraph | undefined): PassageKind {
  if (record?.note?.trim() || record?.wkbKind) return "note";
  if (record?.marked) return "marked";
  if (record?.highlighted) return "highlight";
  return "text";
}
export function personal(item: Passage) {
  return (
    item.marked ||
    item.highlighted ||
    item.edited ||
    !!item.note ||
    item.type === "question" ||
    item.type === "note"
  );
}

export function readPassages(
  db: LibraryDatabase,
  entry: LibraryEntry,
  geometry?: readonly { physicalPage: number; text: string }[],
) {
  const state = db.getReadingState(entry.id, { includePages: true });
  const knowledgeNote = entry.kind === "note" && entry.tags.includes("知识笔记");
  const { blocks, used } = resolveReadingBlocks(entry, geometry ?? state.pages, state.paragraphs);
  const rows: Passage[] = [];
  function add(data: Partial<Passage> & Pick<Passage, "type" | "original">, id: string) {
    const input = {
      entryId: entry.id,
      title: entry.title,
      kind: entry.kind,
      page: 1,
      anchor: null,
      translation: "",
      note: "",
      marked: false,
      highlighted: false,
      edited: false,
      updatedAt: entry.updatedAt,
      ...data,
    };
    // Evidence identity covers exactly the source location and what can
    // reach the model. Visual marks and their timestamps only affect ranking.
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          entry.revision,
          id,
          entry.id,
          entry.title,
          entry.kind,
          input.page,
          input.anchor,
          input.seconds,
          input.section,
          input.orphan,
          input.original,
          input.translation,
          input.note,
        ]),
      )
      .digest("hex")
      .slice(0, 32);
    rows.push({ ...input, key });
  }
  const byAnchor = new Map(blocks.map((b) => [b.anchor, b]));
  function addParagraph(
    original: string,
    page: number,
    anchor: string | null,
    section: string | undefined,
    record?: LibraryReadingParagraph,
    orphan = false,
  ) {
    const translation = extractStoredTranslation(record?.analysisJson);
    const type = markType(record);
    add(
      {
        type:
          knowledgeNote && type === "text"
            ? "note"
            : type === "text" && translation?.edited
              ? "translation"
              : type,
        original,
        page,
        anchor,
        section,
        translation: translation?.translation ?? "",
        edited: !!translation?.edited,
        note: record?.note ?? "",
        highlighted: !!record?.highlighted,
        marked: !!record?.marked,
        updatedAt: record?.updatedAt ?? entry.updatedAt,
        seconds: cueTime(original),
        orphan,
      },
      record?.anchor ?? anchor ?? "source",
    );
  }
  for (const block of blocks) {
    addParagraph(block.text, block.physicalPage, block.anchor, block.section ?? undefined, block.stored);
  }
  // Keep annotations from a legacy layout visible, without pretending that
  // their old anchors still identify unrelated text in the current document.
  for (const record of state.paragraphs) {
    if (record.hidden || record.mergedInto || used.has(record)) continue;
    if (markType(record) === "text" && !extractStoredTranslation(record.analysisJson)?.edited) continue;
    addParagraph(record.quote, record.physicalPage, null, undefined, record, true);
  }
  const bookNote = entry.note.replace(/^关注理由：[^\n]*(?:\n|$)/u, "").trim();
  if (bookNote || rows.length === 0) {
    add({ type: "document", note: bookNote, original: rows.length ? "" : entry.body }, "entry");
  }
  for (const q of state.questions) {
    const block = q.anchor ? byAnchor.get(q.anchor) : undefined;
    const note = [q.question, q.selfAnswer && "我的回答 · " + q.selfAnswer, q.answer && "回答 · " + q.answer]
      .filter(Boolean)
      .join("\n\n");
    add(
      {
        type: "question",
        original: block?.text ?? "",
        page: block?.physicalPage ?? q.physicalPage,
        anchor: block?.anchor ?? null,
        seconds: cueTime(block?.text ?? ""),
        note,
        updatedAt: q.updatedAt,
        orphan: !!q.anchor && !block,
      },
      q.id,
    );
  }
  return rows;
}

export interface Excerpt extends Omit<Passage, "original" | "translation" | "note"> {
  original: string;
  translation: string;
  note: string;
}
export function excerpt(item: Passage, query: string, related: readonly string[] = []): Excerpt {
  const terms = [query, ...related, ...query.split(/\s+/u)].map(normalized).filter(Boolean);
  const preview = (field: string, max: number) => {
    if (field.length <= max) return field;
    const flat = normalized(field);
    const term = terms.find((word) => flat.includes(word));
    let at = term ? flat.indexOf(term) : 0;
    if (term && normalized(field.slice(at, at + term.length)) !== term) {
      // NFKC and collapsed whitespace change offsets. Locate the beginning
      // inside the untouched string so displayed and quoted text stay verbatim.
      let low = 0,
        high = field.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (normalized(field.slice(0, middle)).length <= at) low = middle + 1;
        else high = middle;
      }
      at = Math.max(0, low - 1);
    }
    let start = Math.min(Math.max(0, at - 75), Math.max(0, field.length - max));
    if (start && /[\uDC00-\uDFFF]/u.test(field[start]!)) start--;
    return field.slice(start, start + max).replace(/[\uD800-\uDBFF]$/u, "");
  };
  const original = preview(item.original, 820),
    translation = preview(item.translation, 640),
    note = preview(item.note, 640);
  // Changing a query or glossary must not silently substitute an unseen
  // passage when the user selected only one window of a long paragraph.
  const clipped = original !== item.original || translation !== item.translation || note !== item.note;
  const key = clipped
    ? item.key +
      "." +
      createHash("sha256")
        .update(JSON.stringify([original, translation, note]))
        .digest("hex")
        .slice(0, 24)
    : item.key;
  return { ...item, key, original, translation, note };
}

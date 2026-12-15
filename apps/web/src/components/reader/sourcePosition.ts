import type { DocumentParagraph, DocumentSection, DocumentView } from "../../api.ts";

type PositionSource = {
  entry?: Pick<DocumentView["entry"], "kind" | "body" | "revision">;
  sections?: readonly Pick<DocumentSection, "startPage" | "cfi">[];
  paragraphs: readonly Pick<DocumentParagraph, "anchor" | "original" | "physicalPage">[];
};
type Row = PositionSource["paragraphs"][number];
type WebSpan = { row: Row; offset: number };
const offsets = new WeakMap<PositionSource, WebSpan[]>();

// Stored articles can have headings, site chrome and repeated quotations.
// Recover positions in the saved Markdown, not the reflowed/translated DOM.
function webSpans(doc: PositionSource) {
  const cached = offsets.get(doc);
  if (cached) return cached;
  const spans: WebSpan[] = [];
  const body = doc.entry?.body;
  if (!body || !["web", "wechat"].includes(doc.entry!.kind)) return spans;
  let cursor = 0;
  for (const row of doc.paragraphs) {
    const text = row.original;
    if (!text) continue;
    // A synthesized row (for example compacted table cells) may not have
    // a verbatim source match. Do not assign it to a different paragraph.
    const start = body.indexOf(text, cursor);
    if (start < 0) continue;
    spans.push({ row, offset: start });
    cursor = start + text.length;
  }
  offsets.set(doc, spans);
  return spans;
}

function chapter(doc: PositionSource, page: number) {
  const rows = doc.paragraphs.filter((row) => row.physicalPage === page);
  const total = rows.reduce((sum, row) => sum + row.original.length, 0);
  return { rows, total };
}
const isSpine = (value: unknown): value is string =>
  typeof value === "string" && /^epubcfi\(\/6\/[1-9]\d*!\)$/u.test(value);

export function sourcePosition(doc: PositionSource, page: number, anchor: string | null) {
  if (!anchor || !doc.entry) return;
  if (doc.entry.kind === "epub") {
    const cfi = doc.sections?.find((s) => s.startPage === page)?.cfi;
    if (!isSpine(cfi)) return;
    const { rows, total } = chapter(doc, page);
    if (!total) return;
    let before = 0;
    for (const row of rows) {
      if (row.anchor === anchor) {
        // Use the actual chapter CFI plus the same intra-chapter proportion
        // as reading handoff. A paragraph number is not an XHTML element path.
        return { cfi, progression: before ? (before + Math.min(0.5, row.original.length / 2)) / total : 0 };
      }
      before += row.original.length;
    }
    return;
  }
  const match = webSpans(doc).find((item) => item.row.anchor === anchor);
  if (match) return { offset: match.offset, offsetRevision: doc.entry.revision };
}

export function recoverSourcePosition(doc: PositionSource, value: Record<string, unknown>) {
  const { offset, offsetRevision, cfi, progression } = value;
  if (
    typeof offset === "number" &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    (offsetRevision === undefined || offsetRevision === doc.entry?.revision)
  ) {
    const hit = webSpans(doc).find(
      ({ row, offset: start }) => start <= offset && offset < start + row.original.length,
    );
    if (hit) return { page: hit.row.physicalPage, anchor: hit.row.anchor };
  }
  if (doc.entry?.kind !== "epub" || !isSpine(cfi)) return;
  const page = doc.sections?.find((section) => section.cfi === cfi)?.startPage;
  if (!page) return;
  const { rows, total } = chapter(doc, page);
  if (!rows.length || !total) return;
  const fraction = progression ?? 0;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return;
  const at = fraction * total;
  let end = 0;
  for (const row of rows) {
    end += row.original.length;
    if (end > at || row === rows.at(-1)) return { page, anchor: row.anchor };
  }
}

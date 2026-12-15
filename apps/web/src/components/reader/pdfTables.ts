import type { DocumentParagraph } from "../../api.ts";

const label = /(?:\bTable|表格?)\s*([A-Z]?\d+)\s*[.:：。](?!\d)/iu;

export interface PdfTable {
  rows: readonly DocumentParagraph[];
  primary: DocumentParagraph;
  original: string;
  translation: string;
  caption: string;
  translatedCaption: string;
}

function values(text: string) {
  return text.match(/\b\d+(?:\.\d+)?[KMB]?\b(?!\.\d|\s*%)/gu)?.length ?? 0;
}

function isRow(text: string) {
  const count = values(text);
  return count >= 2 && text.length <= count * 55 && !/[.。!?]$/u.test(text.trim());
}

function isHeader(text: string) {
  return (
    text.length < 110 &&
    !/[.。!?]$/u.test(text.trim()) &&
    /%|^(?:方法|模型)$|\b(?:method|mean|score|variant|pairwise|overall|system)\b/iu.test(text)
  );
}

/** Rejoin rows split by the text extractor only in the view. Keep every persisted anchor intact. */
export function pdfTables(paragraphs: readonly DocumentParagraph[]) {
  const result = new Map<string, PdfTable>();
  paragraphs.forEach((paragraph, i) => {
    const match = label.exec(paragraph.original);
    if (!match || paragraph.kind !== "paragraph") return;
    const part = (index: number) => {
      const row = paragraphs[index];
      return row?.physicalPage === paragraph.physicalPage &&
        (row.kind === "paragraph" ||
          (row.kind === "heading" && /^(?:method|variant|system|方法|模型)$/iu.test(row.original.trim()))) &&
        !result.has(row.anchor) &&
        !label.test(row.original)
        ? row.original
        : "";
    };
    // Some captions share a paragraph with the final row, others precede or follow the data.
    const tail = paragraph.original.slice(0, match.index).trim();
    if (tail && !isRow(tail)) return;
    let start = i;
    let end = tail ? i + 1 : i;
    while (isRow(part(start - 1))) start--;
    if (start < end) {
      if (isHeader(part(start - 1))) start--;
    } else {
      start = i + 1;
      end = start;
      if (isHeader(part(start))) end++;
      while (isRow(part(end))) end++;
    }
    if (start >= end) return;
    const rows = paragraphs.slice(start, end);
    // A standalone table label like “Method” can be tagged as a section heading
    // by the PDF extractor. Keep it in the crop while selecting the first data
    // paragraph for keyboard actions, annotations and progress.
    const primary = rows.find((r) => r.kind === "paragraph");
    if (!primary || rows.some((r) => r !== primary && (r.note || r.marked || r.edited || r.highlighted)))
      return;
    const original = rows.map((r) => r.original).join("\n");
    if (values(original) < 4) return;
    const translation = rows.some((r) => r.translation)
      ? rows.map((r) => r.translation || r.original).join("\n")
      : "";
    const translatedLabel = new RegExp(`(?:表(?:格)?|Table)\\s*${match[1]}\\s*[.:：。]`, "iu").exec(
      paragraph.translation,
    );
    const table = {
      rows,
      primary,
      original,
      translation,
      caption: tail ? paragraph.original.slice(match.index) : "",
      translatedCaption:
        tail && translatedLabel
          ? paragraph.translation.slice(translatedLabel.index)
          : primary.edited
            ? primary.translation
            : "",
    };
    for (const row of rows) result.set(row.anchor, table);
  });
  return result;
}

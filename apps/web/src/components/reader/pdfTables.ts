import type { DocumentParagraph } from "../../api.ts";
import type { PdfRect } from "./pdfPageRegions.ts";

// Match explicit captions with punctuation anywhere in a row-ending caption, or space-separated
// captions at paragraph start (excluding narrative English prose like "Table 1 shows ...").
const punctuatedLabel = /(?:\bTable|\bTab\.?|表格?)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?)\s*[.:：。—–-](?!\d)/iu;
const startLabel =
  /^(?:Table|Tab\.?|表格?)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?)(?:\s*[.:：。—–-](?!\d)|\s+(?!(?:is|are|was|were|has|have|had|shows?|presents?|lists?|compares?|summarizes?|reports?|illustrates?|gives?|contains?|provides?|demonstrates?|displays?|depicts?|can|may|will|should|we|the|in|of|for|to|and|or)\b)\S)/iu;

export interface PdfTable {
  rows: readonly DocumentParagraph[];
  primary: DocumentParagraph;
  original: string;
  translation: string;
  caption: string;
  translatedCaption: string;
  rect?: PdfRect;
}

function matchCaption(text: string): { index: number; num: string; isStart: boolean } | null {
  const atStart = startLabel.exec(text.trim());
  if (atStart) {
    const leadingSpaces = text.length - text.trimStart().length;
    return { index: leadingSpaces, num: atStart[1]!, isStart: true };
  }
  const inline = punctuatedLabel.exec(text);
  if (inline) {
    return { index: inline.index, num: inline[1]!, isStart: inline.index === 0 };
  }
  return null;
}

function values(text: string) {
  return text.match(/\b\d+(?:\.\d+)?[KMB]?\b(?!\.\d|\s*%)/gu)?.length ?? 0;
}

function isRow(text: string) {
  const count = values(text);
  return count >= 2 && text.length <= count * 55 && !/[.。!?]$/u.test(text.trim());
}

function isTextTableRow(text: string) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 165) return false;
  if (punctuatedLabel.test(trimmed) || startLabel.test(trimmed)) return false;
  if (/^(?:Fig(?:ure)?\.?|Algorithm|图)\s*[A-Z]?\d+/iu.test(trimmed)) return false;
  // Reject normal prose sentences.
  if (/[.。!?！？]$/u.test(trimmed) && trimmed.length > 36) return false;
  if (isRow(trimmed)) return true;
  if (/[|\t]/u.test(trimmed) && trimmed.split(/[|\t]/u).filter((s) => s.trim()).length >= 2) return true;
  // Compact multi-column label/value rows adjacent to an explicit Table caption.
  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  if (tokens.length >= 2 && tokens.length <= 16 && !/[，；,;].*[，；,;].*[，；,;]/u.test(trimmed)) {
    return true;
  }
  return false;
}

function isPipeTableRow(text: string) {
  const trimmed = text.trim();
  return (
    trimmed.length >= 5 &&
    trimmed.length <= 240 &&
    (trimmed.match(/\|/gu)?.length ?? 0) >= 2 &&
    !/[.。!?]$/u.test(trimmed)
  );
}

function isHeader(text: string) {
  return (
    text.length < 110 &&
    !/[.。!?]$/u.test(text.trim()) &&
    /%|^(?:方法|模型|指标|参数|维度|类型|项目|名称|特征|对比)$|\b(?:method|mean|score|variant|pairwise|overall|system|metric|model|dataset|feature|parameter|type|name)\b/iu.test(
      text,
    )
  );
}

function isHeadingColumnLabel(text: string) {
  return /^(?:method|variant|system|model|metric|parameter|dataset|方法|模型|参数|指标|类型|名称|项目)$/iu.test(
    text.trim(),
  );
}

function hasAnnotation(r: DocumentParagraph) {
  return Boolean(r.note || r.marked || r.edited || r.highlighted);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Rejoin rows split by the text extractor only in the view. Keep every persisted anchor intact. */
export function pdfTables(paragraphs: readonly DocumentParagraph[]) {
  const result = new Map<string, PdfTable>();

  // Pass 1: Caption-anchored tables (numeric OR structured text tables)
  paragraphs.forEach((paragraph, i) => {
    if (paragraph.kind !== "paragraph" || result.has(paragraph.anchor)) return;
    const match = matchCaption(paragraph.original);
    if (!match) return;
    const part = (index: number) => {
      const row = paragraphs[index];
      return row?.physicalPage === paragraph.physicalPage &&
        (row.kind === "paragraph" || (row.kind === "heading" && isHeadingColumnLabel(row.original))) &&
        !result.has(row.anchor) &&
        !matchCaption(row.original)
        ? row.original
        : "";
    };
    // Some captions share a paragraph with the final row, others precede or follow the data.
    const tail = paragraph.original.slice(0, match.index).trim();
    if (tail && !isRow(tail)) return;

    const collect = (rowPredicate: (text: string) => boolean) => {
      let start = i;
      let end = tail ? i + 1 : i;
      while (rowPredicate(part(start - 1))) start--;
      if (start < end) {
        if (isHeader(part(start - 1))) start--;
      } else {
        start = i + 1;
        end = start;
        if (isHeader(part(start))) end++;
        while (rowPredicate(part(end))) end++;
      }
      return { start, end };
    };

    let { start, end } = collect(isRow);
    let numericMatched = start < end;
    if (numericMatched) {
      const candidateOriginal = paragraphs
        .slice(start, end)
        .map((r) => r.original)
        .join("\n");
      if (values(candidateOriginal) < 4) numericMatched = false;
    }

    // If numeric rows didn't form a table, check structured non-numeric / text-table rows directly
    // adjacent to an explicit standalone Table / 表 caption.
    if (!numericMatched && !tail && match.isStart) {
      const textRange = collect(isTextTableRow);
      const count = textRange.end - textRange.start;
      const textRows = paragraphs.slice(textRange.start, textRange.end);
      const hasTabularCue =
        count >= 3 ||
        (count >= 2 &&
          textRows.some((r) => isHeader(r.original) || isPipeTableRow(r.original) || values(r.original) >= 1));
      if (hasTabularCue) {
        start = textRange.start;
        end = textRange.end;
      } else {
        return;
      }
    } else if (!numericMatched) {
      return;
    }

    if (start >= end) return;
    const rows = paragraphs.slice(start, end);
    // A standalone table label like “Method” can be tagged as a section heading
    // by the PDF extractor. Keep it in the crop while selecting the first data
    // paragraph for keyboard actions, annotations and progress.
    const primary = rows.find((r) => r.kind === "paragraph");
    if (!primary || rows.some((r) => r !== primary && hasAnnotation(r))) return;
    const original = rows.map((r) => r.original).join("\n");
    const translation = rows.some((r) => r.translation)
      ? rows.map((r) => r.translation || r.original).join("\n")
      : "";
    const translatedLabel = new RegExp(
      `(?:表(?:格)?|Table|Tab\\.?)\\s*${escapeRegExp(match.num)}\\s*[.:：。—–-]?`,
      "iu",
    ).exec(paragraph.translation);
    const table: PdfTable = {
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

  // Pass 2: Captionless pipe tables and captionless dense numeric tables (>= 3 rows, >= 6 values)
  let i = 0;
  while (i < paragraphs.length) {
    const p = paragraphs[i]!;
    if (result.has(p.anchor) || p.kind !== "paragraph") {
      i++;
      continue;
    }
    if (isPipeTableRow(p.original)) {
      let end = i + 1;
      while (
        end < paragraphs.length &&
        paragraphs[end]!.physicalPage === p.physicalPage &&
        paragraphs[end]!.kind === "paragraph" &&
        !result.has(paragraphs[end]!.anchor) &&
        isPipeTableRow(paragraphs[end]!.original)
      ) {
        end++;
      }
      if (end - i >= 2) {
        const rows = paragraphs.slice(i, end);
        const primary = rows[0]!;
        if (!rows.some((r) => r !== primary && hasAnnotation(r))) {
          const table: PdfTable = {
            rows,
            primary,
            original: rows.map((r) => r.original).join("\n"),
            translation: rows.some((r) => r.translation)
              ? rows.map((r) => r.translation || r.original).join("\n")
              : "",
            caption: "",
            translatedCaption: primary.edited ? primary.translation : "",
          };
          for (const row of rows) result.set(row.anchor, table);
        }
      }
      i = end;
      continue;
    }
    if (isRow(p.original)) {
      let start = i;
      let end = i + 1;
      while (
        end < paragraphs.length &&
        paragraphs[end]!.physicalPage === p.physicalPage &&
        paragraphs[end]!.kind === "paragraph" &&
        !result.has(paragraphs[end]!.anchor) &&
        !matchCaption(paragraphs[end]!.original) &&
        isRow(paragraphs[end]!.original)
      ) {
        end++;
      }
      if (end - start >= 3) {
        const prev = paragraphs[start - 1];
        if (
          prev &&
          prev.physicalPage === p.physicalPage &&
          !result.has(prev.anchor) &&
          !matchCaption(prev.original) &&
          (prev.kind === "paragraph" || (prev.kind === "heading" && isHeadingColumnLabel(prev.original))) &&
          isHeader(prev.original)
        ) {
          start--;
        }
        const rows = paragraphs.slice(start, end);
        const primary = rows.find((r) => r.kind === "paragraph");
        const original = rows.map((r) => r.original).join("\n");
        if (primary && values(original) >= 6 && !rows.some((r) => r !== primary && hasAnnotation(r))) {
          const table: PdfTable = {
            rows,
            primary,
            original,
            translation: rows.some((r) => r.translation)
              ? rows.map((r) => r.translation || r.original).join("\n")
              : "",
            caption: "",
            translatedCaption: primary.edited ? primary.translation : "",
          };
          for (const row of rows) result.set(row.anchor, table);
        }
      }
      i = end;
      continue;
    }
    i++;
  }

  return result;
}

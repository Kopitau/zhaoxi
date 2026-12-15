import type { PDFPageProxy } from "pdfjs-dist";
import type { DocumentParagraph } from "../../api.ts";

function normalized(text: string) {
  // Match dehyphenated lines, ligatures and words split into separate PDF text runs.
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function locateParagraph(fullText: string, text: string, from: number) {
  const exact = fullText.indexOf(text, from);
  if (exact >= 0) return { start: exact, end: exact + text.length };

  // PDF operators sometimes interleave a superscript, page marker or a figure label.
  // Require two distinct matching runs before mapping an inexact paragraph.
  if (text.length < 30) return null;
  const first = fullText.indexOf(text.slice(0, 14), from);
  if (first === -1) return null;
  const last = fullText.indexOf(text.slice(-14), first + 14);
  if (last === -1 || Math.abs(last + 14 - first - text.length) > Math.max(12, text.length * 0.12))
    return null;
  return { start: first, end: last + 14 };
}

interface TextRun {
  span: HTMLElement;
  text: string;
  start: number;
  end: number;
}

interface TextIndex {
  fullText: string;
  runs: TextRun[];
}

function indexSpans(spans: readonly HTMLElement[]): TextIndex {
  let fullText = "";
  const runs: TextRun[] = [];
  for (const span of spans) {
    const text = normalized(span.textContent ?? "");
    if (!text) continue;
    runs.push({ span, text, start: fullText.length, end: fullText.length + text.length });
    fullText += text;
  }
  return { runs, fullText };
}

function spansInRange(index: TextIndex, range: { start: number; end: number }) {
  // Binary-search the first intersecting run. Highly fragmented PDF pages
  // can contain tens of thousands of individually positioned glyphs.
  let low = 0,
    high = index.runs.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (index.runs[mid]!.end <= range.start) low = mid + 1;
    else high = mid;
  }
  const result: HTMLElement[] = [];
  for (let i = low; i < index.runs.length; i++) {
    const run = index.runs[i]!;
    if (run.start >= range.end) break;
    if (!run.span.dataset.anchor) result.push(run.span);
  }
  return result;
}

function columnIndexes(runs: readonly TextRun[]) {
  const layer = runs[0]?.span.closest<HTMLElement>(".dr-pdf-text");
  if (!layer) return [];
  const bounds = layer.getBoundingClientRect();
  if (!bounds.width) return [];
  const center = bounds.left + bounds.width / 2;
  const left: HTMLElement[] = [];
  const right: HTMLElement[] = [];
  for (const { span } of runs) {
    const rect = span.getBoundingClientRect();
    if (!rect.width) continue;
    // Never split or duplicate a token which straddles the center line.
    if (rect.right <= center) left.push(span);
    else if (rect.left >= center) right.push(span);
  }
  if (left.length < 3 || right.length < 3) return [];
  return [indexSpans(left), indexSpans(right)];
}

/** PDF.js preserves paint order, whereas extraction may restore newspaper
 * column order. Only permit a fallback when a complete, unique, multi-word
 * paragraph exists in one column and all its runs are still unclaimed. */
function uniqueColumnMatch(indexes: readonly TextIndex[], text: string) {
  let result: HTMLElement[] = [];
  for (const index of indexes) {
    const start = index.fullText.indexOf(text);
    if (start < 0) continue;
    if (result.length || start !== index.fullText.lastIndexOf(text)) return [];
    const matches = spansInRange(index, { start, end: start + text.length });
    if (!matches.length || !normalized(matches.map((span) => span.textContent).join("")).includes(text))
      return [];
    result = matches;
  }
  return result;
}

export function mapPdfText(spans: readonly HTMLElement[], paragraphs: readonly DocumentParagraph[]) {
  const index = indexSpans(spans);
  const mapped = new Map<string, HTMLElement[]>();
  const unresolved: { anchor: string; text: string }[] = [];
  let cursor = 0;
  const assign = (anchor: string, matches: HTMLElement[]) => {
    if (!matches.length) return;
    for (const span of matches) span.dataset.anchor = anchor;
    mapped.set(anchor, matches);
  };
  for (const paragraph of paragraphs) {
    const text = normalized(paragraph.original);
    if (!text) continue;
    const range = locateParagraph(index.fullText, text, cursor) ?? locateParagraph(index.fullText, text, 0);
    if (!range) {
      if (text.length >= 28) unresolved.push({ anchor: paragraph.anchor, text });
      continue;
    }
    cursor = Math.max(cursor, range.end);
    assign(paragraph.anchor, spansInRange(index, range));
  }
  if (unresolved.length) {
    const columns = columnIndexes(index.runs);
    for (const paragraph of unresolved) assign(paragraph.anchor, uniqueColumnMatch(columns, paragraph.text));
  }
  return mapped;
}

/** Only reproduce regions with a unique, complete match. Other pages keep their text and source link. */
export async function pdfExcerptRect(page: PDFPageProxy, paragraph: Pick<DocumentParagraph, "original">) {
  if (page.rotate !== 0) return null;
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const runs = [];
  let pageText = "";
  for (const item of content.items) {
    if (!("str" in item) || !item.str.trim()) continue;
    const word = normalized(item.str);
    const [x, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    if (x === undefined || baseline === undefined) continue;
    const height = item.height * page.userUnit;
    runs.push({
      start: pageText.length,
      end: pageText.length + word.length,
      left: x,
      right: x + item.width * page.userUnit,
      top: baseline - height,
      bottom: baseline + height * 0.3,
    });
    pageText += word;
  }
  const selected = normalized(paragraph.original);
  if (selected.length < 8) return null;
  const start = pageText.indexOf(selected);
  if (start < 0 || start !== pageText.lastIndexOf(selected)) return null;
  const end = start + selected.length;
  let left = viewport.width;
  let right = 0;
  let top = viewport.height;
  let bottom = 0;
  for (const run of runs) {
    if (run.start >= end || run.end <= start) continue;
    left = Math.min(left, run.left);
    right = Math.max(right, run.right);
    top = Math.min(top, run.top);
    bottom = Math.max(bottom, run.bottom);
  }
  if (!(right > left && bottom > top) || bottom - top > viewport.height * 0.55) return null;
  // Reject interleaved columns. Include horizontal rules and glyphs above or below the text baseline.
  let padLeft = 9;
  let padRight = 9;
  let before = 7;
  let after = 7;
  for (const run of runs) {
    if (run.end > start && run.start < end) continue;
    // Do not borrow text or rules from an adjacent table in the same row.
    if (run.bottom >= top - before && run.top <= bottom + after) {
      if (run.right <= left) padLeft = Math.min(padLeft, (left - run.right) / 2);
      if (run.left >= right) padRight = Math.min(padRight, (run.left - right) / 2);
    }
    if (run.right <= left || run.left >= right) continue;
    if (run.bottom <= top + 1) before = Math.min(before, Math.max(0, top - run.bottom - 0.5));
    else if (run.top >= bottom - 1) after = Math.min(after, Math.max(0, run.top - bottom - 0.5));
    else if (run.start !== run.end && run.bottom > top + 3 && run.top < bottom - 3) return null;
  }
  const x = Math.max(0, left - padLeft);
  const y = Math.max(0, top - before);
  return {
    x,
    y,
    width: Math.min(viewport.width, right + padRight) - x,
    height: Math.min(viewport.height, bottom + after) - y,
  };
}

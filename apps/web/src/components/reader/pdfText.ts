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

export function mapPdfText(spans: readonly HTMLElement[], paragraphs: readonly DocumentParagraph[]) {
  let fullText = "";
  const runs = [];
  for (const span of spans) {
    const text = normalized(span.textContent ?? "");
    if (!text) continue;
    runs.push({ span, start: fullText.length, end: fullText.length + text.length });
    fullText += text;
  }

  const mapped = new Map<string, HTMLElement[]>();
  let cursor = 0;
  for (const paragraph of paragraphs) {
    const text = normalized(paragraph.original);
    if (!text) continue;
    const range = locateParagraph(fullText, text, cursor) ?? locateParagraph(fullText, text, 0);
    if (!range) continue;
    cursor = Math.max(cursor, range.end);
    const matches = [];
    for (const run of runs) {
      if (run.start >= range.end) break;
      if (run.end <= range.start || run.span.dataset.anchor) continue;
      run.span.dataset.anchor = paragraph.anchor;
      matches.push(run.span);
    }
    if (matches.length) mapped.set(paragraph.anchor, matches);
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

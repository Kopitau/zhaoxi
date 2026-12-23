import type { PDFPageProxy } from "pdfjs-dist";
import type { DocumentParagraph } from "../../api.ts";
import {
  getPageGeometry,
  locateParagraphBox,
  pdfFigureExcerptRect,
  type PageGeometry,
  type PdfRect,
} from "./pdfPageRegions.ts";

export interface PdfExcerptOptions {
  readonly kind?: "table" | "formula" | "figure";
  readonly rows?: readonly string[];
  readonly before?: string;
  readonly after?: string;
  readonly explicitRect?: PdfRect;
}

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

interface RunItem {
  readonly start: number;
  readonly end: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly str?: string;
}

function finalizeCropRect(
  runs: readonly RunItem[],
  matched: ReadonlySet<RunItem>,
  bounds: { left: number; right: number; top: number; bottom: number },
  pageWidth: number,
  pageHeight: number,
  options: { maxHeightRatio: number; allowInteriorUnmatched?: boolean; padX?: number; padY?: number },
): PdfRect | null {
  const { left, right, top, bottom } = bounds;
  if (!(right > left && bottom > top) || bottom - top > pageHeight * options.maxHeightRatio) return null;
  let padLeft = options.padX ?? 9;
  let padRight = options.padX ?? 9;
  let before = options.padY ?? 7;
  let after = options.padY ?? 7;
  for (const run of runs) {
    if (matched.has(run)) continue;
    // Do not borrow text or rules from an adjacent table or column in the same horizontal band.
    if (run.bottom >= top - before && run.top <= bottom + after) {
      if (run.right <= left) padLeft = Math.min(padLeft, Math.max(0, (left - run.right) / 2));
      if (run.left >= right) padRight = Math.min(padRight, Math.max(0, (run.left - right) / 2));
    }
    if (run.right <= left || run.left >= right) continue;
    if (run.bottom <= top + 1) before = Math.min(before, Math.max(0, top - run.bottom - 0.5));
    else if (run.top >= bottom - 1) after = Math.min(after, Math.max(0, run.top - bottom - 0.5));
    else if (
      !options.allowInteriorUnmatched &&
      run.start !== run.end &&
      run.bottom > top + 3 &&
      run.top < bottom - 3
    ) {
      return null;
    }
  }
  const x = Math.max(0, left - padLeft);
  const y = Math.max(0, top - before);
  return {
    x,
    y,
    width: Math.min(pageWidth, right + padRight) - x,
    height: Math.min(pageHeight, bottom + after) - y,
  };
}

function cropFromContextBand(
  geo: PageGeometry,
  rows: readonly string[],
  kind: "formula" | "table",
  beforeText?: string,
  afterText?: string,
): PdfRect | null {
  const beforeBox = beforeText ? locateParagraphBox(geo, beforeText) : null;
  const afterBox = afterText ? locateParagraphBox(geo, afterText) : null;

  // Determine vertical and column search band when before & after sit in the same column.
  let bandTop = 0;
  let bandBottom = geo.height;
  let colLeft = 0;
  let colRight = geo.width;
  let boundedBoth = false;
  if (beforeBox && afterBox) {
    const horizontalOverlap = Math.min(beforeBox.right, afterBox.right) - Math.max(beforeBox.left, afterBox.left);
    const sameColumn = horizontalOverlap > 20 || (beforeBox.right - beforeBox.left > geo.width * 0.5 && afterBox.right - afterBox.left > geo.width * 0.5);
    if (sameColumn && beforeBox.bottom < afterBox.top + 8) {
      bandTop = beforeBox.bottom;
      bandBottom = afterBox.top;
      boundedBoth = true;
      // Narrow column bounds for two-column papers.
      if (beforeBox.right < geo.width * 0.53 && afterBox.right < geo.width * 0.53) {
        colRight = geo.width * 0.52;
      } else if (beforeBox.left > geo.width * 0.47 && afterBox.left > geo.width * 0.47) {
        colLeft = geo.width * 0.48;
      }
    }
  } else if (beforeBox) {
    bandTop = beforeBox.bottom;
    if (beforeBox.right < geo.width * 0.53) colRight = geo.width * 0.52;
    else if (beforeBox.left > geo.width * 0.47) colLeft = geo.width * 0.48;
  } else if (afterBox) {
    bandBottom = afterBox.top;
    if (afterBox.right < geo.width * 0.53) colRight = geo.width * 0.52;
    else if (afterBox.left > geo.width * 0.47) colLeft = geo.width * 0.48;
  }

  const rowPairs = rows.map((raw) => ({ raw, key: normalized(raw) }));
  const normalizedRows = rowPairs.filter((pair) => pair.key.length > 0);
  const fullTarget = normalizedRows.map((pair) => pair.key).join("");
  const rawSymbols = rows.join("").replace(/\s+/gu, "");
  if (!fullTarget && !rawSymbols) return null;

  // Fast & ultra-reliable formula path: when tightly bracketed by before & after in the same column,
  // every run whose vertical center falls inside (bandTop, bandBottom) belongs to the formula!
  if (kind === "formula" && boundedBoth && bandBottom - bandTop <= geo.height * 0.45 && bandBottom - bandTop >= 8) {
    const inBand = geo.runs.filter((r) => {
      const midY = (r.top + r.bottom) / 2;
      return midY > bandTop && midY < bandBottom && r.right >= colLeft && r.left <= colRight;
    });
    if (inBand.length) {
      const bandText = inBand.map((r) => r.norm).join("");
      const bandRaw = inBand.map((r) => r.str.replace(/\s+/gu, "")).join("");
      const sampleChars = (fullTarget || rawSymbols).slice(0, Math.min(8, (fullTarget || rawSymbols).length));
      const haystack = fullTarget ? bandText : bandRaw;
      const matchedChars = [...sampleChars].filter((ch) => haystack.includes(ch)).length;
      if (matchedChars >= Math.min(2, sampleChars.length)) {
        let left = geo.width;
        let right = 0;
        let top = geo.height;
        let bottom = 0;
        const matched = new Set<RunItem>();
        for (const r of inBand) {
          matched.add(r);
          left = Math.min(left, r.left);
          right = Math.max(right, r.right);
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
        return finalizeCropRect(geo.runs, matched, { left, right, top, bottom }, geo.width, geo.height, {
          maxHeightRatio: 0.45,
          allowInteriorUnmatched: true,
          padX: 11,
          padY: 8,
        });
      }
    }
  }

  if (!normalizedRows.length) return null;

  // Multi-row ordered matching within the band (works for tables & unbracketed formulas).
  const candidateRuns = geo.runs.filter(
    (r) =>
      r.bottom >= bandTop - 4 &&
      r.top <= bandBottom + 4 &&
      r.right >= colLeft - 4 &&
      r.left <= colRight + 4,
  );
  if (!candidateRuns.length) return null;

  let bandText = "";
  const bandIndexed: Array<{ run: (typeof geo.runs)[number]; start: number; end: number }> = [];
  for (const run of candidateRuns) {
    bandIndexed.push({ run, start: bandText.length, end: bandText.length + run.norm.length });
    bandText += run.norm;
  }

  const matched = new Set<RunItem>();
  let cursor = 0;
  let matchedRowCount = 0;
  const maxSpan = kind === "table" ? geo.height * 0.88 : geo.height * 0.42;

  for (const { raw: rawRow, key: rowKey } of normalizedRows) {
    let idx = bandText.indexOf(rowKey, cursor);
    if (idx < 0) idx = bandText.indexOf(rowKey);
    if (idx >= 0) {
      const end = idx + rowKey.length;
      cursor = Math.max(cursor, end);
      matchedRowCount++;
      for (const item of bandIndexed) {
        if (item.start >= end || item.end <= idx) continue;
        matched.add(item.run);
      }
      continue;
    }
    // Token fallback for rows with slightly reordered columns or subscripts
    const tokens = rawRow
      .split(/\s+/u)
      .map((t) => normalized(t))
      .filter((t) => t.length >= (kind === "formula" ? 2 : 3));
    let tokenHits = 0;
    for (const token of tokens) {
      const tIdx = bandText.indexOf(token, cursor);
      if (tIdx < 0) continue;
      const tEnd = tIdx + token.length;
      for (const item of bandIndexed) {
        if (item.start >= tEnd || item.end <= tIdx) continue;
        matched.add(item.run);
      }
      tokenHits++;
    }
    if (tokenHits >= Math.max(1, Math.ceil(tokens.length * 0.5))) matchedRowCount++;
  }

  const requiredRows = kind === "table" ? Math.min(2, normalizedRows.length) : 1;
  if (matchedRowCount < requiredRows || !matched.size) return null;

  let left = geo.width;
  let right = 0;
  let top = geo.height;
  let bottom = 0;
  for (const r of matched) {
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
    top = Math.min(top, r.top);
    bottom = Math.max(bottom, r.bottom);
  }
  if (bottom - top > maxSpan) return null;

  // For formulas, absorb nearby symbolic/limit/equation-number runs sitting in the same horizontal band.
  if (kind === "formula") {
    for (const r of candidateRuns) {
      if (matched.has(r)) continue;
      if (r.bottom >= top - 4 && r.top <= bottom + 4 && r.left >= colLeft && r.right <= colRight) {
        if (r.norm.length <= 8 || /^\(?[A-Za-z]?\d+(?:\.\d+)*\)?$/u.test(r.str.trim())) {
          matched.add(r);
          left = Math.min(left, r.left);
          right = Math.max(right, r.right);
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
      }
    }
  }

  // For tables, snap cleanly to a matching vector table rect if one encloses the matched runs.
  if (kind === "table" && geo.tableRects.length) {
    const enclosing = geo.tableRects.find((rect) => {
      const ovX = Math.min(rect.x + rect.width, right) - Math.max(rect.x, left);
      const ovY = Math.min(rect.y + rect.height, bottom) - Math.max(rect.y, top);
      return ovX > (right - left) * 0.5 && ovY > (bottom - top) * 0.5;
    });
    if (enclosing) return enclosing;
  }

  return finalizeCropRect(geo.runs, matched, { left, right, top, bottom }, geo.width, geo.height, {
    maxHeightRatio: kind === "table" ? 0.88 : 0.45,
    allowInteriorUnmatched: true,
    padX: kind === "formula" ? 11 : 9,
    padY: kind === "formula" ? 8 : 7,
  });
}

/** Only reproduce regions with a unique, complete match (or context-verified formula/table/figure region).
 * Other pages keep their text and source link. */
export async function pdfExcerptRect(
  page: PDFPageProxy,
  paragraph: Pick<DocumentParagraph, "original">,
  options?: PdfExcerptOptions,
): Promise<PdfRect | null> {
  if (options?.explicitRect) return options.explicitRect;
  if (options?.kind === "figure") {
    return pdfFigureExcerptRect(page, paragraph.original, {
      before: options.before,
      after: options.after,
    });
  }
  if (page.rotate !== 0) return null;
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const runs: RunItem[] = [];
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
      str: item.str,
    });
    pageText += word;
  }
  const selected = normalized(paragraph.original);
  const minLength = options?.kind === "formula" ? 3 : 8;
  const maxHeightRatio = options?.kind === "table" ? 0.88 : options?.kind === "formula" ? 0.45 : 0.55;

  if (selected.length >= minLength) {
    const start = pageText.indexOf(selected);
    if (start >= 0 && start === pageText.lastIndexOf(selected)) {
      const end = start + selected.length;
      let left = viewport.width;
      let right = 0;
      let top = viewport.height;
      let bottom = 0;
      const matched = new Set<RunItem>();
      for (const run of runs) {
        if (run.start >= end || run.end <= start) continue;
        matched.add(run);
        left = Math.min(left, run.left);
        right = Math.max(right, run.right);
        top = Math.min(top, run.top);
        bottom = Math.max(bottom, run.bottom);
      }
      const exact = finalizeCropRect(runs, matched, { left, right, top, bottom }, viewport.width, viewport.height, {
        maxHeightRatio,
        padX: options?.kind === "formula" ? 11 : 9,
        padY: options?.kind === "formula" ? 8 : 7,
      });
      if (exact) return exact;
    }
  }

  // Fallback for formulas and multi-row tables whose PDF glyph paint order differs from extracted text.
  if (options?.kind === "formula" || options?.kind === "table") {
    const geo = await getPageGeometry(page);
    if (geo) {
      const rows = options.rows?.length ? options.rows : paragraph.original.split("\n");
      return cropFromContextBand(geo, rows, options.kind, options.before, options.after);
    }
  }

  return null;
}

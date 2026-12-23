import type { PDFPageProxy } from "pdfjs-dist";
import type { DocumentParagraph } from "../../api.ts";
import type { PdfTable } from "./pdfTables.ts";

// Standard pdfjs-dist v5 OPS numeric opcodes (kept as constants so Node tests never import pdfjs browser canvas).
const PDF_OPS = {
  save: 10,
  restore: 11,
  transform: 12,
  moveTo: 13,
  lineTo: 14,
  curveTo: 15,
  curveTo2: 16,
  curveTo3: 17,
  closePath: 18,
  rectangle: 19,
  paintImageMaskXObject: 83,
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageXObjectRepeat: 88,
  constructPath: 91,
} as const;

export interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface TextRunBox {
  readonly str: string;
  readonly norm: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly start: number;
  readonly end: number;
}

interface Segment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

interface GraphicBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface PageGeometry {
  readonly width: number;
  readonly height: number;
  readonly runs: readonly TextRunBox[];
  readonly fullText: string;
  readonly tableRects: readonly PdfRect[];
  readonly graphicRects: readonly PdfRect[];
  readonly vectorRects: readonly GraphicBox[];
}

const geometryCache = new WeakMap<PDFPageProxy, Promise<PageGeometry | null>>();

function normalized(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

type Matrix6 = [number, number, number, number, number, number];

function mulMatrix(a: Matrix6, b: Matrix6): Matrix6 {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function applyMatrix(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function toViewportBox(
  viewport: { convertToViewportPoint(x: number, y: number): number[] },
  ctm: Matrix6,
  x: number,
  y: number,
  w: number,
  h: number,
): GraphicBox {
  const corners = [
    applyMatrix(ctm, x, y),
    applyMatrix(ctm, x + w, y),
    applyMatrix(ctm, x, y + h),
    applyMatrix(ctm, x + w, y + h),
  ].map(([px, py]) => viewport.convertToViewportPoint(px, py));
  const xs = corners.map((c) => c[0] ?? 0);
  const ys = corners.map((c) => c[1] ?? 0);
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}

function extractVectorPrimitives(
  opList: { fnArray: readonly number[]; argsArray: readonly unknown[] },
  viewport: { width: number; height: number; convertToViewportPoint(x: number, y: number): number[] },
): { horizontals: Segment[]; verticals: Segment[]; rects: GraphicBox[]; images: GraphicBox[] } {
  const OPS = PDF_OPS;
  const horizontals: Segment[] = [];
  const verticals: Segment[] = [];
  const rects: GraphicBox[] = [];
  const images: GraphicBox[] = [];
  const stack: Matrix6[] = [];
  let ctm: Matrix6 = [1, 0, 0, 1, 0, 0];

  const pushSegment = (p1: [number, number], p2: [number, number]) => {
    const v1 = viewport.convertToViewportPoint(p1[0], p1[1]);
    const v2 = viewport.convertToViewportPoint(p2[0], p2[1]);
    const x1 = v1[0] ?? 0;
    const y1 = v1[1] ?? 0;
    const x2 = v2[0] ?? 0;
    const y2 = v2[1] ?? 0;
    const dx = Math.abs(x2 - x1);
    const dy = Math.abs(y2 - y1);
    if (dy <= 1.8 && dx >= 32) {
      horizontals.push({ x1: Math.min(x1, x2), y1: (y1 + y2) / 2, x2: Math.max(x1, x2), y2: (y1 + y2) / 2 });
    } else if (dx <= 1.8 && dy >= 14) {
      verticals.push({ x1: (x1 + x2) / 2, y1: Math.min(y1, y2), x2: (x1 + x2) / 2, y2: Math.max(y1, y2) });
    }
  };

  const pushRect = (x: number, y: number, w: number, h: number) => {
    const box = toViewportBox(viewport, ctm, x, y, w, h);
    const bw = box.right - box.left;
    const bh = box.bottom - box.top;
    // Ignore full-page background fills
    if (bw > viewport.width * 0.96 && bh > viewport.height * 0.94) return;
    if (bh <= 3.5 && bw >= 32) {
      // Thin filled rule (common in Chrome & LaTeX PDFs for borders/hlines!)
      const midY = (box.top + box.bottom) / 2;
      horizontals.push({ x1: box.left, y1: midY, x2: box.right, y2: midY });
    } else if (bw <= 3.5 && bh >= 14) {
      const midX = (box.left + box.right) / 2;
      verticals.push({ x1: midX, y1: box.top, x2: midX, y2: box.bottom });
    } else if (bw >= 24 && bh >= 10) {
      rects.push(box);
      // Bordered cells also contribute top & bottom horizontal edges
      if (bw >= 36 && bh <= viewport.height * 0.35) {
        horizontals.push({ x1: box.left, y1: box.top, x2: box.right, y2: box.top });
        horizontals.push({ x1: box.left, y1: box.bottom, x2: box.right, y2: box.bottom });
      }
    }
  };

  const handleConstructPath = (args: readonly unknown[]) => {
    // pdfjs-dist v5 constructPath args can be [ops, coords, minMax] OR [strokeOp, [packedBuffer], minMax]
    const first = args[0];
    const second = args[1];
    if (Array.isArray(first) && Array.isArray(second)) {
      let idx = 0;
      let curX = 0;
      let curY = 0;
      let startX = 0;
      let startY = 0;
      for (const op of first) {
        if (op === OPS.moveTo) {
          curX = Number(second[idx++] ?? 0);
          curY = Number(second[idx++] ?? 0);
          startX = curX;
          startY = curY;
        } else if (op === OPS.lineTo) {
          const nx = Number(second[idx++] ?? 0);
          const ny = Number(second[idx++] ?? 0);
          pushSegment(applyMatrix(ctm, curX, curY), applyMatrix(ctm, nx, ny));
          curX = nx;
          curY = ny;
        } else if (op === OPS.curveTo) {
          idx += 4;
          curX = Number(second[idx++] ?? curX);
          curY = Number(second[idx++] ?? curY);
        } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
          idx += 2;
          curX = Number(second[idx++] ?? curX);
          curY = Number(second[idx++] ?? curY);
        } else if (op === OPS.closePath) {
          if (curX !== startX || curY !== startY) {
            pushSegment(applyMatrix(ctm, curX, curY), applyMatrix(ctm, startX, startY));
          }
          curX = startX;
          curY = startY;
        } else if (op === OPS.rectangle) {
          const rx = Number(second[idx++] ?? 0);
          const ry = Number(second[idx++] ?? 0);
          const rw = Number(second[idx++] ?? 0);
          const rh = Number(second[idx++] ?? 0);
          pushRect(rx, ry, rw, rh);
        }
      }
      return;
    }
    // pdfjs-dist v5 packed DrawOPS format: args = [paintOp, [Float32Array | Path2D], minMax]
    if (typeof first === "number") {
      if (Array.isArray(second) && second[0] && ArrayBuffer.isView(second[0])) {
        const data = second[0] as Float32Array;
        let idx = 0;
        let curX = 0;
        let curY = 0;
        let startX = 0;
        let startY = 0;
        while (idx < data.length) {
          const op = data[idx++]!;
          if (op === 0 /* moveTo */) {
            curX = data[idx++] ?? 0;
            curY = data[idx++] ?? 0;
            startX = curX;
            startY = curY;
          } else if (op === 1 /* lineTo */) {
            const nx = data[idx++] ?? 0;
            const ny = data[idx++] ?? 0;
            pushSegment(applyMatrix(ctm, curX, curY), applyMatrix(ctm, nx, ny));
            curX = nx;
            curY = ny;
          } else if (op === 2 /* curveTo */) {
            idx += 4;
            curX = data[idx++] ?? curX;
            curY = data[idx++] ?? curY;
          } else if (op === 3 /* quadraticCurveTo */) {
            idx += 2;
            curX = data[idx++] ?? curX;
            curY = data[idx++] ?? curY;
          } else if (op === 4 /* closePath */) {
            if (curX !== startX || curY !== startY) {
              pushSegment(applyMatrix(ctm, curX, curY), applyMatrix(ctm, startX, startY));
            }
            curX = startX;
            curY = startY;
          } else {
            break;
          }
        }
      }
      // Always inspect minMax (args[2]), which remains intact even after pdf.js replaces data[0] with Path2D.
      const minMax = args[2];
      const coords =
        Array.isArray(minMax) || minMax instanceof Float32Array || minMax instanceof Float64Array
          ? (minMax as ArrayLike<number>)
          : null;
      if (coords && coords.length >= 4) {
        const x0 = Number(coords[0]);
        const y0 = Number(coords[1]);
        const x1 = Number(coords[2]);
        const y1 = Number(coords[3]);
        if (Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1)) {
          const w = x1 - x0;
          const h = y1 - y0;
          if (w >= 0 && h >= 0) {
            pushRect(x0, y0, w, h);
          }
        }
      }
    }
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i]!;
    const args = (opList.argsArray[i] ?? []) as readonly unknown[];
    if (fn === OPS.save) {
      stack.push([...ctm]);
    } else if (fn === OPS.restore) {
      ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
    } else if (fn === OPS.transform && args.length >= 6) {
      ctm = mulMatrix(ctm, [
        Number(args[0]),
        Number(args[1]),
        Number(args[2]),
        Number(args[3]),
        Number(args[4]),
        Number(args[5]),
      ]);
    } else if (fn === OPS.constructPath) {
      handleConstructPath(args);
    } else if (fn === OPS.rectangle && args.length >= 4) {
      pushRect(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3]));
    } else if (
      fn === OPS.paintImageXObject ||
      fn === OPS.paintInlineImageXObject ||
      fn === OPS.paintImageMaskXObject ||
      fn === OPS.paintImageXObjectRepeat
    ) {
      const box = toViewportBox(viewport, ctm, 0, 0, 1, 1);
      const bw = box.right - box.left;
      const bh = box.bottom - box.top;
      if (bw >= 48 && bh >= 32 && !(bw > viewport.width * 0.95 && bh > viewport.height * 0.92)) {
        images.push(box);
      }
    }
  }
  return { horizontals, verticals, rects, images };
}

/** Merge collinear horizontal segments at the same Y into full table row rules. */
function mergeHorizontalRules(segments: readonly Segment[]): Segment[] {
  const sorted = [...segments].sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  const merged: Segment[] = [];
  for (const seg of sorted) {
    const last = merged.at(-1);
    if (last && Math.abs(last.y1 - seg.y1) <= 2.2 && seg.x1 <= last.x2 + 12) {
      merged[merged.length - 1] = {
        x1: Math.min(last.x1, seg.x1),
        y1: (last.y1 + seg.y1) / 2,
        x2: Math.max(last.x2, seg.x2),
        y2: (last.y2 + seg.y2) / 2,
      };
    } else {
      merged.push(seg);
    }
  }
  // Deduplicate rules that overlap completely at the same Y
  const deduped: Segment[] = [];
  for (const seg of merged) {
    const duplicate = deduped.find(
      (d) => Math.abs(d.y1 - seg.y1) <= 2.2 && Math.abs(d.x1 - seg.x1) <= 4 && Math.abs(d.x2 - seg.x2) <= 4,
    );
    if (!duplicate) deduped.push(seg);
  }
  return deduped;
}

/** Group stacked horizontal rules of matching horizontal span into vector table bounding boxes. */
export function clusterTableRects(
  horizontals: readonly Segment[],
  verticals: readonly Segment[],
  runs: readonly TextRunBox[],
  pageWidth: number,
  pageHeight: number,
): PdfRect[] {
  const rules = mergeHorizontalRules(horizontals).filter((r) => {
    const w = r.x2 - r.x1;
    // Ignore page top/bottom margin hairlines and tiny fraction bars (< 110pt wide)
    return w >= 110 && r.y1 > pageHeight * 0.04 && r.y1 < pageHeight * 0.96;
  });
  if (rules.length < 3) return [];

  const groups: Array<{ x1: number; x2: number; ys: number[] }> = [];
  for (const rule of rules) {
    let matched = false;
    for (const group of groups) {
      const sameSpan =
        Math.abs(rule.x1 - group.x1) <= Math.max(24, (group.x2 - group.x1) * 0.14) &&
        Math.abs(rule.x2 - group.x2) <= Math.max(24, (group.x2 - group.x1) * 0.14);
      const lastY = group.ys.at(-1)!;
      const gap = rule.y1 - lastY;
      // Adjacent table rules should sit within a reasonable vertical span (<= 160pt for tall wrapped rows)
      if (sameSpan && gap >= 6 && gap <= 165) {
        group.x1 = Math.min(group.x1, rule.x1);
        group.x2 = Math.max(group.x2, rule.x2);
        group.ys.push(rule.y1);
        matched = true;
        break;
      }
    }
    if (!matched) {
      groups.push({ x1: rule.x1, x2: rule.x2, ys: [rule.y1] });
    }
  }

  const tables: PdfRect[] = [];
  for (const group of groups) {
    if (group.ys.length < 3) continue;
    const top = group.ys[0]!;
    const bottom = group.ys.at(-1)!;
    const width = group.x2 - group.x1;
    const height = bottom - top;
    if (height < 28 || height > pageHeight * 0.88) continue;

    // Verify there is actual multi-column or tabular text inside the rule box
    const insideRuns = runs.filter(
      (r) =>
        r.norm.length > 0 &&
        r.bottom >= top + 1 &&
        r.top <= bottom - 1 &&
        r.right >= group.x1 - 4 &&
        r.left <= group.x2 + 4,
    );
    if (insideRuns.length < 4) continue;

    // Check column structure: either >= 2 vertical dividers inside the box OR multiple distinct X-aligned columns
    const insideVerticals = verticals.filter(
      (v) =>
        v.x1 >= group.x1 - 4 &&
        v.x1 <= group.x2 + 4 &&
        v.y2 >= top + 4 &&
        v.y1 <= bottom - 4 &&
        v.y2 - v.y1 >= Math.min(20, height * 0.35),
    );
    const hasRowGrid = group.ys.length >= 4 || insideVerticals.length >= 2;
    const lineBuckets = new Map<number, TextRunBox[]>();
    for (const run of insideRuns) {
      const key = Math.round(run.top / 6);
      const bucket = lineBuckets.get(key) ?? [];
      bucket.push(run);
      lineBuckets.set(key, bucket);
    }
    let multiColumnLines = 0;
    for (const line of lineBuckets.values()) {
      line.sort((a, b) => a.left - b.left);
      for (let k = 1; k < line.length; k++) {
        if (line[k]!.left - line[k - 1]!.right >= 12) {
          multiColumnLines++;
          break;
        }
      }
    }
    if (!hasRowGrid && multiColumnLines < 2) continue;
    // Reject single-column decorative boxes with only 1-2 lines of prose
    if (lineBuckets.size < 2) continue;
    // Reject if the horizontal span covers almost no multi-column spread and looks like a code block
    if (!insideVerticals.length && group.ys.length === 3 && multiColumnLines < 2) continue;

    const padX = 6;
    const padY = 5;
    const x = Math.max(0, group.x1 - padX);
    const y = Math.max(0, top - padY);
    tables.push({
      x,
      y,
      width: Math.min(pageWidth, group.x2 + padX) - x,
      height: Math.min(pageHeight, bottom + padY) - y,
    });
  }
  return tables;
}

function mergeGraphicBoxes(boxes: readonly GraphicBox[], pageWidth: number, pageHeight: number): PdfRect[] {
  if (!boxes.length) return [];
  const merged: GraphicBox[] = [];
  for (const box of [...boxes].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const existing = merged.find(
      (m) =>
        box.left <= m.right + 16 &&
        box.right >= m.left - 16 &&
        box.top <= m.bottom + 16 &&
        box.bottom >= m.top - 16,
    );
    if (existing) {
      merged[merged.indexOf(existing)] = {
        left: Math.min(existing.left, box.left),
        right: Math.max(existing.right, box.right),
        top: Math.min(existing.top, box.top),
        bottom: Math.max(existing.bottom, box.bottom),
      };
    } else {
      merged.push({ ...box });
    }
  }
  return merged
    .filter((b) => b.right - b.left >= 56 && b.bottom - b.top >= 36)
    .map((b) => {
      const x = Math.max(0, b.left - 6);
      const y = Math.max(0, b.top - 6);
      return {
        x,
        y,
        width: Math.min(pageWidth, b.right + 6) - x,
        height: Math.min(pageHeight, b.bottom + 6) - y,
      };
    });
}

export function getPageGeometry(page: PDFPageProxy): Promise<PageGeometry | null> {
  const cached = geometryCache.get(page);
  if (cached) return cached;
  const promise = (async (): Promise<PageGeometry | null> => {
    if (page.rotate !== 0) return null;
    const viewport = page.getViewport({ scale: 1 });
    const [content, opList] = await Promise.all([
      page.getTextContent(),
      typeof page.getOperatorList === "function"
        ? page.getOperatorList().catch(() => null)
        : Promise.resolve(null),
    ]);
    const runs: TextRunBox[] = [];
    let fullText = "";
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const norm = normalized(item.str);
      const [x, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
      if (x === undefined || baseline === undefined) continue;
      const height = Math.max(4, (item.height || 10) * page.userUnit);
      runs.push({
        str: item.str,
        norm,
        start: fullText.length,
        end: fullText.length + norm.length,
        left: x,
        right: x + item.width * page.userUnit,
        top: baseline - height,
        bottom: baseline + height * 0.3,
      });
      fullText += norm;
    }
    const primitives = opList
      ? extractVectorPrimitives(opList, viewport)
      : { horizontals: [], verticals: [], rects: [], images: [] };
    const tableRects = clusterTableRects(
      primitives.horizontals,
      primitives.verticals,
      runs,
      viewport.width,
      viewport.height,
    );
    const graphicRects = mergeGraphicBoxes(primitives.images, viewport.width, viewport.height);
    return {
      width: viewport.width,
      height: viewport.height,
      runs,
      fullText,
      tableRects,
      graphicRects,
      vectorRects: primitives.rects,
    };
  })();
  geometryCache.set(page, promise);
  return promise;
}

/** Locate a paragraph's approximate vertical/horizontal box on a page from its normalized text. */
export function locateParagraphBox(geo: PageGeometry, text: string): GraphicBox | null {
  const key = normalized(text);
  if (key.length < 3) return null;
  let start = geo.fullText.indexOf(key);
  let end = start >= 0 ? start + key.length : -1;
  if (start < 0 && key.length >= 24) {
    const head = geo.fullText.indexOf(key.slice(0, 14));
    const tail = head >= 0 ? geo.fullText.indexOf(key.slice(-14), head + 10) : -1;
    if (head >= 0 && tail >= 0 && tail + 14 - head <= key.length * 1.4 + 40) {
      start = head;
      end = tail + 14;
    }
  }
  if (start < 0 || end <= start) return null;
  let left = geo.width;
  let right = 0;
  let top = geo.height;
  let bottom = 0;
  for (const run of geo.runs) {
    if (run.start >= end || run.end <= start) continue;
    left = Math.min(left, run.left);
    right = Math.max(right, run.right);
    top = Math.min(top, run.top);
    bottom = Math.max(bottom, run.bottom);
  }
  return right > left && bottom > top ? { left, right, top, bottom } : null;
}

/**
 * Given a Figure or Table caption paragraph, locate its corresponding visual figure/table crop
 * on the PDF page using images, vector table boxes, and surrounding prose boundaries.
 */
export async function pdfFigureExcerptRect(
  page: PDFPageProxy,
  caption: string,
  options?: { before?: string; after?: string },
): Promise<PdfRect | null> {
  const geo = await getPageGeometry(page);
  if (!geo) return null;
  const capBox = locateParagraphBox(geo, caption);
  if (!capBox) return null;

  const isTableCaption = /^(?:Tab(?:le)?\.?|表)/iu.test(caption.trim());
  const capCenterX = (capBox.left + capBox.right) / 2;
  const inRightCol = capBox.left >= geo.width * 0.48 && capBox.left < geo.width * 0.62;
  const inLeftCol = capBox.left < geo.width * 0.18 && capBox.right < geo.width * 0.52 && capBox.right > geo.width * 0.3;
  const colLeft = inRightCol ? geo.width * 0.48 : 0;
  const colRight = inLeftCol ? geo.width * 0.52 : geo.width;

  // 1. If it's a table caption, check if a detected vector table rect sits directly below or above it!
  if (isTableCaption && geo.tableRects.length) {
    const matchingTable = geo.tableRects
      .filter((r) => r.x + r.width >= colLeft && r.x <= colRight)
      .map((r) => {
        const belowDist = r.y - capBox.bottom;
        const aboveDist = capBox.top - (r.y + r.height);
        const dist = belowDist >= -12 ? belowDist : aboveDist >= -12 ? aboveDist : Number.POSITIVE_INFINITY;
        return { r, dist };
      })
      .filter((item) => item.dist <= 95)
      .sort((a, b) => a.dist - b.dist)[0];
    if (matchingTable) return matchingTable.r;
  }

  // 2. Check if an embedded raster graphic sits directly above (or below for top-of-page captions)
  const matchingGraphic = geo.graphicRects
    .filter((r) => r.x + r.width >= colLeft && r.x <= colRight && Math.abs(r.x + r.width / 2 - capCenterX) < geo.width * 0.45)
    .map((r) => {
      const aboveDist = capBox.top - (r.y + r.height);
      const belowDist = r.y - capBox.bottom;
      const dist =
        aboveDist >= -14 && aboveDist <= 110
          ? aboveDist
          : capBox.top < geo.height * 0.25 && belowDist >= -14 && belowDist <= 90
            ? belowDist
            : Number.POSITIVE_INFINITY;
      return { r, dist };
    })
    .sort((a, b) => a.dist - b.dist)[0];
  if (matchingGraphic && Number.isFinite(matchingGraphic.dist)) {
    return matchingGraphic.r;
  }

  // 3. Fallback for vector figures (SVG/TikZ/Matplotlib/Mermaid charts) without raster XObjects:
  // First cluster vector shapes directly above the caption (ignoring text labels inside the diagram!),
  // then fall back to the band below the nearest prose paragraph above the caption.
  if (!isTableCaption) {
    const beforeBox = options?.before ? locateParagraphBox(geo, options.before) : null;
    const sameColumnBefore =
      beforeBox &&
      beforeBox.bottom < capBox.top - 32 &&
      beforeBox.right >= colLeft &&
      beforeBox.left <= colRight;
    const searchCeiling = Math.max(geo.height * 0.04, capBox.top - geo.height * 0.52);

    const candidateShapes = geo.vectorRects
      .filter(
        (b) =>
          b.bottom <= capBox.top + 6 &&
          b.top >= searchCeiling &&
          b.right >= colLeft &&
          b.left <= colRight &&
          b.right - b.left < geo.width * 0.94 &&
          b.bottom - b.top < geo.height * 0.55,
      )
      .sort((a, b) => b.bottom - a.bottom);

    if (candidateShapes.length && capBox.top - candidateShapes[0]!.bottom <= 95) {
      // Grow upward from shapes closest to the caption so unrelated boxes higher on the page stay excluded.
      let left = candidateShapes[0]!.left;
      let right = candidateShapes[0]!.right;
      let top = candidateShapes[0]!.top;
      let bottom = candidateShapes[0]!.bottom;
      let grew = true;
      const used = new Set<GraphicBox>([candidateShapes[0]!]);
      while (grew) {
        grew = false;
        for (const box of candidateShapes) {
          if (used.has(box)) continue;
          if (box.bottom >= top - 45 && box.top <= bottom + 24) {
            used.add(box);
            left = Math.min(left, box.left);
            right = Math.max(right, box.right);
            top = Math.min(top, box.top);
            bottom = Math.max(bottom, box.bottom);
            grew = true;
          }
        }
      }
      // Include diagram text labels sitting inside or immediately around the vector shapes.
      for (const run of geo.runs) {
        if (
          run.bottom <= capBox.top - 2 &&
          run.top >= top - 12 &&
          run.bottom <= bottom + 12 &&
          run.right >= left - 18 &&
          run.left <= right + 18
        ) {
          left = Math.min(left, run.left);
          right = Math.max(right, run.right);
          top = Math.min(top, run.top);
          bottom = Math.max(bottom, run.bottom);
        }
      }
      if (right - left >= 48 && bottom - top >= 30) {
        const x = Math.max(0, left - 10);
        const y = Math.max(0, top - 10);
        return {
          x,
          y,
          width: Math.min(geo.width, right + 10) - x,
          height: Math.min(capBox.top - 2, bottom + 10) - y,
        };
      }
    }

    const ceiling = sameColumnBefore
      ? Math.max(geo.height * 0.04, beforeBox.bottom + 4)
      : Math.max(geo.height * 0.05, capBox.top - geo.height * 0.46);
    const height = capBox.top - ceiling;
    if (height >= 55 && height <= geo.height * 0.65) {
      const left = Math.max(0, Math.min(colLeft ? colLeft : geo.width * 0.05, capBox.left - 8));
      const right = Math.min(geo.width, Math.max(colRight < geo.width ? colRight : geo.width * 0.95, capBox.right + 8));
      return {
        x: left,
        y: Math.max(0, ceiling),
        width: right - left,
        height: Math.max(0, capBox.top - 4 - Math.max(0, ceiling)),
      };
    }
  }
  return null;
}

/**
 * Detect captionless tables on a PDF page by mapping the page's paragraphs against
 * PDF vector table rectangles (`getPageGeometry`). Used in Focus Mode so HTML/Chrome/Word/LaTeX
 * tables without a "Table N." caption still coalesce and render crisply as PDF tables!
 */
export async function detectPageVectorTables(
  page: PDFPageProxy,
  pageParagraphs: readonly DocumentParagraph[],
  claimedAnchors: ReadonlySet<string>,
): Promise<Map<string, PdfTable & { rect: PdfRect }>> {
  const result = new Map<string, PdfTable & { rect: PdfRect }>();
  const geo = await getPageGeometry(page);
  if (!geo || !geo.tableRects.length) return result;

  for (const rect of geo.tableRects) {
    const matchedIndices: number[] = [];
    for (let i = 0; i < pageParagraphs.length; i++) {
      const p = pageParagraphs[i]!;
      if (claimedAnchors.has(p.anchor) || result.has(p.anchor)) continue;
      if (p.kind === "heading" || p.isAuthor || p.frontMatter) continue;
      const box = locateParagraphBox(geo, p.original);
      if (!box) continue;
      const centerY = (box.top + box.bottom) / 2;
      const centerX = (box.left + box.right) / 2;
      const inside =
        centerY >= rect.y - 4 &&
        centerY <= rect.y + rect.height + 4 &&
        centerX >= rect.x - 10 &&
        centerX <= rect.x + rect.width + 10;
      if (inside) matchedIndices.push(i);
    }
    if (matchedIndices.length < 1) continue;
    // Require a contiguous run of paragraphs so we never reorder across unrelated text
    const start = matchedIndices[0]!;
    const end = matchedIndices.at(-1)!;
    if (end - start + 1 !== matchedIndices.length) continue;
    const rows = pageParagraphs.slice(start, end + 1);
    const annotated = rows.filter((r) => r.note || r.marked || r.edited || r.highlighted);
    if (annotated.length > 1) continue;
    const primary = annotated[0] ?? rows[0]!;
    const original = rows.map((r) => r.original).join("\n");
    const translation = rows.some((r) => r.translation)
      ? rows.map((r) => r.translation || r.original).join("\n")
      : "";
    const table: PdfTable & { rect: PdfRect } = {
      rows,
      primary,
      original,
      translation,
      caption: "",
      translatedCaption: primary.edited ? primary.translation : "",
      rect,
    };
    for (const row of rows) result.set(row.anchor, table);
  }
  return result;
}

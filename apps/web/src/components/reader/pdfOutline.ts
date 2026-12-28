import type * as pdfjs from "pdfjs-dist";

export interface PdfOutlineItem {
  readonly id: string;
  readonly title: string;
  readonly page: number | null;
  readonly level: number;
  readonly dest?: string | readonly unknown[] | null;
}

export interface PdfLinkRect {
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
}

export interface PdfPageLink {
  readonly id: string;
  readonly rect: PdfLinkRect;
  readonly url?: string;
  readonly dest?: string | readonly unknown[] | null;
  readonly title: string;
}

export interface ResolvedPdfDestination {
  readonly page: number;
  readonly yFraction?: number;
}

const MAX_OUTLINE_ITEMS = 1200;
const MAX_OUTLINE_DEPTH = 6;
const EAGER_RESOLVE_LIMIT = 300;

export function isSafeExternalPdfUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

export function convertAnnotationRect(
  rect: readonly number[],
  viewport: Pick<pdfjs.PageViewport, "width" | "height" | "convertToViewportRectangle">,
): PdfLinkRect | null {
  if (!Array.isArray(rect) || rect.length < 4 || viewport.width <= 0 || viewport.height <= 0) return null;
  const [x1, y1, x2, y2] = viewport.convertToViewportRectangle([rect[0]!, rect[1]!, rect[2]!, rect[3]!]);
  const left = Math.max(0, Math.min(x1!, x2!));
  const right = Math.min(viewport.width, Math.max(x1!, x2!));
  const top = Math.max(0, Math.min(y1!, y2!));
  const bottom = Math.min(viewport.height, Math.max(y1!, y2!));
  const width = right - left;
  const height = bottom - top;
  if (width < 2 || height < 2) return null;
  return {
    leftPct: (left / viewport.width) * 100,
    topPct: (top / viewport.height) * 100,
    widthPct: (width / viewport.width) * 100,
    heightPct: (height / viewport.height) * 100,
  };
}

export async function resolvePdfDestination(
  pdf: pdfjs.PDFDocumentProxy,
  dest: string | readonly unknown[] | null | undefined,
): Promise<ResolvedPdfDestination | null> {
  if (!dest) return null;
  try {
    const explicit =
      typeof dest === "string" ? await pdf.getDestination(dest) : Array.isArray(dest) ? dest : null;
    if (!explicit || !explicit.length) return null;
    const ref = explicit[0];
    let pageIndex = -1;
    if (typeof ref === "number" && Number.isInteger(ref) && ref >= 0) {
      pageIndex = ref;
    } else if (ref && typeof ref === "object") {
      pageIndex = await pdf.getPageIndex(ref as Parameters<pdfjs.PDFDocumentProxy["getPageIndex"]>[0]);
    }
    if (pageIndex < 0 || pageIndex >= pdf.numPages) return null;
    const page = pageIndex + 1;
    let yFraction: number | undefined;
    const fitType =
      explicit[1] && typeof explicit[1] === "object" && "name" in explicit[1]
        ? String((explicit[1] as { name?: unknown }).name)
        : "";
    const rawTop = fitType === "XYZ" ? explicit[3] : fitType === "FitH" || fitType === "FitBH" ? explicit[2] : undefined;
    if (typeof rawTop === "number" && Number.isFinite(rawTop)) {
      try {
        const pdfPage = await pdf.getPage(page);
        const vp = pdfPage.getViewport({ scale: 1 });
        if (vp.height > 0) {
          const [, vy] = vp.convertToViewportPoint(0, rawTop);
          yFraction = Math.max(0, Math.min(0.95, vy! / vp.height));
        }
      } catch {
        // Page number alone is still sufficient for jumping.
      }
    }
    return { page, yFraction };
  } catch {
    return null;
  }
}

interface RawOutlineNode {
  title?: string;
  dest?: string | readonly unknown[] | null;
  items?: readonly RawOutlineNode[];
}

export async function loadPdfOutline(pdf: pdfjs.PDFDocumentProxy): Promise<PdfOutlineItem[]> {
  let raw: readonly RawOutlineNode[] | null = null;
  try {
    raw = (await pdf.getOutline()) as readonly RawOutlineNode[] | null;
  } catch {
    return [];
  }
  if (!raw?.length) return [];

  const flat: Array<{ id: string; title: string; level: number; dest?: string | readonly unknown[] | null }> = [];
  const walk = (nodes: readonly RawOutlineNode[], level: number) => {
    for (const node of nodes) {
      if (flat.length >= MAX_OUTLINE_ITEMS) return;
      const title = (node.title ?? "").replace(/\s+/gu, " ").trim();
      if (title) {
        flat.push({
          id: `pdf-outline-${flat.length}`,
          title,
          level,
          dest: node.dest ?? null,
        });
      }
      if (node.items?.length && level < MAX_OUTLINE_DEPTH) {
        walk(node.items, level + 1);
      }
    }
  };
  walk(raw, 0);
  if (!flat.length) return [];

  const resolvedPages = new Map<number, number | null>();
  const eagerCount = Math.min(flat.length, EAGER_RESOLVE_LIMIT);
  await Promise.all(
    Array.from({ length: eagerCount }, async (_, index) => {
      const dest = flat[index]!.dest;
      if (!dest) {
        resolvedPages.set(index, null);
        return;
      }
      try {
        const explicit =
          typeof dest === "string" ? await pdf.getDestination(dest) : Array.isArray(dest) ? dest : null;
        const ref = explicit?.[0];
        if (typeof ref === "number" && Number.isInteger(ref) && ref >= 0 && ref < pdf.numPages) {
          resolvedPages.set(index, ref + 1);
          return;
        }
        if (ref && typeof ref === "object") {
          const idx = await pdf.getPageIndex(ref as Parameters<pdfjs.PDFDocumentProxy["getPageIndex"]>[0]);
          resolvedPages.set(index, idx >= 0 && idx < pdf.numPages ? idx + 1 : null);
          return;
        }
      } catch {
        // Ignore broken bookmark targets.
      }
      resolvedPages.set(index, null);
    }),
  );

  return flat.map((item, index) => ({
    ...item,
    page: resolvedPages.get(index) ?? null,
  }));
}

export function filterPdfOutline(items: readonly PdfOutlineItem[], query: string): PdfOutlineItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter(
    (item) => item.title.toLowerCase().includes(q) || (item.page !== null && String(item.page) === q),
  );
}

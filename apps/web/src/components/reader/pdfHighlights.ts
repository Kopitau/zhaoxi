export interface PdfHighlightRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PdfHighlight {
  readonly id: string;
  readonly page: number;
  readonly color: string;
  readonly quote: string;
  readonly note: string;
  readonly rects: readonly PdfHighlightRect[];
  readonly createdAt: string;
}

export interface PdfHighlightPaletteItem {
  readonly id: string;
  readonly label: string;
  readonly fillLight: string;
  readonly fillDark: string;
  readonly swatch: string;
  readonly border: string;
}

export const PDF_HIGHLIGHT_PALETTE: readonly PdfHighlightPaletteItem[] = [
  {
    id: "yellow",
    label: "黄",
    fillLight: "rgba(253, 224, 71, 0.44)",
    fillDark: "rgba(250, 204, 21, 0.30)",
    swatch: "#facc15",
    border: "#eab308",
  },
  {
    id: "blue",
    label: "蓝",
    fillLight: "rgba(147, 197, 253, 0.45)",
    fillDark: "rgba(96, 165, 250, 0.30)",
    swatch: "#60a5fa",
    border: "#3b82f6",
  },
  {
    id: "green",
    label: "绿",
    fillLight: "rgba(134, 239, 172, 0.44)",
    fillDark: "rgba(74, 222, 128, 0.28)",
    swatch: "#4ade80",
    border: "#22c55e",
  },
  {
    id: "pink",
    label: "红",
    fillLight: "rgba(253, 164, 175, 0.46)",
    fillDark: "rgba(251, 113, 133, 0.32)",
    swatch: "#fb7185",
    border: "#f43f5e",
  },
  {
    id: "purple",
    label: "紫",
    fillLight: "rgba(216, 180, 254, 0.46)",
    fillDark: "rgba(192, 132, 252, 0.30)",
    swatch: "#c084fc",
    border: "#a855f7",
  },
];

export function pdfHighlightColor(id?: string): PdfHighlightPaletteItem {
  return PDF_HIGHLIGHT_PALETTE.find((item) => item.id === id) ?? PDF_HIGHLIGHT_PALETTE[0]!;
}

/** Merge raw normalized line rects on the same baseline into clean Zotero-style bars. */
export function mergeNormalizedRects(raw: readonly PdfHighlightRect[]): PdfHighlightRect[] {
  if (!raw.length) return [];
  const sorted = [...raw].sort((a, b) => (Math.abs(a.y - b.y) > 0.006 ? a.y - b.y : a.x - b.x));
  const merged: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const r of sorted) {
    const prev = merged.at(-1);
    if (
      prev &&
      Math.abs(prev.y - r.y) <= Math.max(prev.h, r.h) * 0.55 &&
      Math.abs(prev.h - r.h) <= Math.max(prev.h, r.h) * 0.55 &&
      r.x <= prev.x + prev.w + 0.014
    ) {
      const left = Math.min(prev.x, r.x);
      const top = Math.min(prev.y, r.y);
      const right = Math.max(prev.x + prev.w, r.x + r.w);
      const bottom = Math.max(prev.y + prev.h, r.y + r.h);
      prev.x = left;
      prev.y = top;
      prev.w = right - left;
      prev.h = bottom - top;
    } else {
      merged.push({ x: r.x, y: r.y, w: r.w, h: r.h });
    }
  }
  return merged.map((r) => ({
    x: Number(r.x.toFixed(5)),
    y: Number(r.y.toFixed(5)),
    w: Number(r.w.toFixed(5)),
    h: Number(r.h.toFixed(5)),
  }));
}

export function collectSelectionRects(range: Range, pageElement: HTMLElement): PdfHighlightRect[] {
  const pageBox = pageElement.getBoundingClientRect();
  if (pageBox.width <= 0 || pageBox.height <= 0) return [];
  const raw: PdfHighlightRect[] = [];
  for (const rect of Array.from(range.getClientRects())) {
    if (rect.width < 2 || rect.height < 2) continue;
    const left = Math.max(pageBox.left, rect.left);
    const right = Math.min(pageBox.right, rect.right);
    const top = Math.max(pageBox.top, rect.top);
    const bottom = Math.min(pageBox.bottom, rect.bottom);
    if (right - left < 2 || bottom - top < 2) continue;
    // Ignore giant container rects accidentally returned for whitespace/br nodes.
    if ((bottom - top) / pageBox.height > 0.25 && (right - left) / pageBox.width > 0.85) continue;
    raw.push({
      x: (left - pageBox.left) / pageBox.width,
      y: (top - pageBox.top) / pageBox.height,
      w: (right - left) / pageBox.width,
      h: (bottom - top) / pageBox.height,
    });
  }
  return mergeNormalizedRects(raw);
}

const VALID_COLORS = new Set(PDF_HIGHLIGHT_PALETTE.map((c) => c.id));

export function sanitizePdfHighlights(input: unknown): PdfHighlight[] {
  if (!Array.isArray(input)) return [];
  const out: PdfHighlight[] = [];
  for (const item of input) {
    if (out.length >= 1000) break;
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" && row.id.trim() ? row.id.trim().slice(0, 80) : "";
    const page = typeof row.page === "number" && Number.isInteger(row.page) && row.page > 0 ? row.page : 0;
    const color = typeof row.color === "string" && VALID_COLORS.has(row.color) ? row.color : "yellow";
    const quote = typeof row.quote === "string" ? row.quote.slice(0, 4000) : "";
    const note = typeof row.note === "string" ? row.note.slice(0, 8000) : "";
    const createdAt =
      typeof row.createdAt === "string" && row.createdAt ? row.createdAt.slice(0, 40) : new Date().toISOString();
    if (!id || !page || !Array.isArray(row.rects)) continue;
    const rects: PdfHighlightRect[] = [];
    for (const r of row.rects) {
      if (rects.length >= 120) break;
      if (!r || typeof r !== "object") continue;
      const box = r as Record<string, unknown>;
      const x = Number(box.x);
      const y = Number(box.y);
      const w = Number(box.w);
      const h = Number(box.h);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(w) &&
        Number.isFinite(h) &&
        x >= 0 &&
        y >= 0 &&
        w > 0 &&
        h > 0 &&
        x + w <= 1.02 &&
        y + h <= 1.02
      ) {
        rects.push({ x, y, w, h });
      }
    }
    if (!rects.length) continue;
    out.push({ id, page, color, quote, note, rects, createdAt });
  }
  return out;
}

export function createPdfHighlightId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `pdfhl-${crypto.randomUUID()}`;
  }
  return `pdfhl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

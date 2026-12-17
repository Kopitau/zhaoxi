import type { PDFPageProxy } from "pdfjs-dist";

export type PaperCaption = {
  page: number;
  label: string;
  y: number;
  left: number;
  right: number;
  table: boolean;
};

type Fragment = { text: string; x: number; y: number; end: number };

// Match a printed caption, not an in-text reference or a model-suggested page.
export function findCaptions(parts: Fragment[], page: number): PaperCaption[] {
  const lines: Fragment[] = [];
  for (const part of parts.sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (!part.text.trim()) continue;
    let line: Fragment | undefined;
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines[i]!;
      if (part.y - candidate.y >= 0.0035) break;
      if (part.x >= candidate.end - 0.005 && part.x - candidate.end < 0.022) {
        line = candidate;
        break;
      }
    }
    if (line) {
      line.text += " " + part.text;
      line.end = part.end;
    } else lines.push({ ...part });
  }
  return lines.flatMap(({ text, x, y, end }) => {
    const hit =
      /^\s*(Figure|Fig\.?|Table|Tab\.?|图|表)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?)\s*[:：.．](?!\d)/iu.exec(text);
    if (!hit) return [];
    const table = /^(?:tab|表)/iu.test(hit[1]!);
    const label = (table ? "表 " : "图 ") + hit[2];
    // Preserve full-width or centred figures. Use column crops only for
    // captions clearly aligned with a column and keep the gutter.
    const left = x >= 0.5 && x < 0.6 ? 0.485 : 0;
    const right = x < 0.16 && end < 0.5 && end > 0.32 ? 0.515 : 1;
    return [{ page, label, y, left, right, table }];
  });
}

export async function pageCaptions(page: PDFPageProxy) {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  return findCaptions(
    content.items.flatMap((item) => {
      if (!("str" in item)) return [];
      const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
      return [
        {
          text: item.str,
          x: x! / viewport.width,
          y: y! / viewport.height,
          end: (x! + item.width) / viewport.width,
        },
      ];
    }),
    page.pageNumber,
  );
}

// Include the printed caption and nearby content. Tables may have captions
// above OR below them, so never discard either side of the table.
export function cropBounds(c: PaperCaption, whole: boolean) {
  if (whole) return { left: 0, right: 1, top: 0, bottom: 1 };
  return {
    left: c.left,
    right: c.right,
    top: Math.max(0, c.y - 0.52),
    bottom: Math.min(1, c.y + (c.table && c.y < 0.27 ? 0.52 : 0.12)),
  };
}

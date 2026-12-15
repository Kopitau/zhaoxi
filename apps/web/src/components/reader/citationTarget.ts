import type { DocumentParagraph, DocumentReference } from "../../api.ts";

// Only expand numbers present in the bibliography. A malformed range such as
// [1–9999] must not allocate thousands of links or hide subsequent references.
export function citedReferences(text: string, references: readonly DocumentReference[]) {
  const result = new Set<DocumentReference>();
  const byNumber = new Map(references.map((ref) => [ref.index, ref]));
  for (const match of text.matchAll(/\[\s*(\d{1,4}(?:\s*[,，–—-]\s*\d{1,4})*)\s*\]/gu)) {
    for (const part of match[1]!.split(/[,，]/u)) {
      const [start, end] = part.split(/[–—-]/u).map(Number);
      if (!start) continue;
      const last = end && end >= start && end - start <= 50 ? end : start;
      for (let i = start; i <= last; i++) {
        const ref = byNumber.get(i);
        if (ref) result.add(ref);
        if (result.size === 4) return [...result];
      }
    }
  }
  return [...result];
}

export function referenceTarget(ref: DocumentReference) {
  return ref.index === null ? ref.rawText : "reference:" + ref.index;
}

const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[-\s\u00ad]+/gu, "")
    .toLowerCase();

export function referenceParagraph(
  page: number,
  target: string,
  references: readonly DocumentReference[],
  paragraphs: readonly DocumentParagraph[],
) {
  const id = /^reference:(\d+)$/u.exec(target);
  if (!id) return;
  const entries = references.filter((r) => r.index === Number(id[1]) && r.physicalPage === page);
  const ref = entries.length === 1 ? entries[0] : undefined;
  if (!ref) return;
  const expected = normalize(ref.rawText);
  const candidates = paragraphs.filter((p) => p.physicalPage === page);
  // The extractor removes numbering and can join lines across a page break.
  const label = new RegExp("(?:^|\\s)(?:\\[" + ref.index + "\\]|" + ref.index + "[.)])\\s*", "u");
  const numbered = candidates.find((p) => {
    const match = label.exec(p.original);
    if (!match) return false;
    const body = normalize(p.original.slice(match.index + match[0].length));
    return body.length >= 3 && (expected.startsWith(body) || body.startsWith(expected.slice(0, 40)));
  });
  if (numbered) return numbered;
  const prefix = expected.slice(0, 48);
  const matches = candidates.filter((p) => normalize(p.original).includes(prefix));
  return prefix.length >= 10 && matches.length === 1 ? matches[0] : undefined;
}

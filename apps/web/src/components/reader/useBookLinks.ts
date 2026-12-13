import { useEffect, useMemo, useState } from "react";
import type { DocumentView } from "../../api.ts";
import { bookDestinations, printedContents, isContentsTitle, type EpubLink } from "./epubContents.ts";

export function useBookLinks(doc: DocumentView, chapter?: { index: number; title: string }) {
  const page = chapter?.index;
  const section = page !== undefined ? doc.sections.find((s) => s.startPage === page) : undefined;
  const index =
    !!chapter &&
    (isContentsTitle(chapter.title) ||
      (section !== undefined && isContentsTitle(doc.paragraphs[section.startParagraph]?.original ?? "")));
  const url = index
    ? `/api/library/entries/${encodeURIComponent(doc.entry.id)}/epub-links?page=${page}`
    : null;
  const [response, setResponse] = useState<{ url: string; links: readonly EpubLink[] | null } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await fetch(url, { signal: controller.signal });
        const links = result.ok ? (await result.json()).links : null;
        if (!controller.signal.aborted) setResponse({ url, links: Array.isArray(links) ? links : null });
      } catch {
        if (!controller.signal.aborted) setResponse({ url, links: null });
      }
    })();
    return () => controller.abort();
  }, [url]);
  return useMemo(() => {
    if (!url || response?.url !== url || page === undefined) return;
    return response.links?.length
      ? bookDestinations(doc.sections, doc.paragraphs, page, response.links)
      : printedContents(doc.sections, doc.paragraphs, page);
  }, [doc.sections, doc.paragraphs, page, url, response]);
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DocumentParagraph } from "../../api.ts";
import { referenceMarker } from "./citationTarget.ts";
import type { ReadingPoint } from "./reading.ts";

const WINDOW = 160;
const EDGE = 35;
const ESTIMATED_HEIGHT = 136;

function findAnchor(canvas: HTMLElement, anchor: string) {
  return canvas.querySelector<HTMLElement>(
    `[data-anchor="${CSS.escape(anchor)}"],[data-rows~="${CSS.escape(anchor)}"]`,
  );
}

/** Render a bounded slice of large chapters or multi-page PDFs, using a shared paragraph's actual
 * on-screen position to bridge successive windows. Explicit jumps are independent
 * of scrolling so a saved bookmark can land directly in a distant chapter or page. */
export function useReadingWindow(
  paragraphs: readonly DocumentParagraph[],
  chapter: number | undefined,
  target: ReadingPoint,
  onPoint: (point: ReadingPoint) => void,
) {
  const scroll = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const expectedScroll = useRef<number | null>(null);
  const saved = useRef<{ element: HTMLElement; top: number } | null>(null);
  const pending = useRef<{ target: ReadingPoint; anchor: string; top: number } | null>(null);
  const byAnchor = useMemo(() => new Map(paragraphs.map((p, i) => [p.anchor, i])), [paragraphs]);
  const virtual = paragraphs.length > WINDOW && (chapter !== undefined || paragraphs.length > 360);
  const limit = virtual ? paragraphs.length - WINDOW : 0;
  const centerAt = (index: number) => Math.min(limit, Math.max(0, index - WINDOW / 2));
  const [range, setRange] = useState<{
    target: ReadingPoint;
    chapter: number | undefined;
    start: number;
  } | null>(null);
  const start =
    range?.target === target && range.chapter === chapter
      ? Math.min(limit, range.start)
      : centerAt(byAnchor.get(target.anchor ?? "") ?? 0);
  const end = virtual ? start + WINDOW : paragraphs.length;
  const visible = useMemo(
    () => (virtual ? paragraphs.slice(start, end) : paragraphs),
    [virtual, paragraphs, start, end],
  );

  const move = useCallback((viewport: HTMLElement, offset: number) => {
    viewport.scrollTop = Math.max(0, offset);
    expectedScroll.current = viewport.scrollTop;
  }, []);
  const remember = useCallback((element: HTMLElement | null) => {
    saved.current = element ? { element, top: element.offsetTop } : null;
  }, []);

  const select = useCallback(
    (p: DocumentParagraph) => {
      // A scroll event or animation frame from just before the click may still
      // be queued. It must not overwrite a deliberate off-centre selection.
      cancelAnimationFrame(frame.current);
      expectedScroll.current = scroll.current?.scrollTop ?? null;
      remember(article.current ? findAnchor(article.current, p.anchor) : null);
      onPoint({ page: p.physicalPage, anchor: p.anchor });
    },
    [onPoint, remember],
  );

  useLayoutEffect(() => {
    const viewport = scroll.current;
    const canvas = article.current;
    if (!viewport || !canvas) return;
    cancelAnimationFrame(frame.current);
    const previous = pending.current;
    pending.current = null;
    if (previous && previous.target === target) {
      const element = findAnchor(canvas, previous.anchor);
      if (element) {
        move(viewport, viewport.scrollTop + element.getBoundingClientRect().top - previous.top);
        remember(element);
        return;
      }
    }
    const element = target.anchor && findAnchor(canvas, target.anchor);
    if (!element) {
      if (chapter !== undefined || !target.anchor) move(viewport, 0);
      remember(null);
      return;
    }
    const marker = referenceMarker(element, target.reference) ?? element;
    if (
      marker === element &&
      ((!start && element === canvas.querySelector(".torto-unit")) || element === canvas.firstElementChild)
    ) {
      move(viewport, 0);
      remember(null);
      return;
    }
    const top =
      marker.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    move(viewport, top - Math.max(50, (viewport.clientHeight - marker.offsetHeight) / 2));
    remember(marker);
  }, [target, chapter, start, move, remember]);

  // Image and PDF excerpt components notify before paint. ResizeObserver also covers font and viewport changes.
  const stabilize = useCallback(() => {
    const marker = saved.current;
    const viewport = scroll.current;
    if (!viewport || !marker || !marker.element.isConnected || viewport.scrollTop < 1) return;
    const top = marker.element.offsetTop;
    if (top !== marker.top) {
      move(viewport, viewport.scrollTop + top - marker.top);
      marker.top = top;
    }
  }, [move]);
  useLayoutEffect(() => {
    const canvas = article.current;
    if (!canvas) return;
    const observer = new ResizeObserver(stabilize);
    for (const item of canvas.children) observer.observe(item);
    return () => observer.disconnect();
  }, [chapter, visible, stabilize]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const track = () => {
    const viewport = scroll.current;
    const canvas = article.current;
    if (!viewport || !canvas) return;
    const expected = expectedScroll.current;
    expectedScroll.current = null;
    if (expected !== null && Math.abs(expected - viewport.scrollTop) < 1) return;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (!canvas.children.length || window.getSelection()?.isCollapsed === false) return;
      const center = viewport.getBoundingClientRect().top + viewport.clientHeight * 0.46;
      let low = 0,
        high = canvas.children.length - 1;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (canvas.children[middle]!.getBoundingClientRect().bottom < center) low = middle + 1;
        else high = middle;
      }
      const element = canvas.children[low] as HTMLElement;
      const rect = element.getBoundingClientRect();
      const spacer = element.dataset.spacer;
      let index = byAnchor.get(element.dataset.anchor ?? element.dataset.chapterAnchor ?? "");
      if (spacer !== undefined) {
        // Dragging the scrollbar can land directly in either unloaded region.
        const offset = Math.floor((center - rect.top) / ESTIMATED_HEIGHT);
        index = Math.min(paragraphs.length - 1, Math.max(0, Number(spacer) + offset));
      } else if (virtual && element === canvas.firstElementChild && start > 0) index = 0;
      if (index === undefined) return;
      if ((chapter === 0 || chapter === undefined) && viewport.scrollHeight > viewport.clientHeight) {
        if (viewport.scrollTop < 1 && !start) index = 0;
        else if (
          viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1 &&
          end === paragraphs.length
        )
          index = paragraphs.length - 1;
      }
      const paragraph = paragraphs[index];
      if (!paragraph) return;
      remember(element);
      if (virtual && (index < start + EDGE || index >= end - EDGE)) {
        const next = centerAt(index);
        if (next !== start) {
          pending.current = {
            target,
            anchor: paragraph.anchor,
            top: spacer === undefined ? rect.top : center - 24,
          };
          setRange({ target, chapter, start: next });
        }
      }
      onPoint({ page: paragraph.physicalPage, anchor: paragraph.anchor });
    });
  };
  return {
    scroll,
    article,
    visible,
    track,
    select,
    stabilize,
    before: start * ESTIMATED_HEIGHT,
    after: (paragraphs.length - end) * ESTIMATED_HEIGHT,
    end,
  };
}

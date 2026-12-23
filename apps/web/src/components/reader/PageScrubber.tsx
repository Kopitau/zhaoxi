import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { DocumentSection } from "../../api.ts";
import { headingTranslation } from "./reading.ts";

export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function ratioToPage(ratio: number, total: number): number {
  const safeTotal = Math.max(1, Math.floor(total));
  if (safeTotal <= 1) return 1;
  return Math.max(1, Math.min(safeTotal, Math.round(clampRatio(ratio) * (safeTotal - 1)) + 1));
}

export function pageToRatio(page: number, total: number): number {
  const safeTotal = Math.max(1, Math.floor(total));
  if (safeTotal <= 1) return 0;
  return clampRatio((Math.max(1, Math.min(safeTotal, page)) - 1) / (safeTotal - 1));
}

export function sectionLabelForPage(
  page: number,
  sections?: readonly Pick<DocumentSection, "title" | "startPage">[],
): string {
  if (!sections?.length) return "";
  let best = "";
  for (const section of sections) {
    if (section.startPage <= page) best = section.title;
    else break;
  }
  return best ? headingTranslation(best) : "";
}

interface PagedScrubberProps {
  readonly mode: "pages";
  readonly current: number;
  readonly total: number;
  readonly unitLabel?: string;
  readonly sections?: readonly Pick<DocumentSection, "title" | "startPage">[];
  readonly onJump: (page: number) => void;
  readonly onScrubScroll?: (ratio: number) => void;
}

interface ScrollScrubberProps {
  readonly mode: "scroll";
  readonly scrollRef: RefObject<HTMLElement | null>;
  readonly label?: string;
}

export type PageScrubberProps = PagedScrubberProps | ScrollScrubberProps;

export function PageScrubber(props: PageScrubberProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [scrollState, setScrollState] = useState({ ratio: 0, thumbRatio: 1, scrollable: false });
  const throttleTimer = useRef<number | undefined>(undefined);
  const pendingPage = useRef<number | null>(null);
  const rafId = useRef(0);

  const isScrollMode = props.mode === "scroll";
  const scrollRef = isScrollMode ? props.scrollRef : null;

  useEffect(() => {
    if (!isScrollMode || !scrollRef) return;
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= el.clientHeight * 0.2) {
        setScrollState({ ratio: 0, thumbRatio: 1, scrollable: false });
        return;
      }
      const ratio = clampRatio(el.scrollTop / maxScroll);
      const thumbRatio = Math.max(0.06, Math.min(0.45, el.clientHeight / Math.max(1, el.scrollHeight)));
      setScrollState((prev) =>
        Math.abs(prev.ratio - ratio) < 0.002 &&
        Math.abs(prev.thumbRatio - thumbRatio) < 0.005 &&
        prev.scrollable
          ? prev
          : { ratio, thumbRatio, scrollable: true },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [isScrollMode, scrollRef]);

  useEffect(
    () => () => {
      window.clearTimeout(throttleTimer.current);
      cancelAnimationFrame(rafId.current);
    },
    [],
  );

  const commitPage = useCallback(
    (page: number, immediate: boolean) => {
      if (props.mode !== "pages") return;
      if (immediate) {
        window.clearTimeout(throttleTimer.current);
        throttleTimer.current = undefined;
        pendingPage.current = null;
        props.onJump(page);
        return;
      }
      pendingPage.current = page;
      if (throttleTimer.current === undefined) {
        throttleTimer.current = window.setTimeout(() => {
          throttleTimer.current = undefined;
          const next = pendingPage.current;
          pendingPage.current = null;
          if (next !== null) props.onJump(next);
        }, 140);
      }
    },
    [props],
  );

  const applyRatio = useCallback(
    (ratio: number, final: boolean) => {
      const clamped = clampRatio(ratio);
      if (props.mode === "scroll") {
        const el = props.scrollRef.current;
        if (!el) return;
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        cancelAnimationFrame(rafId.current);
        rafId.current = requestAnimationFrame(() => {
          el.scrollTop = clamped * maxScroll;
        });
        return;
      }
      const targetPage = ratioToPage(clamped, props.total);
      if (props.onScrubScroll && !final) {
        cancelAnimationFrame(rafId.current);
        rafId.current = requestAnimationFrame(() => props.onScrubScroll?.(clamped));
      } else {
        commitPage(targetPage, final);
      }
    },
    [props, commitPage],
  );

  const ratioFromPointer = (clientY: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const usable = Math.max(1, rect.height - 36);
    return clampRatio((clientY - rect.top - 18) / usable);
  };

  if (props.mode === "pages" && props.total <= 1) return null;
  if (props.mode === "scroll" && !scrollState.scrollable) return null;

  const activeRatio =
    dragRatio !== null
      ? dragRatio
      : props.mode === "pages"
        ? pageToRatio(props.current, props.total)
        : scrollState.ratio;

  const displayPage = props.mode === "pages" ? ratioToPage(activeRatio, props.total) : Math.round(activeRatio * 100);
  const unitLabel = props.mode === "pages" ? (props.unitLabel ?? "页") : "%";
  const sectionTitle = props.mode === "pages" ? sectionLabelForPage(displayPage, props.sections) : "";
  const thumbPercent =
    props.mode === "pages"
      ? Math.max(5, Math.min(28, 100 / Math.max(3, props.total)))
      : Math.max(6, Math.min(35, scrollState.thumbRatio * 100));

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const nextRatio = ratioFromPointer(event.clientY);
    setDragging(true);
    setDragRatio(nextRatio);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* Ignore */
    }
    applyRatio(nextRatio, false);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    event.preventDefault();
    const nextRatio = ratioFromPointer(event.clientY);
    setDragRatio(nextRatio);
    applyRatio(nextRatio, false);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    event.preventDefault();
    const finalRatio = ratioFromPointer(event.clientY);
    setDragging(false);
    setDragRatio(null);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* Ignore */
    }
    applyRatio(finalRatio, true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (props.mode === "pages") {
      const step = Math.max(1, Math.round(props.total * 0.05));
      let next: number | null = null;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = Math.min(props.total, props.current + 1);
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = Math.max(1, props.current - 1);
      else if (event.key === "PageDown") next = Math.min(props.total, props.current + step);
      else if (event.key === "PageUp") next = Math.max(1, props.current - step);
      else if (event.key === "Home") next = 1;
      else if (event.key === "End") next = props.total;
      if (next !== null) {
        event.preventDefault();
        event.stopPropagation();
        props.onJump(next);
      }
      return;
    }
    let nextRatio: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") nextRatio = clampRatio(activeRatio + 0.03);
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") nextRatio = clampRatio(activeRatio - 0.03);
    else if (event.key === "PageDown") nextRatio = clampRatio(activeRatio + 0.12);
    else if (event.key === "PageUp") nextRatio = clampRatio(activeRatio - 0.12);
    else if (event.key === "Home") nextRatio = 0;
    else if (event.key === "End") nextRatio = 1;
    if (nextRatio !== null) {
      event.preventDefault();
      event.stopPropagation();
      applyRatio(nextRatio, true);
    }
  };

  const valueText =
    props.mode === "pages"
      ? `第 ${displayPage} / ${props.total} ${unitLabel}${sectionTitle ? `，${sectionTitle}` : ""}`
      : `已阅读 ${displayPage}%`;

  const topOffset = `calc(${activeRatio} * (100% - ${thumbPercent}%))`;

  return (
    <div
      ref={trackRef}
      className={`dr-scrubber ${dragging ? "is-dragging" : ""} ${hovering ? "is-hover" : ""}`}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <div className="dr-scrubber-rail" aria-hidden="true" />
      <div
        role="slider"
        tabIndex={0}
        className="dr-scrubber-thumb"
        aria-label={props.mode === "pages" ? `快速拖拽进度条` : (props.label ?? "快速滚动条")}
        aria-orientation="vertical"
        aria-valuemin={props.mode === "pages" ? 1 : 0}
        aria-valuemax={props.mode === "pages" ? props.total : 100}
        aria-valuenow={displayPage}
        aria-valuetext={valueText}
        style={{ top: topOffset, height: `${thumbPercent}%` }}
        onKeyDown={onKeyDown}
      />
      {(dragging || hovering) && (
        <div
          className="dr-scrubber-pill"
          aria-hidden="true"
          style={{ top: `clamp(16px, ${activeRatio * 100}%, calc(100% - 16px))` }}
        >
          <strong>
            {props.mode === "pages" ? `第 ${displayPage} / ${props.total} ${unitLabel}` : `${displayPage}%`}
          </strong>
          {sectionTitle && <span>{sectionTitle}</span>}
        </div>
      )}
    </div>
  );
}

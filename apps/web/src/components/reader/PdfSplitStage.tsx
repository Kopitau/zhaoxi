import { referenceMarker } from "./citationTarget.ts";
import { boundsInPane, counterpartPosition } from "./pdfAlignment.ts";
import { optionKey } from "../../platform.ts";
import { AuthorLine } from "./AuthorLine.tsx";
import { Languages, LoaderCircle, ScanText, X } from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";

import type { DocumentParagraph, DocumentView } from "../../api.ts";
import { ParagraphActions, type ReaderActions } from "./ParagraphActions.tsx";
import { usePdfDocument } from "./PdfDocument.tsx";
import { PdfPage } from "./PdfPage.tsx";
import { PageScrubber } from "./PageScrubber.tsx";
import type { PdfTable } from "./pdfTables.ts";
import { SourceText } from "./PdfSource.tsx";
import { getHighlightSpec, RichMathText, TableCitations } from "./RichMathText.tsx";
import { useDragScroll } from "./useDragScroll.ts";
import { headingTranslation, isReadingBody, pdfTitleParts, type ReadingPoint } from "./reading.ts";

const noParagraphs: readonly DocumentParagraph[] = [];

function elementAt(container: HTMLElement, y: number) {
  let low = 0;
  let high = container.children.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const element = container.children[middle] as HTMLElement;
    if (element.offsetTop <= y) low = middle;
    else high = middle - 1;
  }
  return container.children[low] as HTMLElement | undefined;
}

function correspondingOffset(from: HTMLElement, to: HTMLElement, y: number) {
  const fraction = Math.max(0, Math.min(1, (y - from.offsetTop) / Math.max(1, from.offsetHeight)));
  return to.offsetTop + fraction * to.offsetHeight;
}

function anchorSpan(root: HTMLElement, anchor: string) {
  return root.querySelector<HTMLElement>(
    `[data-anchor="${CSS.escape(anchor)}"],[data-rows~="${CSS.escape(anchor)}"]`,
  );
}

function anchorPosition(container: HTMLElement, node: HTMLElement) {
  return node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
}

function anchorAt(container: HTMLElement, page: HTMLElement, y: number) {
  // Use the physical page's text spans, not a percentage of the entire document.
  const candidates = page.querySelectorAll<HTMLElement>("[data-anchor]");
  const viewportY = container.getBoundingClientRect().top + y - container.scrollTop;
  let nearest: string | null = null;
  let distance = Number.POSITIVE_INFINITY;
  for (const node of candidates) {
    const rect = node.getBoundingClientRect();
    const delta = Math.max(0, rect.top - viewportY, viewportY - rect.bottom);
    if (delta < distance) {
      distance = delta;
      nearest = node.dataset.anchor ?? null;
      if (distance === 0) break;
    }
  }
  return nearest;
}

const TranslationPage = memo(function TranslationPage({
  authors,
  tables,
  page,
  paragraphs,
  references,
  figures,
  active,
  actions,
  onSelect,
  onTranslate,
  onScan,
  translating,
  peek,
  pageHeight,
  renderContent,
  ocr,
}: {
  authors?: readonly string[];
  tables: ReadonlyMap<string, PdfTable>;
  page: number;
  paragraphs: readonly DocumentParagraph[];
  references: DocumentView["references"];
  figures: DocumentView["figures"];
  active: string | null;
  actions: ReaderActions;
  onSelect: (paragraph: DocumentParagraph) => void;
  onTranslate: () => void;
  onScan?: (page: number) => void;
  translating: boolean;
  peek: boolean;
  pageHeight: number;
  renderContent: boolean;
  ocr: boolean;
}) {
  const host = useRef<HTMLElement>(null);
  const measured = useRef<{ min: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element || !renderContent) return;
    const record = () => {
      if (element.offsetHeight > 0) measured.current = { min: pageHeight, height: element.offsetHeight };
    };
    record();
    const observer = new ResizeObserver(record);
    observer.observe(element);
    return () => observer.disconnect();
  }, [renderContent, pageHeight]);
  if (!renderContent) {
    const height = measured.current?.min === pageHeight ? measured.current.height : pageHeight;
    return (
      <section
        className="dr-split-page"
        data-trans-page={page}
        ref={host}
        aria-hidden="true"
        style={{ height }}
      />
    );
  }
  const byline = authors?.length ? <AuthorLine authors={authors} paragraphs={paragraphs} /> : null;
  const title = paragraphs[0]?.kind === "heading" ? paragraphs[0] : null;
  const titleParts = pdfTitleParts(paragraphs);
  const count = paragraphs.filter((p) => p.translation).length;
  const total = paragraphs.filter((p) => p.translation || (p.translatable ?? p.kind !== "heading")).length;
  return (
    <section className="dr-split-page" data-trans-page={page} ref={host} style={{ minHeight: pageHeight }}>
      <div className="dr-split-page-divider">
        <span>
          第 {page} 页{ocr && " · OCR 识别文字"}
        </span>
        {total > 0 &&
          (total > count && !translating ? (
            <button type="button" onClick={onTranslate}>
              <Languages size={13} />
              {count ? "继续翻译" : "翻译全文"}
            </button>
          ) : (
            <span>
              {count} / {total} 段已译
            </span>
          ))}
      </div>
      {paragraphs.length === 0 && (
        <div className="dr-split-empty">
          此页没有可提取的文字。
          {onScan && (
            <div>
              <button className="btn dr-scan-empty" type="button" onClick={() => onScan(page)}>
                <ScanText size={15} />
                识别第 {page} 页文字
              </button>
            </div>
          )}
        </div>
      )}
      {!title && byline}
      {paragraphs.map((p) => {
        if (p.isAuthor && byline) return null;
        if (p.frontMatter === "title-part" && titleParts.length > 1) return null;
        const select = () => {
          if (window.getSelection()?.isCollapsed !== false) onSelect(p);
        };
        if (p.frontMatter === "affiliation" || p.frontMatter === "resources") {
          return (
            <div
              key={p.anchor}
              data-anchor={p.anchor}
              className="dr-byline"
              style={{ marginBottom: 6 }}
              onClick={select}
            >
              {peek ? p.original : p.translation || p.original}
            </div>
          );
        }
        const table = tables.get(p.anchor);
        if (table && table.primary !== p) return null;
        if (p.kind === "heading") {
          return (
            <Fragment key={p.anchor}>
              {p === title && titleParts.length > 1 ? (
                <h3 className="dr-split-h">
                  {titleParts.map(({ paragraph, text }) => (
                    <span
                      key={paragraph.anchor}
                      data-anchor={paragraph.anchor}
                      onClick={() => {
                        if (window.getSelection()?.isCollapsed !== false) onSelect(paragraph);
                      }}
                    >
                      {text}
                    </span>
                  ))}
                </h3>
              ) : (
                <h3 data-anchor={p.anchor} onClick={select} className="dr-split-h">
                  {peek ? p.original : p.translation || headingTranslation(p.original)}
                </h3>
              )}
              {p === title && byline}
            </Fragment>
          );
        }
        const content = table ?? p;
        const rich = (text: string) => (
          <RichMathText
            text={text}
            tableData={!!table}
            references={references}
            figures={figures}
            onJumpToPage={(page, anchor) => actions.jump(page, anchor, p)}
            onPreviewFormula={actions.preview}
          />
        );
        const selected = active === p.anchor || table?.rows.some((row) => row.anchor === active);
        const style = getHighlightSpec(p.highlightColor);
        return (
          <article
            key={p.anchor}
            data-anchor={p.anchor}
            data-rows={table?.rows.map((row) => row.anchor).join(" ")}
            data-caption={
              figures.some((figure) => figure.paragraphKey === `${page}:${p.index + 1}`) || undefined
            }
            className={`dr-split-p ${selected ? "is-active" : ""}`}
            style={p.highlighted ? { background: style.bg, borderLeftColor: style.border } : undefined}
            onClick={select}
          >
            <SourceText
              paragraph={p}
              onOpen={actions.source}
              table={table}
              displayOriginal={!content.translation || peek}
              renderCaption={rich}
            >
              <div className="dr-split-p-text">
                {rich((peek ? content.original : content.translation) || content.original)}
              </div>
            </SourceText>
            {table && (
              <TableCitations
                original={table.original}
                references={references}
                onJump={(page, anchor) => actions.jump(page, anchor, p)}
              />
            )}
            {p.note && <div className="dr-user-note">{p.note}</div>}
            <div className="dr-split-p-tools">
              {p.marked && <span>待弄懂</span>}
              <ParagraphActions paragraph={p} actions={actions} quote={table?.original} />
            </div>
          </article>
        );
      })}
    </section>
  );
});

interface Peek {
  paragraph: DocumentParagraph;
  top: number;
  left: number;
  pinned: boolean;
}

export function PdfSplitStage({
  tables,
  doc,
  split,
  zoom,
  point,
  target,
  altPeek,
  dragScroll,
  onPoint,
  onJumpPage,
  actions,
  onTranslate,
  onScan,
  translating,
}: {
  tables: ReadonlyMap<string, PdfTable>;
  doc: DocumentView;
  split: boolean;
  zoom: number;
  point: ReadingPoint;
  target: ReadingPoint;
  altPeek: boolean;
  dragScroll: boolean;
  onPoint: (point: ReadingPoint) => void;
  onJumpPage: (page: number) => void;
  actions: ReaderActions;
  onTranslate: () => void;
  onScan?: (page: number) => void;
  translating: boolean;
}) {
  const { pdf, error, retry, ratio } = usePdfDocument();
  const [layout, setLayout] = useState({ width: 0, height: 0, left: 0, right: 0 });
  const { width } = layout;
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set());
  const [hover, setHover] = useState<string | null>(null);
  const [peek, setPeek] = useState<Peek | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  useDragScroll(left, dragScroll);
  useDragScroll(right, dragScroll);
  const hoverTimer = useRef<number | undefined>(undefined);
  const leaveTimer = useRef<number | undefined>(undefined);
  const frame = useRef(0);
  const pointRef = useRef(point);
  pointRef.current = point;
  const pendingJump = useRef<ReadingPoint | null>(null);
  const restoring = useRef<ReadingPoint | null>(null);
  const currentMarkers = useRef<Partial<Record<"left" | "right", HTMLElement>>>({});
  const heldPage = useRef<{ node: HTMLElement; top: number; bottom: boolean } | null>(null);
  const lastTarget = useRef<ReadingPoint | null>(null);
  const programmatic = useRef(new WeakMap<HTMLElement, number>());
  const pages = useMemo(() => {
    const groups = new Map<number, DocumentParagraph[]>();
    for (const paragraph of doc.paragraphs) {
      const group = groups.get(paragraph.physicalPage) ?? [];
      group.push(paragraph);
      groups.set(paragraph.physicalPage, group);
    }
    return groups;
  }, [doc.paragraphs]);
  const numbers = useMemo(() => Array.from({ length: pdf?.numPages ?? 0 }, (_, index) => index + 1), [pdf]);
  const windowed = numbers.length > 20 || doc.paragraphs.length > 800;
  const scanPages = useMemo(() => new Set(doc.scanPages), [doc.scanPages]);
  const ocrPages = useMemo(() => new Set(doc.ocrPages), [doc.ocrPages]);

  // Keep the outer element for every physical page so the two scrollbars and
  // direct jumps always address the same page. Only mount nearby text/tools.
  useLayoutEffect(() => {
    const root = right.current;
    if (!split || !windowed || !root) return;
    const observer = new IntersectionObserver(
      (changes) => {
        setVisiblePages((previous) => {
          const next = new Set(previous);
          for (const change of changes) {
            const page = Number((change.target as HTMLElement).dataset.transPage);
            if (change.isIntersecting) next.add(page);
            else next.delete(page);
          }
          return next;
        });
      },
      { root, rootMargin: "860px 0px" },
    );
    for (const page of root.children) observer.observe(page);
    return () => observer.disconnect();
  }, [split, windowed, numbers]);

  useLayoutEffect(() => {
    const element = left.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const available = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (available <= 0) return;
      const next = {
        width: Math.floor((available * zoom) / 100),
        height: element.clientHeight,
        left: element.clientWidth,
        right: right.current?.clientWidth ?? 0,
      };
      setLayout((old) =>
        old.width === next.width &&
        old.height === next.height &&
        old.left === next.left &&
        old.right === next.right
          ? old
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (right.current) observer.observe(right.current);
    return () => observer.disconnect();
  }, [zoom, split]);

  const rememberPage = useCallback((container: HTMLElement) => {
    if (container !== right.current) return;
    const page = elementAt(container, container.scrollTop + Math.min(140, container.clientHeight * 0.22));
    if (!page) return;
    heldPage.current = {
      node: page,
      top: page.offsetTop,
      bottom:
        container.scrollTop > 0 && container.scrollHeight - container.scrollTop - container.clientHeight <= 2,
    };
  }, []);
  const scrollTo = useCallback(
    (container: HTMLElement, offset: number) => {
      container.scrollTop = Math.max(0, offset);
      programmatic.current.set(container, container.scrollTop);
      rememberPage(container);
    },
    [rememberPage],
  );

  const reveal = useCallback(
    (location: ReadingPoint, side: "left" | "right") => {
      const container = side === "left" ? left.current : right.current;
      const page = container?.children[location.page - 1] as HTMLElement | undefined;
      if (!container || !page) return false;
      const paragraph = location.anchor ? anchorSpan(page, location.anchor) : null;
      const marker = paragraph ? referenceMarker(paragraph, location.reference) : undefined;
      const previous = currentMarkers.current[side];
      if (previous && previous !== marker) delete previous.dataset.currentCitation;
      if (marker && location.reference) marker.dataset.currentCitation = String(location.reference);
      currentMarkers.current[side] = marker;
      const element = marker ?? paragraph;
      const offset = element
        ? anchorPosition(container, element) - Math.min(160, container.clientHeight * 0.22)
        : page.offsetTop - 12;
      scrollTo(container, offset);
      return !!element;
    },
    [scrollTo],
  );

  // Absolute jumps wait for the target page's text layer, including after a mode or width change.
  const onPageReady = useCallback(
    (number: number) => {
      // A zoom or split-view switch replaces the old text layer after layout.
      // Match the new glyphs even when an old marker was still in the DOM.
      const next = pendingJump.current ?? restoring.current;
      if (!next?.anchor || next.page !== number) return;
      reveal(next, "left");
      pendingJump.current = null;
    },
    [reveal],
  );

  useLayoutEffect(() => {
    if (!pdf || !width) return;
    const next = lastTarget.current === target ? pointRef.current : target;
    const firstOnPage = pages.get(next.page)?.find(isReadingBody);
    const topOfPaper = next.page === 1 && !next.reference && firstOnPage?.anchor === next.anchor;
    const location = topOfPaper ? { page: 1, anchor: null } : next;
    lastTarget.current = target;
    restoring.current = location;
    cancelAnimationFrame(frame.current);
    const found = reveal(location, "left");
    pendingJump.current = found || !location.anchor ? null : location;
    reveal(location, "right");
    setPeek(null);
    setPreviewOpen(false);
    setHover(null);
  }, [pdf, target, split, layout, reveal]);

  useLayoutEffect(() => {
    if (point.reference) return;
    for (const node of Object.values(currentMarkers.current)) if (node) delete node.dataset.currentCitation;
    currentMarkers.current = {};
  }, [point]);

  // Measure again after nearby virtual pages or a lazy table crop acquires
  // its real height. Release the bookmark on the first user scroll.
  useLayoutEffect(() => {
    const container = right.current;
    if (!split || !container || !pdf) return;
    const stabilize = () => {
      const position = restoring.current;
      if (position) {
        // The browser can deliver a wheel or scrollbar update between an
        // IntersectionObserver callback and its resulting layout change.
        const expected = programmatic.current.get(container);
        if (expected !== undefined && Math.abs(expected - container.scrollTop) < 1) reveal(position, "right");
        return;
      }
      const held = heldPage.current;
      if (!held || !held.node.isConnected) return;
      const delta = held.node.offsetTop - held.top;
      if (held.bottom && container.scrollTop + container.clientHeight < container.scrollHeight - 1)
        scrollTo(container, container.scrollHeight);
      else if (delta && container.scrollTop > 0) scrollTo(container, container.scrollTop + delta);
    };
    const watcher = new ResizeObserver(stabilize);
    for (const page of container.children) watcher.observe(page);
    return () => watcher.disconnect();
  }, [split, pdf, numbers, reveal, scrollTo]);

  // Browsers can clamp scrollTop as soon as the text reflows, before a
  // ResizeObserver reports the new size. That is a layout change, not user
  // reading progress. The next measured layout will restore the same target.
  const resized = () =>
    left.current?.clientWidth !== layout.left ||
    left.current?.clientHeight !== layout.height ||
    (right.current?.clientWidth ?? 0) !== layout.right;

  const sync = (from: "left" | "right") => {
    const source = from === "left" ? left.current : right.current;
    const destination = from === "left" ? right.current : left.current;
    if (!source || !pdf || resized()) return;
    const expected = programmatic.current.get(source);
    if (expected !== undefined && Math.abs(source.scrollTop - expected) < 1) return;
    programmatic.current.delete(source);
    restoring.current = null;
    rememberPage(source);
    pendingJump.current = null;
    setPeek(null);
    setHover(null);
    window.clearTimeout(hoverTimer.current);
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (resized()) return;
      const offset = Math.min(140, source.clientHeight * 0.22);
      const y = source.scrollTop + offset;
      const pageElement = elementAt(source, y);
      if (!pageElement) return;
      const page = Number(pageElement.dataset.pdfPage ?? pageElement.dataset.transPage);
      if (!Number.isFinite(page)) return;
      const nearest = anchorAt(source, pageElement, y);
      const anchor = nearest ?? pages.get(page)?.[0]?.anchor ?? null;
      onPoint({ page, anchor });
      const targetPage = destination?.children[page - 1] as HTMLElement | undefined;
      if (destination && targetPage) {
        const fromBounds = nearest && boundsInPane(source, pageElement, nearest);
        const toBounds = nearest && boundsInPane(destination, targetPage, nearest);
        let mapped =
          fromBounds && toBounds
            ? counterpartPosition(y, fromBounds, toBounds) - offset
            : correspondingOffset(pageElement, targetPage, y) - offset;
        // Keep fractional scroll positions on the same side of a physical page boundary.
        const minTop = targetPage.offsetTop - offset + 2;
        const maxTop = minTop + targetPage.offsetHeight - 4;
        mapped = Math.max(minTop, Math.min(mapped, maxTop));
        if (source.scrollTop < 2) mapped = 0;
        if (source.scrollTop + source.clientHeight >= source.scrollHeight - 2)
          mapped = destination.scrollHeight;
        scrollTo(destination, mapped);
      }
    });
  };

  const selectTranslation = useCallback(
    (paragraph: DocumentParagraph) => {
      const position = { page: paragraph.physicalPage, anchor: paragraph.anchor };
      restoring.current = null;
      onPoint(position);
      if (!reveal(position, "left")) pendingJump.current = position;
    },
    [onPoint, reveal],
  );

  const dismiss = () => {
    setPeek(null);
    setHover(null);
    setPreviewOpen(false);
    window.clearTimeout(hoverTimer.current);
    window.clearTimeout(leaveTimer.current);
  };

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        (peek || previewOpen) &&
        !document.querySelector("dialog[open], .modal-backdrop")
      ) {
        event.stopPropagation();
        event.preventDefault();
        dismiss();
      }
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [peek, previewOpen]);

  useEffect(
    () => () => {
      window.clearTimeout(hoverTimer.current);
      window.clearTimeout(leaveTimer.current);
      cancelAnimationFrame(frame.current);
    },
    [],
  );

  const onText = (event: MouseEvent<HTMLElement>, pin: boolean) => {
    if (!pin && peek?.pinned) return;
    const span = (event.target as HTMLElement).closest<HTMLElement>("[data-anchor]");
    const anchor = span?.dataset.anchor;
    if (!pin && anchor && hover === anchor) {
      window.clearTimeout(leaveTimer.current);
      return;
    }
    const page = Number(span?.closest<HTMLElement>("[data-pdf-page]")?.dataset.pdfPage);
    const paragraph = pages.get(page)?.find((item) => item.anchor === anchor);
    if (pin && window.getSelection()?.isCollapsed === false) return;
    if (!span || !paragraph || !anchor) {
      if (pin) dismiss();
      return;
    }
    window.clearTimeout(hoverTimer.current);
    window.clearTimeout(leaveTimer.current);
    setHover(anchor);
    if (pin) {
      restoring.current = null;
      onPoint({ page, anchor });
      if (split) reveal({ page, anchor }, "right");
    }
    if (split || paragraph.kind === "heading" || (!pin && !paragraph.translation)) return;
    const rect = span.getBoundingClientRect();
    const maxWidth = Math.min(420, window.innerWidth - 24);
    const leftEdge = Math.min(
      window.innerWidth - maxWidth - 12,
      Math.max(12, event.clientX - maxWidth * 0.35),
    );
    const top = rect.bottom + 9;
    const show = () => {
      if (!pin && window.getSelection()?.isCollapsed === false) return;
      setPreviewOpen(false);
      setPeek({ paragraph, left: leftEdge, top, pinned: pin });
    };
    if (pin) show();
    else hoverTimer.current = window.setTimeout(show, 460);
  };

  const leave = () => {
    if (peek?.pinned) return;
    window.clearTimeout(hoverTimer.current);
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      setHover(null);
      setPeek((value) => (value?.pinned ? value : null));
    }, 160);
  };

  const renderPreview = (paragraph: DocumentParagraph) => {
    const table = tables.get(paragraph.anchor);
    const content = table ?? paragraph;
    const rich = (text: string) => (
      <RichMathText
        text={text}
        tableData={!!table}
        references={doc.references}
        figures={doc.figures}
        onJumpToPage={actions.jump}
        onPreviewFormula={actions.preview}
      />
    );
    return (
      <SourceText
        key={paragraph.anchor}
        paragraph={paragraph}
        table={table}
        onOpen={actions.source}
        displayOriginal={!content.translation}
        renderCaption={rich}
      >
        <p>{rich(content.translation || content.original)}</p>
      </SourceText>
    );
  };
  const scrubScroll = useCallback((ratio: number) => {
    const pane = left.current;
    if (!pane) return;
    const maxScroll = Math.max(0, pane.scrollHeight - pane.clientHeight);
    pane.scrollTop = ratio * maxScroll;
  }, []);
  const currentParagraphs = pages.get(point.page) ?? noParagraphs;
  const previewVisible = !split && (previewOpen || altPeek);
  const currentPeek =
    peek && pages.get(peek.paragraph.physicalPage)?.find((p) => p.anchor === peek.paragraph.anchor);
  const peekAbove = peek && peek.top > window.innerHeight * 0.56;
  return (
    <div className={`dr-pdf-stage ${split ? "is-split" : "is-single"}`}>
      <div
        ref={left}
        className={`dr-pdf-scroll ${!split && doc.totalPages > 1 ? "has-scrubber" : ""}`}
        role="region"
        tabIndex={0}
        aria-label="原版 PDF"
        onScroll={() => sync("left")}
        onMouseOver={(event) => onText(event, false)}
        onMouseOut={(event) => {
          if ((event.relatedTarget as HTMLElement | null)?.dataset?.anchor !== hover) leave();
        }}
        onClick={(event) => onText(event, true)}
      >
        {error ? (
          <div className="dr-empty" role="alert">
            <strong>PDF 加载失败</strong>
            <span>{error}</span>
            <button type="button" className="btn" onClick={retry}>
              重试
            </button>
          </div>
        ) : !pdf || !width ? (
          <div className="dr-empty" role="status">
            <LoaderCircle className="dr-spin" size={20} />
            正在打开 PDF…
          </div>
        ) : (
          numbers.map((page) => (
            <PdfPage
              key={page}
              document={pdf}
              number={page}
              width={width}
              defaultRatio={ratio}
              paragraphs={pages.get(page) ?? noParagraphs}
              active={point.page === page ? point.anchor : null}
              hover={hover}
              onReady={onPageReady}
            />
          ))
        )}
      </div>

      {split && (
        <div
          className={`dr-split-trans ${doc.totalPages > 1 ? "has-scrubber" : ""}`}
          data-windowed={windowed || undefined}
          ref={right}
          role="region"
          tabIndex={0}
          aria-label="对照译文"
          onScroll={() => sync("right")}
        >
          {numbers.map((page) => (
            <TranslationPage
              authors={page === 1 ? doc.authors : undefined}
              tables={tables}
              key={page}
              page={page}
              paragraphs={pages.get(page) ?? noParagraphs}
              references={doc.references}
              figures={doc.figures}
              active={point.page === page ? point.anchor : null}
              actions={actions}
              pageHeight={Math.round(width * ratio) + 14}
              onSelect={selectTranslation}
              onTranslate={onTranslate}
              onScan={scanPages.has(page) ? onScan : undefined}
              ocr={ocrPages.has(page)}
              renderContent={
                !windowed ||
                visiblePages.has(page) ||
                Math.abs(point.page - page) <= 1 ||
                target.page === page
              }
              translating={translating}
              peek={altPeek}
            />
          ))}
        </div>
      )}

      {!split && onScan && scanPages.has(point.page) && (
        <button type="button" className="dr-peek-fab" onClick={() => onScan(point.page)}>
          <ScanText size={15} />
          识别本页文字
        </button>
      )}
      {!split && !scanPages.has(point.page) && !!currentParagraphs.length && (
        <button
          type="button"
          className="dr-peek-fab"
          aria-pressed={previewVisible}
          title={`按住 ${optionKey} 键速览本页译文`}
          onClick={() => {
            dismiss();
            setPreviewOpen(!previewOpen);
          }}
        >
          <Languages size={15} />
          {previewOpen ? "收起译文" : ocrPages.has(point.page) ? "查看识别文字" : "本页译文"}
        </button>
      )}
      {previewVisible && (
        <aside className="dr-peek-card">
          <header>
            第 {point.page} 页 · 译文
            <button type="button" className="dr-icon" aria-label="关闭本页译文" onClick={dismiss}>
              <X size={15} />
            </button>
          </header>
          {!currentParagraphs.some((p) => p.translation) && (
            <button type="button" className="dr-command" disabled={translating} onClick={onTranslate}>
              <Languages size={14} />
              {translating ? "翻译中…" : "暂无译文，翻译全文"}
            </button>
          )}
          <div className="dr-peek-body">
            {currentParagraphs.map((p) => {
              const table = tables.get(p.anchor);
              return !table || table.primary === p ? renderPreview(p) : null;
            })}
          </div>
        </aside>
      )}

      {!split && !previewVisible && peek && currentPeek && (
        <aside
          className="dr-translation-peek"
          style={{
            left: peek.left,
            ...(peekAbove ? { bottom: window.innerHeight - peek.top + 38 } : { top: peek.top }),
          }}
          onMouseEnter={() => window.clearTimeout(leaveTimer.current)}
          onMouseLeave={leave}
        >
          <header>
            <span>
              第 {currentPeek.physicalPage} 页 · {currentPeek.translation ? "中文译文" : "原文"}
            </span>
            <button className="dr-icon" type="button" aria-label="关闭段落译文" onClick={dismiss}>
              <X size={14} />
            </button>
          </header>
          <div className="dr-peek-body">{renderPreview(currentPeek)}</div>
          <footer>
            {!currentPeek.translation && currentPeek.translatable !== false && (
              <button type="button" className="dr-tool" disabled={translating} onClick={onTranslate}>
                <Languages size={13} />
                {translating ? "翻译中…" : "翻译全文"}
              </button>
            )}
            <ParagraphActions paragraph={currentPeek} actions={actions} />
          </footer>
        </aside>
      )}
      {pdf && doc.totalPages > 1 && (
        <PageScrubber
          mode="pages"
          current={point.page}
          total={doc.totalPages}
          unitLabel="页"
          sections={doc.sections}
          onJump={onJumpPage}
          onScrubScroll={scrubScroll}
        />
      )}
    </div>
  );
}

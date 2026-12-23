import type { RenderTask } from "pdfjs-dist";
import { FileText, LoaderCircle, Minus, Plus, TextSelect } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { DocumentParagraph, DocumentView } from "../../api.ts";
import { usePdfDocument } from "./PdfDocument.tsx";
import type { PdfFormulaGroup } from "./pdfFormulas.ts";
import { PdfPage } from "./PdfPage.tsx";
import type { PdfRect } from "./pdfPageRegions.ts";
import { pdfExcerptRect } from "./pdfText.ts";
import type { PdfTable } from "./pdfTables.ts";
import { ReaderDialog } from "./ReaderDialog.tsx";

export function sourceLabel(p: DocumentParagraph) {
  const text = p.original;
  if (/^(?:Fig(?:ure)?\.?|Tab(?:le)?\.?|图|表)\s*[A-Z]?\d+(?:\.\d+)*\b/iu.test(text)) return "图表";
  if (/(?:\$\$|\\\[)/u.test(text)) return null;
  if (p.kind === "formula") return "公式";
  if (
    text.length < 190 &&
    /[=∫∏∑≔≈≥≤∂∇∝≡]/u.test(text) &&
    /[ϕφθλμσπα-ωΑ-Ωˆ∗′∣⊤]|[(]\d{1,3}(?:\.\d+)?[)]$|\b(?:arg\s*max|arg\s*min|exp|sin|cos|log|ln|lim|sqrt)\b/iu.test(
      text,
    )
  ) {
    return "公式";
  }
  return null;
}

export function PdfSource({
  doc,
  paragraph,
  onClose,
}: {
  doc: DocumentView;
  paragraph: DocumentParagraph;
  onClose: () => void;
}) {
  const pageNumber = paragraph.physicalPage;
  const { pdf, ratio, error } = usePdfDocument();
  const [zoom, setZoom] = useState(100);
  const [width, setWidth] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const paragraphs = useMemo(
    () => doc.paragraphs.filter((p) => p.physicalPage === pageNumber),
    [doc.paragraphs, pageNumber],
  );

  useLayoutEffect(() => {
    const container = viewport.current!;
    const observer = new ResizeObserver(() => setWidth(Math.floor((container.clientWidth * zoom) / 100)));
    observer.observe(container);
    return () => observer.disconnect();
  }, [zoom]);

  const reveal = useCallback(() => {
    const pane = viewport.current;
    const text = pane?.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(paragraph.anchor)}"]`);
    if (!pane || !text) return;
    const target = text.getBoundingClientRect();
    const bounds = pane.getBoundingClientRect();
    // Captions usually sit under the figure. Include its surrounding context.
    const placement = sourceLabel(paragraph) === "图表" ? 0.74 : 0.34;
    pane.scrollTop += target.top - bounds.top - bounds.height * placement;
    pane.scrollLeft += target.left + target.width / 2 - bounds.left - bounds.width / 2;
  }, [paragraph]);

  return (
    <ReaderDialog title={`原版 PDF · 第 ${pageNumber} 页`} onClose={onClose}>
      <div className="dr-source-tools dr-zoom">
        <button
          type="button"
          className="dr-icon"
          disabled={zoom <= 80}
          aria-label="缩小原版"
          onClick={() => setZoom(zoom - 20)}
        >
          <Minus size={15} />
        </button>
        <button type="button" title="适应宽度" onClick={() => setZoom(100)}>
          {zoom}%
        </button>
        <button
          type="button"
          className="dr-icon"
          disabled={zoom >= 240}
          aria-label="放大原版"
          onClick={() => setZoom(zoom + 20)}
        >
          <Plus size={15} />
        </button>
      </div>
      <div ref={viewport} className="dr-source-view dr-pdf-scroll">
        {error ? (
          <div className="dr-empty" role="alert">
            {error}
          </div>
        ) : pdf && width > 0 ? (
          <PdfPage
            document={pdf}
            number={pageNumber}
            width={width}
            defaultRatio={ratio}
            paragraphs={paragraphs}
            active={null}
            hover={null}
            onReady={reveal}
          />
        ) : (
          <div className="dr-empty" role="status">
            <LoaderCircle size={20} className="dr-spin" />
            正在打开原版…
          </div>
        )}
      </div>
    </ReaderDialog>
  );
}

function SourceControls({
  paragraph,
  label,
  onOpen,
  expanded,
  onToggle,
}: {
  paragraph: DocumentParagraph;
  label: string;
  onOpen: (paragraph: DocumentParagraph) => void;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const sourceTitle = `查看原版第 ${paragraph.physicalPage} 页${label}`;
  return (
    <div className="dr-source-controls" onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        className="dr-source-link"
        title={sourceTitle}
        aria-label={sourceTitle}
        onClick={() => onOpen(paragraph)}
      >
        <FileText size={14} />
        <span>原版第 {paragraph.physicalPage} 页</span>
      </button>
      {onToggle && (
        <button type="button" className="dr-excerpt-toggle" aria-expanded={expanded} onClick={onToggle}>
          <TextSelect size={14} />
          <span>{expanded ? "收起文字" : "提取文字"}</span>
        </button>
      )}
    </div>
  );
}

export function SourceText({
  paragraph,
  onOpen,
  children,
  displayOriginal,
  table,
  formula,
  before,
  after,
  showFigureCrop,
  onResize,
  renderCaption,
}: {
  table?: PdfTable;
  formula?: PdfFormulaGroup;
  before?: string;
  after?: string;
  showFigureCrop?: boolean;
  onResize?: () => void;
  renderCaption: (text: string) => ReactNode;
  paragraph: DocumentParagraph;
  onOpen?: (paragraph: DocumentParagraph) => void;
  children: ReactNode;
  displayOriginal: boolean;
}) {
  const detected = onOpen ? sourceLabel(paragraph) : null;
  const label = table ? "表格" : formula ? "公式" : detected;
  if (!onOpen || !label) return children;

  if (label === "表格") {
    return (
      <PdfExcerpt
        kind="table"
        paragraph={paragraph}
        onOpen={onOpen}
        label={label}
        original={table?.original ?? paragraph.original}
        rows={table?.rows.map((r) => r.original)}
        explicitRect={table?.rect}
        before={before}
        after={after}
        onResize={onResize}
        caption={table?.translatedCaption && !displayOriginal ? renderCaption(table.translatedCaption) : null}
      >
        {children}
      </PdfExcerpt>
    );
  }

  if (label === "公式" && !/(?:\$\$|\\\[)/u.test(formula?.original ?? paragraph.original)) {
    const formulaText = formula?.original ?? paragraph.original;
    const translatedNote =
      !displayOriginal &&
      (formula?.translation || paragraph.translation) &&
      /\p{Script=Han}/u.test(formula?.translation || paragraph.translation) &&
      (formula?.translation || paragraph.translation).trim() !== formulaText.trim()
        ? renderCaption(formula?.translation || paragraph.translation)
        : null;
    return (
      <PdfExcerpt
        kind="formula"
        paragraph={paragraph}
        onOpen={onOpen}
        label={label}
        original={formulaText}
        rows={formula ? formula.rows.map((r) => r.original) : [paragraph.original]}
        before={before}
        after={after}
        onResize={onResize}
        caption={translatedNote}
      >
        {children}
      </PdfExcerpt>
    );
  }

  if (label === "图表" && showFigureCrop) {
    return (
      <PdfExcerpt
        kind="figure"
        paragraph={paragraph}
        onOpen={onOpen}
        label={label}
        original={paragraph.original}
        before={before}
        after={after}
        onResize={onResize}
        keepChildrenWithImage
        caption={null}
      >
        {children}
      </PdfExcerpt>
    );
  }

  return (
    <div className="dr-source-block">
      <SourceControls paragraph={paragraph} label={label} onOpen={onOpen} />
      {children}
    </div>
  );
}

function PdfExcerpt({
  kind,
  paragraph,
  onOpen,
  children,
  label,
  caption,
  original,
  rows,
  explicitRect,
  before,
  after,
  keepChildrenWithImage,
  onResize,
}: {
  kind: "table" | "formula" | "figure";
  original: string;
  rows?: readonly string[];
  explicitRect?: PdfRect;
  before?: string;
  after?: string;
  keepChildrenWithImage?: boolean;
  onResize?: () => void;
  paragraph: DocumentParagraph;
  label: string;
  caption: ReactNode;
  onOpen: (paragraph: DocumentParagraph) => void;
  children: ReactNode;
}) {
  const { pdf } = usePdfDocument();
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [text, setText] = useState(false);
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  const rowsKey = rows?.join("\0") ?? original;
  const rectKey = explicitRect
    ? `${explicitRect.x},${explicitRect.y},${explicitRect.width},${explicitRect.height}`
    : "";

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting), {
      rootMargin: "600px 0px",
    });
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || !pdf) return;
    const surface = canvas.current!;
    let cancelled = false;
    let task: RenderTask | null = null;
    const render = async () => {
      const page = await pdf.getPage(paragraph.physicalPage);
      if (cancelled) return;
      const bounds = await pdfExcerptRect(
        page,
        { original },
        {
          kind,
          rows,
          explicitRect,
          before,
          after,
        },
      );
      if (cancelled) return;
      if (!bounds || bounds.width < 4 || bounds.height < 4) {
        setSize(null);
        return;
      }
      const scale = Math.min(3.5, 1800 / bounds.width, 1600 / bounds.height);
      surface.width = Math.ceil(bounds.width * scale);
      surface.height = Math.ceil(bounds.height * scale);
      task = page.render({
        canvas: surface,
        viewport: page.getViewport({ scale: 1 }),
        transform: [scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale],
      });
      await task.promise;
      if (!cancelled) {
        setSize({ width: bounds.width, height: bounds.height });
        onResizeRef.current?.();
      }
    };
    void render().catch(() => {
      if (!cancelled) setSize(null);
    });
    return () => {
      cancelled = true;
      task?.cancel();
      surface.width = 0;
      surface.height = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, visible, kind, paragraph.anchor, paragraph.physicalPage, original, rowsKey, rectKey, before, after]);

  const widthFactor = kind === "formula" ? 1.72 : 1.85;
  return (
    <div className="dr-excerpt dr-source-block" data-excerpt-kind={kind} ref={container}>
      <SourceControls
        paragraph={paragraph}
        label={label}
        onOpen={onOpen}
        expanded={text}
        onToggle={size && !keepChildrenWithImage ? () => setText((value) => !value) : undefined}
      />
      <button
        type="button"
        hidden={!size}
        onClick={(event) => {
          event.stopPropagation();
          onOpen(paragraph);
        }}
        className="dr-excerpt-paper"
        title="放大查看原版"
        aria-label={`放大第 ${paragraph.physicalPage} 页${label}`}
        style={
          size
            ? {
                aspectRatio: `${size.width} / ${size.height}`,
                width: `min(100%, calc(${size.width * widthFactor}px * var(--dr-zoom)))`,
              }
            : undefined
        }
      >
        <canvas ref={canvas} width={0} height={0} className="dr-pdf-canvas" aria-label={original} />
      </button>
      {size && caption && !text && <p className="dr-table-caption">{caption}</p>}
      {(keepChildrenWithImage || !size || text) && children}
    </div>
  );
}

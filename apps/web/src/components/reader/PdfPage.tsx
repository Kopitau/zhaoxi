import * as pdfjs from "pdfjs-dist";
import { MessageSquareText } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import type { DocumentParagraph } from "../../api.ts";
import { pdfHighlightColor, type PdfHighlight } from "./pdfHighlights.ts";
import { convertAnnotationRect, isSafeExternalPdfUrl, type PdfPageLink } from "./pdfOutline.ts";
import { mapPdfText } from "./pdfText.ts";
import { getHighlightSpec } from "./RichMathText.tsx";

interface PageProps {
  document: pdfjs.PDFDocumentProxy;
  number: number;
  width: number;
  defaultRatio: number;
  paragraphs: readonly DocumentParagraph[];
  highlights?: readonly PdfHighlight[];
  activeHighlightId?: string | null;
  active: string | null;
  hover: string | null;
  onReady: (page: number) => void;
  onLinkDest?: (dest: string | readonly unknown[]) => void;
  onClickHighlightNote?: (highlight: PdfHighlight, x: number, y: number) => void;
}

const emptyHighlights: readonly PdfHighlight[] = [];

export const PdfPage = memo(function PdfPage({
  document: pdf,
  number,
  width,
  defaultRatio,
  paragraphs,
  highlights = emptyHighlights,
  activeHighlightId = null,
  active,
  hover,
  onReady,
  onLinkDest,
  onClickHighlightNote,
}: PageProps) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [ratio, setRatio] = useState(defaultRatio);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [mapping, setMapping] = useState<Map<string, HTMLElement[]> | null>(null);
  const [links, setLinks] = useState<readonly PdfPageLink[]>([]);
  const currentParagraphs = useRef(paragraphs);
  currentParagraphs.current = paragraphs;

  // Keep space for the whole document, and hold nearby pages warm so scrolling feels continuous.
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting), {
      root: host.current?.closest(".dr-pdf-scroll"),
      rootMargin: "1400px 0px",
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);

  // Release canvas backing memory only when leaving the visibility window (not on zoom ticks).
  useEffect(() => {
    if (visible) return;
    if (canvas.current) {
      canvas.current.width = 0;
      canvas.current.height = 0;
    }
    setLinks([]);
    setMapping(null);
  }, [visible]);

  useEffect(() => {
    if (!visible || !canvas.current || !layer.current) return;
    const surface = canvas.current;
    const textContainer = layer.current;
    let cancelled = false;
    let loadedPage: pdfjs.PDFPageProxy | undefined;
    let task: pdfjs.RenderTask | undefined;
    let textLayer: pdfjs.TextLayer | undefined;
    setError("");

    const render = async () => {
      const page = await pdf.getPage(number);
      loadedPage = page;
      if (cancelled) {
        page.cleanup();
        return;
      }
      const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
      setRatio(viewport.height / viewport.width);
      const dpr = Math.min(
        window.devicePixelRatio || 1,
        2.5,
        Math.sqrt(16_000_000 / (viewport.width * viewport.height)),
      );
      // Double-buffer into an offscreen canvas so zooming never flashes a blank page.
      const buffer = document.createElement("canvas");
      buffer.width = Math.max(1, Math.floor(viewport.width * dpr));
      buffer.height = Math.max(1, Math.floor(viewport.height * dpr));
      task = page.render({ canvas: buffer, viewport, transform: [dpr, 0, 0, dpr, 0, 0] });
      await task.promise;
      if (cancelled) return;
      surface.width = buffer.width;
      surface.height = buffer.height;
      const ctx = surface.getContext("2d");
      if (ctx) ctx.drawImage(buffer, 0, 0);

      // Extract clickable internal/external link annotations for Zotero-like PDF navigation.
      void page
        .getAnnotations({ intent: "display" })
        .then((rawAnnotations) => {
          if (cancelled) return;
          const nextLinks: PdfPageLink[] = [];
          for (const [idx, raw] of rawAnnotations.entries()) {
            const annot = raw as {
              subtype?: string;
              rect?: number[];
              url?: string;
              unsafeUrl?: string;
              dest?: string | unknown[] | null;
            };
            if (annot.subtype !== "Link" || !annot.rect) continue;
            const rect = convertAnnotationRect(annot.rect, viewport);
            if (!rect) continue;
            const externalUrl = isSafeExternalPdfUrl(annot.url)
              ? annot.url
              : isSafeExternalPdfUrl(annot.unsafeUrl)
                ? annot.unsafeUrl
                : undefined;
            if (externalUrl) {
              nextLinks.push({
                id: `link-${number}-${idx}`,
                rect,
                url: externalUrl,
                title: externalUrl,
              });
            } else if (annot.dest) {
              nextLinks.push({
                id: `link-${number}-${idx}`,
                rect,
                dest: annot.dest,
                title: "点击跳转到目标位置",
              });
            }
          }
          setLinks(nextLinks);
        })
        .catch(() => {
          if (!cancelled) setLinks([]);
        });

      textContainer.replaceChildren();
      textContainer.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
      const content = await page.getTextContent();
      if (cancelled) return;
      textLayer = new pdfjs.TextLayer({
        container: textContainer,
        textContentSource: content,
        viewport,
      });
      try {
        await textLayer.render();
      } catch {
        // Scans and malformed text layers can still be read as rendered PDF pages.
        if (!cancelled) {
          setMapping(new Map());
          onReady(number);
        }
        return;
      }
      if (cancelled) return;
      // WKWebView can shape the fallback font differently in canvas and DOM.
      // Compare against the actual horizontal PDF run and batch all writes so
      // the selection and highlights end where the printed text ends.
      if (page.rotate === 0 && content.items.length === textLayer.textDivs.length) {
        const corrections: Array<[HTMLElement, number]> = [];
        for (const [i, span] of textLayer.textDivs.entries()) {
          const run = content.items[i]!;
          if (
            !("str" in run) ||
            !run.str ||
            run.str.length < 2 ||
            !run.width ||
            span.style.getPropertyValue("--rotate") ||
            run.dir === "ttb"
          )
            continue;
          const target = run.width * viewport.scale * viewport.userUnit;
          const rendered = span.getBoundingClientRect().width;
          if (!rendered || Math.abs(rendered - target) < 1 || Math.abs(target / rendered - 1) < 0.005)
            continue;
          const scale = (Number(span.style.getPropertyValue("--scale-x") || 1) * target) / rendered;
          if (Number.isFinite(scale) && scale > 0) corrections.push([span, scale]);
        }
        for (const [span, scale] of corrections) span.style.setProperty("--scale-x", String(scale));
      }
      setMapping(mapPdfText(textLayer.textDivs, currentParagraphs.current));
      onReady(number);
    };

    void render().catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });

    return () => {
      cancelled = true;
      task?.cancel();
      textLayer?.cancel();
      loadedPage?.cleanup();
    };
  }, [pdf, visible, width, number, attempt, onReady]);

  useEffect(() => {
    if (!mapping) return;
    for (const paragraph of paragraphs) {
      const highlight = paragraph.highlighted ? getHighlightSpec(paragraph.highlightColor).bg : "";
      for (const span of mapping.get(paragraph.anchor) ?? []) {
        span.style.setProperty("--dr-highlight", highlight);
        if (paragraph.note) {
          span.dataset.note = "true";
          span.title = paragraph.note.slice(0, 240);
        } else if (span.dataset.note) {
          delete span.dataset.note;
          span.removeAttribute("title");
        }
        if (paragraph.marked) span.dataset.marked = "true";
        else delete span.dataset.marked;
        span.classList.toggle("dr-text-active", active === paragraph.anchor);
        span.classList.toggle("dr-text-hover", hover === paragraph.anchor);
      }
    }
  }, [active, hover, mapping, paragraphs]);

  return (
    <div
      className="dr-pdf-sheet"
      role="group"
      data-pdf-page={number}
      aria-busy={visible && !mapping && !error}
      ref={host}
      aria-label={`PDF 第 ${number} 页`}
      style={{ width, height: Math.round(width * ratio) }}
    >
      {visible && (
        <>
          <canvas ref={canvas} aria-hidden="true" className="dr-pdf-canvas" />
          {highlights.length > 0 && (
            <div className="dr-pdf-highlights" aria-hidden="true">
              {highlights.map((hl) => {
                const palette = pdfHighlightColor(hl.color);
                const isActive = activeHighlightId === hl.id;
                return hl.rects.map((rect, idx) => (
                  <span
                    key={`${hl.id}-${idx}`}
                    className={`dr-pdf-hl-rect ${isActive ? "is-active" : ""}`}
                    data-hl-id={hl.id}
                    data-color={hl.color}
                    style={{
                      left: `${rect.x * 100}%`,
                      top: `${rect.y * 100}%`,
                      width: `${rect.w * 100}%`,
                      height: `${rect.h * 100}%`,
                      ["--hl-light" as string]: palette.fillLight,
                      ["--hl-dark" as string]: palette.fillDark,
                      ["--hl-border" as string]: palette.border,
                    }}
                  />
                ));
              })}
            </div>
          )}
          <div ref={layer} className="dr-pdf-text" />
          {(links.length > 0 || highlights.some((hl) => hl.note.trim())) && (
            <div className="dr-pdf-links">
              {links.map((link) => {
                const style = {
                  left: `${link.rect.leftPct}%`,
                  top: `${link.rect.topPct}%`,
                  width: `${link.rect.widthPct}%`,
                  height: `${link.rect.heightPct}%`,
                };
                if (link.url) {
                  return (
                    <a
                      key={link.id}
                      className="dr-pdf-link"
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={link.title}
                      style={style}
                      onClick={(event) => {
                        if (window.getSelection()?.isCollapsed === false) event.preventDefault();
                        event.stopPropagation();
                      }}
                    />
                  );
                }
                return (
                  <button
                    key={link.id}
                    type="button"
                    className="dr-pdf-link"
                    title={link.title}
                    aria-label={link.title}
                    style={style}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (window.getSelection()?.isCollapsed === false) return;
                      if (link.dest) onLinkDest?.(link.dest);
                    }}
                  />
                );
              })}
              {highlights
                .filter((hl) => hl.note.trim() && hl.rects.length > 0)
                .map((hl) => {
                  const last = hl.rects[hl.rects.length - 1]!;
                  const palette = pdfHighlightColor(hl.color);
                  return (
                    <button
                      key={`note-${hl.id}`}
                      type="button"
                      className="dr-pdf-note-pin"
                      title={hl.note}
                      aria-label="查看或编辑批注"
                      style={{
                        left: `${Math.min(97, (last.x + last.w) * 100)}%`,
                        top: `${Math.max(0, last.y * 100)}%`,
                        backgroundColor: palette.swatch,
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        onClickHighlightNote?.(hl, event.clientX, event.clientY);
                      }}
                    >
                      <MessageSquareText size={10} />
                    </button>
                  );
                })}
            </div>
          )}
          {error && (
            <div className="dr-page-error" role="alert">
              第 {number} 页渲染失败
              <button
                type="button"
                className="btn"
                title={error}
                onClick={() => setAttempt((current) => current + 1)}
              >
                重试
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
});

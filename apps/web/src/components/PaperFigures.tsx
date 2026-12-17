import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { localPdf } from "./reader/localPdf.ts";
import { cropBounds, pageCaptions, type PaperCaption } from "./paperFigures.ts";

export default function PaperFigures({ id }: { id: string }) {
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [captions, setCaptions] = useState<PaperCaption[]>([]);
  const [current, setCurrent] = useState(0);
  const [page, setPage] = useState(1);
  const [whole, setWhole] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [scanned, setScanned] = useState(0);
  const [error, setError] = useState(false);
  const [drawError, setDrawError] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const caption = captions[current];
  const paging = whole || !caption;
  const target = paging ? page : caption.page;

  useEffect(() => {
    let closed = false;
    const fail = () => {
      if (!closed) setError(true);
    };
    const task = localPdf("/api/intel/items/" + encodeURIComponent(id) + "/paper-pdf", { onFailure: fail });
    void task.promise
      .then(async (pdf) => {
        if (closed) return;
        setDoc(pdf);
        const found: PaperCaption[] = [];
        for (let i = 1; i <= pdf.numPages && !closed; i++) {
          try {
            const p = await pdf.getPage(i);
            if (closed) return;
            const hits = await pageCaptions(p);
            if (closed) return;
            if (hits.length) {
              for (const hit of hits) if (!found.some((c) => c.label === hit.label)) found.push(hit);
              setCaptions([...found]);
            }
          } catch {
            if (closed) return;
          }
          if (i % 5 === 0 || i === pdf.numPages) setScanned(i);
        }
      })
      .catch(fail);
    return () => {
      closed = true;
      void task.destroy();
    };
  }, [id]);

  useEffect(() => {
    const el = canvas.current;
    if (!doc || !el || error) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    setDrawError(false);
    el.hidden = true;
    pane.current?.scrollTo(0, 0);
    void doc
      .getPage(target)
      .then(async (p) => {
        if (cancelled) return;
        const base = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({ scale: Math.min(2400 / base.width, 3300 / base.height, 4) });
        const bounds = caption ? cropBounds(caption, whole) : { top: 0, left: 0, right: 1, bottom: 1 };
        const { width, height } = viewport;
        el.width = Math.max(1, Math.ceil(width * (bounds.right - bounds.left)));
        el.height = Math.max(1, Math.ceil(height * (bounds.bottom - bounds.top)));
        render = p.render({
          canvas: el,
          viewport,
          transform: [1, 0, 0, 1, -width * bounds.left, -height * bounds.top],
        });
        await render.promise;
        if (!cancelled) {
          if (caption && !whole && !caption.table) trimFigure(el, (caption.y - bounds.top) * height);
          el.hidden = false;
        }
      })
      .catch(() => {
        if (!cancelled) setDrawError(true);
      });
    return () => {
      cancelled = true;
      render?.cancel();
    };
  }, [doc, caption, target, whole, error]);

  if (error) return <p role="status">暂时无法读取 PDF。可在上方关联书库 PDF，重新展开查看。</p>;
  if (!doc) return <p role="status">正在读取 PDF 原件…</p>;
  const done = scanned === doc.numPages;
  return (
    <div className="paper-images">
      <div className="paper-tools">
        {captions.length > 0 ? (
          <select
            aria-label="选择论文图表"
            value={whole ? -1 : current}
            onChange={(e) => {
              setCurrent(Number(e.target.value));
              setWhole(false);
              setZoom(false);
            }}
          >
            {whole && (
              <option value={-1} disabled>
                整页 · 第 {page} 页
              </option>
            )}
            {captions.map((c, i) => (
              <option key={i} value={i}>
                {c.label} · 第 {c.page} 页
              </option>
            ))}
          </select>
        ) : (
          <span>{done ? "未识别到图注，可翻页查看原件" : "正在查找图注…"}</span>
        )}
        {caption && (
          <button
            onClick={() => {
              setPage(caption.page);
              setWhole(!whole);
              setZoom(false);
            }}
          >
            {whole ? "返回图表" : "查看整页"}
          </button>
        )}
        <button onClick={() => setZoom(!zoom)}>{zoom ? "适应宽度" : "放大原图"}</button>
      </div>
      <div ref={pane} className="paper-image-pane">
        {drawError && <div role="status">此页渲染失败，请切换其他页。</div>}
        <canvas
          ref={canvas}
          aria-label={`论文原图 · 第 ${target} 页 ${paging ? "" : caption.label}`}
          style={{ width: zoom ? "200%" : "100%" }}
        />
      </div>
      <div className="paper-tools">
        <button
          disabled={!paging ? current === 0 : page <= 1}
          onClick={() => (!paging ? setCurrent(current - 1) : setPage(page - 1))}
        >
          {!paging ? "上一图表" : "上一页"}
        </button>
        <span>
          {!paging ? current + 1 + " / " + captions.length : page + " / " + doc.numPages}
          {!done && " · 正在索引"}
        </span>
        <button
          disabled={!paging ? current >= captions.length - 1 : page >= doc.numPages}
          onClick={() => (!paging ? setCurrent(current + 1) : setPage(page + 1))}
        >
          {!paging ? "下一图表" : "下一页"}
        </button>
      </div>
    </div>
  );
}

// Remove page margins and trailing paragraphs only after a clear whitespace
// gap below the caption. Preserve the unmodified original in whole-page mode.
function trimFigure(canvas: HTMLCanvasElement, baseline: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width, height } = canvas;
  const pixels = ctx.getImageData(0, 0, width, height);
  const ink = (y: number) => {
    let count = 0;
    for (let i = y * width * 4; i < (y + 1) * width * 4; i += 4) {
      if (pixels.data[i]! < 234 && ++count >= 4) return true;
    }
    return false;
  };
  let top = 0;
  while (top < baseline - 20 && !ink(top)) top++;
  top = Math.max(0, top - 20);
  let bottom = height;
  let gap = 0;
  for (let y = Math.ceil(baseline); y < height; y++) {
    gap = ink(y) ? 0 : gap + 1;
    if (gap >= Math.max(22, width * 0.015)) {
      bottom = y - Math.floor(gap / 2);
      break;
    }
  }
  if (bottom > top + 20) {
    canvas.height = bottom - top;
    ctx.putImageData(pixels, 0, -top);
  }
}

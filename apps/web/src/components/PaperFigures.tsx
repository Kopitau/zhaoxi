import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { localPdf } from "./reader/localPdf.ts";
import { cropBounds, pageCaptions, type PaperCaption } from "./paperFigures.ts";

export default function PaperFigures({ id, bullets, preview }: {
  id: string; bullets: readonly string[]; preview?: HTMLDivElement | null;
}) {
  const selected = useRef(false);
  const resultText = bullets.find((line) => /^(?:关键结果|Results)｜/u.test(line)) ?? "";
  const cited = /(?:Figure|Fig\.?|Table|Tab\.?|图|表)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?)/iu.exec(resultText);
  const preferred = cited && (/^(?:tab|表)/iu.test(cited[0]) ? "表 " : "图 ") + cited[1];
  const evidence = bullets.filter((b) => /^(?:图表与证据|Evidence|原图核对|Visual review)｜/u.test(b))
    .flatMap((b) => b.split("｜").slice(1).join("｜").split("\n"))
    .map((line) => {
      const match = /^(Figure|Fig\.?|Table|Tab\.?|图|表)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?)(?![a-z0-9])/iu.exec(line.trim());
      if (!match) return null;
      const label = (/^(?:tab|表)/iu.test(match[1]!) ? "表 " : "图 ") + match[2];
      return { label, line, page: Number(/\bp\.\s*(\d+)/iu.exec(line)?.[1]) };
    }).filter((x) => x !== null);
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
              if (!selected.current) {
                const match = preferred ? found.findIndex((c) => c.label === preferred) : found.findIndex((c) => evidence.some((e) => e.label === c.label && (!e.page || e.page === c.page)));
                if (match >= 0) {
                  setCurrent(match);
                  selected.current = true;
                }
              }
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
          if (caption && !whole && (!caption.table || caption.y >= 0.27))
            trimFigure(el, (caption.y - bounds.top) * height, caption.table);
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
  const lead = captions.find((c) => !c.table);
  const leadNote = evidence.find((e) => e.label === lead?.label && (!e.page || e.page === lead.page));
  return (
    <div className="paper-images" onClickCapture={() => { selected.current = true; }}>
      {preview && lead && createPortal(
        <LeadFigure doc={doc} caption={lead} note={leadNote?.line} inspect={() => {
          selected.current = true;
          setCurrent(captions.indexOf(lead));
          setWhole(false);
          setZoom(false);
          pane.current?.scrollIntoView({ block: "center" });
        }} />, preview)}
      <div className="paper-tools">
        {captions.length > 0 ? (
          <select
            aria-label="选择论文图表"
            value={whole ? -1 : current}
            onChange={(e) => {
              selected.current = true;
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
      {caption && !whole && evidence.filter((e) => e.label === caption.label && (!e.page || e.page === caption.page))
        .map(({ line }, i) => <p className="figure-note" key={i}>{line}</p>)}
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
function trimFigure(canvas: HTMLCanvasElement, baseline: number, table = false) {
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
  // On a title page, the author block can occupy the upper part of a
  // column crop. Separate it only across a wide, uninterrupted blank band.
  if (!table) {
    let blank = 0;
    const separation = Math.max(36, width * 0.055);
    for (let y = top; y < baseline * 0.68; y++) {
      if (!ink(y)) blank++;
      else {
        if (blank > separation) {
          top = y;
        }
        blank = 0;
      }
    }
  }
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
    let left = width, right = 0;
    for (let y = top; y < bottom; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (pixels.data[i]! < 245 || pixels.data[i + 1]! < 245 || pixels.data[i + 2]! < 245) {
          left = Math.min(left, x);
          right = Math.max(right, x);
        }
      }
    }
    if (right <= left) return;
    left = Math.max(0, left - 20);
    canvas.width = Math.min(width, right + 21) - left;
    canvas.height = bottom - top;
    ctx.putImageData(pixels, -left, -top);
  }
}

// The lead preview and evidence viewer share a single PDF and caption index.
function LeadFigure({ doc, caption, note, inspect }: {
  doc: PDFDocumentProxy; caption: PaperCaption; note: string | undefined; inspect: () => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let task: RenderTask | undefined;
    const canvas = ref.current!;
    void doc.getPage(caption.page).then(async (page) => {
      if (cancelled) return;
      const base = page.getViewport({ scale: 1 });
      const bounds = cropBounds(caption, false);
      const viewport = page.getViewport({ scale: Math.min(1800 / base.width, 2400 / base.height, 3) });
      canvas.width = Math.ceil(viewport.width * (bounds.right - bounds.left));
      canvas.height = Math.ceil(viewport.height * (bounds.bottom - bounds.top));
      task = page.render({ canvas, viewport, transform: [1, 0, 0, 1, -viewport.width * bounds.left, -viewport.height * bounds.top] });
      await task.promise;
      if (!cancelled) {
        trimFigure(canvas, (caption.y - bounds.top) * viewport.height);
        setReady(true);
      }
    }).catch(() => { if (!cancelled) setReady(false); });
    return () => { cancelled = true; task?.cancel(); };
  }, [doc, caption]);
  return <figure className="paper-lead-figure" hidden={!ready}>
    <button onClick={inspect} aria-label={"在图表区查看" + caption.label}>
      <canvas ref={ref} aria-label={caption.label + " · 原文第 " + caption.page + " 页"} />
    </button>
    <figcaption>{note || caption.label + " · 原文第 " + caption.page + " 页"}</figcaption>
  </figure>;
}

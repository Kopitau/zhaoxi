import { useEffect, useRef, useState } from "react";
import { ScanText, Square } from "lucide-react";
import { wagentApi, type DocumentView } from "../../api.ts";
import { ReaderDialog, displayError } from "./ReaderDialog.tsx";
import "./scan-pages.css";

interface ScanRun {
  total: number;
  page: number;
  processed: number;
  recognized: number[];
  empty: number[];
  error?: string;
  cancelled?: boolean;
}

/** OCR is opt-in. Process pages sequentially so the user can stop midway and
 * keep already recognized pages without holding an entire book of bitmaps. */
export function ScanDialog({
  doc,
  requested,
  onClose,
  onUpdate,
  onRead,
}: {
  doc: DocumentView;
  requested: number;
  onClose: () => void;
  onUpdate: (doc: DocumentView) => void;
  onRead: (page: number) => void;
}) {
  const pages = doc.scanPages ?? [];
  const [selected, setSelected] = useState(requested);
  const [all, setAll] = useState(false);
  const [progress, setProgress] = useState<ScanRun | null>(null);
  const [running, setRunning] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const target = pages.includes(selected) ? selected : pages[0];
  const readPage = progress?.recognized.includes(requested) ? requested : progress?.recognized[0];
  useEffect(() => () => controller.current?.abort(), []);
  const run = async () => {
    if (controller.current || !target) return;
    const queue = all ? [...pages] : [target];
    const request = new AbortController();
    controller.current = request;
    setRunning(true);
    const state: ScanRun = { total: queue.length, page: target, processed: 0, recognized: [], empty: [] };
    try {
      for (const page of queue) {
        request.signal.throwIfAborted();
        state.page = page;
        setProgress({ ...state });
        let result: DocumentView;
        try {
          result = await wagentApi.ocrPdf(doc.entry.id, page, request.signal);
        } catch (error) {
          // Empty covers and illustrations can be interspersed with readable scans.
          if (!request.signal.aborted && displayError(error).includes("未识别到有效文字")) {
            state.empty = [...state.empty, page];
            state.processed++;
            continue;
          }
          throw error;
        }
        request.signal.throwIfAborted();
        if (result.entry.id !== doc.entry.id) throw Error("识别结果不属于当前文档。");
        onUpdate(result);
        if (result.paragraphs.some((p) => p.physicalPage === page && p.original.trim()))
          state.recognized = [...state.recognized, page];
        else state.empty = [...state.empty, page];
        state.processed++;
      }
    } catch (error) {
      if (request.signal.aborted) state.cancelled = true;
      else state.error = displayError(error);
    } finally {
      controller.current = null;
      setProgress({ ...state });
      setRunning(false);
    }
  };

  return (
    <ReaderDialog title="识别扫描页" busy={running} onClose={onClose}>
      <div className="dr-scan">
        <p>仅处理没有文字层的 PDF 页面。识别结果保存在书库中，原 PDF 保持不变。公式和表格请对照原版核查。</p>
        {!!pages.length && !running && (
          <>
            <label>
              要识别的页面
              <select
                value={all ? "all" : target}
                aria-label="要识别的页面"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setAll(value === "all");
                  if (value !== "all") setSelected(Number(value));
                }}
              >
                {pages.map((page) => (
                  <option key={page} value={page}>
                    第 {page} 页
                  </option>
                ))}
                {pages.length > 1 && <option value="all">全部待识别页面（{pages.length} 页）</option>}
              </select>
            </label>
          </>
        )}
        {progress && (
          <section aria-live="polite">
            <progress max={progress.total} value={progress.processed} aria-label="扫描页识别进度" />
            <p role="status">
              {running
                ? `正在识别第 ${progress.page} 页`
                : progress.cancelled
                  ? "已停止识别"
                  : progress.error
                    ? "识别中断"
                    : "本次识别完成"}
              {" · "}已处理 {progress.processed} / {progress.total} 页，已识别 {progress.recognized.length}{" "}
              页。
            </p>
            {!running && !!progress.empty.length && (
              <p>
                第 {progress.empty.slice(0, 8).join("、")}
                {progress.empty.length > 8 ? " 等" : ""} 页未识别出文字，可能是空白页或插图。
              </p>
            )}
            {progress.error && (
              <p role="alert">
                第 {progress.page} 页识别失败，{progress.error}
              </p>
            )}
          </section>
        )}
        <footer>
          {running ? (
            <button type="button" className="btn" onClick={() => controller.current?.abort()}>
              <Square size={14} />
              停止识别
            </button>
          ) : (
            <>
              {target && (
                <button
                  type="button"
                  className={readPage ? "btn" : "btn btn-primary"}
                  onClick={() => void run()}
                >
                  <ScanText size={14} />
                  {all && pages.length > 1 ? `识别全部 ${pages.length} 页` : `识别第 ${target} 页`}
                </button>
              )}
              {readPage && (
                <button type="button" className="btn btn-primary" onClick={() => onRead(readPage)}>
                  查看识别文字
                </button>
              )}
            </>
          )}
        </footer>
      </div>
    </ReaderDialog>
  );
}

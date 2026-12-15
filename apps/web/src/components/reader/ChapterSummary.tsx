import { Sparkles, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { wagentApi, type AnswerSource, type DocumentView } from "../../api.ts";
import type { ReaderActions } from "./ParagraphActions.tsx";
import { displayError } from "./ReaderDialog.tsx";
import { RichMathText } from "./RichMathText.tsx";
import { epubTextLabel } from "./epubImages.ts";

export function chapterSummaryPrompt(page: number) {
  return `本章总结（目录第 ${page} 节）。请仅依据本章原文摘录，用中文概述主旨、关键论证和可复习的要点。标明引用的目录节号，区分原文和个人批注。材料不足时说明限制。`;
}

export function isChapterSummary(q: { physicalPage: number; question: string }) {
  return q.question === chapterSummaryPrompt(q.physicalPage);
}

type Summary = { text: string; sources?: readonly AnswerSource[] };

export function ChapterSummary({
  doc,
  page,
  preferredProvider,
  actions,
  onSaved,
}: {
  doc: DocumentView;
  page: number;
  preferredProvider?: string;
  actions: ReaderActions;
  onSaved: () => Promise<void>;
}) {
  const previous = doc.questions?.find((q) => q.physicalPage === page && q.answer && isChapterSummary(q));
  const [result, setResult] = useState<Summary | null>(null);
  const [partial, setPartial] = useState("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const content = doc.paragraphs.filter(
    (p) =>
      p.physicalPage === page &&
      p.kind === "paragraph" &&
      !p.original.includes("epub-asset://") &&
      /\p{L}/u.test(p.original),
  );
  const title = doc.sections.find((s) => s.startPage === page)?.title;
  const summary = result?.text || previous?.answer;
  let sources = result?.sources;
  if (!result && previous?.sourcesJson) {
    try {
      const stored = JSON.parse(previous.sourcesJson);
      if (Array.isArray(stored)) sources = stored;
    } catch {
      /* Keep the summary even if the old citations cannot be parsed. */
    }
  }
  // Reject a stale or out-of-scope citation rather than opening a different chapter.
  const verified =
    sources?.filter(
      (item) =>
        item?.physicalPage === page &&
        typeof item.quote === "string" &&
        content.some((p) => p.anchor === item.anchor),
    ) ?? [];
  const summarize = async () => {
    if (!content.length || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setRunning(true);
    setPartial("");
    setError("");
    try {
      const answer = await wagentApi.streamPaperAsk(
        doc.entry.id,
        {
          question: chapterSummaryPrompt(page),
          chapterPage: page,
          provider: preferredProvider,
        },
        (delta) => setPartial((current) => current + delta),
        request.signal,
      );
      request.signal.throwIfAborted();
      if (!answer.text.trim()) throw Error("没有收到本章总结。");
      setResult(answer);
      await onSaved();
    } catch (cause) {
      setError(request.signal.aborted ? "已停止生成，本次结果未保存。" : displayError(cause));
    } finally {
      controller.current = null;
      setRunning(false);
    }
  };
  return (
    <section className="dr-reader-section dr-chapter-summary" aria-label="本章总结">
      <h3>本章总结</h3>
      <p className="dr-muted">{title || `目录第 ${page} 节`}</p>
      {running && partial ? (
        <p>{partial}</p>
      ) : (
        summary && (
          <>
            <p>
              <RichMathText
                text={epubTextLabel(summary)}
                chapterSources={verified}
                onJumpToPage={actions.jump}
                onPreviewFormula={actions.preview}
              />
            </p>
            {!!verified.length && (
              <details className="dr-answer-sources">
                <summary>查阅本章引用</summary>
                {verified.map((source) => (
                  <button key={source.anchor} type="button" onClick={() => actions.jump(page, source.anchor)}>
                    {epubTextLabel(source.quote)}
                  </button>
                ))}
              </details>
            )}
          </>
        )
      )}
      {error && <p role="alert">{error}</p>}
      <p className="dr-muted">
        {content.length ? "调用所选模型，依据本章摘录生成。结果保存在本机。" : "本节没有可供总结的正文。"}
      </p>
      {running ? (
        <button className="btn" type="button" onClick={() => controller.current?.abort()}>
          <Square size={14} />
          停止生成
        </button>
      ) : (
        <button className="btn" type="button" disabled={!content.length} onClick={() => void summarize()}>
          <Sparkles size={14} />
          {summary ? "重新生成本章总结" : "生成本章总结"}
        </button>
      )}
    </section>
  );
}

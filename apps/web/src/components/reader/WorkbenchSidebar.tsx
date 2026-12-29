import { ChapterSummary, isChapterSummary } from "./ChapterSummary.tsx";
import { epubTextLabel } from "./epubImages.ts";
import {
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  HelpCircle,
  Languages,
  MessageCircle,
  PanelsTopLeft,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  wagentApi,
  type AnswerSource,
  type DocumentParagraph,
  type DocumentView,
  type GlossaryTerm,
} from "../../api.ts";
import type { ReaderActions } from "./ParagraphActions.tsx";
import { displayError } from "./ReaderDialog.tsx";
import { RichMathText } from "./RichMathText.tsx";

const tabs = [
  { id: "skim", label: "速读", icon: BookOpen },
  { id: "quiz", label: "问题", icon: HelpCircle },
  { id: "figures", label: "图表", icon: PanelsTopLeft },
  { id: "ask", label: "问答", icon: MessageCircle },
  { id: "glossary", label: "术语", icon: Languages },
] as const;

export type SidebarTab = (typeof tabs)[number]["id"];

interface ChatMessage {
  readonly role: "assistant" | "user";
  readonly content: string;
  readonly failed?: boolean;
  readonly sources?: readonly AnswerSource[];
}

function answerSources(raw?: string | null): readonly AnswerSource[] {
  if (!raw) return [];
  try {
    const sources = JSON.parse(raw);
    return Array.isArray(sources)
      ? sources.filter(
          (source) =>
            Number.isInteger(source?.physicalPage) &&
            typeof source.anchor === "string" &&
            typeof source.quote === "string",
        )
      : [];
  } catch {
    return [];
  }
}

export interface Quote {
  text: string;
  page: number;
  anchor: string;
}

function PaperChat({
  doc,
  currentPage,
  quote,
  onClearQuote,
  preferredProvider,
  actions,
  visible,
}: {
  doc: DocumentView;
  currentPage: number;
  quote: Quote | null;
  onClearQuote: () => void;
  preferredProvider?: string;
  actions: ReaderActions;
  visible: boolean;
}) {
  const [question, setQuestion] = useState("");
  const [wholeBook, setWholeBook] = useState(false);
  const book = doc.entry.kind === "epub";
  const scannedPdf = !book && doc.hasPdf && doc.paragraphs.length === 0;
  const chapterPage = quote?.page ?? currentPage;
  const labelFor = (page: number) =>
    doc.sections.find((section) => section.startPage === page)?.title || `目录第 ${page} 节`;
  const prompts = quote
    ? ["通俗讲解这段话，并举一个具体例子。", "拆解这段的推导逻辑或前置概念。"]
    : scannedPdf
      ? ["讲解这一页里的核心概念和直觉。", "总结当前页讲了什么？"]
      : !book
        ? ["通俗讲解这篇文档的核心思想与方法。", "作者试图解决什么问题？并标明页码。"]
        : wholeBook
          ? ["全书有哪些反复出现的核心概念？", "建议先读哪些章节？说明它们的联系。"]
          : ["通俗讲解本章核心概念，给一个直观例子。", "一步步带我推导本章的关键公式或结论。"];
  const evidence = (sources: readonly AnswerSource[] | undefined) =>
    !book
      ? sources
      : sources?.filter((source) =>
          doc.paragraphs.some(
            (row) => row.anchor === source.anchor && row.physicalPage === source.physicalPage,
          ),
        );
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    [...(doc.questions ?? [])]
      .reverse()
      .filter((q) => q.answer && (!book || !isChapterSummary(q)))
      .flatMap((q) => [
        { role: "user" as const, content: q.question },
        { role: "assistant" as const, content: q.answer, sources: evidence(answerSources(q.sourcesJson)) },
      ]),
  );
  const [streaming, setStreaming] = useState(false);
  const [copied, setCopied] = useState<number | null>(null);
  const [copyError, setCopyError] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    if (!visible) return;
    input.current?.focus();
    pinned.current = true;
  }, [visible, quote]);

  useEffect(() => {
    if (visible && pinned.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages, visible]);

  const send = async () => {
    const text = question.trim();
    if (!text || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    pinned.current = true;
    setQuestion("");
    setStreaming(true);
    setMessages([...messages, { role: "user", content: text }, { role: "assistant", content: "" }]);
    const answer = (content: string, failed = false, sources?: readonly AnswerSource[]) => {
      setMessages((current) => [...current.slice(0, -1), { role: "assistant", content, failed, sources }]);
    };
    let partial = "";
    try {
      const result = await wagentApi.streamPaperAsk(
        doc.entry.id,
        {
          question: text,
          selectedQuote: quote?.text,
          chapterPage: book && !wholeBook ? chapterPage : undefined,
          currentPage: !book ? (quote?.page ?? currentPage) : undefined,
          history: messages
            .filter((message) => !message.failed)
            .slice(-6)
            .map(({ role, content }) => ({ role, content })),
          provider: preferredProvider,
        },
        (delta) => {
          partial += delta;
          answer(partial);
        },
        request.signal,
      );
      if (!result.text.trim()) throw new Error("没有收到回答，请重试。");
      answer(result.text, false, evidence(result.sources));
    } catch (cause) {
      const message = request.signal.aborted ? "已停止接收回答。" : displayError(cause);
      answer([partial, message].filter(Boolean).join("\n\n"), true);
      setQuestion((draft) => draft || text);
    } finally {
      controller.current = null;
      setStreaming(false);
    }
  };

  const copy = async (text: string, index: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyError(false);
      setCopied(index);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      setCopyError(true);
    }
  };

  return (
    <div className="dr-chat" hidden={!visible}>
      {book && (
        <div className="dr-chat-scope">
          <span title={wholeBook ? doc.entry.title : labelFor(chapterPage)}>
            {wholeBook ? "从全书检索" : labelFor(chapterPage)}
          </span>
          <div className="dr-segments" role="group" aria-label="检索范围">
            <button
              type="button"
              disabled={streaming}
              aria-pressed={!wholeBook}
              onClick={() => setWholeBook(false)}
            >
              {quote ? "所引章节" : "本章"}
            </button>
            <button
              type="button"
              disabled={streaming}
              aria-pressed={wholeBook}
              onClick={() => setWholeBook(true)}
            >
              全书
            </button>
          </div>
        </div>
      )}
      <div
        className="dr-chat-log"
        ref={log}
        role="log"
        aria-label="问答历史"
        aria-busy={streaming}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 68;
        }}
      >
        {!messages.length && (
          <div className="dr-chat-start">
            <MessageCircle size={20} />
            <strong>
              {quote
                ? "围绕所选内容提问"
                : scannedPdf
                  ? `结合第 ${currentPage} 页画面提问`
                  : book
                    ? wholeBook
                      ? "向这本书提问"
                      : "针对本章提问"
                    : "向这篇文档提问"}
            </strong>
            {prompts.map((text) => (
              <button
                type="button"
                key={text}
                onClick={() => {
                  setQuestion(text);
                  input.current?.focus();
                }}
              >
                {text}
                <ChevronRight size={14} />
              </button>
            ))}
          </div>
        )}
        {messages.map((message, index) => (
          <div key={index} className={`dr-chat-${message.role} ${message.failed ? "error" : ""}`}>
            <RichMathText
              text={epubTextLabel(message.content || "正在阅读并组织回答…")}
              chapterSources={book ? (message.sources ?? []) : undefined}
              references={doc.references}
              figures={doc.figures}
              onJumpToPage={(page, anchor) =>
                actions.jump(
                  page,
                  anchor ?? message.sources?.find((source) => source.physicalPage === page)?.anchor,
                )
              }
              onPreviewFormula={actions.preview}
            />
            {!!message.sources?.length && (
              <details className="dr-answer-sources">
                <summary>查阅引用段落</summary>
                {message.sources.map((source) => (
                  <button
                    type="button"
                    key={source.anchor}
                    onClick={() => actions.jump(source.physicalPage, source.anchor)}
                  >
                    <strong>{book ? labelFor(source.physicalPage) : `第 ${source.physicalPage} 页`}</strong>{" "}
                    {epubTextLabel(source.quote)}
                  </button>
                ))}
              </details>
            )}
            {message.role === "assistant" &&
              !message.failed &&
              !!message.content &&
              (!streaming || index !== messages.length - 1) && (
                <button className="dr-tool" type="button" onClick={() => void copy(message.content, index)}>
                  {copied === index ? (
                    <>
                      <Check size={13} />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy size={13} />
                      复制回答
                    </>
                  )}
                </button>
              )}
          </div>
        ))}
        {copyError && <p role="alert">无法访问剪贴板，请选中回答后复制。</p>}
      </div>
      <div className="dr-composer">
        {quote && (
          <div className="dr-quote">
            <button
              type="button"
              className="dr-quote-content"
              onClick={() => actions.jump(quote.page, quote.anchor)}
              title="返回引用位置"
            >
              <strong>
                第 {quote.page} {doc.entry.kind === "epub" ? "节" : "页"}
              </strong>{" "}
              {epubTextLabel(quote.text)}
            </button>
            <button type="button" className="dr-icon" aria-label="清除引用" onClick={onClearQuote}>
              <X size={14} />
            </button>
          </div>
        )}
        <textarea
          ref={input}
          rows={3}
          value={question}
          aria-label="输入问题"
          placeholder="输入问题，Shift + Enter 换行"
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <footer>
          {streaming ? (
            <button className="btn" type="button" onClick={() => controller.current?.abort()}>
              <Square size={13} />
              停止
            </button>
          ) : (
            <button
              className="btn btn-primary"
              type="button"
              disabled={!question.trim()}
              onClick={() => void send()}
            >
              <Send size={14} />
              发送
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

function Glossary({
  terms,
  onUpdate,
}: {
  terms: readonly GlossaryTerm[];
  onUpdate: (terms: readonly GlossaryTerm[]) => void;
}) {
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const sourceField = useRef<HTMLInputElement>(null);
  const normalize = (text: string) => text.trim().normalize("NFC").toLowerCase();
  const existing = terms.find((term) => normalize(term.source) === normalize(source));
  const current = editing === null ? existing : terms.find((term) => term.source === editing);
  const collision = editing !== null && !!existing && existing !== current;
  const clearForm = () => {
    setEditing(null);
    setError("");
    setSource("");
    setTarget("");
    setConfirm(null);
  };

  const save = async (next: readonly GlossaryTerm[], clear: boolean) => {
    if (saving) return;
    setError("");
    setSaving(true);
    try {
      if (next.length > 120) throw new Error("术语表最多可保存 120 条。");
      const result = await wagentApi.saveGlossary(next);
      onUpdate(result.terms);
      if (clear) clearForm();
      setConfirm(null);
    } catch (cause) {
      setError(displayError(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <p className="dr-muted">新翻译会优先使用书库中的统一译名。</p>
      {editing !== null && (
        <div className="dr-gloss-edit">
          <span title={editing}>编辑 {editing}</span>
          <button type="button" className="dr-tool" disabled={saving} onClick={clearForm}>
            取消编辑
          </button>
        </div>
      )}
      <form
        className="dr-gloss-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!source.trim() || !target.trim() || collision) return;
          if (editing !== null && !current) {
            setError("原术语已移除，请取消编辑后重试。");
            return;
          }
          const replacement = { ...current, source: source.trim(), target: target.trim() };
          void save(
            current ? terms.map((term) => (term === current ? replacement : term)) : [...terms, replacement],
            true,
          );
        }}
      >
        <input
          className="input"
          aria-label="原文术语"
          ref={sourceField}
          aria-invalid={collision}
          aria-describedby={collision ? "dr-term-conflict" : undefined}
          placeholder="原文术语"
          value={source}
          disabled={saving}
          onChange={(event) => {
            setSource(event.target.value);
            setError("");
          }}
        />
        <input
          className="input"
          aria-label="中文译名"
          placeholder="中文译名"
          value={target}
          disabled={saving}
          onChange={(event) => setTarget(event.target.value)}
        />
        <button
          type="submit"
          className="btn btn-primary"
          disabled={saving || !source.trim() || !target.trim() || collision}
        >
          {current ? "更新" : "添加"}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {collision && (
        <p role="alert" id="dr-term-conflict">
          这个原文术语已存在。请换个名称，或取消编辑后选择已有术语。
        </p>
      )}
      {terms.map((term) => (
        <div className="dr-term" key={term.source}>
          <button
            type="button"
            title="编辑术语"
            disabled={saving}
            onClick={() => {
              setEditing(term.source);
              setError("");
              setSource(term.source);
              sourceField.current?.focus();
              setTarget(term.target);
              setConfirm(null);
            }}
          >
            <strong>{term.source}</strong> {term.target}
          </button>
          {confirm === term.source ? (
            <>
              <button className="dr-tool" type="button" disabled={saving} onClick={() => setConfirm(null)}>
                取消
              </button>
              <button
                className="dr-tool dr-danger"
                type="button"
                disabled={saving}
                onClick={() =>
                  void save(
                    terms.filter((item) => item !== term),
                    term === current,
                  )
                }
              >
                确认删除
              </button>
            </>
          ) : (
            <button
              className="dr-icon dr-danger"
              type="button"
              disabled={saving}
              title="删除术语"
              aria-label={`删除术语 ${term.source}`}
              onClick={() => setConfirm(term.source)}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      ))}
    </>
  );
}

export function WorkbenchSidebar({
  doc,
  currentPage,
  open,
  activeTab,
  onChangeTab,
  onClose,
  questions,
  quote,
  onClearQuote,
  preferredProvider,
  actions,
  onGlossaryUpdate,
  onSummarySaved,
  studyGoals,
  onStudy,
  onAnalyze,
  analyzing,
}: {
  doc: DocumentView;
  currentPage: number;
  open: boolean;
  activeTab: SidebarTab;
  onChangeTab: (tab: SidebarTab) => void;
  onClose: () => void;
  questions: readonly DocumentParagraph[];
  quote: Quote | null;
  onClearQuote: () => void;
  preferredProvider?: string;
  actions: ReaderActions;
  onGlossaryUpdate: (terms: readonly GlossaryTerm[]) => void;
  onSummarySaved: () => Promise<void>;
  studyGoals?: readonly { module: string; moduleId: string; goal: string }[];
  onStudy: () => void;
  onAnalyze: () => void;
  analyzing: boolean;
}) {
  const [selfAnswers, setSelfAnswers] = useState<Record<string, string>>({});
  const { skim5, quiz5, figureGuides } = doc.insights;
  const analyze = (
    <button
      className="btn btn-primary"
      type="button"
      disabled={analyzing || !doc.paragraphs.length}
      onClick={onAnalyze}
    >
      <Sparkles size={14} />
      {analyzing ? "正在精读…" : "AI 精读"}
    </button>
  );
  const rich = (text: string) => (
    <RichMathText
      text={epubTextLabel(text)}
      references={doc.references}
      figures={doc.figures}
      onJumpToPage={actions.jump}
      onPreviewFormula={actions.preview}
    />
  );
  return (
    <aside className="dr-sidebar" hidden={!open} aria-label="阅读工作台">
      <header className="dr-sidebar-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            aria-pressed={activeTab === tab.id}
            onClick={() => onChangeTab(tab.id)}
          >
            <tab.icon size={15} />
            {tab.label}
          </button>
        ))}
        <button type="button" className="dr-icon" aria-label="关闭工作台" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <PaperChat
        doc={doc}
        currentPage={currentPage}
        visible={open && activeTab === "ask"}
        quote={quote}
        onClearQuote={onClearQuote}
        preferredProvider={preferredProvider}
        actions={actions}
      />
      {activeTab !== "ask" && (
        <div className="dr-sidebar-body" key={activeTab}>
          {activeTab === "skim" && (
            <>
              {!!studyGoals?.length && (
                <section className="dr-reader-section dr-study-goals">
                  <h3>学习目标</h3>
                  {studyGoals.map((s) => (
                    <p key={s.moduleId}>
                      <strong>{s.module}</strong> · {s.goal}
                    </p>
                  ))}
                  <button type="button" className="dr-command" onClick={onStudy}>
                    查看学习归属
                  </button>
                </section>
              )}
              {doc.entry.kind === "epub" && (
                <ChapterSummary
                  key={currentPage}
                  doc={doc}
                  page={currentPage}
                  preferredProvider={preferredProvider}
                  actions={actions}
                  onSaved={onSummarySaved}
                />
              )}
              {doc.entry.note && (
                <section className="dr-reader-section">
                  <h3>文档笔记</h3>
                  <p>{rich(doc.entry.note)}</p>
                </section>
              )}
              {skim5 ? (
                [
                  ["研究问题", skim5.problem],
                  ["核心方法", skim5.method],
                  ["主要发现", skim5.findings],
                  ["关键证据", skim5.evidence],
                  ["局限与边界", skim5.limitations],
                ].map(
                  ([label, body]) =>
                    body && (
                      <section className="dr-reader-section" key={label}>
                        <h3>{label}</h3>
                        <p>{rich(body)}</p>
                      </section>
                    ),
                )
              ) : (
                <div className="dr-empty">生成摘要、重点段落与自测题。{analyze}</div>
              )}
            </>
          )}
          {activeTab === "quiz" && (
            <>
              {!!questions.length && (
                <section className="dr-reader-section">
                  <h3>待弄懂 · {questions.length}</h3>
                  {questions.map((p) => (
                    <div key={p.anchor} className="dr-question-row">
                      <button type="button" onClick={() => actions.jump(p.physicalPage, p.anchor)}>
                        <small>
                          第 {p.physicalPage} {doc.entry.kind === "epub" ? "节" : "页"}
                        </small>
                        {p.note || p.summary || p.translation || epubTextLabel(p.original)}
                      </button>
                      <button
                        type="button"
                        className="dr-icon"
                        aria-label="已弄懂"
                        title="已弄懂"
                        onClick={() => actions.mark(p)}
                      >
                        <Check size={16} />
                      </button>
                    </div>
                  ))}
                </section>
              )}
              {quiz5.length ? (
                quiz5.map((item, index) => (
                  <section className="dr-reader-section" key={item.question}>
                    <button
                      type="button"
                      className="dr-jump-link"
                      onClick={() => actions.jump(item.physicalPage)}
                    >
                      第 {item.physicalPage} {doc.entry.kind === "epub" ? "节" : "页"}
                    </button>
                    <h3>
                      {index + 1}. {item.question}
                    </h3>
                    <textarea
                      className="textarea"
                      rows={2}
                      aria-label={`第 ${index + 1} 题的回答`}
                      placeholder="试着写下自己的理解"
                      value={selfAnswers[item.question] ?? ""}
                      onChange={(event) =>
                        setSelfAnswers((all) => ({ ...all, [item.question]: event.target.value }))
                      }
                    />
                    <details>
                      <summary>参考答案与出处</summary>
                      <p>{rich(item.answer)}</p>
                      {item.quote && <blockquote>{epubTextLabel(item.quote)}</blockquote>}
                    </details>
                  </section>
                ))
              ) : (
                <div className="dr-empty">生成针对本文的自测题。{analyze}</div>
              )}
            </>
          )}
          {activeTab === "figures" && (
            <>
              {figureGuides.map((guide, index) => (
                <section className="dr-reader-section" key={index}>
                  <button
                    type="button"
                    className="dr-jump-link"
                    onClick={() => actions.jump(guide.physicalPage)}
                  >
                    第 {guide.physicalPage} {doc.entry.kind === "epub" ? "节" : "页"}
                  </button>
                  <h3>
                    {guide.label} {guide.title}
                  </h3>
                  <ol>
                    {guide.steps.map((step, i) => (
                      <li key={i}>{rich(step)}</li>
                    ))}
                  </ol>
                  <p>{rich(guide.takeaway)}</p>
                </section>
              ))}
              {doc.figures.map((figure) => {
                const paragraph = doc.paragraphs.find(
                  (p) => `${p.physicalPage}:${p.index + 1}` === figure.paragraphKey,
                );
                return (
                  <button
                    className="dr-figure-link"
                    type="button"
                    key={figure.id}
                    onClick={() => actions.jump(figure.physicalPage, paragraph?.anchor)}
                  >
                    <strong>
                      {figure.label} · 第 {figure.physicalPage} {doc.entry.kind === "epub" ? "节" : "页"}
                    </strong>
                    <span>{figure.caption}</span>
                  </button>
                );
              })}
              {!doc.figures.length && !figureGuides.length && (
                <div className="dr-empty">本文未识别到图表题注。</div>
              )}
            </>
          )}
          {activeTab === "glossary" && <Glossary terms={doc.glossary} onUpdate={onGlossaryUpdate} />}
        </div>
      )}
    </aside>
  );
}

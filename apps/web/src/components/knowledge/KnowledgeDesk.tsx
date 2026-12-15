import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, BookMarked, Check, Download, Link2, Plus, Search, X } from "lucide-react";
import type { OpenLocation } from "../../api.ts";
import { displayError } from "../reader/ReaderDialog.tsx";
import { mediaTime } from "../reader/MediaBar.tsx";
import {
  knowledge,
  type Answer,
  type Choice,
  type Hit,
  type Mode,
  type Results,
  type Scope,
  type Source,
} from "./api.ts";
import { ExportDialog, LinkDialog, NoteDialog } from "./KnowledgeDialogs.tsx";
import "./knowledge.css";

const filters = {
  all: "全部内容",
  notes: "全部标记",
  highlight: "高亮",
  marked: "疑问",
  question: "问答",
  edited: "人工改译",
};
const labels: Record<string, string> = {
  text: "正文",
  question: "问答",
  document: "书目",
  note: "笔记",
  highlight: "高亮",
  marked: "疑问",
  translation: "人工改译",
};
const locationOf = (hit: Hit) =>
  hit.seconds !== undefined
    ? mediaTime(hit.seconds)
    : hit.type === "document"
      ? "书目信息"
      : "第 " + hit.page + (hit.kind === "epub" ? " 节" : " 页");
type Checked = { choice: Choice; hit: Hit };
type Modal =
  | { kind: "link"; source: Source }
  | { kind: "export" }
  | { kind: "note"; title: string; body: string; choices: Choice[] };
function emphasized(text: string, query: string) {
  if (!query) return text;
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  return at < 0 ? (
    text
  ) : (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

export function KnowledgeDesk({
  notes,
  visible,
  initialQuery,
  open,
  changed,
}: {
  notes: boolean;
  visible: boolean;
  initialQuery: string;
  open: (id: string, fromSync?: boolean, location?: OpenLocation) => void;
  changed: () => void;
}) {
  const [scope, setScope] = useState<Scope>(notes ? "notes" : "all");
  const [mode, setMode] = useState<Mode>("semantic");
  const [selectedSource, setSelectedSource] = useState("");
  const [query, setQuery] = useState(initialQuery);
  const [submitted, setSubmitted] = useState(initialQuery.trim());
  const [generation, setGeneration] = useState(0);
  const [results, setResults] = useState<Results>();
  const [offset, setOffset] = useState(0);
  const [checked, setChecked] = useState<Checked[]>([]);
  const [modal, setModal] = useState<Modal>();
  const [waiting, setWaiting] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer>();
  const [asking, setAsking] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [asked, setAsked] = useState("");
  const [answerError, setAnswerError] = useState("");
  const [expand, setExpand] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<AbortController | null>(null);
  const panel = useRef<HTMLElement>(null);
  const linkCount = (id: string) =>
    results?.links.filter((r) => r.leftId === id || r.rightId === id).length ?? 0;
  const choices = checked.map((c) => c.choice);
  const pendingLocation = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      cancel.current?.abort();
      pendingLocation.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!visible) pendingLocation.current?.abort();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const ctrl = new AbortController();
    setWaiting(true);
    setError("");
    knowledge
      .search(
        {
          query: submitted,
          mode,
          kind: scope,
          entries: selectedSource ? [selectedSource] : undefined,
          offset,
        },
        ctrl.signal,
      )
      .then((data) => {
        if (ctrl.signal.aborted) return;
        if (offset && offset >= data.total) {
          setOffset(0);
          return;
        }
        setResults(data);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(displayError(e));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setWaiting(false);
      });
    return () => ctrl.abort();
  }, [submitted, scope, mode, visible, generation, offset, selectedSource]);
  useEffect(() => {
    if (!visible || modal) return;
    const key = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        ["k", "f"].includes(event.key.toLowerCase()) &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [visible, modal]);
  async function navigate(hit: Hit) {
    pendingLocation.current?.abort();
    const controller = new AbortController();
    pendingLocation.current = controller;
    try {
      const stored = checked.find((c) => c.choice.key === hit.key)?.choice;
      const location = await knowledge.locate(
        stored ?? { entryId: hit.entryId, key: hit.key, query: submitted },
        controller.signal,
      );
      if (!controller.signal.aborted)
        open(location.entryId, false, {
          page: location.page,
          anchor: location.anchor,
          seconds: location.seconds,
        });
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(displayError(error));
        input.current?.scrollIntoView({ block: "nearest" });
      }
    }
  }
  function setSelection(next: Checked[]) {
    setChecked(next);
    setAnswer(undefined);
    setAnswerError("");
    if (!next.length) setPanelOpen(false);
  }
  const toggle = (hit: Hit) => {
    const old = checked.find((c) => c.choice.key === hit.key);
    if (old) setSelection(checked.filter((c) => c !== old));
    else if (checked.length < 10)
      setSelection([...checked, { hit, choice: { entryId: hit.entryId, key: hit.key, query: submitted } }]);
  };
  function selectDocuments() {
    const unique = new Set<string>();
    const selected: Checked[] = [];
    for (const hit of results?.hits ?? []) {
      if (unique.has(hit.entryId)) continue;
      unique.add(hit.entryId);
      selected.push({ hit, choice: { key: hit.key, entryId: hit.entryId, query: submitted } });
      if (selected.length === 5) break;
    }
    setSelection(selected);
    setPanelOpen(true);
  }
  async function ask() {
    if (asking || !checked.length || !question.trim()) return;
    const controller = new AbortController();
    cancel.current = controller;
    setPanelOpen(true);
    setAsking(true);
    setAnswer(undefined);
    setAnswerError("");
    setAsked(question.trim());
    try {
      const result = await knowledge.ask(question.trim(), choices, controller.signal);
      if (!controller.signal.aborted) setAnswer(result);
    } catch (e) {
      if (!controller.signal.aborted) setAnswerError(displayError(e));
    } finally {
      setAsking(false);
      cancel.current = null;
    }
  }
  const done = (message: string) => {
    setModal(undefined);
    setNotice(message);
    setGeneration((n) => n + 1);
    changed();
  };
  const close = () => setModal(undefined);
  const openNote = (withAnswer: boolean) => {
    const cited =
      withAnswer && answer ? new Set(answer.claims.flatMap((c) => c.citations.map((v) => v.id))) : undefined;
    const chosen = checked.filter((_, i) => !cited || cited.has(i + 1));
    const body =
      withAnswer && answer
        ? answer.claims
            .map(
              (c) =>
                c.text +
                "\n\n" +
                c.citations
                  .map((ref) => {
                    const index = [...cited!].sort((a, b) => a - b).indexOf(ref.id) + 1;
                    return (
                      "> " +
                      ref.quote.replaceAll("\n", "\n> ") +
                      "  [出处 " +
                      index +
                      "](#source-" +
                      index +
                      ")"
                    );
                  })
                  .join("\n\n"),
            )
            .join("\n\n")
        : chosen
            .map(({ hit }) => "> " + (hit.note || hit.original || hit.translation).replaceAll("\n", "\n> "))
            .join("\n\n");
    setModal({
      kind: "note",
      title: withAnswer ? asked : "",
      body,
      choices: chosen.map((item) => item.choice),
    });
  };
  const disabled = asking || waiting;
  return (
    <section className="zx-kn" aria-label={notes ? "笔记与摘录" : "全库检索"}>
      <form
        className="zx-kn-search"
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitted(query.trim());
          setGeneration((n) => n + 1);
          setOffset(0);
          setNotice("");
        }}
      >
        <label className="zx-kn-find">
          <Search size={16} />
          <input
            ref={input}
            type="search"
            placeholder={notes ? "搜索笔记、摘录、改译和问答" : "搜索原文、译文、笔记或相关概念"}
            aria-label="知识库关键词"
            value={query}
            maxLength={500}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          aria-label="匹配方式"
          className="select"
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as Mode);
            setOffset(0);
          }}
        >
          <option value="semantic">本地语义</option>
          <option value="exact">精确全文</option>
        </select>
        <button className="btn btn-primary" disabled={waiting}>
          检索
        </button>
      </form>
      <div className="zx-kn-options">
        <select
          aria-label="检索资料范围"
          className="select"
          value={selectedSource}
          onChange={(e) => {
            setSelectedSource(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">所有资料</option>
          {results?.sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <select
          aria-label="内容类型"
          className="select"
          value={scope}
          onChange={(e) => {
            setScope(e.target.value as Scope);
            setOffset(0);
          }}
        >
          {Object.entries(filters)
            .filter(([key]) => !notes || key !== "all")
            .map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
        </select>
        <span className="spacer" />
        <button className="btn" onClick={() => openNote(false)} disabled={asking}>
          <Plus size={14} />
          {checked.length ? "整理为笔记" : "新建笔记"}
        </button>
        <button
          className="btn"
          onClick={() => setModal({ kind: "export" })}
          disabled={!results?.sources.length}
        >
          <Download size={14} />
          导出笔记
        </button>
      </div>
      {notice && (
        <p role="status" className="zx-kn-notice">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="zx-kn-layout">
        <div className="zx-kn-hits" aria-busy={waiting}>
          <div className="zx-kn-lede">
            <span role="status">
              {waiting
                ? "正在检索本地书库…"
                : results
                  ? `${results.documents} 份资料 · ${results.total} 个片段`
                  : ""}
            </span>
            {!!results?.hits.length && (
              <button className="zx-kn-action" disabled={disabled} onClick={selectDocuments}>
                每份选一条（最多 5 份）
              </button>
            )}
          </div>
          {submitted && !!results?.related.length && (
            <details className="zx-kn-related">
              <summary>关联词与相近语境</summary>
              <p>{results.related.join(" · ")}</p>
            </details>
          )}
          {!waiting && !error && !results?.hits.length && (
            <div className="zx-kn-empty">
              <BookMarked size={26} />
              <strong>{submitted ? "没有匹配的片段" : notes ? "还没有阅读标记" : "书库中还没有资料"}</strong>
              <p>
                {submitted
                  ? "试试缩短检索词或切换资料范围。"
                  : notes
                    ? "在阅读器中高亮、提问或添加笔记后，可以在这里一起查看。"
                    : "回到书架，先导入资料。"}
              </p>
            </div>
          )}
          {!error &&
            results?.hits.map((hit) => {
              const selected = checked.some((c) => c.choice.key === hit.key);
              const count = linkCount(hit.entryId);
              const long = [hit.original, hit.translation, hit.note].some((t) => t.length > 210);
              const expanded = expand === hit.key;
              return (
                <article key={hit.key} className={`zx-kn-hit ${selected ? "is-picked" : ""}`}>
                  <header>
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggle(hit)}
                      aria-label={"选择《" + hit.title + "》的片段"}
                      disabled={disabled || (!selected && checked.length >= 10)}
                    />
                    <button
                      disabled={waiting}
                      type="button"
                      onClick={() => navigate(hit)}
                      title={hit.title}
                      className="zx-kn-target"
                    >
                      {hit.title}
                      <ArrowUpRight size={13} />
                    </button>
                    <span>{locationOf(hit)}</span>
                  </header>
                  <div className={expanded ? "zx-kn-text is-full" : "zx-kn-text"}>
                    {hit.note && <p className="is-note">{emphasized(hit.note, submitted)}</p>}
                    {hit.original && <p>{emphasized(hit.original, submitted)}</p>}
                    {hit.translation && (
                      <p className="is-translation">{emphasized(hit.translation, submitted)}</p>
                    )}
                  </div>
                  <footer>
                    <span>
                      {[labels[hit.type], hit.orphan ? "旧版标记" : hit.reason].filter(Boolean).join(" · ")}
                    </span>
                    {selected && (
                      <button
                        className="zx-kn-action zx-kn-compact"
                        onClick={() => {
                          setPanelOpen(true);
                          requestAnimationFrame(() => {
                            panel.current?.scrollIntoView({ block: "nearest" });
                            panel.current?.querySelector("textarea")?.focus();
                          });
                        }}
                      >
                        去提问
                      </button>
                    )}
                    {long && (
                      <button className="zx-kn-action" onClick={() => setExpand(expanded ? "" : hit.key)}>
                        {expanded ? "收起" : "展开片段"}
                      </button>
                    )}
                    <button
                      className="zx-kn-action"
                      onClick={() =>
                        setModal({
                          kind: "link",
                          source: { id: hit.entryId, title: hit.title, kind: hit.kind },
                        })
                      }
                    >
                      <Link2 size={13} />
                      关联资料{count ? " · " + count : ""}
                    </button>
                  </footer>
                </article>
              );
            })}
          {results && results.total > 35 && (
            <div className="row wrap">
              <button
                className="btn"
                disabled={waiting || !offset}
                onClick={() => {
                  setOffset(offset - 35);
                  input.current?.scrollIntoView({ block: "center" });
                }}
              >
                上一页
              </button>
              <span>
                {offset + 1} – {offset + results.hits.length}
              </span>
              <button
                className="btn"
                disabled={waiting || offset + results.hits.length >= results.total}
                onClick={() => {
                  setOffset(offset + 35);
                  input.current?.scrollIntoView({ block: "center" });
                }}
              >
                下一页
              </button>
            </div>
          )}
        </div>
        <aside aria-label="跨资料问答" className={panelOpen ? "zx-kn-ask is-open" : "zx-kn-ask"} ref={panel}>
          <header>
            <h2>跨资料问答</h2>
            <span>{checked.length} / 10</span>
            <button
              type="button"
              aria-expanded={panelOpen}
              className="zx-kn-action zx-kn-compact"
              onClick={() => setPanelOpen((v) => !v)}
            >
              {panelOpen ? "收起问答" : answer ? "查看回答" : checked.length ? "查看已选并提问" : "展开问答"}
            </button>
          </header>
          {!checked.length && <p>选取要对照的片段。可以从多本书、论文或自己的笔记中选择。</p>}
          {checked.map(({ choice, hit }, i) => (
            <div key={choice.key} className="zx-kn-source">
              <details>
                <summary>
                  {i + 1} · {hit.title} · {locationOf(hit)}
                </summary>
                {[hit.original, hit.translation, hit.note].filter(Boolean).map((text, j) => (
                  <p key={j}>{text}</p>
                ))}
              </details>
              <button
                className="dr-icon"
                disabled={asking}
                aria-label={"移除片段 " + (i + 1)}
                onClick={() => toggle(hit)}
              >
                <X size={14} />
              </button>
            </div>
          ))}
          <textarea
            className="input"
            rows={3}
            value={question}
            maxLength={2400}
            disabled={asking}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="这些资料的结论哪里不同？"
            aria-label="跨资料问题"
          />
          <p>检索在本机完成。提问会将问题和选中片段（含译文及笔记）交给已配置的模型。</p>
          <div className="row wrap">
            {asking ? (
              <button className="btn" onClick={() => cancel.current?.abort()}>
                停止回答
              </button>
            ) : (
              <button
                className="btn btn-primary"
                disabled={!checked.length || !question.trim()}
                onClick={() => void ask()}
              >
                向所选资料提问
              </button>
            )}
            {!!checked.length && (
              <button disabled={asking} className="zx-kn-action" onClick={() => setSelection([])}>
                清空选择
              </button>
            )}
          </div>
          {answerError && (
            <p role="alert" className="error">
              {answerError}
            </p>
          )}
          {answer && (
            <div className="zx-kn-answer" aria-live="polite">
              <h3>{asked}</h3>
              {!answer.claims.length && <p>所选资料不足以回答这个问题，请补充片段。</p>}
              {answer.claims.map((claim, i) => (
                <div key={i}>
                  <p>{claim.text}</p>
                  {claim.citations.map((ref, j) => {
                    const source = answer.sources[ref.id - 1]!;
                    const field = source.original.includes(ref.quote)
                      ? "原文"
                      : source.translation.includes(ref.quote)
                        ? "译文"
                        : "笔记";
                    return (
                      <button type="button" className="zx-kn-quote" key={j} onClick={() => navigate(source)}>
                        <strong>
                          [{ref.id}] {field} · {locationOf(source)} ↗
                        </strong>
                        {ref.quote}
                      </button>
                    );
                  })}
                </div>
              ))}
              <p>
                {answer.provider} · {answer.model}
              </p>
              {!!answer.claims.length && (
                <button className="btn" onClick={() => openNote(true)}>
                  <Check size={14} />
                  保存回答与出处
                </button>
              )}
            </div>
          )}
        </aside>
      </div>
      {modal?.kind === "export" && results && (
        <ExportDialog
          sources={results.sources}
          chosen={[...new Set(checked.map((c) => c.hit.entryId))]}
          done={done}
          close={close}
        />
      )}
      {modal?.kind === "note" && <NoteDialog {...modal} done={done} close={close} />}
      {modal?.kind === "link" && results && (
        <LinkDialog
          source={modal.source}
          sources={results.sources}
          links={results.links}
          open={(id) => open(id)}
          done={done}
          close={close}
        />
      )}
    </section>
  );
}

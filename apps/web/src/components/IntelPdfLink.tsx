import { useEffect, useState } from "react";
import { requestJson, wagentApi, type IntelItem, type LibrarySummary } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

export function IntelPdfLink({
  item,
  onSaved,
  onClose,
}: {
  item: IntelItem;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<{ items: LibrarySummary[]; total: number }>();
  const [choice, setChoice] = useState<LibrarySummary | null>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      setError("");
      void wagentApi
        .listLibrary(query, offset)
        .then((page) => {
          if (active)
            setResult({
              items: page.items.filter((doc) => doc.kind === "pdf" && doc.hasLocalPdf),
              total: page.total,
            });
        })
        .catch((e) => {
          if (active) setError(errorText(e));
        });
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, offset]);
  async function save() {
    if (saving || choice === undefined) return;
    setSaving(true);
    setError("");
    try {
      await requestJson("/api/intel/items/" + encodeURIComponent(item.id) + "/local-pdf", {
        method: "POST",
        body: JSON.stringify({
          url: item.url,
          previous: item.localPdf?.version ?? null,
          selection: choice ? { id: choice.id, revision: choice.revision } : null,
        }),
      });
      onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  const page = (offset: number) => {
    setOffset(offset);
    setResult(undefined);
    setChoice(undefined);
  };
  return (
    <Dialog
      title="关联书库 PDF"
      wide
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <div className="dialog-body form-stack intel-pdf-link">
        <b>{item.originalTitle || item.title}</b>
        <p className="help-text">
          只更改本机这条资讯及合并来源的阅读入口。保留原始网址、笔记和已读状态，后台下载与翻译任务独立处理。
        </p>
        {item.localPdf && (
          <div className="row wrap">
            <span>当前关联 {item.localPdf.title}</span>
            <button className="btn" disabled={saving} onClick={() => setChoice(null)}>
              解除关联
            </button>
          </div>
        )}
        <label className="field">
          搜索已导入的 PDF
          <input
            type="search"
            className="input"
            disabled={saving}
            placeholder="输入书库中的标题或关键词"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              page(0);
            }}
          />
        </label>
        {error && <Notice text={error} error />}
        {!result && !error && <p role="status">正在查找本机原件…</p>}
        {result && (
          <>
            {!result.items.length && (
              <p className="help-text">此页没有本机 PDF。可以更换关键词、翻页，或先在书库导入原件。</p>
            )}
            {!!result.items.length && (
              <div className="intel-pdf-options">
                {result.items.map((doc) => (
                  <label key={doc.id}>
                    <input
                      type="radio"
                      disabled={saving}
                      name="localPdf"
                      checked={choice?.id === doc.id}
                      onChange={() => setChoice(doc)}
                    />
                    <span>
                      {doc.title} · {doc.pageCount} 页
                      <small>{doc.url || new Date(doc.updatedAt).toLocaleString("zh-CN")}</small>
                    </span>
                  </label>
                ))}
              </div>
            )}
            {result.total > 60 && (
              <div className="row wrap">
                <button className="btn" disabled={!offset || saving} onClick={() => page(offset - 60)}>
                  上一页
                </button>
                <small>
                  书库结果第 {Math.floor(offset / 60) + 1} / {Math.ceil(result.total / 60)} 页，仅列出本机 PDF
                </small>
                <button
                  className="btn"
                  disabled={offset + 60 >= result.total || saving}
                  onClick={() => page(offset + 60)}
                >
                  下一页
                </button>
              </div>
            )}
          </>
        )}
        {choice !== undefined && (
          <p>
            {choice
              ? "阅读时将优先打开「" + choice.title + "」。"
              : "解除后将恢复原来的阅读入口。书库文件会保留。"}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            className="btn btn-primary"
            disabled={saving || choice === undefined}
            onClick={() => void save()}
          >
            {choice === null ? "确认解除" : "确认关联"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

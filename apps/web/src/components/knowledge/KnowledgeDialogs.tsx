import { useState } from "react";
import { ReaderDialog, displayError } from "../reader/ReaderDialog.tsx";
import { knowledge, type Choice, type Link, type Source } from "./api.ts";

type CommonProps = { close: () => void; done: (message: string) => void };
export function NoteDialog({
  title,
  body,
  choices,
  close,
  done,
}: CommonProps & {
  title: string;
  body: string;
  choices: Choice[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <ReaderDialog title="保存到书库" busy={busy} onClose={close}>
      <form
        className="zx-kn-form"
        onSubmit={async (event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          setBusy(true);
          setError("");
          try {
            await knowledge.note(String(form.get("title")), String(form.get("body")), choices);
            done("已保存为知识笔记。");
          } catch (e) {
            setError(displayError(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          标题
          <input
            data-initial-focus
            className="input"
            name="title"
            required
            maxLength={300}
            defaultValue={title.slice(0, 300)}
          />
        </label>
        <label>
          正文（Markdown）
          <textarea className="input" rows={9} name="body" required defaultValue={body} maxLength={220000} />
        </label>
        {!!choices.length && <p>将保留 {choices.length} 个片段的出处，可以从笔记回到原文。</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn-primary" disabled={busy}>
          保存笔记
        </button>
      </form>
    </ReaderDialog>
  );
}

export function ExportDialog({
  sources,
  chosen,
  close,
  done,
}: CommonProps & { sources: Source[]; chosen: string[] }) {
  const [format, setFormat] = useState<"markdown" | "obsidian">("markdown");
  const [attachments, setAttachments] = useState(false);
  const [selected, setSelected] = useState(new Set(chosen));
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const matches = sources.filter((s) => s.title.toLowerCase().includes(filter.toLowerCase().trim()));
  return (
    <ReaderDialog title="导出笔记" busy={busy} onClose={close}>
      <div className="zx-kn-form">
        <p>以资料为单位，导出笔记、高亮、问答和人工改译。仅包含所选资料之间的关联。</p>
        <input
          className="input"
          placeholder="按标题筛选"
          aria-label="筛选导出资料"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="row wrap">
          <button
            type="button"
            className="btn"
            onClick={() => setSelected(new Set(matches.slice(0, 100).map((s) => s.id)))}
          >
            选择当前结果{matches.length > 100 ? "前 100 份" : ""}
          </button>
          <button className="btn" onClick={() => setSelected(new Set())}>
            清空
          </button>
          <span>已选 {selected.size} / 100</span>
        </div>
        <div className="zx-kn-checklist">
          {matches.map((item) => (
            <label key={item.id}>
              <input
                type="checkbox"
                checked={selected.has(item.id)}
                disabled={!selected.has(item.id) && selected.size >= 100}
                onChange={() => {
                  const next = new Set(selected);
                  if (!next.delete(item.id)) next.add(item.id);
                  setSelected(next);
                }}
              />
              {item.title}
            </label>
          ))}
        </div>
        <label>
          导出格式
          <select
            className="select"
            value={format}
            onChange={(e) => setFormat(e.target.value === "obsidian" ? "obsidian" : "markdown")}
          >
            <option value="markdown">Markdown · 单个文件</option>
            <option value="obsidian">Obsidian · 分篇笔记与双向链接（ZIP）</option>
          </select>
        </label>
        {format === "obsidian" && (
          <label className="row">
            <input type="checkbox" checked={attachments} onChange={(e) => setAttachments(e.target.checked)} />
            同时包含原件、正文副本和本地附件
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <button
          className="btn btn-primary"
          disabled={busy || !selected.size}
          onClick={async () => {
            setBusy(true);
            setError("");
            try {
              done(await knowledge.export([...selected], format, format === "obsidian" && attachments));
            } catch (e) {
              setError(displayError(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "正在导出…" : "导出所选资料的笔记"}
        </button>
      </div>
    </ReaderDialog>
  );
}

export function LinkDialog({
  source,
  sources,
  links,
  close,
  done,
  open,
}: CommonProps & {
  source: Source;
  sources: Source[];
  links: Link[];
  open: (id: string) => void;
}) {
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const connected = links.flatMap((link) => {
    const id = link.leftId === source.id ? link.rightId : link.rightId === source.id ? link.leftId : null;
    const item = sources.find((s) => s.id === id);
    return item ? [{ item, note: link.note }] : [];
  });
  async function change(id: string, reason: string | null) {
    setBusy(true);
    try {
      await knowledge.link(source.id, id, reason);
      done(reason === null ? "已解除关联，原资料保留。" : "已保存双向关联。");
    } catch (e) {
      setError(displayError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ReaderDialog title="关联资料" busy={busy} onClose={close}>
      <div className="zx-kn-form">
        <strong>{source.title}</strong>
        {!!connected.length && (
          <div className="zx-kn-checklist">
            {connected.map(({ item, note: reason }) => (
              <div className="zx-kn-connection" key={item.id}>
                <button
                  type="button"
                  className="zx-kn-target"
                  onClick={() => {
                    close();
                    open(item.id);
                  }}
                >
                  {item.title}
                </button>
                {reason && <p>{reason}</p>}
                <div className="row">
                  <button
                    className="btn"
                    onClick={() => {
                      setTarget(item.id);
                      setNote(reason);
                    }}
                  >
                    编辑
                  </button>
                  <button className="btn" disabled={busy} onClick={() => void change(item.id, null)}>
                    解除关联
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        <label>
          另一份资料
          <select
            className="select"
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              setNote(connected.find((c) => c.item.id === e.target.value)?.note ?? "");
            }}
          >
            <option value="">请选择</option>
            {sources
              .filter((s) => s.id !== source.id)
              .map((item) => (
                <option value={item.id} key={item.id}>
                  {item.title}
                </option>
              ))}
          </select>
        </label>
        <label>
          关联说明（可选）
          <textarea
            className="input"
            placeholder="例如，使用同一数据集，结论不同"
            value={note}
            rows={3}
            maxLength={2000}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !target}
          onClick={() => void change(target, note)}
        >
          保存关联
        </button>
      </div>
    </ReaderDialog>
  );
}

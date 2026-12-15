import { windows, shortcut } from "../platform.ts";
import { Check, Copy, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { wagentApi, type CodingHarnessInfo } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

export interface HandoffPayload {
  readonly title: string;
  readonly prompt: string;
  readonly entryId?: string;
  readonly linkedPdf?: { itemId: string; version: string; title: string };
  readonly passage?: string;
}

export function HandoffModal({ payload, onClose }: { payload: HandoffPayload; onClose: () => void }) {
  const [targets, setTargets] = useState<CodingHarnessInfo[]>([]);
  const [selected, setSelected] = useState<CodingHarnessInfo["id"]>("t3code");
  const [dir, setDir] = useState(() => localStorage.getItem("wagent.lastProject") || "");
  const [prompt, setPrompt] = useState(payload.prompt);
  const [httpAccess, setAccess] = useState<"off" | "read" | "write">();
  const [includeEntry, setIncludeEntry] = useState(!!payload.entryId && !payload.linkedPdf);
  const attach = !!payload.entryId && includeEntry && (httpAccess === "read" || httpAccess === "write");
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const [prepared, setPrepared] = useState("");
  const feedbackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (message) feedbackRef.current?.scrollIntoView({ block: "nearest" });
  }, [message]);
  useEffect(() => {
    let active = true;
    wagentApi
      .getHandoffTargets()
      .then((res) => {
        if (!active) return;
        setTargets(res.targets);
        setAccess(res.httpAccess);
        setSelected(res.targets.find((t) => t.available)?.id ?? "t3code");
      })
      .catch((e) => setMessage({ error: true, text: errorText(e) }));
    return () => {
      active = false;
      pending.current?.abort();
    };
  }, []);
  const target = targets.find((t) => t.id === selected);
  function reset() {
    setMessage(null);
    setCopied(false);
    setPrepared("");
  }
  async function openProject() {
    if (!copied || selected !== "t3code" || !dir.trim() || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      await wagentApi.openDraftProject(dir.trim(), controller.signal);
      localStorage.setItem("wagent.lastProject", dir.trim());
      setMessage({ text: "已请求打开项目。请在新会话或当前会话中粘贴草稿，核对后发送。" });
    } catch (e) {
      if (!controller.signal.aborted) setMessage({ text: errorText(e), error: true });
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  async function send(dryRun: boolean) {
    if (pending.current) return;
    setBusy(true);
    const controller = new AbortController();
    pending.current = controller;
    reset();
    try {
      const result = await wagentApi.sendHandoff(
        {
          target: selected,
          title: payload.title,
          prompt,
          entryId: attach ? payload.entryId : undefined,
          localPdf:
            attach && payload.linkedPdf
              ? { itemId: payload.linkedPdf.itemId, version: payload.linkedPdf.version }
              : undefined,
          workdir: dir.trim() || undefined,
          dryRun,
        },
        controller.signal,
      );
      if (dryRun) {
        try {
          await navigator.clipboard.writeText(result.fullPrompt);
          setCopied(true);
          setMessage({ text: "任务说明已复制。" });
        } catch {
          setPrepared(result.fullPrompt);
          setMessage({ text: `选中下方任务说明后按 ${shortcut("C")} 复制。` });
        }
      } else {
        localStorage.setItem("wagent.lastProject", dir.trim());
        setMessage({ text: result.message, error: !result.dispatched });
      }
    } catch (err) {
      setMessage(
        controller.signal.aborted
          ? { text: "已停止等待。已交给外部助手的任务可能仍在运行。" }
          : { text: errorText(err), error: true },
      );
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="交给编程助手"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="dialog-body handoff-details">
        <h3>{payload.title}</h3>
        <div className="field-pair">
          <label className="field">
            目标助手
            <select
              className="select"
              disabled={busy}
              value={selected}
              onChange={(e) => {
                reset();
                setSelected(e.target.value as CodingHarnessInfo["id"]);
              }}
            >
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                  {t.available ? "" : " · 未安装"}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            项目目录
            <input
              className="input"
              placeholder={windows ? "例如 D:\\Projects\\my-app" : "例如 ~/Projects/my-app"}
              disabled={busy}
              value={dir}
              onChange={(e) => {
                reset();
                setDir(e.target.value);
              }}
            />
          </label>
        </div>
        <p className="help-text">
          {selected === "t3code"
            ? "复制任务可在 T3 Code 的当前会话或新会话中粘贴草稿。填写项目目录并点击发送任务，会直接新建会话执行。"
            : selected === "orca"
              ? "在 Orca 的仓库目录中新建工作树并启动任务。"
              : "在指定目录运行所选助手，等待它的回复。"}
        </p>
        <label className="field">
          任务说明
          <textarea
            rows={5}
            className="textarea"
            value={prompt}
            disabled={busy}
            onChange={(e) => {
              reset();
              setPrompt(e.target.value);
            }}
          />
        </label>
        {payload.passage && (
          <button
            type="button"
            className="btn"
            disabled={busy || prompt.includes(payload.passage)}
            onClick={() => {
              reset();
              setPrompt((text) => text + "\n\n" + payload.passage);
            }}
          >
            插入当前原文片段
          </button>
        )}
        {payload.entryId && (
          <div>
            {httpAccess === "off" ? (
              <p className="help-text">HTTP 助手接口已关闭。仅使用上方任务说明，不附带书库条目。</p>
            ) : (
              <label className="row">
                <input
                  type="checkbox"
                  checked={attach}
                  disabled={busy || !httpAccess}
                  onChange={(e) => {
                    reset();
                    setIncludeEntry(e.target.checked);
                  }}
                />
                {payload.linkedPdf
                  ? "附带本机关联 PDF《" + payload.linkedPdf.title + "》的条目 ID"
                  : "附带当前资料的书库条目 ID"}
              </label>
            )}
            {attach ? (
              <p className="help-text">
                助手可通过本机 MCP 读取原文、译文和笔记。
                {httpAccess === "read" ? "当前为只读。" : "允许写入笔记。"}不会直接附上文件。
              </p>
            ) : (
              httpAccess !== "off" && (
                <p className="help-text">未附带书库条目。复制或发送时仅使用标题和上方任务说明。</p>
              )
            )}
          </div>
        )}
        {copied && selected === "t3code" && target?.available && (
          <div className="row wrap">
            <button
              className="btn"
              type="button"
              disabled={busy || !dir.trim()}
              onClick={() => void openProject()}
            >
              打开 T3 Code 项目
            </button>
            <span className="help-text">仅打开项目，草稿留在剪贴板。</span>
          </div>
        )}
        {message && (
          <div ref={feedbackRef}>
            <Notice {...message} />
          </div>
        )}
        {prepared && (
          <textarea
            aria-label="准备好的任务"
            readOnly
            rows={5}
            className="textarea"
            value={prepared}
            onCopy={(e) => {
              if (e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === prepared.length)
                setCopied(true);
            }}
            onFocus={(e) => e.target.select()}
          />
        )}
      </div>
      <div className="dialog-actions handoff-actions">
        {busy && (
          <button className="btn" type="button" onClick={() => pending.current?.abort()}>
            停止等待
          </button>
        )}
        <button className="btn" disabled={busy || !prompt.trim()} onClick={() => void send(true)}>
          {copied ? <Check size={15} /> : <Copy size={15} />}复制任务
        </button>
        <button
          className="btn btn-primary"
          disabled={busy || !prompt.trim() || !target?.available || !dir.trim()}
          onClick={() => void send(false)}
        >
          <Send size={15} />
          {busy ? "正在处理…" : "发送任务"}
        </button>
      </div>
    </Dialog>
  );
}

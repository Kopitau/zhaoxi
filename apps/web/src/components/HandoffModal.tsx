import { windows, shortcut } from "../platform.ts";
import { Check, Copy, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { wagentApi, type CodingHarnessInfo } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

export interface HandoffPayload {
  readonly title: string;
  readonly prompt: string;
  readonly entryId?: string;
}

export function HandoffModal({ payload, onClose }: { payload: HandoffPayload; onClose: () => void }) {
  const [targets, setTargets] = useState<CodingHarnessInfo[]>([]);
  const [selected, setSelected] = useState<CodingHarnessInfo["id"]>("t3code");
  const [dir, setDir] = useState(() => localStorage.getItem("wagent.lastProject") || "");
  const [prompt, setPrompt] = useState(payload.prompt);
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
          entryId: payload.entryId,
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
            ? "填写已在 T3 Code 中打开的项目目录。派发时会创建新会话。"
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
        {payload.entryId && (
          <p className="help-text">将附带书库条目 ID。助手可以通过 zhaoxi MCP 读取原文、译文和笔记。</p>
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

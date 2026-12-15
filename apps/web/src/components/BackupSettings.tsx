import { useEffect, useState } from "react";
import { Archive, CheckCircle2, LoaderCircle, ShieldCheck } from "lucide-react";
import { requestJson } from "../api.ts";
import { errorText, Notice } from "./Dialog.tsx";
import "./backups.css";

interface Snapshot {
  id: string;
  reason: "manual" | "rollback";
  database: string;
  createdAt: string;
  entries: number;
  files: number;
  bytes: number;
  missing: number;
}
type Backups = {
  path: string;
  items: Snapshot[];
  invalidItems: number;
  pending: string | null;
  last: { ok: boolean; at: string; message?: string; rollback?: string } | null;
};
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });
const bytes = (size: number) =>
  size < 1048576
    ? Math.ceil(size / 1024) + " KB"
    : size < 1073741824
      ? (size / 1048576).toFixed(1) + " MB"
      : (size / 1073741824).toFixed(1) + " GB";

export function BackupSettings() {
  const [state, setState] = useState<Backups>();
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [checked, setChecked] = useState("");
  const [target, setTarget] = useState<Snapshot>();
  const [typed, setTyped] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    requestJson<Backups>("/api/library/backups", { signal: controller.signal })
      .then(setState)
      .catch((e) => {
        if (!controller.signal.aborted) setNotice({ text: errorText(e), error: true });
      });
    return () => controller.abort();
  }, []);
  async function run(action: "create" | "verify" | "restore" | "cancel", item?: Snapshot) {
    if (busy) return;
    setBusy(action);
    setNotice(undefined);
    setChecked("");
    try {
      const result = await requestJson<Backups>("/api/library/backups", {
        method: "POST",
        body: JSON.stringify({
          action,
          id: item?.id,
          ...(action === "restore" ? { database: item?.database, confirmation: typed } : {}),
        }),
      });
      setState(result);
      setTyped("");
      setTarget(undefined);
      if (action === "verify") setChecked(item!.id);
      setNotice({
        text: {
          create: "已创建本机备份，请核对以下记录。",
          verify: "数据库和已收录的文件校验通过。",
          restore: "已安排下次启动恢复。重启前可以取消。",
          cancel: "已取消，当前书库未改变。",
        }[action],
      });
    } catch (e) {
      setNotice({ text: errorText(e), error: true });
    } finally {
      setBusy("");
    }
  }
  return (
    <section className="form-stack zx-backup">
      <div className="row wrap">
        <h3 className="group-heading">本机书库备份</h3>
        <span className="spacer" />
        <button className="btn btn-primary" disabled={!state || !!busy} onClick={() => void run("create")}>
          <Archive size={15} />
          创建备份
        </button>
      </div>
      <p className="help-text">
        包含书库数据库、学习记录、笔记、译文和已存入本机的原件及附件。不会复制模型密钥文件和 VPS
        配对文件。备份保存在本机，没有上传或加密，请妥善保管。
      </p>
      {state && (
        <div>
          <label className="field">
            备份位置
            <input
              className="input mono"
              readOnly
              value={state.path}
              onClick={(e) => e.currentTarget.select()}
            />
          </label>
          <p className="help-text">可将完整备份目录另存到个人外置磁盘。请勿合并不同版本中的文件。</p>
        </div>
      )}
      {state?.last && (
        <Notice
          error={!state.last.ok}
          text={
            date(state.last.at) +
            " · " +
            (state.last.ok
              ? "已恢复书库，自动任务和同步已关闭，请先核对采编范围和收集时间，再按需重新开启。"
              : (state.last.message ?? "上次恢复未完成。"))
          }
        />
      )}
      {!!state?.invalidItems && (
        <Notice error text={state.invalidItems + " 个备份清单不可读，未列出这些版本。"} />
      )}
      {busy && (
        <div role="status" className="row">
          <LoaderCircle size={16} className="dr-spin" />
          正在{busy === "create" ? "复制本机书库和原件" : "检查备份"}，大文件可能需要一些时间…
        </div>
      )}
      {notice && <Notice {...notice} />}
      {state?.pending && (
        <div className="confirm-box">
          <p>
            下次启动会先保留一份当前书库，再恢复所选版本。请退出其他使用书库的客户端，然后从托盘或菜单栏退出朝夕并重新打开。关闭窗口不会退出应用。
          </p>
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => void run("cancel", { id: state.pending! } as Snapshot)}
          >
            取消恢复
          </button>
        </div>
      )}
      {target && (
        <form
          className="confirm-box"
          onSubmit={(e) => {
            e.preventDefault();
            void run("restore", target);
          }}
        >
          <strong>恢复 {date(target.createdAt)} 的书库</strong>
          <p>
            所选版本会替换当前数据库。下次启动时先自动备份替换前的内容。采编偏好和收集时刻也会随书库恢复。恢复后暂停收集、翻译与设备同步，保留本机助手权限、模型配置、配对设置及当前的后台用量限制。
          </p>
          <label className="field">
            输入“恢复”确认
            <input
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
            />
          </label>
          <div className="row wrap">
            <button
              type="button"
              className="btn"
              disabled={!!busy}
              onClick={() => {
                setTarget(undefined);
                setTyped("");
              }}
            >
              返回
            </button>
            <button className="btn btn-primary" disabled={typed !== "恢复" || !!busy}>
              安排下次启动恢复
            </button>
          </div>
        </form>
      )}
      {state?.items.length === 0 && <p className="help-text">还没有本机备份。</p>}
      {state?.items.map((item) => (
        <article className="zx-backup-row" key={item.id}>
          <strong>
            {item.reason === "rollback" ? "恢复前自动保留" : "手动备份"} · {date(item.createdAt)}
          </strong>
          <p className="help-text">
            {item.entries} 份资料 · {item.files} 个原件和附件 · {bytes(item.bytes)}
          </p>
          {item.missing > 0 && (
            <Notice error text={`创建时有 ${item.missing} 个文件不在本机，不能用于完整恢复。`} />
          )}
          <div className="row wrap">
            <button className="btn" disabled={!!busy} onClick={() => void run("verify", item)}>
              {checked === item.id ? <CheckCircle2 size={14} /> : <ShieldCheck size={14} />}
              {checked === item.id ? "已验证" : "校验完整性"}
            </button>
            {state.pending === item.id ? (
              <strong>等待重启</strong>
            ) : (
              <button
                className="btn"
                disabled={!!busy || !!state.pending || !!item.missing || !!target}
                onClick={() => {
                  setNotice(undefined);
                  setTarget(item);
                  setTyped("");
                }}
              >
                恢复此版本
              </button>
            )}
          </div>
        </article>
      ))}
    </section>
  );
}

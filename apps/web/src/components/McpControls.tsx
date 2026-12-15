import { useEffect, useState } from "react";
import { requestJson } from "../api.ts";
import { errorText, Notice } from "./Dialog.tsx";

type Access = "off" | "read" | "write";
type Policy = { http: Access; stdio: Access; models: boolean };
export function McpControls() {
  const [policy, setPolicy] = useState<Policy>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  useEffect(() => {
    const ctrl = new AbortController();
    requestJson<Policy>("/api/preferences/mcp", { signal: ctrl.signal })
      .then(setPolicy)
      .catch((e) => {
        if (!ctrl.signal.aborted) setNotice({ text: errorText(e), error: true });
      });
    return () => ctrl.abort();
  }, []);
  async function save() {
    setBusy(true);
    setNotice(undefined);
    try {
      const saved = await requestJson<Policy>("/api/preferences/mcp", {
        method: "PUT",
        body: JSON.stringify(policy),
      });
      setPolicy(saved);
      setNotice({ text: "权限已保存。重新连接助手可刷新工具列表。" });
    } catch (e) {
      setNotice({ text: errorText(e), error: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="form-stack">
      <h3 className="group-heading">助手访问权限</h3>
      {policy && (
        <>
          <div className="field-pair">
            {(["http", "stdio"] as const).map((key) => (
              <label className="field" key={key}>
                {key === "http" ? "HTTP 权限" : "stdio 权限"}
                <select
                  className="select"
                  disabled={busy}
                  value={policy[key]}
                  onChange={(e) => {
                    setPolicy({ ...policy, [key]: e.target.value });
                    setNotice(undefined);
                  }}
                >
                  <option value="off">关闭</option>
                  <option value="read">只读</option>
                  <option value="write">允许读写</option>
                </select>
              </label>
            ))}
          </div>
          <label className="row">
            <input
              type="checkbox"
              checked={policy.models}
              disabled={busy || (policy.http !== "write" && policy.stdio !== "write")}
              onChange={(e) => {
                setPolicy({ ...policy, models: e.target.checked });
                setNotice(undefined);
              }}
            />
            允许有读写权限的助手发起模型问答和预翻译
          </label>
          <p className="help-text">
            只读允许查询本机库中的资料、笔记和资讯。助手请求仅可使用你在模型服务中启用的服务。修改权限影响后续请求，不会撤回已经发送的内容。
          </p>
          <div className="row">
            <button type="button" className="btn" disabled={busy} onClick={() => void save()}>
              保存助手权限
            </button>
          </div>
        </>
      )}
      {notice && <Notice {...notice} />}
    </section>
  );
}

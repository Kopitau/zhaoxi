import { sources } from "../../../../packages/research-library/src/intake.ts";
import { useState, useEffect, useRef } from "react";
import { ArrowUp, Check, History, Pencil, Plus, Trash2, X } from "lucide-react";
import { wagentApi, type IntelBootstrap, type IntelFocusTopic, type IntelPortal } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

type Props = { data: IntelBootstrap; reload: () => Promise<void>; onClose: () => void };
const categoryLabels = { paper: "论文", blog: "博客", hf: "Hugging Face", x: "动态", custom: "其他" };
const adapterLabels = {
  rss: "RSS / Atom",
  arxiv: "arXiv",
  hf_daily_papers: "Hugging Face 日报",
  hf_trending: "Hugging Face 趋势",
  github_releases: "GitHub Releases",
  x_watchlist: "X 的 RSS 订阅",
  web_index: "网页正文",
};
type Draft = Parameters<typeof wagentApi.upsertPortal>[0];
const blank: Draft = {
  name: "",
  category: "blog",
  adapter: "rss",
  target: "",
  enabled: true,
  maxItems: 15,
};

export function PortalManager({ data, reload, onClose }: Props) {
  const [editing, setEditing] = useState<Draft | null>(null);
  const [remove, setRemove] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function perform(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      await reload();
      setEditing(null);
      setRemove("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function edit(p: IntelPortal) {
    setEditing({
      id: p.id,
      name: p.name,
      category: p.category,
      adapter: p.adapter as Draft["adapter"],
      target: p.target,
      enabled: p.enabled,
      maxItems: p.maxItems,
    });
    setError("");
  }
  const hint =
    editing?.adapter === "arxiv"
      ? "例如 cat:cs.AI OR cat:cs.CL"
      : editing?.adapter === "github_releases"
        ? "例如 openai/codex"
        : editing?.adapter === "x_watchlist"
          ? "填写可访问的 X RSS 地址，例如自建 RSSHub 的订阅链接"
          : "请输入完整的 https:// 地址";
  return (
    <Dialog
      title={editing ? (editing.id ? "编辑信息源" : "添加信息源") : "信息源管理"}
      onClose={() => (editing ? setEditing(null) : onClose())}
      wide
    >
      <div className="dialog-body">
        {error && <Notice text={error} error onDismiss={() => setError("")} />}
        {editing ? (
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (!editing.name.trim() || !editing.target.trim()) return;
              if (
                !["arxiv", "github_releases"].includes(editing.adapter) &&
                !/^https?:\/\//i.test(editing.target.trim())
              ) {
                setError(hint);
                return;
              }
              void perform(() =>
                wagentApi.upsertPortal({
                  ...editing,
                  name: editing.name.trim(),
                  target: editing.target.trim(),
                }),
              );
            }}
          >
            <label className="field">
              名称
              <input
                className="input"
                required
                maxLength={200}
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder="例如 研究团队博客"
              />
            </label>
            <div className="field-pair">
              <label className="field">
                资讯分类
                <select
                  className="select"
                  value={editing.category}
                  onChange={(e) => setEditing({ ...editing, category: e.target.value as Draft["category"] })}
                >
                  {Object.entries(categoryLabels).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                抓取方式
                <select
                  className="select"
                  value={editing.adapter}
                  onChange={(e) => {
                    const adapter = e.target.value as Draft["adapter"];
                    const target =
                      adapter === "hf_daily_papers"
                        ? "https://huggingface.co/api/daily_papers"
                        : adapter === "hf_trending"
                          ? "https://huggingface.co/models?sort=trending"
                          : editing.target;
                    setEditing({ ...editing, adapter, target });
                  }}
                >
                  {Object.entries(adapterLabels).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              来源地址或查询式
              <input
                required
                placeholder={hint}
                className="input"
                value={editing.target}
                onChange={(e) => setEditing({ ...editing, target: e.target.value })}
              />
              <small>{hint}</small>
            </label>
            <div className="field-pair">
              <label className="field">
                单次最多收集
                <input
                  className="input"
                  type="number"
                  min="1"
                  max="50"
                  required
                  value={editing.maxItems || ""}
                  onChange={(e) => setEditing({ ...editing, maxItems: Number(e.target.value) })}
                />
              </label>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={editing.enabled}
                  onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })}
                />
                启用此来源
              </label>
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={() => setEditing(null)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={busy}>
                保存来源
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="row">
              <span className="help-text">
                已启用 {data.portals.filter((p) => p.enabled).length} / {data.portals.length}
              </span>
              <span className="spacer" />
              <button className="btn btn-primary" onClick={() => setEditing(blank)}>
                <Plus size={15} />
                添加来源
              </button>
            </div>
            <details className="catalog-picker">
              <summary>从推荐目录添加来源</summary>
              <p className="help-text">
                仅采集你启用的来源。会议来源自动发现已公开的新一届，同时轮流补充历年论文。年份以官方目录为准。
              </p>
              {["paper", "blog"].map((category) => (
                <section key={category}>
                  <h3 className="group-heading">
                    {category === "paper" ? "论文与会议" : "官方研究、技术文章与代码"}
                  </h3>
                  <div className="catalog-grid">
                    {sources
                      .filter((s) => s.category === category)
                      .map((s) => {
                        const existing = data.portals.find((p) => p.target === s.target);
                        return (
                          <button
                            key={s.target}
                            className="btn"
                            title={s.target}
                            disabled={busy || existing?.enabled}
                            onClick={() =>
                              void perform(() =>
                                existing
                                  ? wagentApi.togglePortal(existing.id, true)
                                  : wagentApi.upsertPortal({ ...s, enabled: true }),
                              )
                            }
                          >
                            {existing?.enabled ? <Check size={14} /> : <Plus size={14} />}
                            {s.name}
                          </button>
                        );
                      })}
                  </div>
                </section>
              ))}
            </details>
            <div className="source-list">
              {data.portals.map((p) => (
                <div key={p.id} className="source-row">
                  <input
                    type="checkbox"
                    className="switch"
                    aria-label={`启用 ${p.name}`}
                    checked={p.enabled}
                    disabled={busy}
                    onChange={(e) => {
                      const value = e.target.checked;
                      void perform(() => wagentApi.togglePortal(p.id, value));
                    }}
                  />
                  <div className="source-text">
                    <strong>{p.name}</strong>
                    <small title={p.target}>
                      {categoryLabels[p.category]} ·{" "}
                      {p.adapter === "web_index" && sources.some((s) => s.target === p.target)
                        ? "官方目录"
                        : adapterLabels[p.adapter as Draft["adapter"]]}{" "}
                      · {p.target}
                    </small>
                    {p.enabled && (
                      <small>
                        {p.lastFetchedAt ? new Date(p.lastFetchedAt).toLocaleString("zh-CN") : "尚未收集"} ·{" "}
                        {p.lastStatus === "ok"
                          ? "上次读取 " + p.lastFetchedCount + " 条"
                          : p.lastError
                            ? "下次收集时自动重试"
                            : "等待收集"}
                      </small>
                    )}
                    {p.enabled && p.lastError && <span className="inline-error">{p.lastError}</span>}
                  </div>
                  {remove === p.id ? (
                    <>
                      <button
                        className="btn danger"
                        disabled={busy}
                        onClick={() => void perform(() => wagentApi.deletePortal(p.id))}
                      >
                        确认移除
                      </button>
                      <button className="icon-btn" aria-label="取消移除" onClick={() => setRemove("")}>
                        <X size={15} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button className="icon-btn" aria-label={`编辑 ${p.name}`} onClick={() => edit(p)}>
                        <Pencil size={15} />
                      </button>
                      <button
                        className="icon-btn"
                        aria-label={`移除 ${p.name}`}
                        onClick={() => setRemove(p.id)}
                      >
                        <Trash2 size={15} />
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function Director({
  data,
  reload,
  onClose,
  preferredProvider,
}: Props & { preferredProvider?: string }) {
  const [tab, setTab] = useState("chat");
  const [message, setMessage] = useState("");
  const [strict, setStrict] = useState(data.profile.digestFormat.strictFocus ?? false);
  const [excluded, setExcluded] = useState((data.profile.digestFormat.excludedTopics ?? []).join("，"));
  const [topics, setTopics] = useState([...data.profile.currentFocus]);
  const [newTopic, setNewTopic] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [rollback, setRollback] = useState<number | null>(null);
  const [base, setBase] = useState(data.profile.revision);
  async function act(action: () => Promise<unknown>, success: string) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await action();
      setMessage("");
      setRollback(null);
      await reload();
      if (success) setNotice({ text: success });
    } catch (e) {
      setNotice({ text: errorText(e), error: true });
      await reload();
    } finally {
      setBusy(false);
    }
  }
  function updateTopic(index: number, patch: Partial<IntelFocusTopic>) {
    setTopics(topics.map((f, i) => (i === index ? { ...f, ...patch } : f)));
  }
  function addTopic() {
    const label = newTopic.trim();
    if (!label || topics.some((f) => f.label === label) || topics.length >= 24) return;
    setTopics([...topics, { id: crypto.randomUUID(), label, weight: 1, expiresAt: null }]);
    setNewTopic("");
  }
  const history = data.directorMessages.slice(-12);
  const conversation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight;
  }, [data.directorMessages.length, tab]);
  return (
    <Dialog title="采编偏好" onClose={onClose} wide>
      <div className="dialog-body">
        <div className="segmented">
          {[
            ["chat", "对话调整"],
            ["topics", "关注主题"],
            ["history", "历史版本"],
          ].map(([k, v]) => (
            <button
              key={k}
              aria-pressed={tab === k}
              onClick={() => {
                setTab(k!);
                setNotice(null);
                if (k === "topics") {
                  setTopics([...data.profile.currentFocus]);
                  setStrict(data.profile.digestFormat.strictFocus ?? false);
                  setExcluded((data.profile.digestFormat.excludedTopics ?? []).join("，"));
                  setBase(data.profile.revision);
                }
              }}
            >
              {v}
            </button>
          ))}
        </div>
        {notice && <Notice {...notice} onDismiss={() => setNotice(null)} />}
        {tab === "chat" && (
          <>
            <div className="focus-row">
              {data.profile.currentFocus.map((f) => (
                <span key={f.id}>{f.label}</span>
              ))}
            </div>
            <div ref={conversation} className="conversation">
              {history.map((m) => (
                <div className={`dialog-bubble ${m.role}`} key={m.id}>
                  <p>{m.content}</p>
                  {m.patchStatus === "pending" && m.proposedPatch && (
                    <div className="proposal">
                      <strong>{m.proposedPatch.summary}</strong>
                      <details>
                        <summary>查看具体调整</summary>
                        <pre>{JSON.stringify(m.proposedPatch, null, 2)}</pre>
                      </details>
                      <div className="row">
                        <button
                          className="btn btn-primary"
                          disabled={busy}
                          onClick={() =>
                            void act(
                              () => wagentApi.applyProfilePatch(data.profile.revision, m.proposedPatch, m.id),
                              "已应用采编规则。",
                            )
                          }
                        >
                          应用调整
                        </button>
                        <button
                          className="btn btn-ghost"
                          disabled={busy}
                          onClick={() => void act(() => wagentApi.ignoreProposal(m.id), "已忽略这条建议。")}
                        >
                          忽略
                        </button>
                      </div>
                    </div>
                  )}
                  {m.patchStatus === "applied" && (
                    <small>
                      <Check size={13} />
                      已应用
                    </small>
                  )}
                </div>
              ))}
            </div>
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                if (message.trim())
                  void act(() => wagentApi.sendDirector(message.trim(), false, preferredProvider), "");
              }}
            >
              <input
                aria-label="采编指令"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="例如，提高多智能体评测的权重，略过融资新闻"
              />
              <button
                aria-label="发送采编指令"
                className="btn btn-primary"
                disabled={busy || !message.trim()}
              >
                <ArrowUp size={17} />
              </button>
            </form>
            <small className="help-text">
              {busy ? "正在处理…" : "新规则经你确认后生效，可以在历史版本中恢复。"}
            </small>
          </>
        )}
        {tab === "topics" && (
          <>
            <label className="check-label">
              <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
              严格匹配关注主题
            </label>
            <p className="help-text">
              开启后，仅显示命中有效主题的资讯。待匹配和排除的内容可在已忽略中查看，不影响书库与学习。
            </p>
            <label className="field">
              排除标题关键词（中英文逗号分隔）
              <input
                className="input"
                value={excluded}
                onChange={(e) => setExcluded(e.target.value)}
                placeholder="例如 推荐系统，recommender systems"
              />
            </label>
            {data.cloudFocus && (
              <details className="catalog-picker">
                <summary>查看同步来的关注偏好</summary>
                <p>{data.cloudFocus.focusTopics.map((t) => t.label).join(" · ")}</p>
                <p>
                  严格匹配{data.cloudFocus.strictFocus ? "开启" : "关闭"} · 排除词{" "}
                  {data.cloudFocus.excludedTopics.join("、") || "无"}
                </p>
                <button
                  className="btn"
                  onClick={() => {
                    const cloud = data.cloudFocus!;
                    setTopics([...cloud.focusTopics]);
                    setStrict(cloud.strictFocus);
                    setExcluded(cloud.excludedTopics.join("，"));
                  }}
                >
                  填入下方，保存后生效
                </button>
              </details>
            )}
            <p className="help-text">设置关注主题的优先级和截止日期。日期留空时长期关注。</p>
            {topics.map((f, i) => (
              <div key={f.id} className="topic-edit">
                <input
                  aria-label="主题名称"
                  className="input"
                  value={f.label}
                  onChange={(e) => updateTopic(i, { label: e.target.value })}
                />
                <select
                  aria-label="优先级"
                  className="select"
                  value={f.weight}
                  onChange={(e) => updateTopic(i, { weight: Number(e.target.value) })}
                >
                  {![1, 0.75, 0.4].includes(f.weight) && <option value={f.weight}>权重 {f.weight}</option>}
                  <option value={1}>高</option>
                  <option value={0.75}>中</option>
                  <option value={0.4}>低</option>
                </select>
                <input
                  className="input"
                  type="date"
                  aria-label="截止日期"
                  value={f.expiresAt?.slice(0, 10) ?? ""}
                  onChange={(e) =>
                    updateTopic(i, { expiresAt: e.target.value ? e.target.value + "T23:59:59.000Z" : null })
                  }
                />
                <button
                  className="icon-btn"
                  aria-label="删除主题"
                  onClick={() => setTopics(topics.filter((_, j) => j !== i))}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                addTopic();
              }}
            >
              <input
                className="input"
                placeholder="新主题"
                value={newTopic}
                onChange={(e) => setNewTopic(e.target.value)}
              />
              <button
                className="btn"
                disabled={
                  !newTopic.trim() || topics.length >= 24 || topics.some((t) => t.label === newTopic.trim())
                }
              >
                <Plus size={15} />
                添加
              </button>
            </form>
            <div className="dialog-actions">
              <button
                className="btn btn-primary"
                disabled={busy || (strict && !topics.length) || topics.some((t) => !t.label.trim())}
                onClick={() =>
                  void act(async () => {
                    await wagentApi.applyProfilePatch(base, {
                      summary: "手动更新关注主题与筛选规则",
                      digestFormatPatch: {
                        strictFocus: strict,
                        excludedTopics: [
                          ...new Set(
                            excluded
                              .split(/[,，、]/)
                              .map((t) => t.trim())
                              .filter(Boolean),
                          ),
                        ],
                      },
                      replaceFocus: topics.map((t) => ({ ...t, label: t.label.trim() })),
                    });
                    setTab("chat");
                  }, "主题已更新。")
                }
              >
                保存主题
              </button>
            </div>
          </>
        )}
        {tab === "history" && (
          <div>
            {data.revisions.map((r) => (
              <div className="source-row" key={r.revision}>
                <History size={16} />
                <div className="source-text">
                  <strong>{r.summaryNote || "初始偏好"}</strong>
                  <small>
                    版本 {r.revision} · {new Date(r.updatedAt).toLocaleString("zh-CN")}
                  </small>
                </div>
                {r.revision === data.profile.revision ? (
                  <span className="help-text">当前版本</span>
                ) : (
                  <button
                    disabled={busy}
                    className="btn"
                    onClick={() =>
                      rollback === r.revision
                        ? void act(() => wagentApi.rollbackProfile(r.revision), "已恢复该版本的规则。")
                        : setRollback(r.revision)
                    }
                  >
                    {rollback === r.revision ? "确认恢复" : "恢复"}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

import "./intelPreferences.css";
import type { IntelDialog } from "./IntelNavigation.tsx";
import { presetGroups, presetPortal, planPresetGroup } from "./intelSources.ts";
import { IntelRules, SourceHistory, categoryLabels } from "./IntelRules.tsx";
import {
  ccfDirectory,
  sources,
  defaultBlockedSubjects,
  subjectLabels,
  offerLegacyFocus,
} from "../../../../packages/research-library/src/intake.ts";
import { useState, useEffect, useRef, type ReactNode } from "react";
import { ArrowUp, Check, History, Pencil, Plus, Trash2, X } from "lucide-react";
import { wagentApi, type IntelBootstrap, type IntelFocusTopic, type IntelPortal } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";
import { proposalChanges, sourceFeedback } from "./intelPresentation.ts";

type Props = { data: IntelBootstrap; reload: () => Promise<void>; onClose: () => void };
const adapterLabels = {
  rss: "RSS / Atom",
  arxiv: "arXiv",
  hf_daily_papers: "Hugging Face 日报",
  hf_trending: "Hugging Face 趋势",
  github_releases: "GitHub Releases",
  x_watchlist: "X 账号、列表与 RSS",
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

function SearchSources({ onChoose, disabled }: { onChoose: (source: Draft) => void; disabled: boolean }) {
  const [kind, setKind] = useState("scholar");
  const [term, setTerm] = useState("");
  const reddit = kind === "reddit",
    trending = kind === "papers";
  const query = term.trim().replace(/^\/?r\//iu, "");
  const valid = trending || (reddit ? /^[a-z0-9_]{2,21}$/iu.test(query) : query.length > 0);
  const names = {
    hn: "Hacker News",
    scholar: "Semantic Scholar",
    reddit: "Reddit",
    papers: "Hugging Face 热门论文",
  };
  return (
    <details className="catalog-picker">
      <summary>按关键词或社区添加来源</summary>
      <div className="form-stack">
        <label className="field">
          检索门户
          <select
            value={kind}
            className="select"
            onChange={(e) => {
              setKind(e.target.value);
              setTerm("");
            }}
          >
            {Object.entries(names).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {!trending && (
          <label className="field">
            {reddit ? "社区名称" : "检索词"}
            <input
              className="input"
              maxLength={180}
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder={reddit ? "例如 r/MachineLearning" : "例如 reinforcement learning"}
            />
          </label>
        )}
        <small className="help-text">
          {trending
            ? "Papers with Code 已转向 Hugging Face 热门论文，使用当前公开目录。"
            : reddit
              ? "仅使用社区公开 RSS。若站点要求登录或限制访问，可改用你有权访问的订阅地址。"
              : "启用后，收集时会将检索词发送给所选公开服务。该服务可能限制访问频率。"}
        </small>
        <button
          className="btn"
          disabled={disabled || !valid}
          onClick={() => {
            let target = "";
            if (trending) target = "https://huggingface.co/papers/trending";
            else if (reddit) target = "https://www.reddit.com/r/" + query + "/.rss";
            else if (kind === "hn")
              target =
                "https://hn.algolia.com/api/v1/search_by_date?" +
                new URLSearchParams({ query, tags: "story", hitsPerPage: "50" });
            else
              target =
                "https://api.semanticscholar.org/graph/v1/paper/search?" +
                new URLSearchParams({
                  query,
                  limit: "50",
                  fields: "title,abstract,authors,url,externalIds,publicationDate,openAccessPdf",
                });
            onChoose({
              ...blank,
              name: names[kind as keyof typeof names] + (trending ? "" : " · " + query),
              category: reddit || kind === "hn" ? "blog" : "paper",
              adapter: reddit ? "rss" : "web_index",
              target,
            });
          }}
        >
          预览来源设置
        </button>
      </div>
    </details>
  );
}

export function PortalManager({ data, reload, onClose }: Props) {
  const [preview, setPreview] = useState<ReturnType<typeof planPresetGroup>>();
  async function confirmGroup(plan: ReturnType<typeof planPresetGroup>) {
    if (busy) return;
    const group = presetGroups.find((g) => g.name === plan.group);
    if (!group) return;
    await perform(async () => {
      const latest = await wagentApi.getIntelBootstrap();
      const check = planPresetGroup(latest, group);
      if (
        latest.profile.revision !== data.profile.revision ||
        JSON.stringify(check) !== JSON.stringify(plan)
      ) {
        setPreview(undefined);
        await reload();
        throw Error("来源或偏好已变更，请重新查看本组。");
      }
      await wagentApi.applyProfilePatch(latest.profile.revision, {
        summary: "启用本机来源 · " + plan.group,
        upsertPortals: plan.add.map((item) => ({ ...item, enabled: true })),
        togglePortalIds: plan.resume.map((item) => ({ id: item.id, enabled: true })),
      });
      setPreview(undefined);
      setReport("已启用 " + (plan.add.length + plan.resume.length) + " 个来源，下次收集时生效。");
    });
  }
  const [batch, setBatch] = useState(false);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const filtered = data.portals.filter(
    (p) =>
      (category === "all" || p.category === category) &&
      (p.name + " " + p.target).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const chosen = filtered.filter((p) => selection.has(p.id));
  async function setSelectedEnabled(enabled: boolean) {
    const changes = chosen.filter((p) => p.enabled !== enabled);
    if (!changes.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const failed: string[] = [];
      // Bound in-flight requests and keep failed rows selected for a retry.
      for (let i = 0; i < changes.length; i += 6) {
        const part = changes.slice(i, i + 6);
        const results = await Promise.allSettled(part.map((p) => wagentApi.togglePortal(p.id, enabled)));
        results.forEach((r, j) => {
          if (r.status === "rejected") failed.push(part[j]!.id);
        });
      }
      setSelection(new Set(failed));
      await reload();
      if (failed.length) setError(failed.length + " 个来源未更新，已保留选择，请重试。");
      else setBatch(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const [editing, setEditing] = useState<Draft | null>(null);
  const [remove, setRemove] = useState("");
  const [error, setError] = useState("");
  const [report, setReport] = useState("");
  async function retry(portal: IntelPortal) {
    if (busy) return;
    setBusy(true);
    setError("");
    setReport("");
    try {
      const result = await wagentApi.refreshIntel(undefined, undefined, portal.id);
      await reload();
      if (!result.ok || result.warnings.length)
        setError(result.warnings.join("；") || "本次未能读取该来源。");
      else
        setReport(
          portal.name + " · 本次读取 " + result.fetchedCount + " 条，匹配 " + result.keptCount + " 条。",
        );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const [busy, setBusy] = useState(false);
  async function perform(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      await reload();
      setPreview(undefined);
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
      authMode: p.authMode,
      target: p.target,
      enabled: p.enabled,
      maxItems: p.maxItems,
      intervalMinutes: p.intervalMinutes ?? 180,
    });
    setError("");
  }
  const hint =
    editing?.adapter === "arxiv"
      ? "例如 cat:cs.AI OR cat:cs.CL"
      : editing?.adapter === "github_releases"
        ? "例如 openai/codex"
        : editing?.adapter === "x_watchlist"
          ? editing.authMode === "bearer_secret"
            ? "例如 @account1, @account2 或 list:12345 或 query:reinforcement learning"
            : "填写可访问的 X RSS 地址，例如自建 RSSHub 的订阅链接"
          : "请输入完整的 https:// 地址";
  return (
    <Dialog
      title={editing ? (editing.id ? "编辑信息源" : "添加信息源") : "信息源管理"}
      onClose={() => (editing ? setEditing(null) : onClose())}
      wide
    >
      <div className="dialog-body">
        {error && <Notice text={error} error onDismiss={() => setError("")} />}
        {report && <Notice text={report} onDismiss={() => setReport("")} />}
        {editing ? (
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (!editing.name.trim() || !editing.target.trim()) return;
              if (
                !(editing.adapter === "x_watchlist" && editing.authMode === "bearer_secret") &&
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
                          ? "https://huggingface.co/api/trending?limit=12"
                          : editing.target;
                    setEditing({
                      ...editing,
                      adapter,
                      target,
                      authMode: "none",
                      category: adapter.startsWith("hf_")
                        ? "hf"
                        : adapter === "x_watchlist"
                          ? "x"
                          : adapter === "arxiv"
                            ? "paper"
                            : editing.category,
                    });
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
            {editing.adapter === "hf_trending" && (
              <div className="row wrap">
                {(
                  [
                    ["模型", "models"],
                    ["数据集", "datasets"],
                    ["Spaces", "spaces"],
                  ] as const
                ).map(([label, kind]) => (
                  <button
                    className="btn"
                    key={kind}
                    type="button"
                    onClick={() =>
                      setEditing({
                        ...editing,
                        target: "https://huggingface.co/api/" + kind + "?sort=trendingScore&limit=50",
                      })
                    }
                  >
                    {label}趋势
                  </button>
                ))}
                <small className="help-text">可在以上地址末尾追加 &amp;author=组织名称，限定团队。</small>
              </div>
            )}
            {editing.adapter === "x_watchlist" && (
              <>
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={editing.authMode === "bearer_secret"}
                    onChange={(e) =>
                      setEditing({ ...editing, authMode: e.target.checked ? "bearer_secret" : "none" })
                    }
                  />
                  使用已授权的 X 官方 API
                </label>
                <small className="help-text">
                  仅从本机环境变量 ZHAOXI_X_BEARER_TOKEN
                  读取凭据。请勿把令牌填入来源。接口可能产生额外费用，关闭此选项可使用公开 RSS。
                </small>
              </>
            )}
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
              <label className="field">
                定时收集最短间隔（分钟）
                <input
                  className="input"
                  type="number"
                  required
                  min={15}
                  max={10080}
                  value={editing.intervalMinutes ?? 180}
                  onChange={(e) => setEditing({ ...editing, intervalMinutes: Number(e.target.value) })}
                />
              </label>
            </div>
            <div className="row wrap">
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={editing.enabled}
                  onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })}
                />
                启用此来源
              </label>
              <small className="help-text">间隔只约束定时收集，手动收集可立即检查。</small>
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
            <div className="row wrap">
              <span className="help-text">
                已启用 {data.portals.filter((p) => p.enabled).length} / {data.portals.length}
              </span>
              <span className="spacer" />
              <button
                className="btn"
                disabled={busy || !data.portals.length}
                aria-pressed={batch}
                onClick={() => {
                  setSelection(new Set());
                  setBatch(!batch);
                }}
              >
                {batch ? "取消批量" : "批量启停"}
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={() => setEditing(blank)}>
                <Plus size={15} />
                添加来源
              </button>
            </div>
            <div className="source-coverage" aria-label="推荐来源启用情况">
              {presetGroups.map(({ name, items }) => (
                <span key={name}>
                  {name}{" "}
                  <b>
                    {items.filter((s) => presetPortal(data.portals, s.target)?.enabled).length}/{items.length}
                  </b>
                </span>
              ))}
            </div>
            <details className="catalog-picker">
              <summary>从推荐目录添加来源</summary>
              <p className="help-text">
                仅采集你启用的来源。会议来源自动发现已公开的新一届，同时轮流补充历年论文。
                <a target="_blank" rel="noreferrer" href={ccfDirectory}>
                  CCF 人工智能 A 类目录
                </a>
                中的 7 个会议均可单独添加，另含 ICLR。个别年份或分轨可能缺少公开全文。
              </p>
              {presetGroups.map((group) => {
                const { name, items } = group;
                const plan = planPresetGroup(data, group);
                const changeCount = plan.add.length + plan.resume.length;
                return (
                  <section key={name}>
                    <div className="preset-header row wrap">
                      <h3 className="group-heading">{name}</h3>
                      <span className="spacer" />
                      {changeCount > 0 && preview?.group !== name && (
                        <button
                          className="btn btn-xs"
                          disabled={busy}
                          onClick={() => setPreview(plan)}
                          aria-label={`启用本组 · ${changeCount}（预览${name}）`}
                        >
                          启用本组 · {changeCount}
                        </button>
                      )}
                    </div>
                    {preview?.group === name && (
                      <div className="confirm-box preset-confirm">
                        <div>
                          新增 {preview.add.length} 个，恢复启用 {preview.resume.length}{" "}
                          个。保留已启用和已归档的来源。
                        </div>
                        <small>{[...preview.add, ...preview.resume].map((s) => s.name).join("、")}</small>
                        <p>启用后，下次收集将按当前主题筛选，可能增加翻译用量。</p>
                        <div className="row wrap">
                          <button
                            className="btn btn-primary"
                            disabled={busy}
                            onClick={() => void confirmGroup(preview)}
                          >
                            确认启用本组
                          </button>
                          <button className="btn" disabled={busy} onClick={() => setPreview(undefined)}>
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="catalog-grid">
                      {items.map((s) => {
                        const archived = presetPortal(data.archivedPortals, s.target);
                        const existing = presetPortal(data.portals, s.target);
                        return (
                          <button
                            key={s.target}
                            className="btn"
                            title={s.target}
                            disabled={busy || existing?.enabled || Boolean(archived)}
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
                            {archived ? "（已归档）" : ""}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </details>
            <SearchSources onChoose={setEditing} disabled={busy} />
            {!!data.archivedPortals?.length && (
              <details className="catalog-picker">
                <summary>已归档来源 · {data.archivedPortals.length}</summary>
                <p className="help-text">保留已采集的资料与阅读状态。恢复后仍为暂停，需手动启用。</p>
                {data.archivedPortals.map((portal) => (
                  <div key={portal.id} className="row wrap">
                    <span>{portal.name}</span>
                    <button
                      className="btn"
                      disabled={busy}
                      onClick={() => void perform(() => wagentApi.restorePortal(portal.id))}
                    >
                      恢复 {portal.name}
                    </button>
                  </div>
                ))}
              </details>
            )}
            <div className="source-operations">
              <select
                aria-label="按来源分类筛选"
                className="select"
                value={category}
                disabled={busy}
                onChange={(e) => {
                  setCategory(e.target.value);
                  setSelection(new Set());
                }}
              >
                <option value="all">全部分类</option>
                {Object.entries(categoryLabels).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              <input
                type="search"
                className="input"
                aria-label="查找已添加的来源"
                placeholder="输入名称或地址"
                disabled={busy}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelection(new Set());
                }}
              />
            </div>
            {batch && (
              <div className="source-batch">
                <label className="check-label">
                  <input
                    type="checkbox"
                    disabled={busy || !filtered.length}
                    checked={!!filtered.length && chosen.length === filtered.length}
                    onChange={(e) => setSelection(new Set(e.target.checked ? filtered.map((p) => p.id) : []))}
                  />
                  全选当前列表 · 已选 {chosen.length}
                </label>
                <button
                  className="btn"
                  disabled={busy || !chosen.some((p) => !p.enabled)}
                  onClick={() => void setSelectedEnabled(true)}
                >
                  启用选中
                </button>
                <button
                  className="btn"
                  disabled={busy || !chosen.some((p) => p.enabled)}
                  onClick={() => void setSelectedEnabled(false)}
                >
                  暂停选中
                </button>
              </div>
            )}
            <div className="source-list">
              {!filtered.length && <p className="help-text">当前列表没有匹配的来源。</p>}
              {filtered.map((p) => (
                <div key={p.id} className="source-row">
                  {batch ? (
                    <input
                      type="checkbox"
                      aria-label={"选择 " + p.name}
                      checked={selection.has(p.id)}
                      disabled={busy}
                      onChange={(e) => {
                        const next = new Set(selection);
                        if (e.target.checked) next.add(p.id);
                        else next.delete(p.id);
                        setSelection(next);
                      }}
                    />
                  ) : (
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
                  )}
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
                    {p.adapter === "x_watchlist" &&
                      p.authMode !== "bearer_secret" &&
                      !/^https?:/iu.test(p.target) && (
                        <span className="help-text">
                          需登录或配置 X 来源。编辑时可填入你有权使用的 RSS 地址。
                        </span>
                      )}
                    {p.enabled && p.lastError && <span className="inline-error">{p.lastError}</span>}
                    {p.enabled && p.lastError && (
                      <button className="btn" disabled={busy || data.syncing} onClick={() => void retry(p)}>
                        仅重试此来源
                      </button>
                    )}
                    {remove === p.id && <small>归档后停止收集，历史资料、阅读状态和笔记均保留。</small>}
                    <SourceHistory source={p} />
                  </div>
                  {!batch &&
                    (remove === p.id ? (
                      <>
                        <button
                          className="btn danger"
                          disabled={busy}
                          onClick={() => void perform(() => wagentApi.deletePortal(p.id))}
                        >
                          确认归档
                        </button>
                        <button className="icon-btn" aria-label="取消归档" onClick={() => setRemove("")}>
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
                          aria-label={`归档 ${p.name}`}
                          onClick={() => setRemove(p.id)}
                        >
                          <Trash2 size={15} />
                        </button>
                      </>
                    ))}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

function DirectorFrame({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const [wide, setWide] = useState(() => matchMedia("(min-width:1100px)").matches);
  useEffect(() => {
    const mq = matchMedia("(min-width:1100px)");
    const update = () => setWide(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (!wide) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !document.querySelector("dialog[open]")) onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [wide, onClose]);
  if (!wide)
    return (
      <Dialog title="采编偏好" onClose={onClose} wide>
        {children}
      </Dialog>
    );
  return (
    <aside role="dialog" aria-label="采编偏好" className="intel-director-dock">
      <header className="row">
        <h2>采编偏好</h2>
        <span className="spacer" />
        <button className="icon-btn" aria-label="关闭采编偏好" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      {children}
    </aside>
  );
}

export function Director({
  data,
  reload,
  onClose,
  preferredProvider,
  request,
}: Props & { preferredProvider?: string; request: { target: IntelDialog } }) {
  const [tab, setTab] = useState(request.target === "director" ? "chat" : "topics");
  const [showShared, setShowShared] = useState(request.target === "shared");
  const pane = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState("");
  const [strict, setStrict] = useState(data.profile.digestFormat.strictFocus ?? false);
  const [excluded, setExcluded] = useState((data.profile.digestFormat.excludedTopics ?? []).join("，"));
  const [topics, setTopics] = useState([...data.profile.currentFocus]);
  const [blocked, setBlocked] = useState([...(data.profile.digestFormat.blockedSubjects ?? [])]);
  const [blockExcerpt, setBlockExcerpt] = useState(
    data.profile.digestFormat.blockedSubjectsInExcerpt ?? true,
  );
  const [upgradeScreen, setUpgradeScreen] = useState<boolean | null>(null);
  function previewUpgrade() {
    setUpgradeScreen(true);
    setTab("topics");
    setTopics(
      data.profile.currentFocus
        .map((t) => (t.id === "focus-post-training" ? { ...t, weight: 1 } : t))
        .concat([{ id: "focus-agent", label: "Agent / 智能体", weight: 1, expiresAt: null }]),
    );
    setStrict(true);
    setBase(data.profile.revision);
    setBlocked([...defaultBlockedSubjects]);
    setBlockExcerpt(true);
    setNotice({ text: "已填入新版建议。核对后保存才生效，可在历史版本恢复。" });
  }
  const [newTopic, setNewTopic] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [rollback, setRollback] = useState<number | null>(null);
  const [base, setBase] = useState(data.profile.revision);
  function openTab(k: string) {
    setTab(k);
    setNotice(null);
    if (k === "topics" && data.profile.revision !== base) {
      setUpgradeScreen(null);
      setTopics([...data.profile.currentFocus]);
      setBlocked([...(data.profile.digestFormat.blockedSubjects ?? [])]);
      setBlockExcerpt(data.profile.digestFormat.blockedSubjectsInExcerpt ?? true);
      setStrict(data.profile.digestFormat.strictFocus ?? false);
      setExcluded((data.profile.digestFormat.excludedTopics ?? []).join("，"));
      setBase(data.profile.revision);
    }
  }
  useEffect(() => {
    openTab(request.target === "director" ? "chat" : "topics");
    setShowShared(request.target === "shared");
    pane.current?.scrollTo({ top: 0 });
  }, [request]);
  useEffect(() => {
    pane.current?.scrollTo({ top: 0 });
  }, [tab]);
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
    if (
      !label ||
      topics.some((f) => f.label.trim().toLowerCase() === label.toLowerCase()) ||
      topics.length >= 24
    )
      return;
    setTopics([...topics, { id: crypto.randomUUID(), label, weight: 1, expiresAt: null }]);
    setNewTopic("");
  }
  const history = data.directorMessages.slice(-12);
  const duplicateTopic = new Set(topics.map((t) => t.label.trim().toLowerCase())).size !== topics.length;
  const feedback = sourceFeedback(data.items, data.portals);
  const conversation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight;
  }, [data.directorMessages.length, tab]);
  return (
    <DirectorFrame onClose={onClose}>
      <div ref={pane} className="dialog-body intel-director-content">
        <div className="segmented">
          {[
            ["chat", "对话调整"],
            ["topics", "关注主题"],
            ["rules", "分类与简报"],
            ["history", "历史版本"],
          ].map(([k, v]) => (
            <button key={k} aria-pressed={tab === k} onClick={() => openTab(k!)}>
              {v}
            </button>
          ))}
        </div>
        {notice && <Notice {...notice} onDismiss={() => setNotice(null)} />}
        {tab === "chat" && (
          <>
            {offerLegacyFocus(data.profile) && (
              <div className="intel-upgrade">
                <p>
                  当前仍使用初始规则。可以让强化学习、后训练与智能体同为优先方向，严格匹配，排除推荐系统与数据库。
                </p>
                <button className="btn" onClick={previewUpgrade}>
                  预览新版关注规则
                </button>
              </div>
            )}
            <div className="focus-row">
              {data.profile.currentFocus.map((f) => (
                <span key={f.id}>{f.label}</span>
              ))}
            </div>
            {feedback.length > 0 && (
              <details className="catalog-picker">
                <summary>根据你主动忽略的资讯调整来源</summary>
                <p className="help-text">
                  仅统计本机列表中最近收集的内容。点击建议只会填入指令，发送并确认提案后才修改设置。
                </p>
                {feedback.map(({ id, name, count, total }) => (
                  <button
                    key={id}
                    className="btn"
                    disabled={busy || Boolean(message.trim())}
                    onClick={() =>
                      setMessage("请暂停来源「" + name + "」（来源 ID " + id + "），其余规则不变。")
                    }
                  >
                    {name} · 最近 {total} 条中忽略了 {count} 条，拟暂停来源
                  </button>
                ))}
              </details>
            )}
            <div ref={conversation} className="conversation">
              {history.map((m) => (
                <div className={`dialog-bubble ${m.role}`} key={m.id}>
                  <p>{m.content}</p>
                  {m.patchStatus === "pending" && m.proposedPatch && (
                    <div className="proposal">
                      <strong>{m.proposedPatch.summary}</strong>
                      <dl className="proposal-changes">
                        {proposalChanges(data, m.proposedPatch).map(({ label, before, after }, n) => (
                          <div key={n}>
                            <dt>{label}</dt>
                            <dd>当前 · {before}</dd>
                            <dd>拟改为 · {after}</dd>
                          </div>
                        ))}
                      </dl>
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
                  void act(() => wagentApi.sendDirector(message.trim(), preferredProvider), "");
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
        {tab === "rules" && <IntelRules data={data} reload={reload} />}
        {tab === "topics" && (
          <>
            {data.cloudFocus && (
              <details
                className="catalog-picker cloud-preview"
                open={showShared}
                onToggle={(e) => setShowShared(e.currentTarget.open)}
              >
                <summary>
                  查看同步来的关注偏好 · 本机 {data.profile.currentFocus.length} 个，云端{" "}
                  {data.cloudFocus.focusTopics.length} 个
                </summary>
                <p className="help-text">
                  云端内容仅供核对。填入后请检查下方本机草稿，保存才会替换本机主题与筛选规则。推荐来源是否跟随云端，可在设备同步中单独设置。
                </p>
                <p>
                  {data.cloudFocus.focusTopics
                    .map(
                      (t) =>
                        t.label +
                        "（权重 " +
                        t.weight +
                        (t.quota ? "，每期 " + t.quota + " 篇" : "") +
                        (t.expiresAt ? "，至 " + new Date(t.expiresAt).toLocaleDateString("zh-CN") : "") +
                        "）",
                    )
                    .join(" · ") || "无主题"}
                </p>
                <p>
                  严格匹配{data.cloudFocus.strictFocus ? "开启" : "关闭"} · 排除词{" "}
                  {data.cloudFocus.excludedTopics.join("、") || "无"}
                  <br />
                  排除主题 ·{" "}
                  {data.cloudFocus.blockedSubjects?.map((t) => subjectLabels[t]).join("、") ||
                    (data.cloudFocus.blockedSubjects ? "无" : "旧版未提供，保留本机选择")}
                  <br />
                  检查来源摘录 ·{" "}
                  {data.cloudFocus.blockedSubjectsInExcerpt === undefined
                    ? "保留本机选择"
                    : data.cloudFocus.blockedSubjectsInExcerpt
                      ? "开启"
                      : "关闭"}
                </p>
                <button
                  className="btn"
                  onClick={() => {
                    const cloud = data.cloudFocus!;
                    setTopics([...cloud.focusTopics]);
                    setUpgradeScreen(
                      cloud.strictFocus && data.profile.digestFormat.blockedSubjects === undefined
                        ? true
                        : null,
                    );
                    setShowShared(false);
                    setNotice({
                      text:
                        "已填入云端的 " +
                        cloud.focusTopics.length +
                        " 个主题。检查后点击保存主题，关闭即可放弃。",
                    });
                    setStrict(cloud.strictFocus);
                    if (cloud.blockedSubjects) setBlocked([...cloud.blockedSubjects]);
                    if (cloud.blockedSubjectsInExcerpt !== undefined)
                      setBlockExcerpt(cloud.blockedSubjectsInExcerpt);
                    setExcluded(cloud.excludedTopics.join("，"));
                  }}
                >
                  填入下方，保存后生效
                </button>
              </details>
            )}
            {data.profile.digestFormat.blockedSubjects === undefined &&
              !offerLegacyFocus(data.profile) &&
              upgradeScreen === null && (
                <div className="intel-upgrade">
                  <p>
                    当前沿用原来的筛选规则。可以保留已选方向、权重和标题排除词，同时排除推荐系统与数据库。
                  </p>
                  <button
                    className="btn"
                    type="button"
                    onClick={() => {
                      setBlocked([...defaultBlockedSubjects]);
                      setBlockExcerpt(true);
                      setUpgradeScreen(true);
                      setNotice({ text: "已填入两项排除规则，现有主题和权重不变。保存后生效。" });
                    }}
                  >
                    预览新增排除规则
                  </button>
                </div>
              )}
            <label className="check-label">
              <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
              严格匹配关注主题
            </label>
            <p className="help-text">
              开启后仅显示命中有效主题的资讯。暂停模型时也显示本机匹配。待匹配和排除的内容可在已忽略中查看，不影响书库与学习。
            </p>
            {upgradeScreen !== null && (
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={upgradeScreen}
                  onChange={(e) => setUpgradeScreen(e.target.checked)}
                />
                同时开启本机预筛。严格匹配时未命中主题的资料不交给模型，可在收集与翻译中调整。
              </label>
            )}
            <fieldset className="intel-blocks">
              <legend>排除主题</legend>
              {defaultBlockedSubjects.map((key) => (
                <label key={key} className="check-label">
                  <input
                    type="checkbox"
                    checked={blocked.includes(key)}
                    onChange={(e) =>
                      setBlocked(e.target.checked ? [...blocked, key] : blocked.filter((v) => v !== key))
                    }
                  />
                  {subjectLabels[key]}
                </label>
              ))}
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={blockExcerpt}
                  disabled={!blocked.length}
                  onChange={(e) => setBlockExcerpt(e.target.checked)}
                />
                同时检查来源摘录
              </label>
              <p className="help-text">
                {blockExcerpt
                  ? "检查原题、中文标题和来源摘录。若只想排除以这些主题为主的文章，可取消检查摘录。"
                  : "只按原题和中文标题排除。摘要中顺带提及这些主题的文章仍可入选。"}
                命中排除主题的资料不自动整理或预译。
              </p>
            </fieldset>
            <label className="field">
              排除标题关键词（中英文逗号分隔）
              <input
                className="input"
                value={excluded}
                onChange={(e) => setExcluded(e.target.value)}
                placeholder="例如 推荐系统，recommender systems"
              />
            </label>
            <details className="catalog-picker">
              <summary>常用主题与排除词</summary>
              <p className="help-text">点击填入，保存后才生效。不会根据阅读或收藏自动调整。</p>
              <div className="row wrap">
                {[
                  "强化学习与后训练",
                  "Agent Eval / Tool-Use",
                  "大模型架构与训练",
                  "具身智能",
                  "AI for Science",
                ].map((label) => (
                  <button
                    key={label}
                    className="btn"
                    disabled={
                      topics.length >= 24 ||
                      topics.some(
                        (t) =>
                          t.label === label ||
                          (label === "强化学习与后训练" &&
                            /RL \/ Post-Training|强化学习.*后训练/iu.test(t.label)),
                      )
                    }
                    onClick={() =>
                      setTopics([...topics, { id: crypto.randomUUID(), label, weight: 1, expiresAt: null }])
                    }
                  >
                    <Plus size={14} />
                    {label}
                  </button>
                ))}
                <button
                  className="btn"
                  onClick={() =>
                    setExcluded(
                      [
                        ...new Set([
                          ...excluded
                            .split(/[,，、]/u)
                            .map((t) => t.trim())
                            .filter(Boolean),
                          "推荐系统",
                          "推荐算法",
                          "recommender system",
                          "recommendation algorithm",
                          "数据库",
                          "database",
                        ]),
                      ].join("，"),
                    )
                  }
                >
                  填入推荐系统、数据库相关排除词
                </button>
              </div>
            </details>
            <p className="help-text">
              依次设置主题、优先级、截止日期和每期简报上限。留空表示长期关注或不限条数。
            </p>
            {topics.map((f, i) => (
              <div key={f.id} className="topic-edit intel-topic">
                <div className="topic-name">
                  <span aria-hidden="true">{f.label + " "}</span>
                  <textarea
                    aria-label="主题名称"
                    className="input"
                    rows={1}
                    maxLength={200}
                    value={f.label}
                    onChange={(e) => updateTopic(i, { label: e.target.value.replace(/[\r\n]+/gu, " ") })}
                  />
                </div>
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
                  value={
                    f.expiresAt && Number.isFinite(Date.parse(f.expiresAt))
                      ? new Date(f.expiresAt).toLocaleDateString("sv-SE")
                      : ""
                  }
                  onChange={(e) =>
                    updateTopic(i, {
                      expiresAt: e.target.value
                        ? new Date(e.target.value + "T23:59:59.999").toISOString()
                        : null,
                    })
                  }
                />
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={100}
                  aria-label="方向每期上限"
                  placeholder="不限"
                  value={f.quota ?? ""}
                  onChange={(e) =>
                    updateTopic(i, { quota: e.target.value ? Number(e.target.value) : undefined })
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
                  !newTopic.trim() ||
                  topics.length >= 24 ||
                  topics.some((t) => t.label.trim().toLowerCase() === newTopic.trim().toLowerCase())
                }
              >
                <Plus size={15} />
                添加
              </button>
            </form>
            {duplicateTopic && <Notice error text="关注主题有重复，请修改或删除重复项。" />}
            <div className="dialog-actions topic-save">
              <span className="help-text">当前草稿 · {topics.length} 个主题</span>
              <span className="spacer" />
              <button
                className="btn btn-primary"
                disabled={
                  busy ||
                  duplicateTopic ||
                  (strict && !topics.length) ||
                  topics.some(
                    (t) =>
                      !t.label.trim() ||
                      (t.quota !== undefined && (!Number.isInteger(t.quota) || t.quota < 1 || t.quota > 100)),
                  )
                }
                onClick={() =>
                  void act(async () => {
                    await wagentApi.applyProfilePatch(base, {
                      summary: "手动更新关注主题与筛选规则",
                      digestFormatPatch: {
                        strictFocus: strict,
                        blockedSubjects: blocked,
                        blockedSubjectsInExcerpt: blockExcerpt,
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
                    if (upgradeScreen) {
                      try {
                        await wagentApi.jobs({ screenBeforeModel: true });
                      } catch {
                        throw Error("主题已保存。开启本机预筛失败，请在收集与翻译中核对。");
                      }
                    }
                    setUpgradeScreen(null);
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
    </DirectorFrame>
  );
}

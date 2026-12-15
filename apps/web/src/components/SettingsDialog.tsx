import { BackupSettings } from "./BackupSettings.tsx";
import { McpControls } from "./McpControls.tsx";
import { DesktopUpdate } from "./DesktopUpdate.tsx";
import { portableWindows, windows, shortcut } from "../platform.ts";
import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Check, Copy, Pause, Play, RefreshCw } from "lucide-react";
import { wagentApi, type ModelSettings, type JobStatus } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

const pages = {
  general: "外观与快捷键",
  jobs: "收集与翻译",
  models: "模型服务",
  mcp: "连接助手",
  backup: "书库备份",
};
export type SettingsPage = keyof typeof pages;
interface Props {
  page: SettingsPage;
  onPage: (next: SettingsPage) => void;
  theme: string;
  onTheme: (next: string) => void;
  models: ModelSettings | null;
  onModels: (data: ModelSettings) => void;
  jobs: JobStatus | null;
  onJobs: (data: JobStatus) => void;
  onClose: () => void;
}
const shortcuts = [
  ["切换资讯、书库和学习", shortcut("1 / 2 / 3")],
  ["搜索当前页面", shortcut("K")],
  ["上一条 / 下一条资讯", "K / J"],
  ["切换稍后读", "S"],
  ["打开精读", "Enter"],
  ["采编偏好", shortcut(".")],
  ["从资讯或精读交给助手", shortcut("Shift+T")],
  ["打开偏好设置", shortcut(",")],
  ["退出弹窗", "Esc"],
];

function JobSettings({ jobs, onJobs }: Pick<Props, "jobs" | "onJobs">) {
  const [draftTimes, setDraftTimes] = useState<string[] | null>(null);
  const stored = jobs?.dailyTimes ?? (jobs?.dailyTime ? [jobs.dailyTime] : []);
  const dailyTimes = draftTimes ?? stored;
  const invalidTimes = dailyTimes.some((t) => !t) || new Set(dailyTimes).size !== dailyTimes.length;
  const daily = !!dailyTimes.length;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [review, setReview] = useState<JobStatus["review"]>();
  const [onlyEligible, setOnlyEligible] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState<string | null>(null);
  const budgetText = budgetDraft ?? String(jobs?.intel.budget?.limit ?? "");
  async function change(patch: Parameters<typeof wagentApi.jobs>[0], text: string) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await wagentApi.jobs(patch);
      onJobs(result);
      if (patch?.automaticAiLimit !== undefined) setBudgetDraft(null);
      if (patch?.dailyTimes !== undefined) setDraftTimes(null);
      if (result.review || patch?.retry || patch?.backfill || patch?.retryReviewed) {
        setReview(result.review);
        setOnlyEligible(false);
      } else if (patch?.retryReading) {
        setReview(
          (old) => old && { ...old, details: old.details.filter((item) => item.key !== patch.retryReading) },
        );
      }
      setConfirm(false);
      setMessage({
        text:
          result.queuedReviewed !== undefined
            ? `已安排 ${result.queuedReviewed} 篇补译。复核后有变化或不再符合条件的资料已跳过。`
            : result.review
              ? `本地复核了 ${result.review.reviewed} 篇，其中 ${result.review.resolved} 篇已完整，仍有 ${result.review.remaining} 段待译。未调用模型。`
              : text,
      });
    } catch (e) {
      setMessage({ text: errorText(e), error: true });
    } finally {
      setBusy(false);
    }
  }
  if (!jobs) return <p>正在读取后台任务…</p>;
  const { intel, reading } = jobs;
  const byKey = new Map(review?.details.map((item) => [item.key, item]));
  const failures = (reading.failures ?? []).map((f) => {
    const detail = byKey.get(f.key);
    return { ...f, detail: detail?.error === f.error ? detail : undefined };
  });
  const eligible = failures.filter((f) => f.detail && !f.detail.skipReason);
  const errors = [jobs.lastError, intel.lastError, reading.lastError].filter(Boolean);
  return (
    <div className="form-stack">
      <div className="row">
        <h3 className="group-heading">自动翻译</h3>
        <span className="spacer" />
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            void change(
              { paused: !intel.paused },
              intel.paused ? "已恢复队列。" : "已暂停，等待处理的任务会保留。",
            )
          }
        >
          {intel.paused ? <Play size={14} /> : <Pause size={14} />}
          {intel.paused ? "继续翻译" : "暂停翻译"}
        </button>
      </div>
      <p className="help-text">
        新资讯先整理中文标题和摘要，再提取并翻译全文。打开资料时可以随时阅读已有译文。暂停会同时暂停每日收集。
      </p>
      {intel.budget && (
        <details className="config-section">
          <summary>
            本机每日后台模型预算 · 已用 {intel.budget.used} 次
            {intel.budget.limit === null ? "（不限）" : " / " + intel.budget.limit + " 次"}
          </summary>
          <div className="form-stack">
            <p className="help-text">
              资讯整理、自动全文翻译和后台导入共用次数。每次向模型服务发起请求前计一次，失败、拆批和换模型重试均计入。
              以本机日期为准，跨日后继续未完成的任务。手动单篇翻译、提问和分析不受此限制。
            </p>
            <label className="field">
              每日调用上限（留空不限，0 表示只采集）
              <input
                className="input"
                type="number"
                min={0}
                max={999999}
                value={budgetText}
                onChange={(e) => setBudgetDraft(e.target.value)}
                placeholder="不限"
              />
            </label>
            <div className="row wrap">
              <button
                className="btn"
                disabled={busy || budgetDraft === null || !/^(?:0|[1-9]\d{0,5})?$/u.test(budgetText)}
                onClick={() =>
                  void change(
                    { automaticAiLimit: budgetText === "" ? null : Number(budgetText) },
                    "后台预算已保存。",
                  )
                }
              >
                保存后台预算
              </button>
            </div>
            <label className="check-label">
              <input
                type="checkbox"
                checked={!!intel.screenBeforeModel}
                disabled={busy}
                onChange={(e) => void change({ screenBeforeModel: e.target.checked }, "本地预筛设置已更新。")}
              />
              严格匹配时先在本机筛选，未命中关注主题不调用模型
            </label>
            <p className="help-text">
              在「采编偏好」开启严格匹配后生效。按标题、摘录和常用同义词筛选，跨语言内容可能漏选。在「已忽略」中可检查原始条目。
            </p>
          </div>
        </details>
      )}
      {intel.budget?.invalid && <Notice error text="预算设置损坏，已停止自动调用模型。请重新保存预算。" />}
      {intel.budget?.exhausted && !intel.budget.invalid && (
        <p className="help-text">
          {intel.budget.limit === 0 ? "自动模型调用已关闭。" : "今日后台模型预算已用完。"}等待中的任务会保留。
        </p>
      )}
      {intel.resumeAt && (
        <p className="help-text">
          采编模型暂不可用，将在 {new Date(intel.resumeAt).toLocaleTimeString()} 后重试剩余任务。
        </p>
      )}
      <div className="status-grid">
        {[
          ["资讯整理", intel.remaining, intel.completed, intel.failed],
          ["全文翻译", reading.queued + Number(reading.running), reading.completed, reading.failed],
        ].map(([name, n, done, failed]) => (
          <div key={name}>
            <strong>{name}</strong>
            <span>
              等待 {n} · 本次完成 {done} · 失败 {failed}
            </span>
          </div>
        ))}
      </div>
      {reading.activeTitle && <p className="help-text">正在处理 · {reading.activeTitle}</p>}
      {reading.progress && reading.progress.total > 0 && (
        <div className="row wrap">
          <progress
            aria-label="当前资料翻译进度"
            max={reading.progress.total}
            value={reading.progress.translated}
          />
          <span className="help-text">
            已保存 {reading.progress.translated} / {reading.progress.total} 段
          </span>
        </div>
      )}
      {reading.resumeAt && (
        <p className="help-text">
          模型暂不可用，剩余任务将在 {new Date(reading.resumeAt).toLocaleTimeString()} 后继续。
        </p>
      )}
      {!!reading.failures?.length && (
        <details>
          <summary>查看全文翻译失败项（{reading.failed}）</summary>
          <p className="help-text">
            批量重试会跳过当前关注范围外的资讯。单篇重试可单独翻译该篇，保留已有译文。
          </p>
          <button className="btn" disabled={busy} onClick={() => void change({ reviewReading: true }, "")}>
            仅复核本地译文
          </button>
          <p className="help-text">
            按已有正文和译文重新统计漏译段落，不联网、不调用模型。保留下载失败和正文不完整的任务。
          </p>
          <div className="form-stack" style={{ maxHeight: 280, overflowY: "auto" }}>
            {review && (
              <label className="row">
                <input
                  type="checkbox"
                  checked={onlyEligible}
                  onChange={(e) => setOnlyEligible(e.target.checked)}
                />
                仅显示复核时符合批量重试条件的资料（{eligible.length} 篇，
                {eligible.reduce((n, f) => n + (f.detail?.count ?? 0), 0)} 段）
              </label>
            )}
            {(onlyEligible ? eligible : failures).map((f) => (
              <div className="row" key={f.key}>
                <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                  <strong>{f.title}</strong>
                  <div className="help-text">{f.error}</div>
                  {f.detail?.skipReason && (
                    <div className="help-text">批量重试将跳过 · {f.detail.skipReason}</div>
                  )}
                  {f.detail && (
                    <details>
                      <summary>查看待译原文（前 {f.detail.samples.length} 段）</summary>
                      {f.detail.samples.map((sample, index) => (
                        <p className="help-text" key={index}>
                          第 {sample.page} 页 · {sample.text}
                        </p>
                      ))}
                    </details>
                  )}
                </div>
                <button
                  className="btn"
                  disabled={busy || reading.paused || f.detail?.blocked}
                  onClick={() => void change({ retryReading: f.key }, "已安排单篇重试。")}
                >
                  重试此篇
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
      {!!errors.length && <Notice error text={errors.join(" · ")} />}
      <div className="row wrap">
        <button
          className="btn"
          disabled={
            busy || intel.paused || (onlyEligible ? !eligible.length : intel.failed + reading.failed === 0)
          }
          onClick={() =>
            onlyEligible
              ? void change({ retryReviewed: eligible.map((f) => f.detail!.fingerprint) }, "已请求补译。")
              : void change({ retry: true }, "已请求重试符合条件的任务。")
          }
        >
          <RefreshCw size={14} />
          {onlyEligible ? `仅补译已筛选的 ${eligible.length} 篇（调用模型）` : "重试失败项"}
        </button>
        <button className="btn" disabled={busy || intel.paused} onClick={() => setConfirm(!confirm)}>
          补齐历史译文
        </button>
      </div>
      {confirm && (
        <div className="confirm-box">
          <p>
            这会从历史资讯获取缺失的正文，并调用选择的模型翻译未完成的段落，可能产生较多用量。手动译文会保留。
          </p>
          <div className="row">
            <button
              className="btn btn-primary"
              onClick={() => void change({ backfill: true }, "已开始整理历史资讯。")}
              disabled={busy}
            >
              开始补译
            </button>
            <button className="btn" onClick={() => setConfirm(false)}>
              取消
            </button>
          </div>
        </div>
      )}
      <div className="rule" />
      <label className="check-label">
        <input
          type="checkbox"
          className="switch"
          checked={jobs.translateFiles}
          disabled={busy}
          onChange={(e) =>
            void change(
              { translateFiles: e.target.checked },
              e.target.checked
                ? "之后导入的 PDF 和 EPUB 将加入翻译队列。"
                : "之后导入的本地文件不会自动送给模型。",
            )
          }
        />
        自动翻译新导入的 PDF 和 EPUB
      </label>
      <p className="help-text">
        开启后会将文件正文发给所选模型，长篇书籍可能消耗较多用量。关闭时仍可在阅读器里选择“翻译全文”。
      </p>
      <div className="rule" />
      <div className="row wrap">
        <label className="check-label">
          <input
            type="checkbox"
            className="switch"
            checked={daily}
            disabled={busy}
            onChange={(e) =>
              setDraftTimes(e.target.checked ? (stored.length ? stored : ["08:00", "18:00"]) : [])
            }
          />
          每日自动收集
        </label>
        <span className="spacer" />
        {daily && dailyTimes.length < 24 && (
          <button className="btn" disabled={busy} onClick={() => setDraftTimes([...dailyTimes, ""])}>
            添加时刻
          </button>
        )}
        <button
          className="btn"
          disabled={busy || invalidTimes || [...dailyTimes].sort().join() === stored.join()}
          onClick={() => void change({ dailyTimes }, "收集时间已保存。")}
        >
          保存收集时间
        </button>
      </div>
      {daily && (
        <div className="row wrap">
          {dailyTimes.map((time, i) => (
            <div className="row" key={i}>
              <input
                aria-label={i === 0 ? "每日收集时间" : "每日收集时间 " + (i + 1)}
                className="input time-field"
                type="time"
                value={time}
                disabled={busy}
                onChange={(e) => setDraftTimes(dailyTimes.map((v, j) => (i === j ? e.target.value : v)))}
              />
              <button
                className="btn btn-ghost"
                aria-label={"移除时刻 " + (i + 1)}
                disabled={busy}
                onClick={() => setDraftTimes(dailyTimes.filter((_, j) => i !== j))}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      )}
      {invalidTimes && (
        <p role="status" className="help-text">
          请选择完整且不重复的收集时刻。
        </p>
      )}
      {daily && (
        <p className="help-text">
          遵守各来源设置的最短间隔。错过多个时刻时，恢复运行后收集一次。临时失败的来源会单独重试。
        </p>
      )}
      <p className="help-text">
        {windows
          ? "按这台电脑的本地时间执行。关闭窗口后，zhaoxi 会留在系统托盘。右键单击托盘图标可退出。"
          : "按这台电脑的本地时间执行。关闭窗口后服务会留在菜单栏，退出应用后停止。"}
        {jobs.lastRun && `最近运行的时段为 ${jobs.lastSlot?.replace("T", " ") || jobs.lastRun}。`}
      </p>
      {message && <Notice {...message} onDismiss={() => setMessage(null)} />}
    </div>
  );
}

function Models({ models, onModels }: { models: ModelSettings; onModels: Props["onModels"] }) {
  const [id, setId] = useState(models.defaultProvider);
  const [model, setModel] = useState(models.defaultModel);
  const [order, setOrder] = useState(models.failoverOrder);
  const [api, setApi] = useState("");
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiModel, setApiModel] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const all = models.providers;
  const selected = all.find((p) => p.id === id);
  const editApi = (next: string) => {
    setApi(next);
    setKey("");
    setMessage(null);
    setClearKey(false);
    setBaseUrl(models.api[next]?.baseUrl ?? "");
    setApiModel(models.api[next]?.defaultModel ?? "");
  };
  async function save() {
    setBusy(true);
    try {
      const saved = await wagentApi.models({
        defaultProvider: id,
        defaultModel: model,
        failoverOrder: order,
        ...(api ? { apiProvider: api, apiKey: key, clearKey, baseUrl, apiModel } : {}),
      });
      onModels(saved);
      setKey("");
      setClearKey(false);
      setMessage({ text: "已保存，下次调用时生效。" });
    } catch (e) {
      setMessage({ error: true, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }
  function move(i: number, step: number) {
    const next = [...order];
    next.splice(i + step, 0, next.splice(i, 1)[0]!);
    setOrder(next);
  }
  return (
    <div className="form-stack">
      <div className="field-pair">
        <label className="field">
          首选服务
          <select
            className="select"
            value={id}
            onChange={(e) => {
              setId(e.target.value);
              setModel("");
            }}
          >
            <option value="">自动选择</option>
            {all.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
                {p.available ? "" : " · 未配置"}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          指定模型
          <input
            className="input"
            value={model}
            list="availableModels"
            placeholder={selected?.defaultModel || "随服务选择"}
            disabled={!id}
            onChange={(e) => setModel(e.target.value)}
          />
          <datalist id="availableModels">
            {selected?.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
      </div>
      <details className="config-section">
        <summary>故障切换顺序 · 已选 {order.length} 项</summary>
        <p className="help-text">
          首选服务失败后，只按顺序调用勾选且可用的服务。命令行工具使用本机登录状态。
        </p>
        {[...order, ...all.map((p) => p.id).filter((item) => !order.includes(item))].map((provider, i) => {
          const info = all.find((p) => p.id === provider);
          if (!info) return null;
          const enabled = order.includes(provider);
          return (
            <div className="source-row" key={provider}>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={() =>
                    setOrder(enabled ? order.filter((p) => p !== provider) : [...order, provider])
                  }
                />
                {info.label}
              </label>
              <span className="spacer" />
              <span className="help-text">{info.available ? "已检测到" : "未配置"}</span>
              {enabled && (
                <>
                  <button
                    className="icon-btn"
                    aria-label={`上移 ${info.label}`}
                    disabled={!i}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp size={15} />
                  </button>
                  <button
                    className="icon-btn"
                    aria-label={`下移 ${info.label}`}
                    disabled={i === order.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown size={15} />
                  </button>
                </>
              )}
            </div>
          );
        })}
      </details>
      <label className="field">
        设置直连 API
        <select className="select" value={api} onChange={(e) => editApi(e.target.value)}>
          <option value="">选择服务以编辑连接</option>
          {all
            .filter((p) => p.kind === "api")
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
                {p.available ? " · 已配置" : ""}
              </option>
            ))}
        </select>
      </label>
      {api && (
        <>
          <label className="field">
            API 地址
            <input
              className="input"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={all.find((p) => p.id === api)?.endpoint || "服务默认地址"}
            />
          </label>
          <div className="field-pair">
            <label className="field">
              密钥
              <input
                type="password"
                autoComplete="off"
                value={key}
                disabled={clearKey}
                onChange={(e) => setKey(e.target.value)}
                className="input"
                placeholder={models.api[api]?.hasKey ? "已保存，留空沿用" : "填写服务密钥"}
              />
            </label>
            <label className="field">
              默认模型
              <input
                className="input"
                value={apiModel}
                onChange={(e) => setApiModel(e.target.value)}
                placeholder="默认模型名"
              />
            </label>
          </div>
          {models.api[api]?.hasKey && (
            <label className="check-label">
              <input type="checkbox" checked={clearKey} onChange={(e) => setClearKey(e.target.checked)} />
              本次保存时清除密钥
            </label>
          )}
        </>
      )}
      {message && <Notice {...message} />}
      <div className="dialog-actions">
        <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>
          保存模型设置
        </button>
      </div>
    </div>
  );
}

function Connections() {
  const [copied, setCopied] = useState("");
  const [failure, setFailure] = useState("");
  const [local, setLocal] = useState<{ command: string; script: string } | null>(null);
  useEffect(() => {
    if (!portableWindows) return;
    let mounted = true;
    void wagentApi
      .getStdioCommand()
      .then((settings) => {
        if (mounted && settings.command && settings.script) setLocal(settings);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);
  const endpoints = [
    ["本机 HTTP", `${location.origin}/mcp`],
    ...(local
      ? [
          ["stdio 命令", local.command],
          ["stdio 参数", local.script],
        ]
      : windows
        ? []
        : [["标准输入输出 · stdio", "wagent-mcp"]]),
  ];
  return (
    <div className="form-stack">
      <p className="help-text">
        在 T3 Code、Orca 或其他编程助手中添加 zhaoxi。可以分别设置两个本机接口的访问范围。
      </p>
      <McpControls />
      {endpoints.map(([label, value]) => (
        <div key={label} className="field">
          {label}
          <div className="row">
            <input
              className="input mono"
              readOnly
              value={value}
              onFocus={(e) => e.target.select()}
              aria-label={label}
            />
            <button
              className="btn"
              onClick={() =>
                navigator.clipboard
                  .writeText(value!)
                  .then(() => {
                    setCopied(label!);
                    setFailure("");
                  })
                  .catch(() => setFailure(`请选中地址，按 ${shortcut("C")} 复制。`))
              }
            >
              {copied === label ? <Check size={15} /> : <Copy size={15} />}
              {copied === label ? "已复制" : "复制"}
            </button>
          </div>
        </div>
      ))}
      {failure && <Notice text={failure} error />}
      <p className="help-text">
        HTTP 连接需要 zhaoxi 正在运行。使用 stdio 的助手可以独立访问本机资料。
        {windows && "移动便携文件夹后，请在助手中更新命令和参数的路径。"}
      </p>
    </div>
  );
}

export function SettingsDialog(props: Props) {
  const { page, onPage, theme, onTheme, models, onClose } = props;
  return (
    <Dialog title="偏好设置" wide onClose={onClose}>
      <div className="dialog-body">
        <nav className="segmented">
          {Object.entries(pages).map(([key, label]) => (
            <button key={key} aria-pressed={page === key} onClick={() => onPage(key as SettingsPage)}>
              {label}
            </button>
          ))}
        </nav>
        {page === "general" && (
          <>
            <h3 className="group-heading">界面外观</h3>
            <div className="theme-options">
              {[
                ["light", "浅色"],
                ["dark", "深色"],
                ["system", "跟随系统"],
              ].map(([id, label]) => (
                <button
                  key={id}
                  aria-pressed={theme === id}
                  className={`theme-choice ${id}`}
                  onClick={() => onTheme(id!)}
                >
                  <i />
                  {label}
                  {theme === id && <Check size={14} />}
                </button>
              ))}
            </div>
            <DesktopUpdate />
            <h3 className="group-heading">常用快捷键</h3>
            <div>
              {shortcuts.map(([label, shortcut]) => (
                <div className="shortcut" key={label}>
                  <span>{label}</span>
                  <kbd>{shortcut}</kbd>
                </div>
              ))}
            </div>
          </>
        )}
        {page === "models" &&
          (models ? <Models models={models} onModels={props.onModels} /> : <p>正在读取模型服务…</p>)}
        {page === "jobs" && <JobSettings {...props} />}
        {page === "mcp" && <Connections />}
        {page === "backup" && <BackupSettings />}
      </div>
    </Dialog>
  );
}

import { useEffect, useState } from "react";
import { wagentApi, type IntelBootstrap, type IntelPortal, type ModelSettings } from "../api.ts";
import { errorText, Notice } from "./Dialog.tsx";

export const categoryLabels = { paper: "论文", blog: "博客", hf: "Hugging Face", x: "动态", custom: "其他" };
type Category = keyof typeof categoryLabels;
type DraftRule = { category: Category; include: string; exclude: string; customInstruction: string };

const labels = {
  ok: "正常",
  limited: "已限流",
  error: "读取失败",
  empty: "本期空刊",
  partial: "部分届次未读到",
};
export function SourceHistory({ source }: { source: IntelPortal }) {
  const { history, retryAt } = source.health ?? { history: [], retryAt: null };
  if (!history.length) return null;
  const successful = history.filter((r) => r.state === "ok" || r.state === "empty").length;
  const recent = history.slice(-14).reverse();
  return (
    <details className="source-history">
      <summary>
        {labels[recent[0]!.state]} · 最近 {history.length} 次中 {successful} 次正常
        <span className="source-spark" aria-hidden="true">
          {recent
            .slice()
            .reverse()
            .map((run, i) => (
              <span key={i} data-state={run.state} />
            ))}
        </span>
      </summary>
      {retryAt && source.enabled && Date.parse(retryAt) > Date.now() && (
        <p>下次定时收集不早于 {new Date(retryAt).toLocaleString("zh-CN")}。手动收集可提前重试。</p>
      )}
      <ol aria-label={source.name + " 最近读取情况"}>
        {recent.map((run, i) => (
          <li key={i}>
            <time>{new Date(run.at).toLocaleString("zh-CN")}</time>
            <span>
              {labels[run.state]} · {run.count} 条
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

const splitTerms = (value: string) => [
  ...new Set(
    value
      .split(/[,，、\n]/u)
      .map((t) => t.trim())
      .filter(Boolean),
  ),
];
export function IntelRules({ data, reload }: { data: IntelBootstrap; reload: () => Promise<void> }) {
  const [category, setCategory] = useState<Category>("paper");
  const [revision, setRevision] = useState(data.profile.revision);
  const [rules, setRules] = useState<DraftRule[]>(() =>
    (Object.keys(categoryLabels) as Category[]).map((key) => {
      const rule = data.profile.categoryRules.find((r) => r.category === key);
      return {
        category: key,
        include: rule?.mustInclude.join("，") ?? "",
        exclude: rule?.mustExclude.join("，") ?? "",
        customInstruction: rule?.customInstruction ?? "",
      };
    }),
  );
  const [format, setFormat] = useState({ ...data.profile.digestFormat });
  const [service, setService] = useState(data.profile.preferredInstanceId ?? "");
  const [model, setModel] = useState(data.profile.preferredModel ?? "");
  const [modelInfo, setModelInfo] = useState<ModelSettings>();
  const [providerError, setProviderError] = useState("");
  useEffect(() => {
    let canceled = false;
    void wagentApi
      .models()
      .then((info) => {
        if (!canceled) setModelInfo(info);
      })
      .catch((e) => {
        if (!canceled) setProviderError(errorText(e));
      });
    return () => {
      canceled = true;
    };
  }, []);
  const selected = modelInfo?.providers.find((p) => p.id === service);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const current = rules.find((r) => r.category === category)!;
  const change = (patch: Partial<DraftRule>) =>
    setRules((old) => old.map((r) => (r.category === category ? { ...r, ...patch } : r)));
  return (
    <form
      className="form-stack intel-rules"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setNotice(null);
        try {
          await wagentApi.applyProfilePatch(revision, {
            summary: "手动调整分类规则与简报",
            upsertCategoryRules: rules.map((r) => ({
              category: r.category,
              mustInclude: splitTerms(r.include),
              mustExclude: splitTerms(r.exclude),
              customInstruction: r.customInstruction.trim(),
            })),
            ...(service !== (data.profile.preferredInstanceId ?? "") ||
            model.trim() !== (data.profile.preferredModel ?? "")
              ? { preferredInstanceId: service || null, preferredModel: model.trim() || null }
              : {}),
            digestFormatPatch: {
              language: format.language,
              style: format.style,
              includeWhyItMatters: format.includeWhyItMatters,
              maxItemsPerRun: format.maxItemsPerRun,
            },
          });
          await reload();
          setRevision(revision + 1);
          setNotice({ text: "规则已保存。历史筛选已更新，新提要将使用所选设置。" });
        } catch (error) {
          setNotice({ text: errorText(error), error: true });
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="field">
        分类规则
        <select className="select" value={category} onChange={(e) => setCategory(e.target.value as Category)}>
          {Object.entries(categoryLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="field-pair">
        <label className="field">
          至少包含一个关键词
          <input
            className="input"
            value={current.include}
            onChange={(e) => change({ include: e.target.value })}
            placeholder="留空不限"
          />
        </label>
        <label className="field">
          排除任一关键词
          <input
            className="input"
            value={current.exclude}
            onChange={(e) => change({ exclude: e.target.value })}
            placeholder="例如 sponsored，广告"
          />
        </label>
      </div>
      <small className="help-text">
        关键词用逗号分隔，检查原始标题和来源摘录。排除词优先。可切换分类后一次保存。
      </small>
      <label className="field">
        给采编模型的说明
        <textarea
          className="input"
          value={current.customInstruction}
          rows={3}
          maxLength={2000}
          onChange={(e) => change({ customInstruction: e.target.value })}
          placeholder="例如，说明论文的基线、实验结果与限制"
        />
      </label>
      <h3 className="group-heading">采编服务与简报</h3>
      <label className="field">
        采编服务
        <select
          className="select"
          value={service}
          onChange={(e) => {
            setService(e.target.value);
            setModel("");
          }}
        >
          <option value="">跟随全局设置</option>
          {service && !selected && <option value={service}>{service}（当前不可用）</option>}
          {modelInfo?.providers.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.available}>
              {p.label}
              {p.available ? "" : "（当前不可用）"}
            </option>
          ))}
        </select>
      </label>
      {providerError && <Notice error text={providerError} />}
      {(service || model) && (
        <label className="field">
          采编模型
          <input
            className="input"
            list="editorial-models"
            maxLength={180}
            value={model}
            placeholder={selected?.defaultModel || "默认模型"}
            onChange={(e) => setModel(e.target.value)}
          />
          <datalist id="editorial-models">
            {selected?.models.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
      )}
      <label className="field">
        简报语言
        <select
          className="select"
          value={format.language}
          onChange={(e) => setFormat({ ...format, language: e.target.value })}
        >
          <option value="zh-CN">简体中文</option>
          <option value="en">英文</option>
          <option value="bilingual">中英双语</option>
        </select>
      </label>
      <small className="help-text">
        采编服务用于提要和采编对话，失败时沿用全局备用服务。简报语言只影响提要，正文仍译为简体中文。
      </small>
      <div className="field-pair">
        <label className="field">
          摘要方式
          <select
            className="select"
            value={format.style}
            onChange={(e) => setFormat({ ...format, style: e.target.value })}
          >
            <option value="3_sentence_summary">三句速览</option>
            <option value="5_bullets">最多五个要点</option>
            <option value="table">对比表</option>
            <option value="deep_memo">深度研读</option>
          </select>
        </label>
        <label className="field">
          每期总上限
          <input
            className="input"
            type="number"
            min={1}
            max={100}
            required
            value={format.maxItemsPerRun || ""}
            onChange={(e) => setFormat({ ...format, maxItemsPerRun: Number(e.target.value) })}
          />
        </label>
      </div>
      <label className="check-label">
        <input
          type="checkbox"
          checked={format.includeWhyItMatters}
          onChange={(e) => setFormat({ ...format, includeWhyItMatters: e.target.checked })}
        />
        在资讯详情显示关注理由
      </label>
      <small className="help-text">每期上限只影响简报。采集数量由各信息源的上限决定。</small>
      {notice && <Notice {...notice} />}
      <div className="dialog-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          保存分类与简报规则
        </button>
      </div>
    </form>
  );
}

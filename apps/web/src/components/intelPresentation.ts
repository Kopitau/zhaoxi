import type { IntelItem } from "../api.ts";

// Sparse feed entries can consist solely of a link and voting statistics.
// Keep their topics navigable, but avoid presenting a speculative interpretation
// of unseen material as the reason to read it.
export function hasOnlyListing(item: Pick<IntelItem, "digestBullets" | "rawExcerpt">) {
  const digest = item.digestBullets.join(" ");
  if (
    /(?:仅|只)(?:包含|提供|有|可见|显示|获得|收录|能看到|拿到|含).{0,16}(?:链接|标题|热度|评论数)|(?:无法|未能|未|尚未)(?:获得|取得|获取|提供|披露|给出).{0,10}(?:正文|摘要|文章内容)/u.test(
      digest,
    )
  ) {
    return true;
  }
  // Ignore URL strings and common feed counters before checking for actual prose.
  const excerpt = item.rawExcerpt.trim();
  if (!excerpt) return false;
  return !excerpt
    .replace(/https?:\/\/\S+|(?:Article URL|Comments URL|Points|Comments|Likes|Downloads)\s*:\s*\d*/giu, "")
    .replace(/[\s:.,|/()·—-]/gu, "");
}

type Evidence = Pick<IntelItem, "url" | "rawExcerpt" | "title" | "originalTitle" | "category">;

function parsedUrl(value: string | null) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return /^(?:https?):$/u.test(url.protocol) && !url.username && !url.password ? url : null;
}

export function sourceKind(item: Evidence) {
  const url = parsedUrl(item.url);
  if (url?.hostname === "github.com" && /^\/[\w.-]+\/[\w.-]+(?:\/|$)/u.test(url.pathname)) return "code";
  if (
    url?.hostname === "huggingface.co" &&
    /^\/(?!papers\/|blog\/|spaces\/|datasets\/|docs\/)[\w.-]+\/[\w.-]+\/?$/u.test(url.pathname)
  )
    return "model";
  if (
    /technical report|system card|model card|技术报告|模型卡片|系统卡片|白皮书/iu.test(
      item.title + " " + (item.originalTitle ?? ""),
    )
  )
    return "report";
  return item.category;
}

export function evidenceKeys(item: Evidence) {
  const refs = new Set<string>();
  // Keep explicit identifiers only. Shared buzzwords or model-produced labels
  // cannot establish that a repository implements a paper.
  const links = [
    item.url,
    ...Array.from(item.rawExcerpt.matchAll(/https?:\/\/[^\s"')<>，。]+/giu), (m) => m[0]),
  ];
  for (const link of links.slice(0, 32)) {
    const url = parsedUrl(link);
    if (!url) continue;
    if (/^(?:www\.)?(?:arxiv\.org|huggingface\.co)$/u.test(url.hostname)) {
      const id = /^\/(?:abs|pdf|html|papers)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?\/?$/u.exec(
        url.pathname,
      )?.[1];
      if (id) {
        refs.add("arXiv " + id);
        continue;
      }
    }
    if (url.hostname === "github.com" || url.hostname === "huggingface.co") {
      const repo =
        /^\/(?!papers\/|blog\/|topics\/|spaces\/|datasets\/|docs\/)([\w.-]+\/[\w.-]+)(?:\/|$)/u.exec(
          url.pathname,
        )?.[1];
      if (repo) refs.add(url.hostname + "/" + repo.replace(/[.,;]$/u, "").toLowerCase());
    }
    if (url.hostname === "openreview.net" && (url.pathname === "/forum" || url.pathname === "/pdf")) {
      const id = url.searchParams.get("id");
      if (id && /^[a-zA-Z0-9_-]+$/u.test(id)) refs.add("OpenReview " + id);
    }
  }
  for (const m of item.rawExcerpt.matchAll(/\barXiv\s*:\s*(\d{4}\.\d{4,5})(?:v\d+)?\b/giu))
    refs.add("arXiv " + m[1]);
  return refs;
}

// Count only explicit dismissals. Exclusion rules and model decisions do not
// constitute feedback, and duplicate URLs must not multiply a single action.
export function sourceFeedback(
  items: readonly Pick<IntelItem, "id" | "portalId" | "url" | "dismissed" | "filteredOut" | "fetchedAt">[],
  portals: readonly { id: string; name: string; enabled: boolean }[],
) {
  const seen = new Set<string>();
  const stats = new Map<string, { total: number; count: number }>();
  for (const item of [...items].sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt)).slice(0, 200)) {
    if (item.filteredOut) continue;
    const key = item.portalId + "\n" + (item.url ?? item.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const row = stats.get(item.portalId) ?? { total: 0, count: 0 };
    if (row.total >= 10) continue;
    row.total++;
    if (item.dismissed) row.count++;
    stats.set(item.portalId, row);
  }
  return portals
    .flatMap(({ id, name, enabled }) => {
      const row = stats.get(id);
      return enabled && row && row.count >= 3 && row.count * 2 > row.total ? [{ id, name, ...row }] : [];
    })
    .slice(0, 3);
}

import type { IntelBootstrap, IntelDirectorMessage } from "../api.ts";
import type { IntelProfilePatchRecord } from "../../../../packages/research-library/src/types.ts";
import { subjectLabels } from "../../../../packages/research-library/src/intake.ts";

// Compute from the structured payload that the service validates, never
// rely on the assistant's prose to describe a destructive or paid change.
export function proposalChanges(
  data: IntelBootstrap,
  raw: NonNullable<IntelDirectorMessage["proposedPatch"]>,
) {
  const patch = raw as IntelProfilePatchRecord;
  const rows: { label: string; before: string; after: string }[] = [];
  const show = (value: unknown): string => {
    if (value === null || value === undefined || value === "") return "无";
    if (typeof value === "boolean") return value ? "开启" : "关闭";
    if (Array.isArray(value)) return value.map(show).join("、") || "无";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  };
  const add = (label: string, before: unknown, after: unknown) => {
    if (show(before) !== show(after)) rows.push({ label, before: show(before), after: show(after) });
  };
  const topic = (v: IntelBootstrap["profile"]["currentFocus"][number]) =>
    v.label +
    "（权重 " +
    v.weight +
    (v.quota ? "，每期 " + v.quota + " 条" : "") +
    (v.expiresAt ? "，截至 " + new Date(v.expiresAt).toLocaleString("zh-CN") : "") +
    "）";
  if (Array.isArray(patch.replaceFocus) || patch.addFocus?.length || patch.removeFocusIds?.length) {
    const old = data.profile.currentFocus;
    const remove = new Set(patch.removeFocusIds);
    const next = (patch.replaceFocus ?? old).filter((t) => !remove.has(t.id) && !remove.has(t.label));
    for (const entry of patch.addFocus ?? []) {
      const at = next.findIndex(
        (t) => t.id === entry.id || t.label.toLowerCase() === entry.label.toLowerCase(),
      );
      if (at >= 0) next[at] = entry;
      else if (next.length < 24) next.push(entry);
    }
    add("关注主题", old.map(topic), next.map(topic));
  }
  for (const rule of patch.upsertCategoryRules ?? []) {
    const old = data.profile.categoryRules.find((t) => t.category === rule.category);
    const name = { paper: "论文", blog: "博客", hf: "Hugging Face", x: "动态", custom: "其他" }[
      rule.category
    ];
    add(name + "必含词", old?.mustInclude, rule.mustInclude);
    add(name + "排除词", old?.mustExclude, rule.mustExclude);
    add(name + "采编指令", old?.customInstruction, rule.customInstruction);
  }
  const labels = {
    strictFocus: "严格匹配",
    excludedTopics: "标题排除词",
    blockedSubjects: "排除主题",
    blockedSubjectsInExcerpt: "排除主题同时检查摘录",
    includeWhyItMatters: "关注理由",
    language: "简报语言",
    maxItemsPerRun: "每期条数",
    style: "摘要方式",
  };
  for (const field of Object.keys(labels) as (keyof typeof labels)[]) {
    const value = patch.digestFormatPatch?.[field];
    if (value === undefined) continue;
    if (field === "blockedSubjects") {
      add(
        labels[field],
        data.profile.digestFormat.blockedSubjects?.map((k) => subjectLabels[k]),
        patch.digestFormatPatch?.blockedSubjects?.map((k) => subjectLabels[k]),
      );
    } else add(labels[field], data.profile.digestFormat[field], value);
  }
  if (patch.preferredModel !== undefined) add("采编模型", data.profile.preferredModel, patch.preferredModel);
  if (patch.preferredInstanceId !== undefined)
    add("采编服务", data.profile.preferredInstanceId, patch.preferredInstanceId);
  for (const item of patch.upsertPortals ?? []) {
    const previous = data.portals.find((p) => p.id === item.id);
    const describe = (s: {
      name: string;
      target: string;
      enabled?: boolean;
      category: string;
      adapter: string;
      intervalMinutes?: number;
      maxItems?: number;
      authMode?: string;
    }) =>
      [
        s.name,
        s.target,
        s.category,
        s.adapter,
        s.enabled === false ? "暂停" : "启用",
        "间隔 " + (s.intervalMinutes ?? 180) + " 分钟",
        "每次 " + (s.maxItems ?? 15) + " 条",
        s.authMode === "bearer_secret" ? "本地授权" : "公开",
      ].join(" · ");
    add(
      previous ? "修改来源" : "新增来源",
      previous ? describe(previous) : null,
      describe({ ...previous, ...item }),
    );
  }
  for (const change of patch.togglePortalIds ?? []) {
    const source = data.portals.find((p) => p.id === change.id);
    add(source?.name ?? "来源 " + change.id, source?.enabled, change.enabled);
  }
  for (const id of patch.deletePortalIds ?? []) {
    const source = data.portals.find((p) => p.id === id);
    add("归档 " + (source?.name ?? id), source?.enabled ? "启用" : "暂停", "归档并保留历史");
  }
  return rows;
}

// Only presentation aliases for known seed labels. Profile IDs, edited names,
// relevance matching and the text sent to sync stay unchanged.
export function topicName(label: string) {
  switch (label) {
    case "RL / Post-Training":
      return "强化学习与后训练";
    case "Agent Eval / Tool-Use":
      return "Agent 评测与工具使用";
    case "Long-Context & Memory":
      return "长上下文与记忆";
    case "AI Coding / Agent Harness":
      return "AI 编程与 Agent 框架";
    default:
      return label;
  }
}

export function sharedFocusDiffers({ profile, cloudFocus }: Pick<IntelBootstrap, "profile" | "cloudFocus">) {
  if (!cloudFocus) return false;
  const keys = (topics: IntelBootstrap["profile"]["currentFocus"]) =>
    topics.map((t) => [t.label, t.weight, t.expiresAt ?? null, t.quota ?? null]);
  const fmt = profile.digestFormat;
  return (
    JSON.stringify(keys(profile.currentFocus)) !== JSON.stringify(keys(cloudFocus.focusTopics)) ||
    (fmt.strictFocus ?? false) !== cloudFocus.strictFocus ||
    JSON.stringify(fmt.excludedTopics ?? []) !== JSON.stringify(cloudFocus.excludedTopics) ||
    (cloudFocus.blockedSubjects !== undefined &&
      JSON.stringify(fmt.blockedSubjects ?? []) !== JSON.stringify(cloudFocus.blockedSubjects)) ||
    (cloudFocus.blockedSubjectsInExcerpt !== undefined &&
      (fmt.blockedSubjectsInExcerpt ?? true) !== cloudFocus.blockedSubjectsInExcerpt)
  );
}

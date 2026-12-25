import type {
  IntelBriefRecord,
  IntelProfileRecord,
  IntelItemRecord,
  IntelBlockedSubject,
  IntelCategoryRuleRecord,
} from "./types.ts";

export const defaultBlockedSubjects: readonly IntelBlockedSubject[] = ["recommendations", "databases"];
export const subjectLabels: Record<IntelBlockedSubject, string> = {
  recommendations: "推荐算法与推荐系统",
  databases: "数据库与 SQL",
};

export function digestTextMatches(text: string, language: string) {
  const chinese = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (text.match(/[A-Za-z]/gu) ?? []).length;
  if (language === "en") return latin >= 2 && chinese === 0;
  if (language === "bilingual") return latin >= 2 && chinese > 0;
  return chinese >= 1 && (latin < 20 || chinese >= latin * 0.1);
}
export function digestReady(
  item: { title: string; digestBullets: readonly string[]; whyItMatters: string },
  language = "zh-CN",
) {
  return (
    digestTextMatches(item.title, language) &&
    item.digestBullets.length > 0 &&
    item.digestBullets.every((b) => digestTextMatches(b, language)) &&
    digestTextMatches(item.whyItMatters, language)
  );
}

export const conferences = [
  {
    venue: "ICLR",
    target: "https://iclr.cc/",
    legacy: "https://iclr.cc/static/virtual/data/iclr-2026-orals-posters.json",
  },
  { venue: "ICML", target: "https://proceedings.mlr.press/", legacy: "https://proceedings.mlr.press/v306/" },
  {
    venue: "CVPR",
    target: "https://openaccess.thecvf.com/",
    legacy: "https://openaccess.thecvf.com/CVPR2026?day=all",
  },
  { venue: "ICCV", target: "https://openaccess.thecvf.com/menu" },
  { venue: "NeurIPS", target: "https://proceedings.neurips.cc/" },
  { venue: "ACL", target: "https://aclanthology.org/venues/acl/" },
  { venue: "IJCAI", target: "https://ijcai.org/all_proceedings/" },
  { venue: "AAAI", target: "https://ojs.aaai.org/index.php/AAAI/issue/archive" },
] as const;

// Confirmed against the public CCF AI conference directory in December 2026.
// This is a venue classification, not an award or acceptance type for a paper.
export const ccfDirectory = "https://www.ccf.org.cn/Academic_Evaluation/AI/";
export const ccfA = new Set(["AAAI", "NeurIPS", "ACL", "CVPR", "ICCV", "ICML", "IJCAI"]);
export function dblpDirectory(venue: string) {
  const slug = venue === "NeurIPS" ? "nips" : venue.toLowerCase();
  return "https://dblp.org/db/conf/" + slug + "/";
}
export function conferenceOf(item: { rawExcerpt: string; portalName: string; url?: string | null }) {
  const name =
    /^(ICLR|ICML|CVPR|ICCV|NeurIPS|ACL|IJCAI|AAAI) (\d{4}) · /.exec(item.rawExcerpt)?.slice(1).join(" ") ??
    (/^(ICLR|ICML|CVPR|ICCV|NeurIPS|ACL|IJCAI|AAAI) \d{4}$/.test(item.portalName) ? item.portalName : null);
  if (!name || item.url === undefined) return name;
  if (!item.url || !URL.canParse(item.url)) return null;
  const { hostname, pathname } = new URL(item.url);
  const [venue, year] = name.split(" ");
  const source = conferences.find((c) => c.venue === venue);
  if (!source) return null;
  const trusted =
    hostname === new URL(source.target).hostname || (venue === "ICLR" && hostname === "openreview.net");
  if (!trusted) return null;
  if (
    (venue === "CVPR" || venue === "ICCV") &&
    !pathname
      .replaceAll("_", "")
      .toUpperCase()
      .includes(venue + year)
  )
    return null;
  return name;
}
// Presets are opt-in. A source never adds a topic to the user's profile.
export const sources = [
  ...["cs.AI", "cs.LG", "cs.CL", "cs.RO", "q-bio.BM", "cond-mat.mtrl-sci"].map((code) => ({
    name: "arXiv · " + code,
    target: "https://rss.arxiv.org/rss/" + code,
    category: "paper" as const,
    adapter: "rss" as const,
    maxItems: 15,
  })),
  ...[
    ["OpenAI News", "https://openai.com/news/rss.xml"],
    ["Google Research", "https://research.google/blog/rss/"],
    ["Google DeepMind Blog", "https://deepmind.google/blog/rss.xml"],
    ["Qwen Research", "https://qwen.ai/research/rss"],
    ["Microsoft Research", "https://www.microsoft.com/en-us/research/feed/"],
    ["NVIDIA Developer", "https://developer.nvidia.com/blog/feed/"],
    ["Meta Engineering", "https://engineering.fb.com/feed/"],
    ["Apple Machine Learning Research", "https://machinelearning.apple.com/rss.xml"],
    ["Amazon Science", "https://www.amazon.science/index.rss"],
    ["Hugging Face Blog", "https://huggingface.co/blog/feed.xml"],
    ["Mistral AI", "https://mistral.ai/news/rss"],
  ].map(([name, target]) => ({
    name: name!,
    target: target!,
    category: "blog" as const,
    adapter: "rss" as const,
    maxItems: 8,
  })),
  ...conferences.map(({ venue, target }) => ({
    name: venue + " · 跨年论文集",
    target,
    category: "paper" as const,
    adapter: "web_index" as const,
    maxItems: 8,
  })),
  {
    name: "DeepSeek · 官方发布",
    target: "https://api-docs.deepseek.com/",
    category: "blog" as const,
    adapter: "web_index" as const,
    maxItems: 5,
  },
  {
    name: "字节跳动 Seed · 技术博客",
    target: "https://seed.bytedance.com/en/research",
    category: "blog" as const,
    adapter: "web_index" as const,
    maxItems: 5,
  },
  ...["ByteDance-Seed", "QwenLM", "Tencent-Hunyuan", "PaddlePaddle"].map((org) => ({
    name: org + " · 官方开源仓库",
    target: "https://api.github.com/orgs/" + org + "/repos?sort=created&per_page=30",
    category: "blog" as const,
    adapter: "web_index" as const,
    maxItems: 5,
  })),
  {
    name: "Anthropic Engineering",
    target: "https://www.anthropic.com/engineering",
    category: "blog" as const,
    adapter: "web_index" as const,
    maxItems: 8,
  },
  {
    name: "Anthropic Research",
    target: "https://www.anthropic.com/research",
    category: "blog" as const,
    adapter: "web_index" as const,
    maxItems: 8,
  },
];

type Topic = { label: string; weight: number; expiresAt?: string | null; quota?: number | undefined };
type Profile = {
  currentFocus: readonly Topic[];
  digestFormat: {
    strictFocus?: boolean;
    excludedTopics?: readonly string[];
    blockedSubjects?: readonly IntelBlockedSubject[];
    blockedSubjectsInExcerpt?: boolean;
  };
  categoryRules?: readonly (Pick<IntelCategoryRuleRecord, "mustInclude" | "mustExclude"> & {
    category: string;
  })[];
};
const concepts: [RegExp, RegExp][] = [
  [
    /强化学习|后训练|\bRL(?:HF|VR)?\b|reinforcement[ -]learning|post[ -]?training/i,
    /强化学习|后训练|奖励模型|偏好优化|策略梯度|可验证奖励|强化微调|reinforcement[ -]learning|post[ -]?training|reward model|preference optimi[sz]ation|policy gradient|supervised fine[ -]?tuning|\b(RL|RLHF|RLAIF|RLVR|PPO|GRPO|DPO|SFT)\b/i,
  ],
  [
    /具身|机器人|触觉|robot/i,
    /具身|机器人|触觉|embodied|robotic|\brobots?\b|tactile|haptic|\bVLAs?\b|vision.language.action/i,
  ],
  [
    /模型架构|RSI|架构与训练/i,
    /递归自我改进|模型架构|预训练|自我进化|世界模型|联合嵌入预测架构|world[ -]models?\b|\bJEPA\b|joint[ -]embedding predictive architecture|self.improv|self.evol|language model training|model architecture|pre.training|mixture.of.experts|\b(MoE|RSI)\b|technical report|技术报告/i,
  ],
  [
    /AI4S|材料|生物/i,
    /蛋白质|材料发现|分子设计|药物发现|protein|genom|biomolecul|drug discovery|molecular design|materials? (discovery|design)|crystal structure/i,
  ],
  [
    /agent eval|tool.use|工具调用|智能体评测/i,
    /agent.{0,20}(benchmark|eval)|tool.use|function calling|工具调用|智能体评测/i,
  ],
  [/^(?:智能体|agents?|智能体[ /]+agents?|agents?[ /]+智能体)$/i, /智能体|多代理|\bagentic\b|\bagents?\b/i],
  [/long.context|memory/i, /long.context|agent.{0,18}memor|长上下文|智能体记忆/i],
  [
    /coding|harness/i,
    /coding agent|agentic coding|code generation|claude code|agent harness|编程智能体|代码生成/i,
  ],
];
export function activeTopics(profile: Profile) {
  return profile.currentFocus.filter(
    (t) => t.weight > 0 && (!t.expiresAt || Date.parse(t.expiresAt) > Date.now()),
  );
}
function labelMatches(text: string, label: string) {
  // Short English labels such as "RL" must not match "world" or "URL".
  if (/^[a-z0-9]{1,5}$/i.test(label)) return new RegExp("\\b" + label + "\\b", "i").test(text);
  return text.toLowerCase().includes(label.toLowerCase());
}
function topicMatches(text: string, t: Topic) {
  if (!t.label.trim()) return false;
  return (
    labelMatches(text, t.label.trim()) ||
    concepts.some(([key, terms]) => key.test(t.label) && terms.test(text))
  );
}
export function matchedTopicLabels(text: string, profile: Profile) {
  return activeTopics(profile)
    .filter((topic) => topicMatches(text, topic))
    .map((topic) => topic.label);
}
export function topicScore(text: string, profile: Profile) {
  return activeTopics(profile).reduce((max, t) => (topicMatches(text, t) ? Math.max(max, t.weight) : max), 0);
}
export function titleExclusionReason(text: string, profile: Profile) {
  for (const term of profile.digestFormat.excludedTopics ?? []) {
    if (term.trim() && text.toLowerCase().includes(term.trim().toLowerCase()))
      return "标题命中排除词：" + term;
  }
  return null;
}

type Evidence = { title: string; originalTitle?: string | null; rawExcerpt?: string; category?: string };
export function categoryReason(item: Evidence, profile: Pick<Profile, "categoryRules">) {
  const rules = profile.categoryRules?.find((rule) => rule.category === item.category);
  if (!rules) return null;
  const corpus = [item.originalTitle || item.title, item.rawExcerpt].join("\n").toLowerCase();
  const matches = (term: string) => Boolean(term.trim()) && corpus.includes(term.toLowerCase().trim());
  if (rules.mustExclude.some(matches)) return "命中排除规则";
  if (rules.mustInclude.length && !rules.mustInclude.some(matches)) return "未匹配必含关键词";
  return null;
}
const subjectMatchers: Record<IntelBlockedSubject, RegExp> = {
  recommendations:
    /(?:推荐|推薦)(?:系统|系統|算法|模型|引擎|排序|场景|任务|策略|服务|框架)|(?:序列|个性化|协同|商品|物品|内容|物品级|新闻|新聞|电影|電影|图书|圖書|书籍|视频|音乐|电商)(?:推荐|推薦)(?!阅读|閱讀)|推送算法|\b(?:recommenders?|recommendations?|rec[\s-]?sys)\b/iu,
  databases:
    /数据库|資料庫|关系型数据存储|\b(?:data[\s-]?bases?|[a-z]*sql(?:ite)?|(?:r|o)?dbms|mongo[\s-]?db|redis|vector[\s-]?dbs?)\b/iu,
};
export function exclusionReason(item: Evidence, profile: Profile) {
  // Preserve user-defined title filters verbatim. Broad subject filters
  // are separate, reversible controls. Old profiles checked excerpts.
  const heading = [item.title, item.originalTitle].join(" ");
  const titleReason = titleExclusionReason(heading, profile);
  if (titleReason) return titleReason;
  const excerpt = profile.digestFormat.blockedSubjectsInExcerpt === false ? "" : item.rawExcerpt;
  const source = (heading + " " + (excerpt ?? "")).normalize("NFKC").replace(/[‐‑–—]/gu, "-");
  for (const subject of profile.digestFormat.blockedSubjects ?? []) {
    if (Object.hasOwn(subjectMatchers, subject) && subjectMatchers[subject].test(source))
      return "已排除主题：" + subjectLabels[subject];
  }
  return categoryReason(item, profile);
}

export function offerLegacyFocus(
  profile: Profile & { revision: number; currentFocus: readonly (Topic & { id: string })[] },
) {
  const f = profile.currentFocus;
  return (
    profile.revision === 1 &&
    profile.digestFormat.strictFocus === undefined &&
    profile.digestFormat.blockedSubjects === undefined &&
    profile.digestFormat.blockedSubjectsInExcerpt === undefined &&
    !profile.digestFormat.excludedTopics?.length &&
    f.length === 3 &&
    f.every((t) => !t.expiresAt && !t.quota) &&
    f[0]?.id === "focus-agent-eval" &&
    f[0].weight === 1 &&
    f[0].label === "Agent Eval / Tool-Use" &&
    f[1]?.id === "focus-post-training" &&
    f[1].weight === 0.9 &&
    f[1].label === "RL / Post-Training" &&
    f[2]?.id === "focus-long-context" &&
    f[2].weight === 0.85 &&
    f[2].label === "Long-Context & Memory"
  );
}

// A per-topic ceiling applies to a briefing only. Do not discard, hide or
// relabel items in the inbox when a quota has been reached.
export function selectBriefItems<T extends { matchedFocus: readonly string[] }>(
  ranked: readonly T[],
  profile: Profile,
  limit: number,
) {
  const quotas = new Map(
    activeTopics(profile)
      .filter((t) => t.quota)
      .map((t) => [t.label.trim().toLowerCase(), t.quota!]),
  );
  const selected: T[] = [];
  for (const item of ranked) {
    if (selected.length >= limit) break;
    const labels = new Set(item.matchedFocus.map((t) => t.trim().toLowerCase()).filter((t) => quotas.has(t)));
    if ([...labels].some((t) => quotas.get(t)! <= 0)) continue;
    for (const label of labels) quotas.set(label, quotas.get(label)! - 1);
    selected.push(item);
  }
  return selected;
}
export function projectedFocus<
  T extends Evidence & {
    matchedFocus: readonly string[];
    digestBullets: readonly string[];
    filteredOut: boolean;
    filterReason?: string | null;
  },
>(item: T, profile: Profile): T {
  const current = item.digestBullets.length
    ? item
    : {
        ...item,
        matchedFocus: exclusionReason(item, profile)
          ? []
          : matchedTopicLabels((item.originalTitle || item.title) + " " + (item.rawExcerpt ?? ""), profile),
      };
  if (current.filteredOut) return current;
  const reason = focusReason(current, profile);
  return reason ? { ...current, filteredOut: true, filterReason: reason } : current;
}

export function focusReason(
  item: Evidence & { matchedFocus: readonly string[]; digestBullets?: readonly string[] },
  profile: Profile,
) {
  const exclusion = exclusionReason(item, profile);
  if (exclusion) return exclusion;
  if (!profile.digestFormat.strictFocus) return null;
  // During a pause or at a spending cap, deterministic matches still have
  // evidence. A completed model decision (including an empty match) wins.
  const labels =
    item.digestBullets?.length === 0 && item.rawExcerpt !== undefined
      ? matchedTopicLabels((item.originalTitle || item.title) + " " + item.rawExcerpt, profile)
      : item.matchedFocus;
  const matches = new Set(labels.map((s) => s.trim().toLowerCase()));
  return activeTopics(profile).some((t) => matches.has(t.label.trim().toLowerCase()))
    ? null
    : "尚未匹配有效关注主题";
}

// A historical briefing may contain a summary of a topic subsequently hidden
// by the reader. Rebuild both the headline and bullets on every public surface,
// without discarding the original saved issue or its feedback history.
export function visibleBrief(
  db: {
    getLatestIntelBrief: () => IntelBriefRecord | null;
    getIntelProfile: () => IntelProfileRecord;
    getIntelItem: (id: string) => IntelItemRecord | null;
  },
  allowedIds?: ReadonlySet<string>,
  profile: IntelProfileRecord = db.getIntelProfile(),
): IntelBriefRecord | null {
  const brief = db.getLatestIntelBrief();
  if (!brief) return null;
  const visible = brief.itemIds
    .filter((id) => !allowedIds || allowedIds.has(id))
    .map((id) => db.getIntelItem(id))
    .filter((item): item is IntelItemRecord =>
      Boolean(item && !item.dismissed && !item.filteredOut && !focusReason(item, profile)),
    );
  if (
    visible.length === brief.itemIds.length &&
    (visible.length || brief.profileRevision === profile.revision)
  )
    return brief;
  return {
    ...brief,
    itemIds: visible.map((item) => item.id),
    headline: visible[0]?.title ?? "当前没有符合规则的资讯",
    overviewBullets: visible.slice(0, 5).map((item) => item.title),
    filteredCount: brief.filteredCount + brief.itemIds.length - visible.length,
  };
}

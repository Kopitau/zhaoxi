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
] as const;
export function conferenceOf(item: { rawExcerpt: string; portalName: string }) {
  return (
    /^(ICLR|ICML|CVPR) (\d{4}) · /.exec(item.rawExcerpt)?.slice(1).join(" ") ??
    (/^(ICLR|ICML|CVPR) \d{4}$/.test(item.portalName) ? item.portalName : null)
  );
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
    target: "https://api-docs.deepseek.com/news/news261214/",
    category: "blog" as const,
    adapter: "web_index" as const,
    maxItems: 5,
  },
  ...["ByteDance-Seed", "QwenLM"].map((org) => ({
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

type Topic = { label: string; weight: number; expiresAt?: string | null };
type Profile = {
  currentFocus: readonly Topic[];
  digestFormat: { strictFocus?: boolean; excludedTopics?: readonly string[] };
};
const concepts: [RegExp, RegExp][] = [
  [
    /强化学习|后训练|\bRL\b|post.training/i,
    /强化学习|后训练|奖励模型|reinforcement learning|post[ -]?training|reward model|preference optimization|policy gradient|\b(RL|RLHF|RLAIF|RLVR|PPO|GRPO|DPO|SFT)\b/i,
  ],
  [
    /具身|机器人|触觉|robot/i,
    /具身|机器人|触觉|embodied|robotic|\brobots?\b|tactile|haptic|vision.language.action/i,
  ],
  [
    /模型架构|RSI|架构与训练/i,
    /递归自我改进|模型架构|预训练|自我进化|self.improv|self.evol|language model training|model architecture|pre.training|mixture.of.experts|\b(MoE|RSI)\b|technical report|技术报告/i,
  ],
  [
    /AI4S|材料|生物/i,
    /蛋白质|材料发现|分子设计|药物发现|protein|genom|biomolecul|drug discovery|molecular design|materials? (discovery|design)|crystal structure/i,
  ],
  [/agent eval|tool.use/i, /agent.{0,20}(benchmark|eval)|tool.use|function calling|工具调用|智能体评测/i],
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
export function topicScore(text: string, profile: Profile) {
  return activeTopics(profile).reduce(
    (max, t) =>
      Math.max(
        max,
        text.toLowerCase().includes(t.label.toLowerCase()) ||
          concepts.some(([key, terms]) => key.test(t.label) && terms.test(text))
          ? t.weight
          : 0,
      ),
    0,
  );
}
export function focusReason(
  item: { title: string; originalTitle?: string | null; matchedFocus: readonly string[] },
  profile: Profile,
) {
  const text = [item.title, item.originalTitle].join(" ").toLowerCase();
  for (const term of profile.digestFormat.excludedTopics ?? []) {
    if (term.trim() && text.includes(term.trim().toLowerCase())) return "标题命中排除词：" + term;
  }
  if (!profile.digestFormat.strictFocus) return null;
  const matches = new Set(item.matchedFocus.map((s) => s.trim().toLowerCase()));
  return activeTopics(profile).some((t) => matches.has(t.label.trim().toLowerCase()))
    ? null
    : "尚未匹配有效关注主题";
}

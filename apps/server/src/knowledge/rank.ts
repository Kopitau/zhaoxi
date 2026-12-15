import type { GlossaryTerm } from "../reading/readingEngine.ts";

// A bilingual lexicon plus the reader's own glossary. Search is independent of
// the collection profile: a search or an import never trains the news filter.
const concepts = [
  ["强化学习", "reinforcement learning", "rl"],
  ["人类反馈强化学习", "人类反馈", "rlhf", "human feedback", "reinforcement learning from human feedback"],
  ["后训练", "post training", "post-training", "posttraining"],
  ["策略梯度", "policy gradient", "policy gradients"],
  ["近端策略优化", "proximal policy optimization", "ppo"],
  ["直接偏好优化", "direct preference optimization", "dpo"],
  ["奖励模型", "reward model", "reward modeling", "reward modelling"],
  ["智能体", "agent", "agents", "agentic"],
  ["检索增强生成", "retrieval augmented generation", "retrieval-augmented generation", "rag"],
  ["大语言模型", "大模型", "large language model", "large language models", "llm", "llms"],
  ["监督微调", "supervised fine tuning", "supervised fine-tuning", "sft"],
  ["微调", "fine-tuning", "finetuning"],
  ["对齐", "alignment"],
  ["蒸馏", "distillation"],
  ["注意力机制", "attention mechanism"],
  ["多模态", "multimodal"],
  ["推理", "reasoning", "inference"],
  ["神经网络", "neural network"],
  ["机器学习", "machine learning"],
  ["深度学习", "deep learning"],
  ["向量检索", "vector search", "semantic search", "语义检索"],
  ["机器翻译", "machine translation"],
  ["阅读", "reading"],
  ["学习方法", "学习策略", "learning strategies", "study techniques"],
  ["间隔复习", "间隔重复", "spaced repetition"],
  ["主动回忆", "active recall", "retrieval practice"],
  ["记忆", "memory"],
  ["认知科学", "cognitive science"],
  ["光合作用", "photosynthesis"],
  ["气候变化", "climate change"],
  ["因果推断", "causal inference"],
  ["压缩", "compression"],
  ["概率", "probability"],
  ["线性代数", "linear algebra"],
  ["梯度下降", "gradient descent"],
];
const stop = new Set(
  "的 是 了 与 和 在 到 我 这 一 为 中 有 对 及 或 于 什么 如何 怎么 哪些 可以 之间 原文 介绍 方法 使用 相关 the a an in and or at by on we you is are was for to how what who that it of from with this as our be can".split(
    " ",
  ),
);

export const normalized = (value: string) =>
  value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const tokens = /[a-z0-9]+(?:[._-][a-z0-9]+)*|[\p{Script=Han}]+|[\p{L}\p{M}]+/giu;
export function terms(value: string) {
  const words: string[] = [];
  for (const token of normalized(value).match(tokens) ?? []) {
    if (/^\p{Script=Han}/u.test(token) && token.length > 1) {
      for (let i = 0; i < token.length - 1; i++) {
        const word = token.slice(i, i + 2);
        if (!stop.has(word)) words.push(word);
      }
    } else if (!stop.has(token) && token.length > 1) words.push(token);
  }
  return words;
}

export function queryTerms(input: string, glossary: readonly GlossaryTerm[]) {
  const q = normalized(input);
  const weights = new Map<string, number>();
  const put = (token: string, w: number) => {
    if (token) weights.set(token, Math.max(w, weights.get(token) ?? 0));
  };
  for (const token of terms(q)) put(token, 1);
  const aliases = new Set<string>();
  for (const group of [...concepts, ...glossary.map((g) => [g.source, g.target])]) {
    const words = group.map(normalized).filter(Boolean);
    if (
      !words.some((word) =>
        /^[a-z0-9._-]+$/u.test(word) ? q.split(/[^a-z0-9._-]+/u).includes(word) : q.includes(word),
      )
    )
      continue;
    for (const word of words) {
      if (word !== q) aliases.add(word);
      for (const token of terms(word)) put(token, 0.65);
    }
  }
  return { q, weights, aliases: [...aliases] };
}

export interface Vector {
  weights: Map<string, number>;
  length: number;
}
export function vector(text: string): Vector {
  const weights = new Map<string, number>();
  let length = 0;
  for (const word of terms(text)) {
    weights.set(word, (weights.get(word) ?? 0) + 1);
    length++;
  }
  return { weights, length };
}
export const idf = (n: number, df: number) => Math.log(1 + (n - df + 0.5) / (df + 0.5));

// Sparse, locally trained term-context vectors. Each passage is a dimension.
// A term is added only when it co-occurs repeatedly with the requested concept.
// IDF discounts boilerplate. No documents or search terms leave the computer.
export function relatedTerms(
  rows: readonly Vector[],
  frequency: Map<string, number>,
  query: Map<string, number>,
) {
  const sum = new Map<string, number>();
  const evidence = new Map<string, number>();
  let norm = 0;
  for (const row of rows) {
    let overlap = 0;
    for (const [token, weight] of query) if (row.weights.has(token)) overlap += weight;
    if (!overlap || row.length > 600) continue;
    norm += overlap ** 2;
    for (const token of row.weights.keys()) {
      if (query.has(token) || /^\d+$/u.test(token)) continue;
      sum.set(token, (sum.get(token) ?? 0) + overlap);
      evidence.set(token, (evidence.get(token) ?? 0) + 1);
    }
  }
  const ranked: Array<[string, number]> = [];
  for (const [token, total] of sum) {
    const df = frequency.get(token)!;
    if ((evidence.get(token) ?? 0) < 2 || df > rows.length * 0.4) continue;
    const cosine = total / Math.sqrt(norm * df);
    if (cosine >= 0.28) ranked.push([token, cosine * idf(rows.length, df)]);
  }
  return ranked
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([token]) => token);
}

export function relevance(
  v: Vector,
  q: Map<string, number>,
  frequency: Map<string, number>,
  count: number,
  mean: number,
) {
  let score = 0;
  for (const [word, w] of q) {
    const tf = v.weights.get(word) ?? 0;
    if (tf)
      score +=
        (w * idf(count, frequency.get(word) ?? 0) * tf * 2.2) /
        (tf + 1.2 * (0.25 + (0.75 * v.length) / mean));
  }
  return score;
}

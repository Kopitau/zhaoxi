import tracks from "./foundations.json";
import type { IntelItem } from "../api.ts";
export { tracks };
export const lessons = tracks.flatMap((t) => t.steps);
export type Lesson = typeof lessons[number];
export function nextLesson(done: ReadonlySet<string>, start = 0) {
  const order = [...tracks.slice(start), ...tracks.slice(0, start)];
  return order.flatMap((group) => group.steps).find((s) => !done.has(s.id));
}

// Use explicit identifiers for known readings. For incoming items, infer a
// prerequisite group from the title before consulting noisy topic labels.
const topics: Array<[number, RegExp]> = [
  [6, /AI4S|AI for Science|材料|晶体|分子|蛋白质|生物|crystal|materials science|protein|molecular/iu],
  [5, /具身|机器人|触觉|机械臂|视觉[\s-]*语言[\s-]*动作|robot|tactile|embodied|\bVLA\b/iu],
  [4, /自我改进|自我进化|递归改进|self[- ](?:improv|evol|refin)|\bRSI\b/iu],
  [3, /上下文|记忆|检索增强|long[- ]context|memory|\bRAG\b|retrieval.augmented/iu],
  [1, /强化学习|后训练|奖励|偏好优化|指令微调|\b(?:RL|GRPO|PPO|DPO|RLHF|SFT|RLVR)\b|reinforcement learning|post[- ]training|preference optimization|reward model/iu],
  [2, /智能体|编程|代码|工具调用|agent|tool[- ]use|coding|swe[- ]bench/iu],
  [0, /预训练|大模型|语言模型|注意力|模型架构|transformer|attention|language model|\bLLMs?\b|pre[- ]?training/iu],
];

const names = ["模型基础", "强化学习与后训练", "Agent 与代码", "上下文与记忆", "自我改进", "具身与触觉", "AI4S 材料"];
type Item = Pick<IntelItem, "title" | "originalTitle" | "url" | "matchedFocus" | "openedAt">;
export function placement(item: Item, track: number) {
  // These general introductions are easier than many specialist surveys.
  const introduction = [
    ["2019-01-31-lm", 0, 0],
    ["2018-02-19-rl-overview", 1, 0],
    ["2018-04-08-policy-gradient", 1, 2.5],
    ["2023-06-23-agent", 2, 0],
  ] as const;
  for (const [slug, group, level] of introduction) {
    if (item.url?.split(/[?#]/u)[0]?.replace(/\/$/u, "") === "https://lilianweng.github.io/posts/" + slug) {
      return {group, rank: (group === track ? -1 : group) * 100 + level, label: names[group] + " · 入门导读"};
    }
  }
  const id = /(?:arxiv\.org\/(?:abs|html|pdf)|huggingface\.co\/papers)\/(\d{4}\.\d{4,5})(?!\d)/iu.exec(item.url ?? "")?.[1];
  const exact = id ? lessons.find((s) => s.url.endsWith("/" + id)) : undefined;
  const text = item.title + " " + (item.originalTitle ?? "");
  const group = exact ? tracks.findIndex((t) => t.steps.includes(exact)) :
    (topics.find(([, re]) => re.test(text)) ?? topics.find(([, re]) => re.test(item.matchedFocus.join(" "))))?.[0] ?? tracks.length;
  const overview = /综述|入门|教程|概览|\b(?:survey|tutorial|overview|primer|introduction to)\b/iu.test(text);
  const level = exact ? tracks[group]!.steps.indexOf(exact) : overview ? 20 : 30;
  return {
    group,
    rank: (group === track ? -1 : group) * 100 + level,
    label: (names[group] ?? "其他方向") + " · " + (exact?.kind ?? (overview ? "概览" : "延伸阅读")),
  };
}

export function foundationOrder<T extends Item>(items: readonly T[], track: number) {
  return items.map((item) => ({ item, rank: placement(item, track).rank }))
    .sort((a, b) => a.rank - b.rank || Number(!!a.item.openedAt) - Number(!!b.item.openedAt))
    .map(({ item }) => item);
}

import { storyKey } from "./intelDedupe.ts";
import type { IntelItemRecord } from "./types.ts";

type Story = Pick<
  IntelItemRecord,
  | "id"
  | "portalId"
  | "portalName"
  | "title"
  | "originalTitle"
  | "rawExcerpt"
  | "url"
  | "publishedAt"
  | "category"
  | "dismissed"
  | "filteredOut"
  | "digestBullets"
>;
const DAY = 86_400_000;

// Only dated source events qualify. RSS pubDate is commonly RFC 822, e.g.
// Mon, 21 Dec 2026 00:00:00 -0500. A harvested date or venue year never qualifies.
export function sourceDate(item: Pick<Story, "url" | "publishedAt" | "category">) {
  const value = item.publishedAt?.trim() ?? "";
  if (item.category === "hf" && /^https?:\/\/huggingface\.co\/(?!papers\/)/i.test(item.url ?? "")) return NaN;
  if (
    !/^\d{4}-\d\d-\d\d(?:T|$)/u.test(value) &&
    !/^(?:[a-z]{3},\s*)?\d{1,2}\s+[a-z]{3}\s+\d{4}\s+\d\d:\d\d(?::\d\d)?\s+(?:GMT|UTC|[+-]\d{4})$/iu.test(
      value,
    )
  )
    return NaN;
  return Date.parse(value);
}

// A repeated technical name is a discovery lead, not a claim about popularity.
// Group variants under their method. Keep generic words like AI and LLM out.
const families: [string, RegExp][] = [
  ["JEPA", /\b(?:[a-z]{0,3}[- ]?)?JEPA\b|joint[ -]embedding predictive architecture|联合嵌入预测架构/iu],
  ["RLVR", /\bRLVR\b|verifiable rewards?|可验证奖励/iu],
  ["GRPO", /\bGRPO\b|group relative policy optimi[sz]ation/iu],
  ["DPO", /\bDPO\b|direct preference optimi[sz]ation/iu],
  ["VLA", /\bVLAs?\b|vision[ –-]language[ –-]action|视觉语言动作/iu],
  ["MoE", /\bMoE\b|mixture[ -]of[ -]experts|混合专家/iu],
  ["KV Cache", /\bKV[ -]?cache\b|KV 缓存/iu],
  ["SWE-bench", /\bSWE[ -]?bench\b/iu],
  ["MCP", /\bMCP\b|model context protocol/iu],
  ["RAG", /\bRAG\b|retrieval[ -]augmented generation|检索增强生成/iu],
  ["AlphaFold", /\bAlphaFold\d?\b/iu],
  ["Diffusion Policy", /diffusion polic(?:y|ies)|扩散策略/iu],
];
export function recentTopics(items: readonly Story[], now = Date.now()) {
  const groups = new Map<
    string,
    Map<string, { id: string; time: number; source: string; direct: boolean; headline: string }>
  >();
  const known = new Set(families.map(([name]) => name));
  const generic = new Set([
    "HTML",
    "JSON",
    "HTTP",
    "HTTPS",
    "NEWS",
    "BLOG",
    "ARXIV",
    "TECH",
    "CODE",
    "WITH",
    "FROM",
    "THIS",
    "THAT",
    "WHAT",
    "ICLR",
    "ICML",
    "AAAI",
    "IJCAI",
    "CVPR",
    "EMNLP",
    "NIPS",
    "IEEE",
    "CUDA",
    "OPEN",
    "DATA",
    "MODEL",
    "LLMS",
    "VLMS",
  ]);
  const muted = new Set(items.filter((i) => i.dismissed).map(storyKey));
  for (const item of items) {
    const time = sourceDate(item);
    if (
      !Number.isFinite(time) ||
      time > now ||
      now - time >= 14 * DAY ||
      item.dismissed ||
      item.filteredOut ||
      !item.url
    )
      continue;
    const key = storyKey(item);
    if (
      muted.has(key) ||
      item.digestBullets.some((x) => /图文差异待核实|evidence conflict|visual discrepancy/iu.test(x))
    )
      continue;
    const title = item.title + " " + (item.originalTitle ?? "");
    const text = item.rawExcerpt.slice(0, 900);
    const labels = new Map<string, boolean>();
    for (const [label, re] of families) {
      if (re.test(title)) labels.set(label, true);
      else if (re.test(text)) labels.set(label, false);
    }
    // New acronyms can emerge without a dictionary update. Require two
    // channels and two distinct headlines for an unknown acronym.
    for (const token of title.match(/\b[A-Z]{4,10}\b/g) ?? []) {
      if (!generic.has(token) && !families.some(([, re]) => re.test(token))) labels.set(token, true);
    }
    const headline = (item.originalTitle || item.title)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "")
      .replace(/20\d{2}$/u, "");
    for (const [label, direct] of labels) {
      const bucket = groups.get(label) ?? new Map();
      const old = bucket.get(key);
      const source = /^arxiv\b/i.test(item.portalName) ? "arxiv" : item.portalName;
      if (!old || time > old.time || (time === old.time && item.id < old.id))
        bucket.set(key, { id: item.id, time, source, direct, headline });
      groups.set(label, bucket);
    }
  }
  const leads = [];
  for (const [name, bucket] of groups) {
    const headlines = new Set<string>();
    const rows = [...bucket.values()]
      .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
      .filter((row) => {
        if (!row.headline || headlines.has(row.headline)) return false;
        headlines.add(row.headline);
        return true;
      });
    const channels = new Set(rows.map((x) => x.source)).size;
    if (
      (!known.has(name) && channels < 2) ||
      rows.length < 2 ||
      !rows.some((x) => x.direct) ||
      now - rows[0]!.time >= 7 * DAY
    )
      continue;
    // Independent channels take priority over sheer volume from one provider.
    const strength =
      5 * Math.min(3, channels) + Math.min(3, rows.filter((x) => x.direct).length) + Math.min(4, rows.length);
    leads.push({ name, ids: rows.slice(0, 6).map((x) => x.id), strength });
  }
  return leads
    .sort((a, b) => b.strength - a.strength || a.name.localeCompare(b.name))
    .slice(0, 5)
    .map(({ name, ids }) => ({ name, ids }));
}

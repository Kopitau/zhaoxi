// Keep the first bullet suitable for lists. Named paragraphs remain readable
// in old phone clients and round-trip through the existing VPS digest field.
export const paperSections = [
  ["problem", "研究问题", "Research question"],
  ["method", "方法与原理", "Method"],
  ["design", "实验设计", "Study design"],
  ["results", "关键结果", "Results"],
  ["contribution", "作者结论与贡献", "Authors' conclusions"],
  ["critique", "独立评价", "Critical assessment"],
  ["ideas", "研究启发", "Research ideas"],
  ["evidence", "图表与证据", "Evidence"],
] as const;

export const paperSources = {
  article: ["文章正文", "Article text"],
  articleSample: ["文章选段", "Article passages"],
  paper: ["论文正文", "Paper text"],
  sample: ["正文选段", "Selected passages"],
  excerpt: ["仅据摘录", "Excerpt only"],
  listing: ["仅有题录", "Listing only"],
} as const;
export type PaperSource = keyof typeof paperSources;

export function paperSource(bullets: readonly string[]): PaperSource | undefined {
  const problem = bullets[1] ?? "";
  if (problem.startsWith("核心问题 · 文章正文｜") || problem.startsWith("Core question · Article text｜")) return "article";
  if (problem.startsWith("核心问题 · 文章选段｜") || problem.startsWith("Core question · Article passages｜")) return "articleSample";
  return (Object.keys(paperSources) as PaperSource[]).find(
    (key) =>
      problem.startsWith("研究问题 · " + paperSources[key][0] + "｜") ||
      problem.startsWith("Research question · " + paperSources[key][1] + "｜"),
  );
}

// HF Daily Papers can also be filed under the Hugging Face source.
export function isPaperItem(item: { category: string; url: string | null }) {
  return (
    item.category === "paper" ||
    /^https?:\/\/(?:(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)|huggingface\.co\/papers)\/\d{4}\.\d{4,5}(?:v\d+)?(?:\.pdf)?(?:[/?#]|$)/iu.test(
      item.url ?? "",
    )
  );
}

export function visualReviewStatus(bullets: readonly string[]) {
  const mark = bullets.find((line) => /^(?:原图核对|Visual review)｜/u.test(line));
  return !mark ? "legacy" : mark.includes("｜PDF ") ? "reviewed" : "text";
}

export function needsPaperDigest(bullets: readonly string[]) {
  const source = paperSource(bullets);
  return !source || ((source === "paper" || source === "sample") && visualReviewStatus(bullets) === "legacy");
}

export function canReview(item: { category: string; url: string | null }) {
  return isPaperItem(item) || (!!item.url && /^https?:\/\//iu.test(item.url) &&
    ["blog", "custom", "hf"].includes(item.category));
}

export function completeReview(bullets: readonly string[]) {
  const scope = paperSource(bullets);
  if (!scope || scope === "excerpt" || scope === "listing") return false;
  const sections = bullets.slice(1).filter((line) => line.slice(line.indexOf("｜") + 1).trim())
    .map((line) => line.split("｜", 1)[0]?.split(" · ")[0]);
  return [["方法与原理", "Method", "技术方案", "Approach"], ["关键结果", "Results", "证据与结果", "Evidence and results"],
    ["独立评价", "Critical assessment"], ["研究启发", "Research ideas", "实践启发", "Practical implications"]]
    .every((names) => names.some((name) => sections.includes(name))) &&
    bullets.filter((line) => !/^(?:原图核对|图表与证据|Visual review|Evidence)｜/u.test(line))
      .join("").length >= 800;
}

// Section subtitles survive the existing sync protocol. Both readers show just
// the heading, so a refreshed analysis does not change the feed collection date.
export function reviewRevision(bullets: readonly string[]): number {
  for (const line of bullets) {
    const match = /^(?:独立评价|Critical assessment) · (\d{13})｜/u.exec(line);
    if (match) return Number(match[1]);
  }
  return 0;
}

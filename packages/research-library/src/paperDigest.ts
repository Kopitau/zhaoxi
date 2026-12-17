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
  paper: ["论文正文", "Paper text"],
  sample: ["正文选段", "Selected passages"],
  excerpt: ["仅据摘录", "Excerpt only"],
  listing: ["仅有题录", "Listing only"],
} as const;
export type PaperSource = keyof typeof paperSources;

export function paperSource(bullets: readonly string[]): PaperSource | undefined {
  const problem = bullets[1] ?? "";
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

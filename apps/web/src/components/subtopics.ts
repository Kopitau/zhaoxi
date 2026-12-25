import { isPaperItem } from "../../../../packages/research-library/src/paperDigest.ts";
import catalog from "./subtopics.json";
import type { IntelItem } from "../api.ts";

type Group = { name: string; match: string[]; topics: Record<string, string[] | undefined> };
export const groups: Group[] = catalog;
const names = Object.assign({}, ...groups.map((g) => g.topics)) as Record<string, string[] | undefined>;

export function groupsFor(topic: string) {
  const selected = groups.filter((g) => g.match.some((key) => topic.toLowerCase().includes(key)));
  return selected.length ? selected : groups;
}

export function normalizeTerm(text: string) {
  return text
    .toLowerCase()
    .replace(/[\s‐‑‒–—−_-]+/gu, " ")
    .trim();
}

type Searchable = Pick<
  IntelItem,
  "category" | "url" | "title" | "originalTitle" | "rawExcerpt" | "whyItMatters" | "digestBullets"
>;
const index = new WeakMap<Searchable, string>();
export function subtopicText(article: Searchable) {
  const cached = index.get(article);
  if (cached !== undefined) return cached;
  const text = normalizeTerm(
    isPaperItem(article)
      ? [article.originalTitle || article.title, article.rawExcerpt].join(" ")
      : [
          article.title,
          article.originalTitle,
          article.rawExcerpt,
          article.whyItMatters,
          ...article.digestBullets,
        ].join(" "),
  );
  index.set(article, text);
  return text;
}

export function termPredicate(term: string) {
  const query = normalizeTerm(term);
  const name = Object.keys(names).find((n) => normalizeTerm(n) === query);
  const terms = name ? [name, ...names[name]!].map(normalizeTerm) : query.split(" ");
  const tests = terms.map((t) => {
    if (/^[a-z0-9]{1,5}$/u.test(t)) {
      const re = new RegExp("(^|[^a-z0-9])" + t + "(?=$|[^a-z0-9])", "u");
      return (text: string) => re.test(text);
    }
    return (text: string) => text.includes(t);
  });
  return (text: string) => (name ? tests.some((test) => test(text)) : tests.every((test) => test(text)));
}

const common = new Set("LLM LLMS NLP ICLR ICML AAAI ACL CVPR IEEE IJCAI HTML HTTP THE FOR".split(" "));
export function paperTerms(row: Searchable) {
  if (!isPaperItem(row)) return;
  const fields =
    /(?:^|[\s·])(?:author keywords?|keywords?|index terms|关键词|关键字)\s*[:：]\s*([^\r\n·|]{1,450})/iu.exec(
      row.rawExcerpt,
    )?.[1];
  const words = fields
    ?.split(/[,，;；、]/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 72);
  if (words?.length) return { source: "论文关键词", words };
  const track = /(?:^|·)\s*Topic:\s*([^·\r\n]{1,140})/iu.exec(row.rawExcerpt)?.[1]?.trim();
  if (track && track.length >= 2 && track.length <= 72) return { source: "会议主题", words: [track] };
  const terms = (row.originalTitle || row.title)
    .match(/\b[A-Z][A-Z0-9]{2,10}\b/gu)
    ?.filter((word) => !common.has(word));
  if (terms?.length) return { source: "原题术语", words: terms };
}
export function keywordChoices(items: readonly Searchable[]) {
  const kinds = ["论文关键词", "会议主题", "原题术语"];
  const buckets = kinds.map(() => new Map<string, number>());
  for (const item of items) {
    const terms = paperTerms(item);
    if (!terms) continue;
    const scores = buckets[kinds.indexOf(terms.source)]!;
    for (const word of new Set(terms.words)) scores.set(word, (scores.get(word) ?? 0) + 1);
  }
  return kinds
    .map((source, i) => ({
      source,
      words: [...buckets[i]!]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([word]) => word),
    }))
    .filter((group) => group.words.length);
}
export function suggestedCategories(role: string, text: string) {
  if (role !== "article" && role !== "book") return [];
  const corpus = normalizeTerm(text);
  return Object.keys(names)
    .filter((term) => termPredicate(term)(corpus))
    .slice(0, 5);
}

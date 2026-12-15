import { normalizeLibraryUrl } from "@wagent/research-library";
import type { Link } from "./catalog.ts";

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (typeof v === "object" && v && !Array.isArray(v) ? (v as Row) : {});
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const prose = (v: unknown) =>
  text(v)
    .replace(/<[^>]*>/gu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&#x27;/giu, "'")
    .replace(/&#39;/gu, "'")
    .replace(/&quot;/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();
const publication = (v: unknown) =>
  text(v) && Number.isFinite(Date.parse(text(v))) ? new Date(text(v)).toISOString() : null;

export function publicSearchKind(target: string) {
  if (!URL.canParse(target)) return null;
  const url = new URL(target);
  if (url.username || url.password || url.protocol !== "https:") return null;
  const endpoint = url.origin + url.pathname;
  if (endpoint === "https://huggingface.co/papers/trending") return "papers";
  if (!url.searchParams.get("query")?.trim()) return null;
  if (endpoint === "https://hn.algolia.com/api/v1/search_by_date") return "hn";
  if (endpoint === "https://api.semanticscholar.org/graph/v1/paper/search") return "scholar";
  return null;
}

function storyUrl(value: unknown) {
  try {
    return normalizeLibraryUrl(text(value));
  } catch {
    return null;
  }
}
function scholarlyLink(record: Row) {
  const arxiv = text(row(record.externalIds).ArXiv);
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/u.test(arxiv)) return "https://arxiv.org/abs/" + arxiv;
  const full = storyUrl(row(record.openAccessPdf).url);
  if (full) {
    const candidate = new URL(full);
    if (
      candidate.protocol === "https:" &&
      !candidate.search &&
      !candidate.hash &&
      /\.pdf$/iu.test(candidate.pathname)
    )
      return full;
  }
  const metadata = storyUrl(record.url);
  if (metadata && /^https:\/\/(?:www\.)?semanticscholar\.org\/paper\//iu.test(metadata)) return metadata;
  return null;
}

export function parsePublicSearch(kind: NonNullable<ReturnType<typeof publicSearchKind>>, raw: string) {
  const result = new Map<string, Link>();
  const add = (item: Link) => {
    if (item.url && item.title && !result.has(item.url)) result.set(item.url, item);
  };
  if (kind === "papers") {
    for (const hit of raw.matchAll(
      /<h3\b[^>]*>\s*<a\b[^>]*href=["']\/papers\/(\d{4}\.\d{4,5}(?:v\d+)?)["'][^>]*>([\s\S]*?)<\/a>/giu,
    )) {
      add({
        title: prose(hit[2]).slice(0, 400),
        url: "https://arxiv.org/abs/" + hit[1],
        publishedAt: null,
        author: null,
        rawExcerpt: "Hugging Face Trending Papers · arXiv:" + hit[1],
      });
    }
  } else {
    let root: Row;
    try {
      root = row(JSON.parse(raw));
    } catch {
      throw Error("检索服务未返回可读取的公开结果。");
    }
    const records = kind === "hn" ? root.hits : root.data;
    if (!Array.isArray(records)) throw Error("检索结果格式已变化，请稍后重试。");
    if (!records.length && (kind === "hn" ? root.nbHits : root.total) === 0) return [];
    for (const item of records.slice(0, 100)) {
      const record = row(item);
      const title = prose(record.title).slice(0, 400);
      if (kind === "hn") {
        const id = text(record.objectID);
        if (!/^\d+$/u.test(id)) continue;
        const discussion = "https://news.ycombinator.com/item?id=" + id;
        const url = storyUrl(record.url) || discussion;
        add({
          title,
          url,
          author: text(record.author) || null,
          publishedAt: publication(record.created_at),
          rawExcerpt: [prose(record.story_text).slice(0, 6800), "Comments URL: " + discussion]
            .filter(Boolean)
            .join("\n"),
        });
      } else {
        const url = scholarlyLink(record);
        if (!url) continue;
        const author = Array.isArray(record.authors)
          ? record.authors
              .slice(0, 4)
              .map((a) => text(row(a).name))
              .filter(Boolean)
              .join(", ")
          : "";
        add({
          title,
          url,
          author: author || null,
          publishedAt: publication(record.publicationDate),
          rawExcerpt: prose(record.abstract).slice(0, 8000),
        });
      }
    }
  }
  if (!result.size) throw Error("检索页未包含有效的公开条目。");
  return [...result.values()];
}

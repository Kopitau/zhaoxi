import { sources } from "../../../../packages/research-library/src/intake.ts";
export const catalogs = new Set(sources.filter((s) => s.adapter === "web_index").map((s) => s.target));
type Link = {
  title: string;
  url: string;
  rawExcerpt: string;
  author: string | null;
  publishedAt: string | null;
};
function clean(s: string) {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}
export function parseCatalog(target: string, body: string): Link[] {
  const out = new Map<string, Link>();
  const site = new URL(target);
  function add(
    title: string,
    url: string,
    rawExcerpt = "",
    author: string | null = null,
    publishedAt: string | null = null,
  ) {
    if (typeof title !== "string" || typeof url !== "string" || !url) return;
    const link = new URL(url, target);
    if (
      link.protocol !== "https:" ||
      link.username ||
      link.password ||
      ![site.hostname, "github.com", "openreview.net"].includes(link.hostname)
    )
      return;
    const name = clean(title);
    if (!name || out.has(link.href)) return;
    out.set(link.href, {
      title: name.slice(0, 400),
      url: link.href,
      rawExcerpt: clean(rawExcerpt).slice(0, 6000),
      author,
      publishedAt,
    });
  }
  switch (site.hostname) {
    case "api-docs.deepseek.com":
      for (const m of body.matchAll(/href="(\/news\/news\d+\/?)"[^>]*>([^<]+\d{4}\/\d{2}\/\d{2})<\/a>/gi))
        add(m[2]!, m[1]!, "DeepSeek", null, m[2]!.slice(-10).replaceAll("/", "-") + "T00:00:00Z");
      break;
    case "api.github.com":
      for (const r of JSON.parse(body))
        if (!r.fork) add(r.full_name, r.html_url, r.description || "", r.owner?.login, r.created_at);
      break;
    case "iclr.cc":
      for (const r of JSON.parse(body).results) {
        if (!/^Accept/i.test(r.decision)) continue;
        add(
          r.name,
          r.paper_url || r.virtualsite_url,
          "ICLR 2026 · " + r.decision + " · " + r.topic,
          r.authors
            ?.slice(0, 4)
            .map((a: { fullname: string }) => a.fullname)
            .join(", "),
        );
      }
      break;
    case "proceedings.mlr.press":
      for (const row of body.split('<div class="paper">').slice(1)) {
        const title = /<p class="title">([\s\S]*?)<\/p>/.exec(row)?.[1];
        const url = /href="([^"]+)">abs</.exec(row)?.[1];
        if (title && url)
          add(title, url, "ICML 2026 · PMLR 306", clean(/class="authors">([^<]+)/.exec(row)?.[1] || ""));
      }
      break;
    case "openaccess.thecvf.com":
      for (const m of body.matchAll(/class="ptitle">\s*<br>\s*<a href="([^"]+)">([^<]+)<\/a>/gi))
        add(m[2]!, m[1]!, "CVPR 2026 · CVF Open Access");
      break;
    case "www.anthropic.com":
      for (const m of body.matchAll(/<a\b[^>]*href="(\/research\/[\w-]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const text = clean(m[2]!);
        if (text.length > 10) add(text, m[1]!);
      }
  }
  if (!out.size) throw Error("目录未解析出条目，请检查来源结构");
  return [...out.values()];
}

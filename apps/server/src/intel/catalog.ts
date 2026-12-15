import { sources, conferences } from "../../../../packages/research-library/src/intake.ts";
export const catalogs = new Set(sources.filter((s) => s.adapter === "web_index").map((s) => s.target));
export type Link = {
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
export function parseCatalog(target: string, body: string, edition?: Edition): Link[] {
  const out = new Map<string, Link>();
  const site = new URL(target);
  const year = edition?.year ?? /(?:iclr-|CVPR)(\d{4})/i.exec(target)?.[1];
  if (conferences.some((c) => new URL(c.target).hostname === site.hostname) && !year)
    throw Error("目录缺少会议年份");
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
      const data = JSON.parse(body);
      if (data.count === 0 && Array.isArray(data.results) && data.results.length === 0) return [];
      // Older programmes also list separate oral sessions for the same poster.
      const papers = new Set<string>();
      const sessions = new Map<string, Parameters<typeof add>>();
      for (const r of data.results) {
        if (typeof r.name !== "string") continue;
        // The 2021 programme stored OpenReview forums in paper_pdf_url and had no group URL.
        const legacy =
          Number(year) === 2021 &&
          r.sourceurl === null &&
          /^(Poster|Oral|Spotlight)$/u.test(r.decision) &&
          /^https:\/\/openreview\.net\/forum\?id=[\w-]+$/u.test(r.paper_pdf_url);
        if (!legacy) {
          if (!/^Accept\b/i.test(r.decision) || !URL.canParse(r.sourceurl)) continue;
          const source = new URL(r.sourceurl);
          if (
            source.origin !== "https://openreview.net" ||
            source.pathname !== "/group" ||
            source.searchParams.get("id") !== `ICLR.cc/${year}/Conference`
          )
            continue;
        }
        const paper = legacy ? r.paper_pdf_url : r.paper_url;
        const title = clean(r.name);
        const entry: Parameters<typeof add> = [
          title,
          paper || r.virtualsite_url,
          "ICLR " + year + " · " + r.decision + " · " + (r.topic ?? ""),
          r.authors
            ?.slice(0, 4)
            .map((a: { fullname: string }) => a.fullname)
            .join(", "),
        ];
        if (paper) {
          papers.add(title);
          add(...entry);
        } else if (r.virtualsite_url) sessions.set(title, entry);
      }
      for (const [title, entry] of sessions) if (!papers.has(title)) add(...entry);
      break;
    case "proceedings.mlr.press":
      for (const row of body.split('<div class="paper">').slice(1)) {
        const title = /<p class="title">([\s\S]*?)<\/p>/.exec(row)?.[1];
        const url = /href="([^"]+)">abs</.exec(row)?.[1];
        if (title && url)
          add(
            title,
            url,
            "ICML " + year + " · PMLR " + site.pathname.split("/")[1],
            clean(/class="authors">([^<]+)/.exec(row)?.[1] || ""),
          );
      }
      break;
    case "openaccess.thecvf.com":
      for (const m of body.matchAll(
        /class=["']ptitle["']>\s*(?:<br\s*\/?>)?\s*<a href=["']([^"']+)["']>([^<]+)<\/a>/gi,
      ))
        add(m[2]!, m[1]!, "CVPR " + year + " · CVF Open Access");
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

export type Edition = { year: number; url: string };
export function editions(target: string, html: string): Edition[] {
  const venue = conferences.find((c) => c.target === target)?.venue;
  const years = new Map<number, string>();
  const add = (year: string, path: string) => years.set(Number(year), new URL(path, target).href);
  if (venue === "ICML") {
    for (const li of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
      const volume = /href=["']\/?(v\d+)\/?["']/i.exec(li[1]!)?.[1];
      const name = clean(li[1]!).replace(/^Volume \d+\s*/i, "");
      const year = /^(?:Proceedings of )?ICML (\d{4})(?: Proceedings)?$/i.exec(name)?.[1];
      if (year && volume) add(year, volume + "/");
    }
  } else if (venue === "CVPR") {
    for (const m of html.matchAll(/href=["']\/?(CVPR(\d{4})(?:\.py)?)["']/gi)) add(m[2]!, m[1]! + "?day=all");
  } else if (venue === "ICLR") {
    for (const m of html.matchAll(/href=["']\/Conferences\/(\d{4})(?:\/index\.html|\/)?["']/gi))
      add(m[1]!, `/static/virtual/data/iclr-${m[1]}-orals-posters.json`);
  }
  return [...years].sort(([a], [b]) => b - a).map(([year, url]) => ({ year, url }));
}

// The conference homepage may already advertise next year before decisions are published.
// Probe the newest listings first, then rotate historical editions independently.
export async function collectEditions(
  target: string,
  cursor: number,
  fetchText: (url: string) => Promise<string>,
  signal?: AbortSignal,
) {
  const index = editions(target, await fetchText(target));
  if (!index.length) throw Error("未找到主会论文目录，将在下次收集时重试");
  const read = async (edition: Edition) => {
    const body = await fetchText(edition.url);
    if (edition.url.includes("CVPR") && !body.includes("ptitle")) {
      const days = [...body.matchAll(/href=["'](CVPR\d{4}(?:\.py)?\?day=\d{4}-\d\d-\d\d)["']/gi)];
      const rows: Link[] = [];
      for (const m of days.slice(0, 7)) {
        if (!m[1]!.startsWith("CVPR" + edition.year)) continue;
        const url = new URL(m[1]!, target).href;
        rows.push(...parseCatalog(url, await fetchText(url), edition));
      }
      if (rows.length) return rows;
    }
    return parseCatalog(edition.url, body, edition);
  };
  const failures: string[] = [];
  const attempt = async (edition: Edition) => {
    try {
      return await read(edition);
    } catch (error) {
      signal?.throwIfAborted();
      failures.push(edition.year + "：" + (error instanceof Error ? error.message : "目录读取失败"));
      return [];
    }
  };
  let latest: Link[] = [];
  let i = 0;
  while (i < Math.min(index.length, 3) && !latest.length) latest = await attempt(index[i++]!);
  const archive = index.slice(i);
  const historic = archive.length ? await attempt(archive[cursor % archive.length]!) : [];
  if (!latest.length && !historic.length) throw Error(failures.join("；") || "主会论文尚未公布");
  return { latest, historic, failures };
}

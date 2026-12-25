import { aaaiRegisteredEditions } from "./aaaiMetadata.ts";
import type { ArchiveAttempt } from "./archiveRetry.ts";
import { sources, conferences } from "../../../../packages/research-library/src/intake.ts";
export const catalogs = new Set(sources.filter((s) => s.adapter === "web_index").map((s) => s.target));
// Existing subscriptions keep their original URL and ID.
catalogs.add("https://api-docs.deepseek.com/news/news261214/");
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
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}
// Preserve explicit bibliographic keywords through the existing excerpt wire format.
export function sourceKeywords(value: unknown) {
  const terms = (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === "string")
    .flatMap(s => s.split(/[,，;；、]/u))
    .map(clean)
    .filter(s => s.length >= 2 && s.length <= 72);
  const line = Array.from(new Set(terms)).join(", ").slice(0, 440);
  return line ? "Keywords: " + line : "";
}

export function parseCatalog(target: string, body: string, edition?: Edition): Link[] {
  const out = new Map<string, Link>();
  const site = new URL(target);
  const year =
    edition?.year ?? /(?:iclr-|CVPR|ICCV|paper_files\/paper\/|proceedings\/|acl-)(\d{4})/i.exec(target)?.[1];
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
    if (!URL.canParse(url, target)) return;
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
    case "seed.bytedance.com":
      for (const m of body.matchAll(
        /<a\b[^>]*href="(\/en\/blog\/[a-z0-9-]+)(?:\?[^"]*)?"[^>]*>([\s\S]*?)<\/a>/gi,
      )) {
        const title = /<img\b[^>]*alt="([^"]+)"/iu.exec(m[2]!)?.[1] ?? clean(m[2]!);
        if (title.length > 8) add(title, m[1]!, "ByteDance Seed · 官方技术博客");
      }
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
          [
            "ICLR " + year,
            r.decision,
            typeof r.award === "string" && r.award.trim() ? "Award: " + r.award.trim().slice(0, 120) : "",
            sourceKeywords(r.keywords ?? r.author_keywords),
            r.topic ? "Topic: " + r.topic : "",
            typeof r.abstract === "string" && r.abstract ? "Abstract: " + r.abstract : "",
          ]
            .filter(Boolean)
            .join(" · "),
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
        add(m[2]!, m[1]!, (site.pathname.includes("ICCV") ? "ICCV " : "CVPR ") + year + " · CVF Open Access");
      break;
    case "proceedings.neurips.cc":
      for (const m of body.matchAll(
        /<a\b[^>]*href=["'](\/paper_files\/paper\/(\d{4})\/hash\/[\da-f]+-Abstract(?:-Conference)?\.html)["'][^>]*>([\s\S]*?)<\/a>\s*(?:<span class="paper-authors">([^<]+)<\/span>)?/gi,
      )) {
        if (m[2] !== String(year)) continue;
        add(m[3]!, m[1]!, "NeurIPS " + year + " · Main Conference", m[4] ? clean(m[4]).slice(0, 400) : null);
      }
      break;
    case "aclanthology.org":
      // Only first-party long and short papers. Drop the volume's front matter (paper 0),
      // Findings, demos, shared tasks, industry, workshops and tutorial abstracts.
      for (const row of body.split(/<div class="d-sm-flex align-items-stretch mb-3">/gu)) {
        const titles = [
          ...row.matchAll(
            /<a\b[^>]*href=["']?(\/(\d{4})\.acl-(long|short)\.[1-9]\d*\/)["']?[^>]*>([\s\S]*?)<\/a>/gi,
          ),
        ];
        // The award icon, authors and abstract must be attached to a single
        // official record. A layout change must not carry a badge to its neighbour.
        const isolated = titles.length === 1 && row.length < 100_000;
        const awards = isolated
          ? [...row.matchAll(/aria-label="([^"]{1,120})"><i class="fas fa-award"/giu)].map(
              (m) => "Award: " + clean(m[1]!),
            )
          : [];
        const abstract = isolated
          ? /class="card-body [^"]*acl-markup-paragraphs">([\s\S]*?)<\/div>/iu.exec(row)?.[1]
          : "";
        const authors = isolated
          ? [...row.matchAll(/<a href=["']?\/people\/[^>]+>([^<]+)<\/a>/giu)]
              .slice(0, 4)
              .map((m) => clean(m[1]!))
              .join(", ")
          : "";
        for (const m of titles) {
          if (m[2] !== String(year)) continue;
          const details = [
            "ACL " + year,
            m[3] === "long" ? "Long Paper" : "Short Paper",
            ...awards,
            abstract ? "Abstract: " + abstract : "",
          ]
            .filter(Boolean)
            .join(" · ");
          add(m[4]!.replace(/<\/?span\b[^>]*>/giu, ""), m[1]!, details, authors || null);
        }
      }
      break;
    case "ijcai.org":
    case "www.ijcai.org":
      for (const section of body.split(/<div class="section_title">/u).slice(1)) {
        if (!/^\s*<h3>\s*Main Track\s*<\/h3>/iu.test(section)) break;
        for (const row of section.split(/<div class="paper_wrapper[^"]*"/u).slice(1)) {
          const paper = /<a class="title" href="(\/proceedings\/(\d{4})\/\d+)">([\s\S]*?)<\/a>/iu.exec(row);
          if (!paper || paper[2] !== String(year)) continue;
          const authors = /<div class="authors">([\s\S]*?)<\/div>/iu.exec(row)?.[1];
          add(paper[3]!, paper[1]!, "IJCAI " + year + " · Main Track", authors ? clean(authors) : null);
        }
      }
      break;
    case "ojs.aaai.org":
      for (const row of body.split('<div class="obj_article_summary">').slice(1)) {
        const paper =
          /<a id="article-(\d+)" href="https:\/\/ojs\.aaai\.org\/index\.php\/AAAI\/article\/view\/\1">([\s\S]*?)<\/a>/iu.exec(
            row,
          );
        const galley =
          /<a class="obj_galley_link pdf" href="https:\/\/ojs\.aaai\.org(\/index\.php\/AAAI\/article\/view\/(\d+)\/\d+)"/iu.exec(
            row,
          );
        if (!paper || !galley || paper[1] !== galley[2]) continue;
        const author = /<div class="authors">([\s\S]*?)<\/div>/iu.exec(row)?.[1];
        add(paper[2]!, galley[1]!, "AAAI " + year + " · Technical Track", author ? clean(author) : null);
      }
      break;
    case "www.anthropic.com": {
      // The official engineering index now hosts its own card links under
      // /research/. Accept those only from the labelled card list, never
      // unrelated research navigation links on a mixed Engineering page.
      const engineering = site.pathname.replace(/\/$/u, "") === "/engineering";
      const engineeringIndex = engineering && /<title[^>]*>\s*Engineering\b/iu.test(body);
      for (const m of body.matchAll(
        /<a\b[^>]*href=["'](?:https:\/\/www\.anthropic\.com)?(\/(engineering|research)\/[\w-]+\/?)(?:\?[^"']*)?["'][^>]*>([\s\S]*?)<\/a>/gi,
      )) {
        const card = /_metaTitleLink["'\s]/iu.test(m[0]!.split(">")[0] ?? "");
        if (site.pathname.replace(/\/$/u, "") !== "/" + m[2] && !(engineeringIndex && card)) continue;
        const text = clean(m[3]!);
        if (text.length > 4 && !/^read more$/iu.test(text)) add(text, m[1]!);
      }
      break;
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
  } else if (venue === "CVPR" || venue === "ICCV") {
    for (const m of html.matchAll(/href=["']\/?((?:CVPR|ICCV)(\d{4})(?:\.py)?)["']/gi))
      if (m[1]!.startsWith(venue)) add(m[2]!, m[1]! + "?day=all");
  } else if (venue === "NeurIPS") {
    for (const m of html.matchAll(
      /href=["'](\/paper_files\/paper\/(\d{4})(?:\/vol\d+-main-conference)?)["'][^>]*>([^<]+)<\/a>/gi,
    )) {
      if (
        !/^Advances in Neural Information Processing Systems \d+(?: Main Conference)?$/iu.test(clean(m[3]!))
      )
        continue;
      if (!years.has(Number(m[2])) || m[1]!.includes("main-conference")) add(m[2]!, m[1]!);
    }
  } else if (venue === "ACL") {
    for (const m of html.matchAll(/href=["']?(\/events\/acl-(\d{4})\/)["']?(?=[\s>])/gi)) add(m[2]!, m[1]!);
  } else if (venue === "IJCAI") {
    for (const m of html.matchAll(/href=["'](\/proceedings\/(\d{4})\/)["']/gi)) add(m[2]!, m[1]!);
  } else if (venue === "AAAI") {
    return [
      ...html.matchAll(
        /<a class="title" href="(https:\/\/ojs\.aaai\.org\/index\.php\/AAAI\/issue\/view\/\d+)">\s*AAAI-(\d{2}) Technical Tracks?\s*\d*\s*<\/a>/giu,
      ),
    ]
      .map((m) => ({ year: 2000 + Number(m[2]), url: m[1]! }))
      .sort((a, b) => b.year - a.year);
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
  retry?: ArchiveAttempt,
) {
  const venue = conferences.find((c) => c.target === target)?.venue;
  let home: string;
  try {
    home = await fetchText(target);
  } catch (error) {
    signal?.throwIfAborted();
    if (venue !== "AAAI") throw error;
    return aaaiRegisteredEditions(cursor, fetchText, signal);
  }
  let index = editions(target, home);
  const failures: string[] = [];
  const volumes = new Map<number, Edition[]>();
  let rotation = cursor;
  if (venue === "AAAI") {
    // AAAI publishes many separately paginated technical volumes per year.
    // Follow the official pagination, rotating issues and older archive pages.
    const pagination = /(\d+)-(\d+) of (\d+)/u.exec(home);
    const pages = pagination
      ? Math.ceil(Number(pagination[3]) / Math.max(1, Number(pagination[2]) - Number(pagination[1]) + 1))
      : 1;
    if (pages > 1) {
      const phase = cursor % (pages - 1);
      const page = 2 + phase;
      // Each recurring set of directory pages advances by one complete slot
      // on its next visit, even when page, year and volume counts share factors.
      rotation = Math.floor(cursor / (pages - 1)) + phase;
      for (const n of new Set([2, page])) {
        try {
          index.push(...editions(target, await fetchText(target + "/" + n)));
        } catch (error) {
          signal?.throwIfAborted();
          failures.push("AAAI 目录第 " + n + " 页读取失败");
        }
      }
    }
    // A directory page may have shifted after a new conference was published.
    // Retry only the numeric issue ID recorded from the official listing.
    if (retry?.preferredYear && retry.preferredIssue && /^\d{1,16}$/u.test(retry.preferredIssue)) {
      const url = new URL("view/" + retry.preferredIssue, target).href;
      index = [{ year: retry.preferredYear, url }, ...index.filter((item) => item.url !== url)];
    }
    for (const issue of index) {
      const group = volumes.get(issue.year) ?? [];
      if (!group.some((it) => it.url === issue.url)) group.push(issue);
      volumes.set(issue.year, group);
    }
    index = [...volumes].sort(([a], [b]) => b - a).map(([, group]) => group[0]!);
  }
  if (!index.length && venue === "AAAI") return aaaiRegisteredEditions(cursor, fetchText, signal);
  if (!index.length) throw Error("未找到主会论文目录，将在下次收集时重试");
  const read = async (edition: Edition) => {
    const body = await fetchText(edition.url);
    if ((venue === "CVPR" || venue === "ICCV") && !body.includes("ptitle")) {
      const days = [...body.matchAll(/href=["']((?:CVPR|ICCV)\d{4}(?:\.py)?\?day=\d{4}-\d\d-\d\d)["']/gi)];
      const rows: Link[] = [];
      for (const m of days.slice(0, 7)) {
        if (!m[1]!.startsWith(venue + edition.year)) continue;
        const url = new URL(m[1]!, target).href;
        rows.push(...parseCatalog(url, await fetchText(url), edition));
      }
      if (rows.length) return rows;
    }
    return parseCatalog(edition.url, body, edition);
  };
  const attempt = async (year: Edition, visit: number) => {
    const group = volumes.get(year.year);
    const preferred = retry?.preferredIssue && retry.preferredYear === year.year;
    const edition = group && !preferred ? group[visit % group.length]! : year;
    const issue = group ? /\/issue\/view\/(\d{1,16})$/u.exec(edition.url)?.[1] : undefined;
    try {
      const result = await read(edition);
      if (result.length) retry?.record(edition.year, true, issue);
      else if (issue) throw Error("技术卷未返回可核验的论文");
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      retry?.record(edition.year, false, issue);
      failures.push(edition.year + "：" + (error instanceof Error ? error.message : "目录读取失败"));
      return [];
    }
  };
  let latest: Link[] = [];
  let i = 0;
  while (i < Math.min(index.length, 3) && !latest.length) latest = await attempt(index[i++]!, rotation);
  const archive = index.slice(i);
  const preferred = archive.find((edition) => edition.year === retry?.preferredYear);
  // A particular historical year is selected only once per archive cycle.
  // Use its visit count for the volume, not the global year-selection cursor.
  const historic = archive.length
    ? await attempt(preferred ?? archive[rotation % archive.length]!, Math.floor(rotation / archive.length))
    : [];
  if (!latest.length && !historic.length && venue === "AAAI")
    return aaaiRegisteredEditions(cursor, fetchText, signal);
  if (!latest.length && !historic.length) throw Error(failures.join("；") || "主会论文尚未公布");
  return { latest, historic, failures };
}

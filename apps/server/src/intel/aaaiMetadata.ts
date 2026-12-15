import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Link } from "./catalog.ts";

// Crossref is the DOI registration source, independent of the OJS archive UI.
// Restrict this to the journal's ISSN, exact publication and publisher PDF links.
const works = "https://api.crossref.org/journals/2374-3468/works";
const metadata = z.object({
  title: z.array(z.string()).min(1),
  "container-title": z.array(z.string()),
  DOI: z.string(),
  author: z.array(z.object({ given: z.string().optional(), family: z.string().optional() })).optional(),
  link: z.array(z.object({ URL: z.string(), "content-type": z.string().optional() })),
  published: z.object({ "date-parts": z.array(z.array(z.number())) }),
  abstract: z.string().optional(),
});
function plain(value: string) {
  return value
    .replace(/<[^>]*>/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ")
    .trim();
}
export function aaaiRecords(raw: string, year: number) {
  const root = JSON.parse(raw);
  const rows: Link[] = [];
  if (!Array.isArray(root?.message?.items)) throw Error("AAAI 登记目录格式有变化。");
  for (const item of root.message.items) {
    const parsed = metadata.safeParse(item);
    if (!parsed.success) continue;
    const paper = parsed.data;
    const id = /^10\.1609\/aaai\.v\d+i\d+\.(\d+)$/iu.exec(paper.DOI)?.[1];
    if (
      !id ||
      paper.published["date-parts"][0]?.[0] !== year ||
      !paper["container-title"].includes("Proceedings of the AAAI Conference on Artificial Intelligence")
    )
      continue;
    const title = plain(paper.title[0]!);
    if (
      !title ||
      /^(?:preface|front matter|proceedings of|table of contents|editorial board|AAAI[- ]\d+\s+(?:technical|organization))/iu.test(
        title,
      )
    )
      continue;
    const pdf = paper.link.find(
      (l) =>
        l["content-type"] === "application/pdf" &&
        /^https:\/\/ojs\.aaai\.org\/index\.php\/AAAI\/article\/download\/(\d+)\/\d+$/u.exec(l.URL)?.[1] ===
          id,
    );
    if (!pdf) continue;
    rows.push({
      url: pdf.URL.replace("/download/", "/view/"),
      title: title.slice(0, 400),
      rawExcerpt: [
        "AAAI " + year,
        "Crossref 论文集登记（分轨未核验）",
        paper.DOI,
        plain(paper.abstract ?? ""),
      ]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 6000),
      author:
        paper.author
          ?.slice(0, 4)
          .map((a) => [a.given, a.family].filter(Boolean).join(" "))
          .join(", ") || null,
      publishedAt: null,
    });
  }
  return rows;
}

export async function aaaiRegisteredEditions(
  cursor: number,
  fetchText: (url: string) => Promise<string>,
  signal?: AbortSignal,
) {
  const facets = JSON.parse(await fetchText(works + "?rows=0&facet=published:*"));
  const values = facets?.message?.facets?.published?.values;
  const years = Object.keys(values ?? {})
    .filter((y) => /^\d{4}$/u.test(y) && Number.isSafeInteger(values[y]) && values[y] > 0)
    .map(Number)
    .sort((a, b) => b - a);
  if (!years.length) throw Error("AAAI 官网与 DOI 年份目录暂不可用。");
  const warnings = ["AAAI 官网目录暂不可用，使用 Crossref 出版登记，未核验论文分轨。"];
  const read = async (year: number, page: number) => {
    const offset = 100 * (page % Math.ceil(values[year] / 100));
    const endpoint =
      works +
      "?filter=from-pub-date:" +
      year +
      "-01-01,until-pub-date:" +
      year +
      "-12-31&rows=100&offset=" +
      offset +
      "&sort=published&order=desc&select=DOI,title,link,author,published,abstract,container-title";
    await delay(1100, undefined, { signal });
    return aaaiRecords(await fetchText(endpoint), year);
  };
  const latest = await read(years[0]!, cursor);
  const prior = years.slice(1);
  let historic: Link[] = [];
  if (prior.length) {
    try {
      historic = await read(prior[cursor % prior.length]!, Math.floor(cursor / prior.length));
    } catch (error) {
      signal?.throwIfAborted();
      warnings.push("历史登记暂不可用，将在下次收集时重试。");
    }
  }
  if (!latest.length && !historic.length) throw Error("AAAI 目录未包含可核验的论文及原件链接。");
  return { latest, historic, failures: warnings };
}

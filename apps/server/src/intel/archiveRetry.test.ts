import { expect, it } from "vitest";
import { archiveRun } from "./archiveRetry.ts";
import { collectEditions } from "./catalog.ts";

const base = "https://ojs.aaai.org/index.php/AAAI/";
const target = base + "issue/archive";
const issue = (id: number) =>
  '<a class="title" href="' +
  base +
  "issue/view/" +
  id +
  '">AAAI-' +
  Math.floor(id / 10) +
  " Technical Tracks " +
  (id % 10) +
  "</a>";
const paper = (id: string) =>
  '<div class="obj_article_summary"><a id="article-' +
  id +
  '" href="' +
  base +
  "article/view/" +
  id +
  '">Policy gradient ' +
  id +
  '</a><a class="obj_galley_link pdf" href="' +
  base +
  "article/view/" +
  id +
  '/12">PDF</a></div>';

it("rotates the volumes within every historical year, even when the periods share a divisor", async () => {
  const seen = new Set<string>();
  const ids = [261, 262, 251, 252, 241, 242];
  const read = async (url: string) => {
    if (url === target) return ids.map(issue).join("");
    const id = url.split("/").at(-1)!;
    seen.add(id);
    return paper(id);
  };
  for (let cursor = 0; cursor < 4; cursor++) {
    const { latest, historic } = await collectEditions(target, cursor, read);
    expect(latest[0]?.rawExcerpt).toContain("AAAI 2026");
    expect(historic[0]?.rawExcerpt).toContain("AAAI " + (cursor % 2 === 0 ? 2025 : 2024));
  }
  expect(seen).toEqual(new Set(ids.map(String)));
});

it("advances recurring directory pages independently of the volume and year cycles", async () => {
  const seen = new Set<string>();
  const read = async (url: string) => {
    if (url === target) return "1-2 of 6" + [261, 262].map(issue).join("");
    if (url === target + "/2") return [251, 252].map(issue).join("");
    if (url === target + "/3") return [241, 242].map(issue).join("");
    const id = url.split("/").at(-1)!;
    seen.add(id);
    return paper(id);
  };
  for (let cursor = 0; cursor < 8; cursor++) await collectEditions(target, cursor, read);
  expect(seen).toEqual(new Set(["261", "262", "251", "252", "241", "242"]));
});

it("keeps a failed volume pending when its neighbour succeeds, then retries it after the index moves", async () => {
  const prefs = new Map<string, string>();
  const store = {
    getReadingPreference: (key: string) => prefs.get(key) ?? null,
    setReadingPreference: (key: string, value: string) => {
      prefs.set(key, value);
    },
  };
  const portal = { id: "aaai", target };
  let home = [261, 251, 252].map(issue).join("");
  let blocked = true;
  const seen: string[] = [];
  const read = async (url: string) => {
    if (url === target) return home;
    const id = url.split("/").at(-1)!;
    seen.push(id);
    if (id === "251" && blocked) throw Error("429");
    return paper(id);
  };
  async function run(retry = false) {
    seen.length = 0;
    const batch = archiveRun(store, portal, retry);
    const data = await collectEditions(target, batch.cursor, read, undefined, batch.attempt);
    batch.finish(data.failures);
    return data.failures;
  }
  expect((await run()).join()).toContain("429");
  expect((await run()).join()).toContain("251");
  expect(seen).toEqual(["261", "252"]);
  home = [271, 261, 252, 241].map(issue).join("");
  blocked = false;
  expect(await run(true)).toEqual([]);
  expect(seen).toEqual(["271", "251"]);
  expect(archiveRun(store, portal, true).cursor).toBe(2);
});

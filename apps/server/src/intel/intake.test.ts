import { it, expect } from "vitest";
import { parseCatalog } from "./catalog.ts";
import { storyKey } from "../../../../packages/research-library/src/intelDedupe.ts";
import { focusReason, topicScore } from "../../../../packages/research-library/src/intake.ts";

const profile = {
  currentFocus: [
    { label: "RL / Post-Training", weight: 1 },
    { label: "过去", weight: 1, expiresAt: "2020-01-01" },
  ],
  digestFormat: { strictFocus: true, excludedTopics: ["数据库", "recommender"] },
};
it("requires a current explicit interest, not a conference or an expired topic", () => {
  const item = { title: "New results", matchedFocus: ["RL / Post-Training"] };
  expect(focusReason(item, profile)).toBeNull();
  expect(focusReason({ ...item, matchedFocus: ["过去", "ICML"] }, profile)).toBeTruthy();
  expect(focusReason({ ...item, originalTitle: "Recommender systems" }, profile)).toContain("排除");
  expect(topicScore("GRPO for robot control", profile)).toBe(1);
  expect(topicScore("Benchmarking databases", profile)).toBe(0);
});
it("groups versions and tracking aliases without collapsing unrelated papers", () => {
  const key = (url: string, portalId = "a") => storyKey({ portalId, url, id: "row" });
  expect(key("https://huggingface.co/papers/2612.12345")).toBe(
    key("https://arxiv.org/pdf/2612.12345v3.pdf", "b"),
  );
  expect(key("https://a.test/p?utm_source=a")).toBe(key("https://a.test/p", "c"));
  expect(key("https://a.test/p?id=3")).not.toBe(key("https://a.test/p?id=4"));
});
it("reads decisions from the conference and rejects a broken index", () => {
  const sourceurl = "https://openreview.net/group?id=ICLR.cc/2026/Conference";
  const session = {
    sourceurl,
    name: "Policy training ",
    decision: "Accept (Oral)",
    virtualsite_url: "/virtual/2026/oral/1",
  };
  const rows = parseCatalog(
    "https://iclr.cc/static/virtual/data/iclr-2026-orals-posters.json",
    JSON.stringify({
      results: [
        {
          sourceurl,
          decision: "Accept (Oral)",
          name: "Policy training",
          paper_url: "https://openreview.net/forum?id=abc",
          topic: "RL",
        },
        session,
        { sourceurl, decision: "Reject", name: "Other", paper_url: "https://openreview.net/forum?id=b" },
        ...["ICLR.cc/2026/BlogPosts", "ICLR.cc/2025/Conference", "ICLR.cc/2026/Conference/Workshop"].map(
          (id) => ({ ...session, name: id, sourceurl: "https://openreview.net/group?id=" + id }),
        ),
        { ...session, name: "TMLR", sourceurl: "2026-TMLR-J2C-Spreadsheet" },
        { ...session, name: "Unknown", sourceurl: undefined },
      ],
    }),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.rawExcerpt).toContain("Oral");
  expect(rows[0]?.url).toBe("https://openreview.net/forum?id=abc");
  expect(() => parseCatalog("https://proceedings.mlr.press/v306/", "invalid")).toThrow();
});

it("accepts legacy 2021 ICLR OpenReview forums without trusting unverified modern sessions", () => {
  const row = {
    name: "Learning Energy-Based Models by Diffusion Recovery Likelihood",
    decision: "Poster",
    sourceurl: null,
    paper_pdf_url: "https://openreview.net/forum?id=v_1Soh8QUNc",
  };
  const body = JSON.stringify({
    results: [row, { ...row, decision: "Workshop", paper_pdf_url: "https://openreview.net/forum?id=other" }],
  });
  const target = "https://iclr.cc/static/virtual/data/iclr-2021-orals-posters.json";
  expect(parseCatalog(target, body).map((r) => r.url)).toEqual([row.paper_pdf_url]);
  expect(() => parseCatalog(target.replace("2021", "2027"), body)).toThrow();
});

import { collectEditions, editions } from "./catalog.ts";
import { mergeStory } from "../../../../packages/research-library/src/intelDedupe.ts";

it("discovers main proceedings across years without workshops or guessed volume IDs", () => {
  const root = "https://proceedings.mlr.press/";
  const html =
    '<li><a href="v412"><b>Volume 412</b></a> Proceedings of ICML 2028</li>' +
    '<li><a href="v411">Volume 411</a> Proceedings of ICML 2028 Workshop on RL</li>' +
    '<li><a href="v37">Volume 37</a> ICML 2015 Proceedings</li>';
  expect(editions(root, html)).toEqual([
    { year: 2028, url: root + "v412/" },
    { year: 2015, url: root + "v37/" },
  ]);
  expect(
    editions("https://openaccess.thecvf.com/", '<a href="CVPR2028_workshops"></a><a href="CVPR2019.py"></a>'),
  ).toEqual([{ year: 2019, url: "https://openaccess.thecvf.com/CVPR2019.py?day=all" }]);
});

it("keeps published ICLR papers until the new programme has accepted papers, and rotates archives", async () => {
  const home = "https://iclr.cc/";
  let published = false;
  const load = async (url: string) => {
    if (url === home)
      return [2028, 2027, 2026, 2025].map((y) => '<a href="/Conferences/' + y + '">' + y + "</a>").join("");
    const year = url.match(/iclr-(\d+)/)![1];
    return JSON.stringify({
      count: year === "2028" && !published ? 0 : 1,
      results:
        year === "2028" && !published
          ? []
          : [
              {
                name: "Test " + year,
                decision: "Accept: poster",
                sourceurl: "https://openreview.net/group?id=ICLR.cc/" + year + "/Conference",
                paper_url: "https://openreview.net/forum?id=" + year,
              },
            ],
    });
  };
  const first = await collectEditions(home, 0, load);
  expect(first.latest[0]?.rawExcerpt).toContain("ICLR 2027");
  expect(first.historic[0]?.rawExcerpt).toContain("ICLR 2026");
  expect((await collectEditions(home, 1, load)).historic[0]?.rawExcerpt).toContain("ICLR 2025");
  published = true;
  expect((await collectEditions(home, 0, load)).latest[0]?.rawExcerpt).toContain("ICLR 2028");
});

it("never displays blocked content from an otherwise eligible merged story", () => {
  const first = {
    id: "english",
    title: "Research",
    digestBullets: [],
    filteredOut: false,
    dismissed: false,
    matchedFocus: ["RL"],
    fetchedAt: "2026",
    savedEntryId: null,
  };
  const second = {
    ...first,
    id: "chinese",
    title: "排除词",
    digestBullets: ["摘要"],
    filteredOut: true,
    dismissed: true,
    savedEntryId: "local",
  };
  expect(mergeStory([first, second])).toMatchObject({
    id: first.id,
    title: "Research",
    savedEntryId: "local",
    dismissed: true,
    filteredOut: false,
  });
});

it("supports day-by-day CVPR archives without importing workshops", async () => {
  const root = "https://openaccess.thecvf.com/";
  const result = await collectEditions(root, 0, async (url) => {
    if (url === root) return '<a href="CVPR2020.py">Main Conference</a>';
    if (url.endsWith("day=all"))
      return '<a href="CVPR2020.py?day=2020-06-16">Day 1</a><a href="CVPR2020.py?day=2020-06-17">Day 2</a>';
    return (
      '<dt class="ptitle"><br><a href="content_CVPR_2020/html/demo' +
      url.slice(-2) +
      '.html">A paper</a></dt>'
    );
  });
  expect(result.latest.map((r) => r.url)).toEqual([
    root + "content_CVPR_2020/html/demo16.html",
    root + "content_CVPR_2020/html/demo17.html",
  ]);
});

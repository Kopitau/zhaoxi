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

import { aaaiRecords } from "./aaaiMetadata.ts";
import { proceedingsPdfUrl } from "./paperLinks.ts";
import {
  ccfA,
  conferences,
  matchedTopicLabels,
  selectBriefItems,
} from "../../../../packages/research-library/src/intake.ts";

it("covers the CCF AI A directory while keeping ICLR separate", () => {
  expect([...ccfA].sort()).toEqual(["AAAI", "ACL", "CVPR", "ICCV", "ICML", "IJCAI", "NeurIPS"].sort());
  expect(new Set(conferences.map((c) => c.venue))).toEqual(new Set([...ccfA, "ICLR"]));
  expect(ccfA.has("ICLR")).toBe(false);
});
it("uses the main NeurIPS volume even when the default year page is Creative AI", () => {
  const home = "https://proceedings.neurips.cc/";
  const volumes = editions(
    home,
    `
    <a href="/paper_files/paper/2029/vol42-main-conference">Advances in Neural Information Processing Systems 42 Main Conference </a>
    <a href="/paper_files/paper/2029">Advances in Neural Information Processing Systems 42 Creative AI</a>
    <a href="/paper_files/paper/2028">Advances in Neural Information Processing Systems 41</a>
  `,
  );
  expect(volumes.map((e) => e.year)).toEqual([2029, 2028]);
  expect(volumes[0]!.url).toContain("vol42-main-conference");
  const rows = parseCatalog(
    volumes[0]!.url,
    `
    <a title="paper title" href="/paper_files/paper/2029/hash/abcdef-Abstract-Conference.html">Main RL paper</a>
    <a title="paper title" href="/paper_files/paper/2028/hash/abcdef-Abstract-Conference.html">Wrong year</a>
    <a title="paper title" href="/paper_files/paper/2029/hash/abcd-Abstract-Datasets_and_Benchmarks_Track.html">Other track</a>
    <a title="paper title" href="/paper_files/paper/2029/hash/abcd-Abstract-Creative_AI_Track.html">Other track</a>
  `,
  );
  expect(rows.map((r) => r.title)).toEqual(["Main RL paper"]);
  expect(proceedingsPdfUrl(new URL(rows[0]!.url))).toBe(
    home + "paper_files/paper/2029/file/abcdef-Paper-Conference.pdf",
  );
});

it("allows ACL long and short papers, rejecting front matter, parallel tracks and inexact years", () => {
  const rows = parseCatalog(
    "https://aclanthology.org/events/acl-2029/",
    `
    <a class=align-middle href=/2029.acl-long.0/>Proceedings title</a>
    <a class=align-middle href=/2029.acl-long.2/><span class=acl-fixed-case>O</span>ctoTools</a>
    <a href="/2029.acl-short.42/">Short paper</a>
    <a href=/2029.acl-industry.1/>Industry</a>
    <a href=/2029.findings-acl.1/>Findings</a>
    <a href=/2028.acl-long.2/>Other year</a>`,
  );
  expect(rows.map((r) => r.title)).toEqual(["OctoTools", "Short paper"]);
  expect(proceedingsPdfUrl(new URL(rows[1]!.url))).toBe("https://aclanthology.org/2029.acl-short.42.pdf");
});

it("uses main IJCAI proceedings and distinct ICCV archive links", () => {
  const rows = parseCatalog(
    "https://ijcai.org/proceedings/2029/",
    `
    <div class="section_title"><h3>Main Track</h3></div>
    <div class="paper_wrapper paper-row"><a class="title" href="/proceedings/2029/7">Main paper</a></div>
    <div class="section_title"><h3>Survey Track</h3></div>
    <div class="paper_wrapper paper-row"><a class="title" href="/proceedings/2029/8">Survey</a></div>`,
  );
  expect(rows.map((r) => r.title)).toEqual(["Main paper"]);
  expect(proceedingsPdfUrl(new URL(rows[0]!.url))).toBe("https://ijcai.org/proceedings/2029/0007.pdf");
  expect(
    editions(
      "https://openaccess.thecvf.com/menu",
      '<a href="CVPR2029"></a><a href="ICCV2029"></a><a href="ICCV2029_workshops"></a>',
    ),
  ).toEqual([{ year: 2029, url: "https://openaccess.thecvf.com/ICCV2029?day=all" }]);
});

it("reads only technical AAAI issues and matches the PDF galley to its article ID", () => {
  const target = "https://ojs.aaai.org/index.php/AAAI/issue/archive";
  const volumes = editions(
    target,
    `<a class="title" href="https://ojs.aaai.org/index.php/AAAI/issue/view/123">AAAI-29 Technical Tracks 5</a>
    <a class="title" href="https://ojs.aaai.org/index.php/AAAI/issue/view/124">AAAI-29 Student Abstracts</a>`,
  );
  expect(volumes).toHaveLength(1);
  const body = ["7", "9"]
    .map(
      (
        id,
      ) => `<div class="obj_article_summary"><a id="article-${id}" href="https://ojs.aaai.org/index.php/AAAI/article/view/${id}">Research ${id}</a>
    <a class="obj_galley_link pdf" href="https://ojs.aaai.org/index.php/AAAI/article/view/7/12">PDF</a>`,
    )
    .join("");
  const rows = parseCatalog(volumes[0]!.url, body, volumes[0]);
  expect(rows.map((r) => r.title)).toEqual(["Research 7"]);
  expect(proceedingsPdfUrl(new URL(rows[0]!.url))).toBe(
    "https://ojs.aaai.org/index.php/AAAI/article/download/7/12",
  );
});

it("does not guess awards or accept fake PDF links in the AAAI registration fallback", () => {
  const paper = {
    DOI: "10.1609/aaai.v40i1.7",
    title: ["Research"],
    "container-title": ["Proceedings of the AAAI Conference on Artificial Intelligence"],
    link: [
      { URL: "https://ojs.aaai.org/index.php/AAAI/article/download/7/12", "content-type": "application/pdf" },
    ],
    published: { "date-parts": [[2026, 3, 14]] },
  };
  const response = JSON.stringify({
    message: {
      items: [
        paper,
        { ...paper, DOI: "10.1609/aaai.v40i1.99" },
        { ...paper, link: [{ URL: "https://spoof.invalid/7.pdf", "content-type": "application/pdf" }] },
        { ...paper, "container-title": ["Workshop"] },
      ],
    },
  });
  expect(aaaiRecords(response, 2027)).toEqual([]);
  const records = aaaiRecords(response, 2026);
  expect(records).toHaveLength(1);
  expect(records[0]?.rawExcerpt).toContain("分轨未核验");
});

it("understands reinforcement learning and post-training aliases, and caps each brief without losing the inbox", () => {
  const profile = {
    currentFocus: [
      { label: "RL", weight: 1, quota: 1 },
      { label: "后训练", weight: 1 },
      { label: "Agent", weight: 1 },
    ],
    digestFormat: { strictFocus: true },
  };
  expect(matchedTopicLabels("URL landing pages for the world", profile)).toEqual([]);
  expect(matchedTopicLabels("Agentic reinforcement learning with GRPO", profile)).toContain("RL");
  expect(matchedTopicLabels("监督微调与偏好优化", profile)).toContain("后训练");
  const rows = [{ matchedFocus: ["rl", "RL"] }, { matchedFocus: ["RL"] }, { matchedFocus: ["Agent"] }];
  expect(selectBriefItems(rows, profile, 3)).toEqual([rows[0], rows[2]]);
  expect(rows).toHaveLength(3);
});

import { conferenceOf } from "../../../../packages/research-library/src/intake.ts";
import { recentPosts, xFilter, XLoginRequired } from "./xWatchlist.ts";
it("shows official ACL award badges only on the matching paper, not on another track", () => {
  const text = [
    '<div class="d-sm-flex align-items-stretch mb-3"><span aria-label="Outstanding Paper"><i class="fas fa-award"></i></span><a href=/2029.acl-long.1/>Official</a>',
    '<div class="d-sm-flex align-items-stretch mb-3"><a href=/2029.acl-short.3/>Other</a>',
    '<div class="d-sm-flex align-items-stretch mb-3"><span aria-label="Best Paper"><i class="fas fa-award"></i></span><a href=/2029.acl-demo.1/>Different track</a>',
  ].join("");
  const rows = parseCatalog("https://aclanthology.org/events/acl-2029/", text);
  expect(rows.map((r) => r.rawExcerpt)).toEqual([
    "ACL 2029 · Long Paper · Award: Outstanding Paper",
    "ACL 2029 · Short Paper",
  ]);
  expect(
    conferenceOf({ ...rows[0]!, portalName: "ACL 2029", url: "https://spoof.invalid/wrong" }),
  ).toBeNull();
});

it("sends X authorization only to the fixed API host, understands lists and queries, and surfaces missing access", async () => {
  expect(xFilter("list:123")).toEqual({ path: "lists/123/tweets" });
  expect(xFilter("query:reinforcement learning")).toEqual({
    path: "tweets/search/recent",
    query: "reinforcement learning",
  });
  expect(xFilter("@a @b")?.query).toContain("from:a OR from:b");
  expect(xFilter("https://untrusted.example/")).toBeNull();
  await expect(recentPosts("@a", 3, undefined)).rejects.toThrow(XLoginRequired);
  const rows = await recentPosts("@a", 3, "test-value", undefined, async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.x.com");
    expect(url.searchParams.get("max_results")).toBe("10");
    expect(url.href).not.toContain("test-value");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-value");
    expect(init?.redirect).toBe("error");
    return Response.json({
      data: [{ text: "Paper", id: "111", author_id: "22", note_tweet: { text: "A longer public post." } }],
      includes: { users: [{ id: "22", username: "demo" }] },
    });
  });
  expect(rows).toMatchObject([{ url: "https://x.com/demo/status/111", rawExcerpt: "A longer public post." }]);
  await expect(
    recentPosts("list:12", 10, "unit", undefined, async () => Response.json({}, { status: 401 })),
  ).rejects.toThrow(XLoginRequired);
  await expect(
    recentPosts("list:12", 10, "unit", undefined, async () => {
      throw Error("token must not appear");
    }),
  ).rejects.toThrow("无法连接 X 官方接口。");
});

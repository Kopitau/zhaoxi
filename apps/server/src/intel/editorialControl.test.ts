import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { ModelRouter, type CliSpawner } from "@wagent/model-router";
import { openLibraryDatabase, type FetchWebArticleOptions } from "@wagent/research-library/server";
import { exclusionReason, offerLegacyFocus } from "../../../../packages/research-library/src/intake.ts";
import { IntelEngine } from "./intelEngine.ts";
import { ReadingEngine } from "../reading/readingEngine.ts";
import { parsePublicSearch, publicSearchKind } from "./publicSearch.ts";
import { parseCatalog } from "./catalog.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
type FetchHop = NonNullable<FetchWebArticleOptions["requestHop"]>;
function rss(rows: readonly (readonly [string, string?])[], suffix = "") {
  return (
    "<rss><channel>" +
    rows
      .map(
        ([title, excerpt], n) =>
          "<item><title>" +
          title +
          "</title><description>" +
          (excerpt ?? "") +
          "</description><link>https://example.org/" +
          n +
          suffix +
          "</link></item>",
      )
      .join("") +
    "</channel></rss>"
  );
}
function response(body: string, statusCode = 200) {
  return { statusCode, headers: { "content-type": "text/xml" }, body: Buffer.from(body) };
}
function fixture(requestHop: FetchHop, answer?: CliSpawner) {
  const libraryDir = mkdtempSync(path.join(os.tmpdir(), "zx-control-"));
  const db = openLibraryDatabase({ dbPath: path.join(libraryDir, "library.sqlite") });
  const calls = vi.fn<CliSpawner>(
    answer ??
      (async (input) => {
        const rows = JSON.parse(input.stdinText!.split("\n").at(-1)!) as { index: number }[];
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            items: rows.map(({ index }) => ({
              index,
              title: "策略进展",
              digestBullets: ["有效训练"],
              whyItMatters: "强化学习",
              matchedFocus: ["RL / Post-Training"],
            })),
          }),
        };
      }),
  );
  const modelRouter = new ModelRouter({
    env: {},
    config: { failoverOrder: ["agy"] },
    binaryLocator: (key) => (key === "agy" ? "/mock/agy" : null),
    spawner: calls,
  });
  const warmed: string[] = [];
  const fetchOptions: FetchWebArticleOptions = {
    requestHop,
    dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
  };
  const intel = new IntelEngine({
    db,
    modelRouter,
    fetchOptions,
    onItemsRefreshed: (items) => warmed.push(...items.map((item) => item.id)),
  });
  const reading = new ReadingEngine({ db, modelRouter, fetchOptions, libraryDir });
  const source = intel.upsertPortal({
    category: "paper",
    adapter: "rss",
    name: "Example",
    target: "https://example.org/rss",
    maxItems: 30,
    enabled: true,
  });
  cleanup.push(() => {
    reading.close();
    intel.close();
    db.close();
    rmSync(libraryDir, { recursive: true, force: true });
  });
  return { db, calls, warmed, intel, source, reading, modelRouter };
}

it("keeps RL, post-training and agents visible without spending and excludes subjects before every automatic stage", async () => {
  const rejected = [
    "recommender system",
    "recommendation",
    "item recommendations",
    "RecSys",
    "Databases",
    "SQL",
    "推薦系统",
    "推荐算法",
    "数据库",
    "推送算法",
  ];
  const feed = rss([
    ["Post-training methods"],
    ["AI agents"],
    ["GRPO"],
    ["Unrelated"],
    ...rejected.map(
      (name, n) => [n % 2 ? "RL for " + name : "Training", "Policy gradient for " + name] as const,
    ),
  ]);
  const f = fixture(async () => response(feed));
  f.intel.setBackgroundPaused(true);
  const profile = f.db.getIntelProfile();
  expect(profile.currentFocus.find((t) => t.id === "focus-post-training")?.weight).toBe(1);
  expect(profile.currentFocus.find((t) => t.id === "focus-agent")?.weight).toBe(1);
  expect(profile.digestFormat).toMatchObject({
    strictFocus: true,
    blockedSubjects: ["recommendations", "databases"],
  });
  expect(f.intel.getBackgroundStatus().screenBeforeModel).toBe(true);
  const result = await f.intel.refresh();
  expect(result.items.map((i) => i.title).sort()).toEqual(
    ["AI agents", "GRPO", "Post-training methods"].sort(),
  );
  expect(result.brief?.itemIds).toHaveLength(3);
  expect(f.intel.getBackgroundStatus().remaining).toBe(3);
  expect(f.calls).not.toHaveBeenCalled();
  f.intel.setBackgroundPaused(false);
  await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(3));
  expect(f.warmed).toHaveLength(3);
  expect(f.calls).toHaveBeenCalledTimes(1);
  const sent = JSON.parse(f.calls.mock.calls[0]![0].stdinText!.split("\n").at(-1)!);
  expect(sent).toHaveLength(3);
  expect(JSON.stringify(sent)).not.toMatch(/database|recommend|recsys|SQL|推荐|数据库/iu);
});

it("keeps custom title rules distinct and offers a reversible upgrade only for the original r1", () => {
  const f = fixture(async () => response(""));
  const initial = f.db.getIntelProfile();
  const legacy = {
    ...initial,
    currentFocus: initial.currentFocus
      .filter((t) => t.id !== "focus-agent")
      .map((t) => (t.id === "focus-post-training" ? { ...t, weight: 0.9 } : t)),
    digestFormat: {},
  };
  expect(offerLegacyFocus(initial)).toBe(false);
  expect(offerLegacyFocus(legacy)).toBe(true);
  expect(offerLegacyFocus({ ...legacy, revision: 2 })).toBe(false);
  const profile = { ...initial, digestFormat: { excludedTopics: ["database"], blockedSubjects: [] } };
  expect(exclusionReason({ title: "RL", rawExcerpt: "A database for agents" }, profile)).toBeNull();
  expect(exclusionReason({ title: "RL", originalTitle: "Database for agents" }, profile)).toContain("标题");
  expect(exclusionReason({ title: "RL", rawExcerpt: "Item recommendations" }, initial)).toContain("排除主题");
});

it("reapplies category rules to archives and reverses only deterministic filters", async () => {
  const f = fixture(async () => response(rss([["Policy gradient"], ["GRPO"], ["SFT"], ["PPO"]])));
  f.intel.setBackgroundPaused(true);
  await f.intel.refresh();
  const all = f.db.listIntelItems();
  const model = all.find((i) => i.title === "SFT")!;
  const user = all.find((i) => i.title === "PPO")!;
  const first = all.find((i) => i.title === "GRPO")!;
  f.db.upsertIntelItems([
    { ...model, dedupeKey: model.dedupeKey!, filteredOut: true, filterReason: "Rejected by model" },
  ]);
  f.db.updateIntelItemState({ id: user.id, dismissed: true, markOpened: true });
  const edit = (mustExclude: string[]) =>
    f.intel.applyProfilePatch({
      baseRevision: f.db.getIntelProfile().revision,
      patch: {
        summary: "edit",
        upsertCategoryRules: [{ category: "paper", mustInclude: [], mustExclude, customInstruction: "" }],
      },
    });
  edit(["grpo", "policy", "sft", "ppo"]);
  expect(f.intel.listDistinctItems({ limit: 10, offset: 0 })).toEqual([]);
  expect(f.intel.getBootstrap().latestBrief?.itemIds).toEqual([]);
  expect(f.db.getIntelItem(first.id)?.filteredOut).toBe(true);
  edit([]);
  expect(f.db.getIntelItem(first.id)?.filteredOut).toBe(false);
  expect(f.db.getIntelItem(model.id)).toMatchObject({ filteredOut: true, filterReason: "Rejected by model" });
  expect(f.db.getIntelItem(user.id)).toMatchObject({ dismissed: true, openedAt: expect.any(String) });
  f.intel.enqueueItem(first.id);
  expect(f.intel.getBackgroundStatus().remaining).toBe(1);
  f.intel.rollbackProfile(2);
  expect(f.db.getIntelItem(first.id)?.filteredOut).toBe(true);
  expect(f.intel.getBackgroundStatus().remaining).toBe(0);
});

it("archives a portal without deleting historical states or exposing old work on restore", async () => {
  const f = fixture(async () => response(rss([["GRPO"], ["PPO"]])));
  f.intel.setBackgroundPaused(true);
  await f.intel.refresh();
  const first = f.db.listIntelItems()[0]!;
  const note = f.db.saveEntry({ kind: "note", title: "旧笔记", body: "保留" });
  const kept = f.db.updateIntelItemState({
    id: first.id,
    markOpened: true,
    dismissed: true,
    savedEntryId: note.id,
  });
  expect(f.intel.deletePortal(f.source.id)).toBe(true);
  expect(f.intel.getBackgroundStatus().remaining).toBe(0);
  expect(f.db.listIntelPortals().some((p) => p.id === f.source.id)).toBe(false);
  expect(f.intel.getBootstrap().archivedPortals.map((p) => p.id)).toEqual([f.source.id]);
  expect(f.db.listIntelItems({ includeDismissed: true })).toHaveLength(2);
  expect(f.db.getIntelItem(first.id)).toEqual(kept);
  expect(f.db.getEntry(note.id)).toEqual(note);
  expect(() => f.intel.togglePortal(f.source.id, true)).toThrow(/归档/);
  expect(f.db.restoreIntelPortal(f.source.id)).toMatchObject({ enabled: false, id: f.source.id });
  f.intel.setBackgroundPaused(false);
  await f.intel.refresh();
  expect(f.calls).not.toHaveBeenCalled();
  expect(f.warmed).toEqual([]);
});

it("does not apply an old portal proposal after a manual stop, and preserves user caps", () => {
  const f = fixture(async () => response(""));
  const patch = { summary: "启用来源", togglePortalIds: [{ id: f.source.id, enabled: true }] };
  const msg = f.db.appendIntelDirectorMessage({ role: "assistant", content: "调整", proposedPatch: patch });
  f.intel.togglePortal(f.source.id, false);
  expect(() => f.intel.applyProfilePatch({ baseRevision: 1, messageId: msg.id, patch })).toThrow(/来源设置/);
  expect(f.db.getIntelPortal(f.source.id)?.enabled).toBe(false);
  const next = f.intel.applyProfilePatch({
    baseRevision: 1,
    patch: {
      summary: "按需调整",
      upsertPortals: [
        {
          id: f.source.id,
          name: f.source.name,
          category: f.source.category,
          adapter: f.source.adapter,
          target: f.source.target,
          maxItems: 2,
          intervalMinutes: 720,
        },
      ],
    },
  });
  expect(next.portals.find((p) => p.id === f.source.id)).toMatchObject({
    enabled: false,
    maxItems: 2,
    intervalMinutes: 720,
  });
  const { maxItems, intervalMinutes, ...spec } = next.portals.find((p) => p.id === f.source.id)!;
  f.intel.applyProfilePatch({
    baseRevision: 2,
    patch: { summary: "重命名", upsertPortals: [{ ...spec, name: "edited" }] },
  });
  expect(f.db.getIntelPortal(f.source.id)).toMatchObject({ enabled: false, maxItems, intervalMinutes });
});

it("advances an ordinary feed over previously seen, canonically equivalent URLs", async () => {
  const records: readonly [string][] = Array.from({ length: 1464 }, (_, i) => [
    i < 37 ? "PPO " + i : "Other " + i,
  ]);
  let n = 0;
  const f = fixture(async () => response(rss(records, "?utm_source=day" + n++)));
  f.intel.upsertPortal({ ...f.source, maxItems: 8 });
  f.intel.setBackgroundPaused(true);
  for (const count of [8, 16, 24]) {
    expect((await f.intel.refresh()).fetchedCount).toBe(8);
    expect(f.db.listIntelItems()).toHaveLength(count);
    expect(f.intel.getBackgroundStatus().remaining).toBe(count);
  }
});

it("warns about a partially unavailable archive and retries the selected source only", async () => {
  const requests: string[] = [];
  let fail = true;
  const f = fixture(async ({ url }) => {
    requests.push(url.hostname);
    if (url.pathname === "/")
      return response(
        '<li><a href="v350">Volume 350</a> Proceedings of ICML 2027</li><li><a href="v267">Volume 267</a> Proceedings of ICML 2025</li>',
      );
    if (url.pathname === "/v267/" && fail) return response("missing", 404);
    return response(
      '<div class="paper"><p class="title">RL for tasks</p><a href="https://proceedings.mlr.press' +
        url.pathname +
        'test.html">abs</a></div>',
    );
  });
  f.intel.setBackgroundPaused(true);
  const portal = f.intel.upsertPortal({
    name: "ICML",
    adapter: "web_index",
    target: "https://proceedings.mlr.press/",
    category: "paper",
  });
  const result = await f.intel.refresh({ portalId: portal.id });
  expect(result.ok).toBe(true);
  expect(result.warnings.join("")).toContain("2025");
  expect(f.db.getIntelPortal(portal.id)?.lastError).toBeTruthy();
  expect(new Set(requests)).toEqual(new Set(["proceedings.mlr.press"]));
  fail = false;
  expect((await f.intel.refresh({ portalId: portal.id })).warnings).toEqual([]);
  expect(f.db.getIntelPortal(portal.id)?.lastError).toBeNull();
  await expect(f.intel.refresh({ portalId: "gone" })).rejects.toThrow(/暂停或归档/);
});

it.each(["pause", "dismiss", "exclude"] as const)(
  "rechecks authorization before each translation wave when action is %s",
  async (action) => {
    let interrupt = () => {};
    const f = fixture(
      async () => response(rss([["GRPO"]])),
      async (input) => {
        const rows = JSON.parse(input.stdinText!.split("\n").at(-1)!) as { idx: number }[];
        interrupt();
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            translations: rows.map((r) => ({ idx: r.idx, translation: "正文译文 " + r.idx })),
          }),
        };
      },
    );
    f.intel.setBackgroundPaused(true);
    await f.intel.refresh();
    const first = f.db.listIntelItems()[0]!;
    const doc = f.db.saveEntry({
      kind: "note",
      title: "Article",
      body: Array.from({ length: 12 }, (_, n) => "Paragraph " + n + " still requires translation.").join(
        "\n\n",
      ),
    });
    const item = f.db.updateIntelItemState({ id: first.id, savedEntryId: doc.id });
    interrupt = () => {
      if (action === "pause") f.intel.togglePortal(f.source.id, false);
      else if (action === "dismiss") f.intel.updateItemState({ id: first.id, dismissed: true });
      else
        f.intel.applyProfilePatch({
          baseRevision: 1,
          patch: { summary: "exclude", digestFormatPatch: { excludedTopics: ["GRPO"] } },
        });
    };
    await f.reading.warmupIntelItems([item]);
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(f.intel.getBudgetStatus().used).toBe(1);
    expect(f.reading.getDocumentView(doc.id)?.translatedCount).toBe(8);
    expect(f.db.jobs.restore("intel")).toEqual([]);
    expect(f.reading.getBackgroundStatus().failed).toBe(0);
  },
);

it.each(["en", "bilingual"] as const)(
  "honors an explicit model and %s digest without repeat charging",
  async (language) => {
    const responseText = language === "en" ? "Research on policy learning" : "策略学习 / Policy learning";
    const f = fixture(
      async () => response(rss([["GRPO research"]])),
      async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          items: [
            {
              index: 0,
              title: responseText,
              digestBullets: [responseText],
              whyItMatters: responseText,
              matchedFocus: ["RL / Post-Training"],
            },
          ],
        }),
      }),
    );
    const selected = vi.spyOn(f.modelRouter, "generateJson");
    f.intel.applyProfilePatch({
      baseRevision: 1,
      patch: {
        summary: "Language",
        preferredInstanceId: "agy",
        preferredModel: "test-only",
        digestFormatPatch: { language },
      },
    });
    await f.intel.refresh();
    await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
    expect(selected.mock.calls[0]?.[0]).toMatchObject({ provider: "agy", model: "test-only" });
    expect(f.db.listIntelItems()[0]?.title).toBe(responseText);
    await f.intel.refresh();
    expect(f.calls).toHaveBeenCalledTimes(1);
  },
);

it("distinguishes the engineering and research listings including current cross-linked engineering cards", () => {
  const mixed =
    '<a href="/engineering/post-training">My Technical Blog</a><a href="/research/other">Separate Research</a>';
  expect(parseCatalog("https://www.anthropic.com/engineering", mixed).map((r) => r.title)).toEqual([
    "My Technical Blog",
  ]);
  expect(parseCatalog("https://www.anthropic.com/research", mixed).map((r) => r.title)).toEqual([
    "Separate Research",
  ]);
  const live =
    '<title>Engineering \\ Anthropic</title><article><a class="a_metaTitleLink" href="/research/components-of-agent-memory">Agent memory</a></article>' +
    mixed;
  expect(parseCatalog("https://www.anthropic.com/engineering", live).map((r) => r.title)).toEqual([
    "Agent memory",
    "My Technical Blog",
  ]);
});

it("accepts official public search responses, links to arXiv and never interprets a challenge page as content", () => {
  expect(publicSearchKind("https://api.semanticscholar.org/graph/v1/paper/search?query=ppo")).toBe("scholar");
  expect(publicSearchKind("https://hn.algolia.com/api/v1/search_by_date?query=ppo")).toBe("hn");
  expect(publicSearchKind("https://example.org/api/v1/search_by_date?query=ppo")).toBeNull();
  expect(
    parsePublicSearch(
      "scholar",
      JSON.stringify({
        data: [
          {
            title: "PPO",
            url: "https://www.semanticscholar.org/paper/123",
            externalIds: { ArXiv: "2612.12345" },
          },
          { title: "Other", url: "file:///private" },
        ],
      }),
    ),
  ).toMatchObject([{ url: "https://arxiv.org/abs/2612.12345" }]);
  expect(parsePublicSearch("papers", '<h3><a href="/papers/2612.12345">Training</a></h3>')).toMatchObject([
    { title: "Training" },
  ]);
  expect(
    parsePublicSearch(
      "hn",
      JSON.stringify({ hits: [{ objectID: "42", title: "GRPO", story_text: "Example" }] }),
    ),
  ).toMatchObject([{ url: "https://news.ycombinator.com/item?id=42" }]);
  expect(() => parsePublicSearch("hn", "<html>access denied</html>")).toThrow();
  expect(parsePublicSearch("scholar", '{"data":[],"total":0}')).toEqual([]);
});

function duplicateFeed(link: string) {
  return response(
    "<rss><channel><item><title>Reinforcement learning</title><link>" +
      link +
      "</link><description>GRPO for agents</description></item></channel></rss>",
  );
}

it("propagates a dismissal made during concurrent feed downloads, and restores from any alias", async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let inflight = 0;
  const f = fixture(async ({ url }) => {
    if (url.pathname === "/rss") return duplicateFeed("https://arxiv.org/abs/2612.12345v1");
    inflight++;
    await gate;
    return duplicateFeed(
      url.pathname === "/hf"
        ? "https://huggingface.co/papers/2612.12345"
        : "https://arxiv.org/pdf/2612.12345v2.pdf",
    );
  });
  await f.intel.refresh();
  await vi.waitFor(() => expect(f.warmed).toHaveLength(1));
  const original = f.db.listIntelItems()[0]!;
  const entry = f.db.saveEntry({ kind: "note", title: "笔记", body: "私人笔记" });
  f.intel.updateItemState({ id: original.id, savedEntryId: entry.id, markOpened: true });
  f.intel.togglePortal(f.source.id, false);
  for (const name of ["hf", "pdf"])
    f.intel.upsertPortal({
      name,
      adapter: "rss",
      target: "https://example.org/" + name,
      category: name === "hf" ? "hf" : "paper",
    });
  const collection = f.intel.refresh();
  await vi.waitFor(() => expect(inflight).toBe(2));
  f.intel.updateItemState({ id: original.id, dismissed: true });
  release();
  const result = await collection;
  expect(result).toMatchObject({ fetchedCount: 1, keptCount: 0, filteredCount: 1 });
  expect(result.items).toHaveLength(0);
  expect(result.brief?.itemIds).toEqual([]);
  expect(f.calls).toHaveBeenCalledTimes(1);
  expect(f.intel.getBudgetStatus().used).toBe(1);
  expect(f.warmed).toEqual([original.id]);
  const records = f.db.listIntelItems({ includeDismissed: true });
  expect(records).toHaveLength(3);
  expect(records.every((i) => i.dismissed)).toBe(true);
  const later = records.find((i) => i.portalName === "hf")!;
  f.intel.updateItemState({ id: later.id, dismissed: false });
  expect(f.db.listIntelItems()).toHaveLength(3);
  expect(f.db.getIntelItem(original.id)).toMatchObject({
    openedAt: expect.any(String),
    savedEntryId: entry.id,
  });
  expect(f.db.getIntelItem(later.id)).toMatchObject({ openedAt: null, savedEntryId: null });
  expect(f.intel.listDistinctItems({ limit: 10, offset: 0 })).toHaveLength(1);
  expect(await f.intel.refresh()).toMatchObject({ fetchedCount: 1, keptCount: 1, filteredCount: 0 });
  expect(f.intel.getBudgetStatus().used).toBe(1);
  f.intel.updateItemState({ id: later.id, dismissed: true });
  expect(f.db.listIntelItems()).toHaveLength(0);
  f.intel.updateItemState({ id: original.id, dismissed: false });
  expect(f.db.listIntelItems()).toHaveLength(3);
});

it("charges a concurrently discovered story once when both sources finish before the model", async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const f = fixture(
    async ({ url }) =>
      duplicateFeed(
        url.pathname === "/rss"
          ? "https://example.org/document?utm_campaign=test"
          : "https://example.org/document#provenance",
      ),
    async (input) => {
      await gate;
      const rows = JSON.parse(input.stdinText!.split("\n").at(-1)!) as { index: number }[];
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          items: rows.map((r) => ({
            index: r.index,
            title: "强化学习",
            digestBullets: ["学习结果"],
            whyItMatters: "关注方向",
            matchedFocus: ["RL / Post-Training"],
          })),
        }),
      };
    },
  );
  f.intel.upsertPortal({
    category: "blog",
    adapter: "rss",
    target: "https://example.org/other",
    name: "Alias",
  });
  const first = await f.intel.refresh();
  expect(first).toMatchObject({ fetchedCount: 1, keptCount: 1, filteredCount: 0 });
  expect(f.intel.getBackgroundStatus().remaining).toBe(1);
  expect(f.db.jobs.restore("curate")).toHaveLength(1);
  expect(f.db.listIntelItems()).toHaveLength(2);
  release();
  await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
  expect(f.calls).toHaveBeenCalledTimes(1);
  expect(f.intel.getBudgetStatus().used).toBe(1);
  expect(f.warmed).toHaveLength(1);
  expect(f.intel.getBootstrap().latestBrief?.itemIds).toHaveLength(1);
  await f.intel.backfillUntranslatedItems();
  expect(f.intel.getBudgetStatus().used).toBe(1);
});

it("withdraws every alias queued during a pause without paying when work resumes", async () => {
  const f = fixture(async ({ url }) =>
    duplicateFeed("https://openreview.net/" + (url.pathname === "/rss" ? "forum" : "pdf") + "?id=study"),
  );
  f.intel.setBackgroundPaused(true);
  f.intel.upsertPortal({
    name: "Alias",
    target: "https://example.org/other",
    adapter: "rss",
    category: "paper",
  });
  await f.intel.refresh();
  const id = f.db.jobs.restore("curate")[0]!.target_id;
  const other = f.db.listIntelItems().find((row) => row.id !== id)!;
  f.intel.updateItemState({ id: other.id, dismissed: true });
  f.intel.setBackgroundPaused(false);
  await f.intel.backfillUntranslatedItems();
  expect(f.calls).not.toHaveBeenCalled();
  expect(f.intel.getBudgetStatus().used).toBe(0);
  expect(f.warmed).toEqual([]);
  expect(f.db.jobs.restore("curate")).toEqual([]);
  expect(f.intel.getBootstrap().latestBrief?.itemIds).toEqual([]);
  f.intel.updateItemState({ id: other.id, dismissed: false });
  await f.intel.backfillUntranslatedItems();
  expect(f.calls).toHaveBeenCalledTimes(1);
  expect(f.warmed).toHaveLength(1);
});

it("excludes domain-specific recommendations and databases without blocking a reading suggestion", async () => {
  const f = fixture(async () =>
    response(
      rss([
        ["强化学习优化策略"],
        ["基于强化学习的新闻推荐"],
        ["强化学习推荐框架"],
        ["强化学习的电影推荐"],
        ["RL for Redis and MongoDB"],
        ["Reinforcement Learning for Vector DB"],
        ["面向图书推荐的智能体强化学习"],
        ["推荐阅读：强化学习与后训练"],
        ["GRPO", "用于新闻推荐"],
        ["GRPO for MongoDB"],
        ["RL with VectorDB"],
      ]),
    ),
  );
  f.intel.setBackgroundPaused(true);
  const result = await f.intel.refresh();
  expect(result).toMatchObject({ fetchedCount: 11, keptCount: 2, filteredCount: 9 });
  expect(result.brief?.itemIds).toHaveLength(2);
  f.intel.setBackgroundPaused(false);
  await vi.waitFor(() => expect(f.warmed).toHaveLength(2));
  const sent = JSON.parse(f.calls.mock.calls[0]![0].stdinText!.split("\n").at(-1)!) as { title: string }[];
  expect(sent.map((item) => item.title).sort()).toEqual(
    ["强化学习优化策略", "推荐阅读：强化学习与后训练"].sort(),
  );
});

it("lets the user limit subject exclusions to titles while retaining explicit exclusions and strict matching", async () => {
  const f = fixture(async () =>
    response(
      rss([
        ["Reinforcement learning for agent memory", "We use a vector database for tooling."],
        ["GRPO for MongoDB", "Optimizing queries"],
        ["强化学习推荐框架", "主题"],
        ["后训练实践", "对照实验涉及推荐算法"],
        ["强化学习广告", "数据库"],
      ]),
    ),
  );
  f.intel.setBackgroundPaused(true);
  const base = f.db.getIntelProfile();
  expect(exclusionReason({ title: "强化学习", rawExcerpt: "数据库" }, base)).toContain("排除");
  f.db.applyIntelProfilePatch({
    baseRevision: base.revision,
    patch: {
      summary: "只按标题过滤",
      digestFormatPatch: {
        blockedSubjectsInExcerpt: false,
        excludedTopics: ["广告"],
      },
    },
  });
  const result = await f.intel.refresh();
  expect(result.items.map((i) => i.title).sort()).toEqual(
    ["Reinforcement learning for agent memory", "后训练实践"].sort(),
  );
  expect(result.brief?.itemIds).toHaveLength(2);
  expect(f.calls).not.toHaveBeenCalled();
});

function retryFixture(maxItems: number) {
  const requests: string[] = [];
  let unavailable = true;
  let years = [2026, 2025, 2024];
  const f = fixture(async ({ url }) => {
    requests.push(url.pathname);
    if (url.pathname === "/")
      return response(
        years
          .map(
            (year) =>
              '<li><a href="v' + year + '">Volume ' + year + "</a> Proceedings of ICML " + year + "</li>",
          )
          .join(""),
      );
    if (url.pathname === "/v2025/" && unavailable) return response("rate limited", 429);
    return response(
      '<div class="paper"><p class="title">GRPO for control</p><a href="https://proceedings.mlr.press' +
        url.pathname +
        'test.html">abs</a></div>',
    );
  });
  f.intel.setBackgroundPaused(true);
  f.intel.togglePortal(f.source.id, false);
  const portal = f.intel.upsertPortal({
    name: "ICML",
    target: "https://proceedings.mlr.press/",
    adapter: "web_index",
    category: "paper",
    maxItems,
    intervalMinutes: 15,
  });
  return {
    ...f,
    portal,
    requests,
    recover: (newer = false) => {
      unavailable = false;
      if (newer) years = [2027, ...years];
    },
  };
}

it("retries the failed archive year without consuming the ordinary rotation slot", async () => {
  const f = retryFixture(4);
  const retry = () => f.intel.refresh({ portalId: f.portal.id });
  expect((await retry()).warnings.join("")).toContain("2025");
  expect(f.requests.splice(0)).toEqual(["/", "/v2026/", "/v2025/"]);
  expect((await retry()).warnings.join("")).toContain("2025");
  expect(f.requests.splice(0)).toEqual(["/", "/v2026/", "/v2025/"]);
  f.recover();
  expect((await retry()).warnings).toEqual([]);
  expect(f.requests.splice(0)).toEqual(["/", "/v2026/", "/v2025/"]);
  expect(f.db.getIntelPortal(f.portal.id)?.lastError).toBeNull();
  await retry();
  expect(f.requests.splice(0)).toEqual(["/", "/v2026/", "/v2024/"]);
});

it("rotates automatic collection while a failed edition remains pending and handles a shifted index", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const f = retryFixture(4);
    await f.intel.refresh();
    f.requests.length = 0;
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await f.intel.refresh({ scheduled: true });
    expect(f.requests.splice(0)).toEqual(["/", "/v2026/", "/v2024/"]);
    expect(f.db.getIntelPortal(f.portal.id)?.lastError).toContain("2025");
    f.recover(true);
    const retry = await f.intel.refresh({ portalId: f.portal.id });
    expect(f.requests.splice(0)).toEqual(["/", "/v2027/", "/v2025/"]);
    expect(retry.warnings).toEqual([]);
    expect(f.db.getIntelPortal(f.portal.id)?.lastError).toBeNull();
    expect(f.db.listIntelItems().map((i) => i.portalName)).toContain("ICML 2025");
  } finally {
    vi.useRealTimers();
  }
});

it("allocates even a one-item allowance to the retried edition", async () => {
  const f = retryFixture(1);
  await f.intel.refresh();
  f.recover(true);
  await f.intel.refresh({ portalId: f.portal.id });
  expect(f.db.listIntelItems().map((i) => i.portalName)).toContain("ICML 2025");
});

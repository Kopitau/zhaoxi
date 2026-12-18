import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ModelRouter, type CliSpawner } from "@wagent/model-router";
import { openLibraryDatabase, type FetchWebArticleOptions } from "@wagent/research-library/server";
import { IntelEngine } from "./intelEngine.ts";
import { ReadingEngine } from "../reading/readingEngine.ts";

const model: CliSpawner = async (input) => {
  const prompt = input.stdinText!;
  const rows = JSON.parse(prompt.split("\n").at(-1)!) as Array<{ index: number; idx: number }>;
  const data = prompt.includes('"translations"')
    ? { translations: rows.map(({ idx }) => ({ idx, translation: "这是一段完整译文。" })) }
    : {
        items: rows.map(({ index }) => ({
          index,
          title: "中文标题 " + index,
          digestBullets: ["内容摘要"],
          whyItMatters: "有关研究进展",
          relevanceScore: 0.85,
        })),
      };
  return { exitCode: 0, stdout: JSON.stringify({ result: JSON.stringify(data) }), stderr: "" };
};

function fixture(requestHop: FetchWebArticleOptions["requestHop"], spawner: CliSpawner = model) {
  const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-intel-"));
  const db = openLibraryDatabase({ dbPath: path.join(libraryDir, "library.sqlite") });
  const modelRouter = new ModelRouter({
    env: {},
    config: { failoverOrder: ["agy"] },
    binaryLocator: (name) => (name === "agy" ? "/mock/agy" : null),
    spawner,
  });
  const fetchOptions: FetchWebArticleOptions = {
    dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    requestHop,
  };
  const reading = new ReadingEngine({ db, modelRouter, libraryDir, fetchOptions });
  const intel = new IntelEngine({
    db,
    modelRouter,
    fetchOptions,
    onItemsRefreshed: (items) => {
      void reading.warmupIntelItems(items);
    },
  });
  db.ensureIntelSeeded();
  // The legacy queue scenarios exercise unlimited collection, including
  // unmatched headlines. Fresh-library defaults are covered separately.
  db.applyIntelProfilePatch({
    baseRevision: db.getIntelProfile().revision,
    patch: {
      summary: "Collect all test fixtures",
      digestFormatPatch: { strictFocus: false, blockedSubjects: [] },
    },
  });
  db.setReadingPreference("jobs:screenBeforeModel", "false");
  for (const portal of db.listIntelPortals()) db.toggleIntelPortal(portal.id, false);
  const source = intel.upsertPortal({
    category: "blog",
    adapter: "rss",
    target: "https://example.org/rss",
    name: "测试订阅",
    maxItems: 50,
  });
  return {
    intel,
    db,
    reading,
    source,
    modelRouter,
    fetchOptions,
    close: () => {
      intel.close();
      reading.close();
      db.close();
      fs.rmSync(libraryDir, { recursive: true, force: true });
    },
  };
}

function response(text: string, type = "text/plain") {
  return { statusCode: 200, headers: { "content-type": type }, body: Buffer.from(text) };
}

describe("automatic Chinese curation and document queue", () => {
  it("covers all 303 migrated items, including Chinese summaries without bodies and a legacy excerpt", async () => {
    const urls = new Set<string>();
    const f = fixture(async ({ url }) => {
      urls.add(url.pathname);
      return response(
        "The paper presents the complete experimental results and evaluates reproducible baselines.",
      );
    });
    try {
      const source = f.source;
      const items = f.db.upsertIntelItems(
        Array.from({ length: 303 }, (_, i) => {
          const url = "https://example.org/article/" + i;
          return {
            portalId: source.id,
            portalName: source.name,
            category: source.category,
            dedupeKey: url,
            url,
            title: i < 114 ? "已翻译研究标题 " + i : "Original study " + i,
            author: null,
            publishedAt: null,
            fetchedAt: "2026-01-01T00:00:00.000Z",
            rawExcerpt: "Original source material",
            digestBullets: i < 114 ? ["这是一条中文摘要。"] : [],
            whyItMatters: "相关研究",
            relevanceScore: 80,
            matchedFocus: [],
            filteredOut: false,
            filterReason: null,
          };
        }),
      );
      for (const item of items.slice(0, 33)) {
        const entry = f.db.saveEntry({
          kind: "web",
          url: item.url,
          title: item.title,
          note: "保留手工笔记",
          body: item === items[0] ? "## 原文摘录\n\nlegacy" : "A previously imported complete article.",
        });
        f.db.updateIntelItemState({ id: item.id, markOpened: true, savedEntryId: entry.id });
      }
      f.intel.setBackgroundPaused(true);
      f.reading.setBackgroundPaused(true);
      await f.intel.backfillUntranslatedItems();
      expect(f.intel.getBackgroundStatus().remaining).toBe(189);
      expect(f.reading.getBackgroundStatus().queued).toBe(114);
      expect(urls.size).toBe(0);
      f.intel.setBackgroundPaused(false);
      f.reading.setBackgroundPaused(false);
      await vi.waitFor(
        () => {
          expect(f.intel.getBackgroundStatus().remaining).toBe(0);
          expect(f.reading.getBackgroundStatus().completed).toBe(303);
        },
        { timeout: 15_000 },
      );
      expect(f.reading.getBackgroundStatus().failed).toBe(0);
      expect(urls.size).toBe(271);
      const saved = items.map((it) => f.db.getIntelItem(it.id)!);
      expect(saved.filter((item) => item.openedAt)).toHaveLength(33);
      for (const item of saved) {
        expect(item.title).toMatch(/[\u4e00-\u9fff]/u);
        expect(item.rawExcerpt).toBe("Original source material");
        expect(f.reading.getDocumentView(item.savedEntryId!)!.translatedCount).toBe(1);
      }
      expect(saved[254]?.originalTitle).toBe("Original study 254");
      expect(f.db.getEntry(saved[0]!.savedEntryId!)?.note).toBe("保留手工笔记");
      f.intel.updateItemState({ id: items[0]!.id, markUnread: true });
      expect(f.db.getIntelItem(items[0]!.id)?.openedAt).toBeNull();
    } finally {
      f.close();
    }
  });

  it("keeps all portal results, retries failures without overwriting translations or reading state", async () => {
    let fail = true;
    const feed = Array.from(
      { length: 30 },
      (_, i) =>
        "<item><title>Study " +
        i +
        "</title><link>https://example.org/" +
        i +
        "</link><description>New observation from the study.</description></item>",
    ).join("");
    const f = fixture(
      async ({ url }) =>
        url.pathname === "/rss"
          ? response("<rss>" + feed + "</rss>", "application/xml")
          : response("This is the full research article."),
      async (input) => {
        if (fail) throw new Error("模拟模型暂不可用");
        return model(input);
      },
    );
    try {
      const result = await f.intel.refresh();
      expect(result.fetchedCount).toBe(30);
      await vi.waitFor(() =>
        expect(f.intel.getBackgroundStatus()).toMatchObject({
          failed: 6,
          remaining: 24,
          resumeAt: expect.any(Number),
        }),
      );
      expect(f.db.jobs.restore("curate").filter((job) => job.state === "pending")).toHaveLength(24);
      fail = false;
      f.intel.retryFailed();
      await vi.waitFor(() => expect(f.reading.getBackgroundStatus().completed).toBe(30));
      const item = f.db.listIntelItems()[0]!;
      expect(item.relevanceScore).toBe(85);
      expect(item.title).toContain("中文标题");
      expect(item.savedEntryId).toBeTruthy();
      expect(item.openedAt).toBeNull();
      const opened = await f.reading.openIntelInDeepRead(item.id);
      expect(opened.item.openedAt).toBeTruthy();
      fail = true;
      await f.intel.refresh();
      expect(f.db.getIntelItem(item.id)?.title).toBe(item.title);
      expect(f.db.getIntelItem(item.id)?.openedAt).toBe(opened.item.openedAt);
      expect(f.db.listEntries().total).toBe(30);
      expect(f.intel.getBackgroundStatus().failed).toBe(0);
    } finally {
      f.close();
    }
  });

  it("suspends an active translation, then resumes the same item", async () => {
    let first = true;
    let aborted = false;
    const f = fixture(
      async ({ url }) =>
        url.pathname === "/rss"
          ? response("<rss><item><title>A study</title><link>https://example.org/article</link></item></rss>")
          : response("The actual paper body goes here."),
      async (input) => {
        if (!first) return model(input);
        first = false;
        return new Promise((_, reject) =>
          input.signal!.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(input.signal!.reason);
            },
            { once: true },
          ),
        );
      },
    );
    try {
      await f.intel.refresh();
      expect(f.intel.getBackgroundStatus().running).toBe(true);
      f.intel.setBackgroundPaused(true);
      expect(aborted).toBe(true);
      expect(f.intel.getBackgroundStatus().remaining).toBe(1);
      f.intel.setBackgroundPaused(false);
      await vi.waitFor(() => expect(f.reading.getBackgroundStatus().completed).toBe(1));
      expect(f.intel.getBackgroundStatus()).toMatchObject({ failed: 0, remaining: 0, completed: 1 });
    } finally {
      f.close();
    }
  });

  it("deduplicates legacy feed aliases before translation or refresh without resetting read state or resurrecting deleted material", async () => {
    let downloads = 0;
    const calls = vi.fn<CliSpawner>(model);
    const f = fixture(async ({ url }) => {
      if (url.pathname === "/rss") {
        return response(
          "<rss><item><title>Original research paper</title><link>https://example.org/doc/?utm_source=mail#top</link></item></rss>",
        );
      }
      downloads++;
      return response("A new full research article.");
    }, calls);
    try {
      const common = {
        portalId: f.source.id,
        portalName: f.source.name,
        category: f.source.category,
        author: null,
        publishedAt: null,
        fetchedAt: "2026-01-01T00:00:00.000Z",
        rawExcerpt: "Original abstract",
        whyItMatters: "相关研究",
        relevanceScore: 80,
        matchedFocus: [],
        filteredOut: false,
        filterReason: null,
      };
      const [raw, translated] = f.db.upsertIntelItems([
        {
          ...common,
          title: "Original research paper",
          digestBullets: [],
          dedupeKey: "legacy",
          url: "https://example.org/doc?utm_campaign=monthly",
        },
        {
          ...common,
          title: "中文研究论文",
          digestBullets: ["中文摘要"],
          dedupeKey: "translated",
          url: "https://example.org/doc",
        },
      ]);
      const linked = f.db.saveEntry({
        title: "Original research paper",
        body: "本论文已有正文。",
        kind: "web",
        url: raw!.url,
      });
      f.db.updateIntelItemState({ id: raw!.id, savedEntryId: linked.id, markOpened: true });
      expect(f.intel.listDistinctItems({ limit: 100, offset: 0 })).toMatchObject([
        { id: translated!.id, openedAt: expect.any(String), savedEntryId: linked.id },
      ]);
      await f.intel.backfillUntranslatedItems();
      await vi.waitFor(() => expect(f.reading.getBackgroundStatus().completed).toBe(1));
      await f.intel.refresh();
      expect(f.db.listIntelItems()).toHaveLength(2);
      expect(f.db.getIntelItem(raw!.id)?.openedAt).toBeTruthy();
      expect(f.db.getIntelItem(translated!.id)?.openedAt).toBeNull();
      expect(f.db.getIntelItem(translated!.id)?.title).toBe("中文研究论文");
      expect(calls).not.toHaveBeenCalled();
      f.db.deleteEntry({ id: linked.id, expectedRevision: linked.revision });
      await f.intel.backfillUntranslatedItems();
      await f.intel.refresh();
      expect(f.db.listEntries().total).toBe(0);
      expect(f.reading.getBackgroundStatus().queued).toBe(0);
      expect(downloads).toBe(0);
    } finally {
      f.close();
    }
  });

  it("explicitly retries one failed document when the title and abstract are already Chinese", async () => {
    let requests = 0;
    const calls = vi.fn<CliSpawner>(async (input) => {
      if (++requests === 1) return { exitCode: 1, stdout: "", stderr: "quota exceeded" };
      return model(input);
    });
    const f = fixture(async () => response("This is a full source document for the retry test."), calls);
    try {
      const [item] = f.db.upsertIntelItems([
        {
          portalId: f.source.id,
          portalName: f.source.name,
          category: f.source.category,
          dedupeKey: "retry-one",
          url: "https://example.org/retry-one",
          title: "中文文章",
          originalTitle: "Test article",
          author: null,
          publishedAt: null,
          fetchedAt: "2026-12-12T00:00:00Z",
          rawExcerpt: "Excerpt",
          digestBullets: ["中文摘要"],
          whyItMatters: "值得关注",
          relevanceScore: 1,
          matchedFocus: [],
          filteredOut: false,
          filterReason: null,
        },
      ]);
      f.intel.enqueueItem(item!.id);
      await vi.waitFor(() => expect(f.reading.getBackgroundStatus().failed).toBe(1));
      f.reading.setBackgroundPaused(true);
      f.intel.enqueueItem(item!.id);
      await vi.waitFor(() => expect(f.reading.getBackgroundStatus().queued).toBe(1));
      expect(calls).toHaveBeenCalledTimes(1);
      f.reading.setBackgroundPaused(false);
      await vi.waitFor(() =>
        expect(f.reading.getBackgroundStatus()).toMatchObject({ completed: 1, failed: 0 }),
      );
      f.intel.enqueueItem(item!.id);
      expect(f.reading.getBackgroundStatus().queued).toBe(0);
      expect(calls).toHaveBeenCalledTimes(2);
      expect(f.db.getIntelItem(item!.id)?.openedAt).toBeNull();
    } finally {
      f.close();
    }
  });

  it("never publishes a manual translation as a brief or replaces a legacy issue during backfill", async () => {
    const f = fixture(async () => response("A full article."));
    let reopened: ReturnType<typeof openLibraryDatabase> | undefined;
    let restored: IntelEngine | undefined;
    try {
      f.reading.setBackgroundPaused(true);
      const items = f.db.upsertIntelItems(
        Array.from({ length: 5 }, (_, i) => ({
          portalId: f.source.id,
          portalName: f.source.name,
          category: f.source.category,
          dedupeKey: "old-" + i,
          url: "https://example.org/old/" + i,
          title: "Historical item " + i,
          author: null,
          publishedAt: null,
          fetchedAt: "2026-01-01T00:00:00Z",
          rawExcerpt: "Historical notes",
          digestBullets: [],
          whyItMatters: "",
          relevanceScore: 21,
          matchedFocus: [],
          filteredOut: false,
          filterReason: null,
        })),
      );
      f.intel.enqueueItem(items[0]!.id);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
      expect(f.db.getLatestIntelBrief()).toBeNull();
      const legacy = f.db.saveIntelBrief({
        headline: "用户保留的整期简报",
        overviewBullets: ["原始摘要"],
        profileRevision: 1,
        itemIds: [items[3]!.id, items[1]!.id, items[2]!.id],
        filteredCount: 1,
        modelId: "old",
      });
      f.intel.close();
      f.reading.close();
      f.db.close();
      reopened = openLibraryDatabase({ dbPath: f.db.dbPath });
      restored = new IntelEngine({ db: reopened, modelRouter: f.modelRouter });
      restored.restoreBackgroundJobs();
      restored.enqueueItem(items[1]!.id);
      await vi.waitFor(() => expect(restored!.getBackgroundStatus().completed).toBe(1));
      expect(reopened.getLatestIntelBrief()).toEqual(legacy);
      await restored.backfillUntranslatedItems();
      expect(reopened.getLatestIntelBrief()).toEqual(legacy);
      expect(reopened.getIntelItem(items[3]!.id)?.title).toContain("中文标题");
    } finally {
      restored?.close();
      reopened?.close();
      f.close();
    }
  });

  it("retains the complete collection over restart, then updates one issue in relevance order", async () => {
    const feed = Array.from(
      { length: 5 },
      (_, i) =>
        "<item><title>Study " +
        i +
        "</title><link>https://example.org/rank/" +
        i +
        "</link><description>A finding.</description></item>",
    ).join("");
    let prompt = "";
    const f = fixture(
      async () => response("<rss>" + feed + "</rss>", "application/xml"),
      async (input) => {
        prompt = input.stdinText!;
        const rows = JSON.parse(prompt.split("\n").at(-1)!) as Array<{ title: string; index: number }>;
        const items = rows.map(({ title, index }) => {
          const i = Number(title.split(" ").at(-1));
          return {
            index,
            title: "研究结果 " + i,
            digestBullets: ["发现 " + i],
            whyItMatters: "研究关注点",
            relevanceScore: [31, 95, 95, 18, 100][i],
            filteredOut: i === 4,
            matchedFocus: i === 2 ? ["focus-agent-eval"] : [],
          };
        });
        return { stdout: JSON.stringify({ items }), exitCode: 0, stderr: "" };
      },
    );
    let reopened: ReturnType<typeof openLibraryDatabase> | undefined;
    let restored: IntelEngine | undefined;
    try {
      f.intel.setBackgroundPaused(true);
      f.reading.setBackgroundPaused(true);
      f.db.applyIntelProfilePatch({
        baseRevision: f.db.getIntelProfile().revision,
        patch: { summary: "仅展示前两项", digestFormatPatch: { maxItemsPerRun: 2 } },
      });
      const [ready] = f.db.upsertIntelItems([
        {
          portalId: f.source.id,
          portalName: f.source.name,
          category: f.source.category,
          dedupeKey: "old-ready",
          url: "https://example.org/rank/3",
          title: "已有中文标题",
          originalTitle: "Study 3",
          rawExcerpt: "A finding.",
          author: null,
          publishedAt: null,
          fetchedAt: "2026-01-01T00:00:00Z",
          digestBullets: ["已有摘要"],
          whyItMatters: "相关背景",
          relevanceScore: 18,
          matchedFocus: [],
          filteredOut: false,
          filterReason: null,
        },
      ]);
      const { brief } = await f.intel.refresh();
      expect(brief?.itemIds).toHaveLength(2);
      expect(brief?.itemIds[0]).toBe(ready!.id);
      expect(f.intel.getBackgroundStatus().remaining).toBe(4);
      f.intel.close();
      f.reading.close();
      f.db.close();
      reopened = openLibraryDatabase({ dbPath: f.db.dbPath });
      restored = new IntelEngine({ db: reopened, modelRouter: f.modelRouter });
      restored.restoreBackgroundJobs();
      await vi.waitFor(() => expect(reopened!.getLatestIntelBrief()?.headline).toBe("研究结果 2"));
      const latest = reopened.getLatestIntelBrief()!;
      expect(latest).toMatchObject({ id: brief!.id, generatedAt: brief!.generatedAt, filteredCount: 1 });
      expect(latest.itemIds.map((id) => reopened!.getIntelItem(id)?.title)).toEqual([
        "研究结果 2",
        "研究结果 1",
      ]);
      expect(latest.overviewBullets).toEqual(["发现 2", "研究结果 1 · 发现 1"]);
      expect(prompt).toContain("首条提要直说发现或问题");
      expect(prompt).toContain("不得推断性能");
      await restored.backfillUntranslatedItems();
      expect(reopened.getLatestIntelBrief()).toEqual(latest);
    } finally {
      restored?.close();
      reopened?.close();
      f.close();
    }
  });

  it("only refreshes materially changed titles and excerpts and keeps saved files and annotations intact", async () => {
    const before = {
      title: "Language Models for Evidence Retrieval",
      rawExcerpt:
        "Our research measures reliable citation extraction and compares retrieval errors across multiple languages.",
    };
    const after = {
      title: "Robot Control With Visual Feedback",
      rawExcerpt:
        "This work studies how real time vision guides a robotic arm toward moving targets in unfamiliar environments.",
    };
    const url = "https://example.org/index";
    let feed = { ...before };
    let unavailable = true;
    let otherDownloads = 0;
    const calls = vi.fn<CliSpawner>(async (input) => {
      if (unavailable) return { exitCode: 1, stdout: "", stderr: "quota exceeded" };
      return model(input);
    });
    const fixtureState = fixture(async ({ url: requested }) => {
      if (requested.pathname !== "/rss") otherDownloads++;
      return response(
        "<rss><item><title>" +
          feed.title +
          "</title><link>" +
          url +
          "</link><description><![CDATA[" +
          feed.rawExcerpt +
          "]]></description></item></rss>",
        "application/xml",
      );
    }, calls);
    const { db, source, intel, reading, modelRouter, fetchOptions } = fixtureState;
    let restored: IntelEngine | undefined;
    let reopened: ReturnType<typeof openLibraryDatabase> | undefined;
    try {
      const [item] = db.upsertIntelItems([
        {
          portalId: source.id,
          portalName: source.name,
          category: source.category,
          url,
          dedupeKey: "index",
          title: "中文旧标题",
          originalTitle: before.title,
          rawExcerpt: before.rawExcerpt,
          author: null,
          publishedAt: null,
          fetchedAt: "2026-01-01T00:00:00Z",
          digestBullets: ["旧摘要"],
          whyItMatters: "已有关注理由",
          relevanceScore: 70,
          matchedFocus: [],
          filteredOut: false,
          filterReason: null,
        },
      ]);
      const entry = db.saveEntry({
        kind: "web",
        url,
        title: "我的标题",
        note: "我的笔记",
        body: "A saved original document.",
      });
      const paragraph = reading.getDocumentView(entry.id)!.paragraphs[0]!;
      db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: paragraph.anchor,
        quote: paragraph.original,
        note: "个人重点",
        analysisPatch: { edited: true, translation: "手改译文" },
      });
      const previous = db.updateIntelItemState({ id: item!.id, savedEntryId: entry.id, markOpened: true });
      for (feed of [
        {
          title: before.title.toUpperCase() + "   2026-12-12 · 128 Likes",
          rawExcerpt: "<p>" + before.rawExcerpt + "</p> Downloads: 2.8M. Likes: 80. Updated 2026-12-12",
        },
        { title: after.title, rawExcerpt: before.rawExcerpt + " 点赞 245 下载 1,032" },
        { title: before.title, rawExcerpt: after.rawExcerpt },
        { title: after.title, rawExcerpt: "Short teaser." },
      ])
        await intel.refresh();
      expect(calls).not.toHaveBeenCalled();
      expect(db.getIntelItem(item!.id)).toEqual(previous);
      feed = { ...after };
      await intel.refresh();
      await vi.waitFor(() => expect(intel.getBackgroundStatus().failed).toBe(1));
      expect(db.getIntelItem(item!.id)).toEqual(previous);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0]![0].stdinText).toContain(after.rawExcerpt);
      feed = { ...before };
      await intel.refresh();
      intel.retryFailed();
      expect(intel.getBackgroundStatus().failed).toBe(0);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(db.getIntelItem(item!.id)).toEqual(previous);
      feed = { ...after };
      await intel.refresh();
      await vi.waitFor(() => expect(intel.getBackgroundStatus().failed).toBe(1));
      intel.close();
      reading.close();
      db.close();
      unavailable = false;
      reopened = openLibraryDatabase({ dbPath: db.dbPath });
      restored = new IntelEngine({ db: reopened, modelRouter, fetchOptions });
      restored.restoreBackgroundJobs();
      restored.retryFailed();
      await vi.waitFor(() => expect(restored!.getBackgroundStatus().completed).toBe(1));
      const updated = reopened.getIntelItem(item!.id)!;
      expect(updated).toMatchObject({
        id: item!.id,
        title: "中文标题 0",
        originalTitle: after.title,
        rawExcerpt: after.rawExcerpt,
        savedEntryId: entry.id,
        openedAt: previous.openedAt,
        digestBullets: ["内容摘要"],
      });
      await restored.refresh();
      for (const mustExclude of [["robot"], []]) {
        reopened.applyIntelProfilePatch({
          baseRevision: reopened.getIntelProfile().revision,
          patch: {
            summary: "调整分类规则",
            upsertCategoryRules: [
              {
                category: source.category,
                mustInclude: [],
                mustExclude,
                customInstruction: "",
              },
            ],
          },
        });
        await restored.refresh();
        expect(reopened.getIntelItem(item!.id)).toMatchObject({
          title: updated.title,
          originalTitle: after.title,
          rawExcerpt: after.rawExcerpt,
          digestBullets: updated.digestBullets,
          openedAt: previous.openedAt,
          filteredOut: Boolean(mustExclude.length),
        });
      }
      expect(calls).toHaveBeenCalledTimes(3);
      expect(otherDownloads).toBe(0);
      expect(reopened.getEntry(entry.id)).toEqual(entry);
      expect(reopened.getReadingState(entry.id).paragraphs[0]).toMatchObject({ note: "个人重点" });
      expect(reopened.getReadingState(entry.id).paragraphs[0]?.analysisJson).toContain("手改译文");
      expect(reopened.listIntelItems()).toHaveLength(1);
    } finally {
      restored?.close();
      reopened?.close();
      fixtureState.close();
    }
  });
});

it("strict mode removes off-topic results before full-text download and retains the originals", async () => {
  const f = fixture(async ({ url }) => {
    if (url.pathname !== "/rss") throw Error("unexpected download");
    return response(
      "<rss><item><title>Databases</title><link>https://example.org/db</link></item></rss>",
      "application/xml",
    );
  });
  try {
    const old = f.db.getIntelProfile();
    f.intel.applyProfilePatch({
      baseRevision: old.revision,
      patch: { summary: "测试", digestFormatPatch: { strictFocus: true, excludedTopics: ["databases"] } },
    });
    await f.intel.refresh();
    expect(f.intel.getBackgroundStatus()).toMatchObject({ completed: 0, remaining: 0, failed: 0 });
    expect(f.intel.listDistinctItems({ limit: 5, offset: 0 })).toHaveLength(0);
    expect(f.db.getLatestIntelBrief()?.itemIds).toEqual([]);
    expect(f.db.listIntelItems()[0]?.savedEntryId).toBeNull();
    f.intel.rollbackProfile(old.revision);
    expect(f.intel.listDistinctItems({ limit: 5, offset: 0 })).toHaveLength(1);
  } finally {
    f.close();
  }
});

it("collects current and archival ICML without excluding a custom Chinese topic before curation", async () => {
  const f = fixture(async ({ url }) => {
    if (url.pathname === "/")
      return response(
        '<li><a href="v350">Volume 350</a> Proceedings of ICML 2027</li><li><a href="v267">Volume 267</a> Proceedings of ICML 2025</li>',
        "text/html",
      );
    return response(
      '<div class="paper"><p class="title">Transformers for quantum computing</p><a href="https://proceedings.mlr.press' +
        url.pathname +
        'test.html">abs</a></div>',
      "text/html",
    );
  });
  try {
    f.intel.setBackgroundPaused(true);
    f.intel.togglePortal(f.source.id, false);
    f.intel.upsertPortal({
      category: "paper",
      adapter: "web_index",
      name: "My papers",
      target: "https://proceedings.mlr.press/",
      maxItems: 2,
    });
    f.intel.applyProfilePatch({
      baseRevision: f.db.getIntelProfile().revision,
      patch: {
        summary: "测试",
        replaceFocus: [{ label: "量子计算", weight: 1, id: "quantum", expiresAt: null }],
        digestFormatPatch: { strictFocus: true },
      },
    });
    await f.intel.refresh();
    expect(
      f.db
        .listIntelItems()
        .map((i) => i.portalName)
        .sort(),
    ).toEqual(["ICML 2025", "ICML 2027"]);
    expect(f.intel.listDistinctItems({ limit: 10, offset: 0 })).toHaveLength(0);
    await f.intel.refresh();
    expect(f.db.listIntelItems()).toHaveLength(2);
  } finally {
    f.close();
  }
});
it("does not save a CVPR abstract as full text after PDF failure", async () => {
  const f = fixture(async ({ url }) => {
    if (url.pathname.includes("/papers/")) throw Error("offline");
    return response("Abstract. We present new results. Download PDF");
  });
  try {
    const url = "https://openaccess.thecvf.com/content/CVPR2027/html/demo.html";
    await expect(f.reading.saveUrl({ url })).rejects.toThrow("会议论文 PDF");
    expect(f.db.findEntryByUrl(url)).toBeNull();
  } finally {
    f.close();
  }
});

it("migrates old conference presets once without losing IDs, enabled flags, limits or saved papers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-venue-"));
  const dbPath = path.join(dir, "library.sqlite");
  let db = openLibraryDatabase({ dbPath });
  try {
    db.ensureIntelSeeded();
    const p = db.upsertIntelPortal({
      name: "ICML 2026",
      target: "https://proceedings.mlr.press/v306/",
      adapter: "web_index",
      category: "paper",
      enabled: false,
      maxItems: 7,
    });
    const [item] = db.upsertIntelItems([
      {
        portalName: p.name,
        portalId: p.id,
        category: "paper",
        title: "Published",
        url: "https://proceedings.mlr.press/v306/old.html",
        dedupeKey: "old",
        rawExcerpt: "ICML 2026 · PMLR 306",
        author: null,
        publishedAt: null,
        fetchedAt: "2026-03-01",
        matchedFocus: [],
        whyItMatters: "",
        digestBullets: [],
        relevanceScore: 85,
        filteredOut: false,
        filterReason: null,
      },
    ]);
    db.updateIntelItemState({ id: item!.id, markOpened: true });
    db.close();
    db = openLibraryDatabase({ dbPath });
    db.ensureIntelSeeded();
    expect(db.getIntelPortal(p.id)).toMatchObject({
      enabled: false,
      maxItems: 7,
      target: "https://proceedings.mlr.press/",
    });
    expect(db.getIntelItem(item!.id)).toMatchObject({
      portalName: "ICML 2026",
      openedAt: expect.any(String),
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("visits all four archive years with a single-paper budget", async () => {
  const f = fixture(async ({ url }) => {
    if (url.pathname === "/")
      return response(
        [2028, 2027, 2026, 2025, 2024]
          .map((y) => '<li><a href="v' + y + '">Volume ' + y + "</a> Proceedings of ICML " + y + "</li>")
          .join(""),
        "text/html",
      );
    return response(
      Array.from(
        { length: 10 },
        (_, i) =>
          '<div class="paper"><p class="title">Test ' +
          i +
          '</p><a href="https://proceedings.mlr.press' +
          url.pathname +
          i +
          '.html">abs</a></div>',
      ).join(""),
      "text/html",
    );
  });
  try {
    f.intel.setBackgroundPaused(true);
    f.intel.togglePortal(f.source.id, false);
    f.intel.upsertPortal({
      category: "paper",
      adapter: "web_index",
      name: "ICML",
      target: "https://proceedings.mlr.press/",
      maxItems: 1,
    });
    for (let n = 0; n < 8; n++) await f.intel.refresh();
    const years = f.db.listIntelItems().map((i) => i.portalName);
    expect(years).toHaveLength(8);
    expect(new Set(years).size).toBe(5);
  } finally {
    f.close();
  }
});

it("retries a legacy OpenReview abstract as a PDF on explicit open without deleting the old note", async () => {
  const f = fixture(async ({ url }) => response("pdf bytes", "application/pdf"));
  try {
    const url = "https://openreview.net/forum?id=abc";
    const old = f.db.saveEntry({ kind: "web", title: "Demo", url, body: "Abstract", note: "Keep me" });
    const [item] = f.db.upsertIntelItems([
      {
        portalId: f.source.id,
        portalName: "ICLR 2025",
        category: "paper",
        title: "Demo",
        url,
        dedupeKey: "openreview",
        rawExcerpt: "Demo",
        author: null,
        publishedAt: null,
        fetchedAt: "2026-01-01",
        matchedFocus: [],
        whyItMatters: "",
        digestBullets: [],
        relevanceScore: 90,
        filteredOut: false,
        filterReason: null,
      },
    ]);
    f.db.updateIntelItemState({ id: item!.id, savedEntryId: old.id });
    f.reading.setBackgroundPaused(true);
    const pdf = f.db.saveEntry({ kind: "pdf", title: "full paper", pageCount: 1 });
    const ingest = vi.spyOn(f.reading, "ingestPdfBuffer").mockResolvedValue(pdf);
    const opened = await f.reading.openIntelInDeepRead(item!.id);
    expect(ingest).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://openreview.net/pdf?id=abc" }),
    );
    expect(opened.entry.id).toBe(pdf.id);
    expect(f.db.getEntry(old.id)?.note).toBe("Keep me");
  } finally {
    f.close();
  }
});

it("keeps historical matches through a topic rename and rollback", () => {
  const f = fixture(async () => response(""));
  try {
    const initial = f.db.getIntelProfile();
    const topic = initial.currentFocus[0]!;
    const common = {
      portalId: f.source.id,
      portalName: f.source.name,
      category: f.source.category,
      author: null,
      publishedAt: null,
      fetchedAt: "2026-01-01T00:00:00.000Z",
      rawExcerpt: "Original abstract",
      whyItMatters: "相关研究",
      relevanceScore: 80,
      matchedFocus: [topic.label, "unchanged"],
      filteredOut: false,
      filterReason: null,
    };
    const [item] = f.db.upsertIntelItems([
      {
        ...common,
        title: "已整理",
        digestBullets: ["摘要"],
        dedupeKey: "renamed",
        url: "https://example.org/rename",
      },
    ]);
    f.db.applyIntelProfilePatch({
      baseRevision: initial.revision,
      patch: { summary: "关注主题改名", addFocus: [{ ...topic, label: "强化学习与后训练专题" }] },
    });
    expect(f.db.getIntelItem(item!.id)?.matchedFocus).toEqual(["强化学习与后训练专题", "unchanged"]);
    f.db.rollbackIntelProfile(initial.revision);
    expect(f.db.getIntelItem(item!.id)?.matchedFocus).toEqual([topic.label, "unchanged"]);
  } finally {
    f.close();
  }
});

import { collectPublicSource } from "./intelEngine.ts";
import { portalHealth, recordHealth } from "./portalHealth.ts";
it("starts fresh profiles with sources disabled, preserves explicit changes and bounds retained health history", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-sources-"));
  const dbPath = path.join(dir, "library.sqlite");
  let db = openLibraryDatabase({ dbPath });
  try {
    const rows = db.listIntelPortals();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((p) => p.enabled)).toBe(false);
    const first = db.toggleIntelPortal(rows[0]!.id, true);
    for (let i = 0; i < 95; i++) recordHealth(db, first, "ok", i);
    expect(portalHealth(db, first).history).toHaveLength(90);
    db.close();
    db = openLibraryDatabase({ dbPath });
    expect(
      db
        .listIntelPortals()
        .filter((p) => p.enabled)
        .map((p) => p.id),
    ).toEqual([first.id]);
    expect(portalHealth(db, first).history[0]?.count).toBe(5);
    expect(portalHealth(db, { ...first, target: "https://new.example.org/" }).history).toEqual([]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("distinguishes empty arXiv days from invalid pages, rate limiting and recovery without duplicate entries", async () => {
  const mock = vi.fn<NonNullable<FetchWebArticleOptions["requestHop"]>>();
  mock
    .mockResolvedValueOnce(
      response("<rss version='2.0'><channel><title>arXiv</title></channel></rss>", "application/xml"),
    )
    .mockResolvedValueOnce(response("<html>Not a feed</html>", "text/html"))
    .mockResolvedValueOnce({ statusCode: 429, headers: {}, body: Buffer.alloc(0) })
    .mockResolvedValue(
      response(
        "<rss><channel><item><title>New paper</title><link>https://arxiv.org/abs/2612.12345</link></item></channel></rss>",
        "application/xml",
      ),
    );
  const f = fixture(mock);
  try {
    f.intel.setBackgroundPaused(true);
    f.intel.togglePortal(f.source.id, false);
    const source = f.intel.upsertPortal({
      category: "paper",
      adapter: "rss",
      target: "https://rss.arxiv.org/rss/cs.LG",
      name: "arXiv",
      intervalMinutes: 15,
    });
    expect(
      (await f.intel.refresh({ scheduled: true, skipPortalIds: new Set([source.id]) })).fetchedCount,
    ).toBe(0);
    expect(mock).not.toHaveBeenCalled();
    expect((await f.intel.refresh()).ok).toBe(true);
    expect(portalHealth(f.db, source).history.at(-1)?.state).toBe("empty");
    await f.intel.refresh({ scheduled: true });
    expect(mock).toHaveBeenCalledTimes(1);
    expect((await f.intel.refresh()).ok).toBe(false);
    expect(portalHealth(f.db, source).history.at(-1)?.state).toBe("error");
    expect((await f.intel.refresh()).ok).toBe(false);
    expect(portalHealth(f.db, source).history.at(-1)?.state).toBe("limited");
    await f.intel.refresh({ scheduled: true });
    expect(mock).toHaveBeenCalledTimes(3);
    expect((await f.intel.refresh()).fetchedCount).toBe(1);
    await f.intel.refresh();
    expect(f.db.listIntelItems()).toHaveLength(1);
    expect(f.db.getIntelPortal(source.id)?.lastError).toBeNull();
    expect(portalHealth(f.db, source).history.map((h) => h.state)).toEqual([
      "empty",
      "error",
      "limited",
      "ok",
      "ok",
    ]);
  } finally {
    f.close();
  }
});

it("uses explicit positive and negative interests in the collector without creating local jobs", async () => {
  const f = fixture(async () =>
    response(
      "<rss><channel>" +
        ["Reinforcement learning for agents", "Database GRPO", "Other tool"]
          .map(
            (title, i) =>
              "<item><title>" + title + "</title><link>https://example.org/study" + i + "</link></item>",
          )
          .join("") +
        "</channel></rss>",
      "application/xml",
    ),
  );
  try {
    const profile = f.db.getIntelProfile();
    const result = await collectPublicSource({
      portal: f.source,
      profile: {
        ...profile,
        currentFocus: [{ id: "a", label: "RL", weight: 1, expiresAt: null }],
        digestFormat: { ...profile.digestFormat, strictFocus: true, excludedTopics: ["Database"] },
      },
      options: f.fetchOptions,
    });
    expect(result.rows.map((r) => r.title)).toEqual(["Reinforcement learning for agents"]);
    expect(f.db.listIntelItems()).toEqual([]);
    expect(f.db.jobs.restore("curate")).toEqual([]);
    expect(f.db.getLatestIntelBrief()).toBeNull();
  } finally {
    f.close();
  }
});

it("rechecks exclusions before a paused intake can send a queued headline to the model", async () => {
  const calls = vi.fn<CliSpawner>(model);
  const f = fixture(
    async () =>
      response(
        "<rss><item><title>Database overview</title><link>https://example.org/db</link></item></rss>",
        "application/xml",
      ),
    calls,
  );
  try {
    f.intel.setBackgroundPaused(true);
    await f.intel.refresh();
    expect(f.intel.getBackgroundStatus().remaining).toBe(1);
    f.intel.applyProfilePatch({
      baseRevision: f.db.getIntelProfile().revision,
      patch: { summary: "排除", digestFormatPatch: { excludedTopics: ["database"] } },
    });
    f.intel.setBackgroundPaused(false);
    await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
    expect(calls).not.toHaveBeenCalled();
    expect(f.db.jobs.restore("curate")).toEqual([]);
  } finally {
    f.close();
  }
});

it("does not overwrite a legacy arXiv abstract or its annotations when a PDF is recovered", async () => {
  const f = fixture(async () => response("mock pdf", "application/pdf"));
  try {
    const url = "https://arxiv.org/abs/2612.01234";
    const old = f.db.saveEntry({
      kind: "web",
      title: "Paper",
      url,
      body: "Abstract: example",
      note: "Private note.",
    });
    const original = f.reading.getDocumentView(old.id)!.paragraphs[0]!;
    f.reading.saveManualTranslation({
      entryId: old.id,
      physicalPage: 1,
      anchor: original.anchor,
      quote: original.original,
      note: "私有批注",
      translation: "手工译文",
      highlighted: true,
    });
    const pdf = f.db.saveEntry({ kind: "pdf", title: "Full", pageCount: 1 });
    const ingest = vi.spyOn(f.reading, "ingestPdfBuffer").mockResolvedValue(pdf);
    const result = await f.reading.saveUrl({ url, autoPretranslate: false });
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({ url: "https://arxiv.org/pdf/2612.01234" }));
    expect(result.entry.id).toBe(pdf.id);
    expect(f.db.getEntry(old.id)).toEqual(old);
    expect(f.reading.getDocumentView(old.id)!.paragraphs[0]).toMatchObject({
      translation: "手工译文",
      note: "私有批注",
      highlighted: true,
    });
  } finally {
    f.close();
  }
});

it("reports a recoverable error if only the old abstract is available", async () => {
  const f = fixture(async () => response("Abstract: No full text.", "text/html"));
  try {
    const url = "https://arxiv.org/abs/2612.01234";
    const old = f.db.saveEntry({ kind: "web", title: "Paper", url, body: "Abstract: example", note: "Keep" });
    await expect(f.reading.saveUrl({ url, autoPretranslate: false })).rejects.toThrow("已保留原摘要和笔记");
    expect(f.db.getEntry(old.id)).toEqual(old);
    expect(f.db.listEntries().total).toBe(1);
  } finally {
    f.close();
  }
});

it.each([
  ["https://aclanthology.org/2026.acl-long.1/", "/2026.acl-long.1.pdf"],
  ["https://ijcai.org/proceedings/2026/1", "/proceedings/2026/0001.pdf"],
  [
    "https://ojs.aaai.org/index.php/AAAI/article/view/36958/40920",
    "/index.php/AAAI/article/download/36958/40920",
  ],
  [
    "https://proceedings.neurips.cc/paper_files/paper/2025/hash/abcd-Abstract-Conference.html",
    "/paper_files/paper/2025/file/abcd-Paper-Conference.pdf",
  ],
])("does not write metadata as full text when the official source %s is offline", async (url, pdfPath) => {
  const requests: string[] = [];
  const f = fixture(async ({ url }) => {
    requests.push(url.pathname);
    throw Error("unavailable");
  });
  try {
    await expect(f.reading.saveUrl({ url })).rejects.toThrow("未将摘要作为全文保存");
    expect(requests).toEqual([pdfPath]);
    expect(f.db.findEntryByUrl(url)).toBeNull();
  } finally {
    f.close();
  }
});

it("respects user-selected local screening before curation and declines unrelated expensive calls", async () => {
  const calls = vi.fn<CliSpawner>(model);
  const f = fixture(
    async () =>
      response(
        "<rss>" +
          ["Optimal database keys", "Reinforcement learning on policy", "Teaching with art"]
            .map(
              (title, i) =>
                "<item><title>" + title + "</title><link>https://example.org/" + i + "</link></item>",
            )
            .join("") +
          "</rss>",
        "application/xml",
      ),
    calls,
  );
  try {
    f.reading.setBackgroundPaused(true);
    f.db.setReadingPreference("jobs:screenBeforeModel", "true");
    f.intel.applyProfilePatch({
      baseRevision: f.db.getIntelProfile().revision,
      patch: {
        summary: "本地严格预筛",
        replaceFocus: [{ id: "a", label: "强化学习", weight: 1, expiresAt: null }],
        digestFormatPatch: { strictFocus: true, excludedTopics: ["database"] },
      },
    });
    await f.intel.refresh();
    await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
    expect(calls).toHaveBeenCalledTimes(1);
    const prompt = calls.mock.calls[0]![0].stdinText!;
    expect(prompt).toContain("Reinforcement learning on policy");
    expect(prompt).not.toContain("Teaching with art");
    expect(prompt).not.toContain("Optimal database keys");
    expect(f.db.listIntelItems()).toHaveLength(3);
  } finally {
    f.close();
  }
});

it("keeps unattempted curation jobs pending at zero budget and allows an explicit article request", async () => {
  const calls = vi.fn<CliSpawner>(model);
  const f = fixture(
    async () =>
      response(
        "<rss>" +
          ["Study 1", "Study 2"]
            .map((t, i) => "<item><title>" + t + "</title><link>https://example.org/" + i + "</link></item>")
            .join("") +
          "</rss>",
        "application/xml",
      ),
    calls,
  );
  try {
    f.reading.setBackgroundPaused(true);
    f.db.setReadingPreference("jobs:automaticAiLimit", "0");
    await f.intel.refresh();
    expect(calls).not.toHaveBeenCalled();
    expect(f.intel.getBackgroundStatus()).toMatchObject({ remaining: 2, completed: 0, failed: 0 });
    expect(f.db.jobs.restore("curate").map((r) => r.state)).toEqual(["pending", "pending"]);
    f.intel.enqueueItem(f.db.listIntelItems()[0]!.id);
    await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
    expect(f.intel.getBudgetStatus().used).toBe(0);
    f.db.setReadingPreference("jobs:automaticAiLimit", "1");
    f.intel.budgetChanged();
    await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(2));
    expect(f.intel.getBudgetStatus().used).toBe(1);
    expect(calls).toHaveBeenCalledTimes(2);
  } finally {
    f.close();
  }
});

it("marks a bare X watchlist as needing login without trying an unconfigured service", async () => {
  const spy = vi.fn<NonNullable<FetchWebArticleOptions["requestHop"]>>();
  const f = fixture(spy);
  try {
    f.intel.togglePortal(f.source.id, false);
    const p = f.db.listIntelPortals().find((p) => p.adapter === "x_watchlist")!;
    f.intel.togglePortal(p.id, true);
    await f.intel.refresh();
    expect(f.db.getIntelPortal(p.id)).toMatchObject({
      lastStatus: "needs_login",
      lastError: expect.stringContaining("RSS"),
    });
    expect(spy).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("rejects proposals that were altered, dismissed or created before a manual edit", async () => {
  const patch = {
    summary: "临时调整",
    addFocus: [{ id: "test-user", label: "个人主题", weight: 1, expiresAt: null }],
  };
  const f = fixture(
    async () => response(""),
    async () => ({ exitCode: 0, stdout: JSON.stringify({ reply: "请确认主题", patch }), stderr: "" }),
  );
  try {
    const ask = async () =>
      (await f.intel.sendDirectorMessage({ message: "增加个人主题" })).assistantMessage.id;
    const messageId = await ask();
    expect(f.db.getIntelProfile().revision).toBe(2);
    expect(() =>
      f.intel.applyProfilePatch({
        messageId,
        baseRevision: 2,
        patch: { ...patch, deletePortalIds: [f.source.id] },
      }),
    ).toThrow(/内容发生变化/);
    f.db.ignoreIntelDirectorProposal(messageId);
    expect(() => f.intel.applyProfilePatch({ messageId, baseRevision: 2, patch })).toThrow(/已处理/);
    const pending = await ask();
    f.intel.applyProfilePatch({
      baseRevision: 2,
      patch: { summary: "手动调整", digestFormatPatch: { strictFocus: true } },
    });
    expect(() => f.intel.applyProfilePatch({ messageId: pending, baseRevision: 3, patch })).toThrow(
      /规则已变更/,
    );
    const latest = await ask();
    const applied = f.intel.applyProfilePatch({ messageId: latest, baseRevision: 3, patch });
    expect(applied.updatedMessage?.patchStatus).toBe("applied");
    expect(() => f.intel.applyProfilePatch({ messageId: latest, baseRevision: 4, patch })).toThrow(/已处理/);
    expect(f.db.getIntelPortal(f.source.id)).toBeTruthy();
    expect(f.db.getIntelProfile().revision).toBe(4);
  } finally {
    f.close();
  }
});

it("fills the collection limit after skipping already-known and excluded headlines", async () => {
  const f = fixture(async () =>
    response(
      "<rss><channel>" +
        ["GRPO in databases", "Known GRPO", "Fresh PPO", "New SFT", "Unrelated"]
          .map(
            (title, i) =>
              "<item><title>" + title + "</title><link>https://example.org/study" + i + "</link></item>",
          )
          .join("") +
        "</channel></rss>",
      "application/xml",
    ),
  );
  try {
    const profile = f.db.getIntelProfile();
    const result = await collectPublicSource({
      portal: { ...f.source, maxItems: 2 },
      profile: {
        ...profile,
        currentFocus: [{ id: "a", label: "RL", weight: 1, expiresAt: null }],
        digestFormat: { ...profile.digestFormat, strictFocus: true, excludedTopics: ["Database"] },
      },
      known: new Set(["https://example.org/study1"]),
      options: f.fetchOptions,
    });
    expect(result.rows.map((r) => r.title)).toEqual(["Fresh PPO", "New SFT"]);
  } finally {
    f.close();
  }
});

it.each([
  ["https://huggingface.co/models?sort=trending", "/api/models", "a/b"],
  ["https://huggingface.co/api/datasets?sort=trendingScore", "/api/datasets", "datasets/a/b"],
  ["https://huggingface.co/api/spaces?sort=trendingScore", "/api/spaces", "spaces/a/b"],
])("collects the original HF address %s through its JSON endpoint", async (target, endpoint, href) => {
  const f = fixture(async ({ url }) => {
    expect(url.pathname).toBe(endpoint);
    return response(JSON.stringify([{ id: "a/b", trendingScore: 4 }, { id: "a/.." }]), "application/json");
  });
  try {
    const result = await collectPublicSource({
      portal: { ...f.source, adapter: "hf_trending", category: "hf", target },
      profile: f.db.getIntelProfile(),
      options: f.fetchOptions,
    });
    expect(result.rows).toMatchObject([
      { url: "https://huggingface.co/" + href, rawExcerpt: expect.stringContaining("趋势分 4") },
    ]);
  } finally {
    f.close();
  }
});

it.each([
  "org/repo",
  "https://github.com/org/repo",
  "https://github.com/org/repo/releases/",
  "https://github.com/org/repo/releases.atom",
])("reads releases from %s", async (target) => {
  const f = fixture(async ({ url }) => {
    expect(url.href).toBe("https://github.com/org/repo/releases.atom");
    return response(
      '<feed><entry><title>Version 2</title><link href="https://github.com/org/repo/releases/tag/v2"/></entry></feed>',
      "application/atom+xml",
    );
  });
  try {
    const result = await collectPublicSource({
      portal: { ...f.source, adapter: "github_releases", target },
      profile: f.db.getIntelProfile(),
      options: f.fetchOptions,
    });
    expect(result.rows).toMatchObject([{ url: "https://github.com/org/repo/releases/tag/v2" }]);
  } finally {
    f.close();
  }
});

it.each([
  [403, "HTTP 403"],
  [429, "HTTP 429"],
  [200, "来源返回了网页"],
] as const)(
  "requests PDF on every hop and explains a rejected paper response (%i)",
  async (statusCode, detail) => {
    const seen: Array<string | undefined> = [];
    const f = fixture(async ({ url, accept }) => {
      seen.push(accept);
      if (url.pathname.startsWith("/index.php/")) {
        return { statusCode: 302, headers: { location: "/registered-paper" }, body: Buffer.alloc(0) };
      }
      return { ...response("<html><title>Unavailable</title></html>", "text/html"), statusCode };
    });
    try {
      const ingest = vi.spyOn(f.reading, "ingestPdfBuffer");
      const url = "https://ojs.aaai.org/index.php/AAAI/article/view/38867/42829";
      await expect(f.reading.saveUrl({ url })).rejects.toThrow(detail);
      expect(seen).toEqual(["pdf", "pdf"]);
      expect(ingest).not.toHaveBeenCalled();
      expect(f.db.findEntryByUrl(url)).toBeNull();
    } finally {
      f.close();
    }
  },
);

describe("paper reviews", () => {
  const papers = (source: { id: string; name: string }, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      portalId: source.id,
      portalName: source.name,
      category: "paper" as const,
      dedupeKey: "review-" + i,
      url: null,
      title: "策略优化研究 " + i,
      author: null,
      publishedAt: null,
      fetchedAt: "2026-01-01T00:00:00.000Z",
      rawExcerpt: "Evaluation of training methods " + i,
      digestBullets: ["旧摘要"],
      whyItMatters: "关联研究",
      relevanceScore: 1,
      matchedFocus: [],
      filteredOut: false,
      filterReason: null,
    }));
  const respond = () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      result: JSON.stringify({
        lead: "研究讨论如何优化策略。",
        problem: "如何评估策略？",
        method: "比较不同训练方式。",
        critique: "未取得完整实验数据。",
        ideas: "建议增加独立测试集。",
      }),
    }),
    stderr: "",
  });
  it("requeues old Hydrogen exit failures once as budgeted work without touching other jobs", () => {
    const f = fixture(async () => response(""));
    try {
      const [a, b, c] = f.db.upsertIntelItems(papers(f.source, 3));
      const jobs = f.db.jobs;
      const message = "模型服务暂不可用：agy/gemini-4-hydrogen-high: agy 退出码 1，请检查模型名称、网络与登录状态。";
      jobs.claim("curate", a!.id, { hash: "source", explicit: true });
      jobs.fail("curate", a!.id, message);
      jobs.claim("intel", b!.id);
      jobs.fail("intel", b!.id, message.replace("-high", "-xhigh"));
      jobs.claim("intel", c!.id);
      jobs.fail("intel", c!.id, "HTTP 403");
      expect(jobs.recoverHydrogenJobs()).toBe(2);
      expect(jobs.restore("curate")[0]).toMatchObject({
        state: "pending", source_hash: "source", explicit_retry: 0, error: null,
      });
      expect(jobs.restore("intel").map((row) => row.state)).toEqual(["pending", "failed"]);
      jobs.claim("intel", b!.id);
      jobs.fail("intel", b!.id, message);
      expect(jobs.recoverHydrogenJobs()).toBe(0);
      expect(jobs.restore("intel")[0]?.state).toBe("failed");
    } finally {
      f.close();
    }
  });

  it("refills three parallel reviews without waiting for the slowest or duplicating a paper", async () => {
    const release: Array<() => void> = [];
    const calls: string[] = [];
    const f = fixture(async () => response(""), async (input) => {
      calls.push(input.stdinText!);
      await new Promise<void>((resolve) => release.push(resolve));
      return respond();
    });
    try {
      f.db.upsertIntelItems(papers(f.source, 5));
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(release).toHaveLength(3));
      f.intel.backfillPapers();
      release[1]!();
      await vi.waitFor(() => expect(release).toHaveLength(4));
      release[3]!();
      await vi.waitFor(() => expect(release).toHaveLength(5));
      release.forEach((finish) => finish());
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
      expect(new Set(calls).size).toBe(5);
      expect(f.intel.getBackgroundStatus().completed).toBe(5);
    } finally {
      release.forEach((finish) => finish());
      f.close();
    }
  });

  it("pauses all active reviews, rejects late results and respects the shared budget on resume", async () => {
    const release: Array<() => void> = [];
    let hold = true;
    const f = fixture(async () => response(""), async () => {
      if (hold) await new Promise<void>((resolve) => release.push(resolve));
      return respond();
    });
    try {
      const rows = f.db.upsertIntelItems(papers(f.source, 6));
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(release).toHaveLength(3));
      f.intel.setBackgroundPaused(true);
      hold = false;
      release.forEach((finish) => finish());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rows.every((row) => f.db.getIntelItem(row.id)?.digestBullets[0] === "旧摘要")).toBe(true);
      f.db.setReadingPreference("jobs:automaticAiLimit", "5");
      f.intel.setBackgroundPaused(false);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(2));
      expect(f.intel.getBudgetStatus().used).toBe(5);
      expect(f.intel.getBackgroundStatus()).toMatchObject({ remaining: 4, failed: 0 });
      f.db.setReadingPreference("jobs:automaticAiLimit", "9");
      f.intel.budgetChanged();
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
    } finally {
      release.forEach((finish) => finish());
      f.close();
    }
  });

  it("isolates a malformed review from the other papers", async () => {
    let calls = 0;
    const f = fixture(async () => response(""), async () =>
      ++calls === 1 ? { ...respond(), stdout: "{}" } : respond(),
    );
    try {
      f.db.upsertIntelItems(papers(f.source, 5));
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
      expect(f.intel.getBackgroundStatus()).toMatchObject({ completed: 4, failed: 1 });
    } finally {
      f.close();
    }
  });

  it("regenerates only visible older reviews on opt-in, respecting the daily budget", async () => {
    const text = "逐项核对模型性能和数据来源，说明基线差异。".repeat(10);
    const f = fixture(async () => response("Methods and results. ".repeat(200)), async () => ({
      exitCode: 0, stderr: "", stdout: JSON.stringify({result: JSON.stringify({
        lead: "这是深入解读。", problem: text, method: text, design: text, results: text,
        critique: text, contribution: text, ideas: text,
      })}),
    }));
    try {
      const old = ["中文提要", "研究问题 · 正文选段｜旧问题", "原图核对｜仅文字解读"];
      const rows = f.db.upsertIntelItems(papers(f.source, 3).map((item, i) => ({
        ...item, url: "https://example.org/paper/" + i, digestBullets: old, filteredOut: i === 2,
      })));
      f.db.updateIntelItemState({id: rows[1]!.id, dismissed: true});
      f.db.setReadingPreference("jobs:refreshVisibleReviews063", "true");
      f.db.setReadingPreference("jobs:automaticAiLimit", "0");
      f.intel.restoreBackgroundJobs(true);
      expect(f.intel.getBackgroundStatus().remaining).toBe(1);
      expect(f.db.getIntelItem(rows[0]!.id)?.digestBullets).toEqual(old);
      f.db.setReadingPreference("jobs:automaticAiLimit", "1");
      f.intel.budgetChanged();
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
      expect(f.db.getIntelItem(rows[0]!.id)?.digestBullets.join("")).toMatch(/独立评价 · [0-9]{13}｜/);
      expect(f.db.getIntelItem(rows[1]!.id)?.digestBullets).toEqual(old);
      expect(f.db.getIntelItem(rows[2]!.id)?.digestBullets).toEqual(old);
      f.intel.backfillPapers();
      expect(f.intel.getBackgroundStatus().remaining).toBe(0);
    } finally { f.close(); }
  });

  it("replaces a truncated Qwen teaser with a full article review and preserves long evidence", async () => {
    const sourceText = "Public benchmark and baseline results. ".repeat(95) + "End of source";
    const part = "重点比较模型的性能指标与实验对照。".repeat(12);
    const f = fixture(async ({url}) => {
      expect(url.pathname).toBe("/api/v2/article/");
      return response(JSON.stringify({data:{path:"model-27b", type:"qwen_ai",title:"Model",content:"<article><p>"+sourceText+"</p></article>"}}), "application/json");
    }, async (input) => {
      expect(input.stdinText).toContain("End of source");
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({result: JSON.stringify({
        lead: "新模型的技术解读。", problem: part, method: part, design: part,
        results: part.repeat(4) + "末尾证据。", contribution: part, critique: part, ideas: part,
      })}) };
    });
    try {
      const [row] = f.db.upsertIntelItems([{...papers(f.source,1)[0]!,category:"blog",
        url:"https://qwen.ai/blog?id=model-27b",digestBullets:["发布模型（摘要截断）"]}]);
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
      const bullets = f.db.getIntelItem(row!.id)!.digestBullets;
      expect(bullets[1]).toContain("核心问题 · 文章正文");
      expect(bullets[4]).toContain("末尾证据。");
      f.intel.enqueueItem(row!.id, true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(2));
      f.intel.backfillPapers();
      expect(f.intel.getBackgroundStatus().remaining).toBe(0);
    } finally { f.close(); }
  });

  it("reviews existing papers from paused public feeds without new downloads", async () => {
    const fetch = vi.fn(async () => response(""));
    const f = fixture(fetch, async () => respond());
    try {
      const [item] = f.db.upsertIntelItems([
        { ...papers(f.source, 1)[0]!, url: "https://example.org/paper.pdf" },
      ]);
      f.intel.togglePortal(f.source.id, false);
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().completed).toBe(1));
      expect(f.db.getIntelItem(item!.id)?.digestBullets[1]).toContain("仅据摘录");
      expect(fetch).not.toHaveBeenCalled();
      expect(f.db.getIntelPortal(f.source.id)?.enabled).toBe(false);
    } finally {
      f.close();
    }
  });
  it("keeps the earlier detailed review if no PDF can be retrieved during a visual upgrade", async () => {
    const f = fixture(
      async () => response(""),
      async () => respond(),
    );
    try {
      const original = ["保留已有研究结论。", "研究问题 · 论文正文｜原研究问题", "方法与原理｜原研究方法"];
      const [item] = f.db.upsertIntelItems([{ ...papers(f.source, 1)[0]!, digestBullets: original }]);
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
      expect(f.db.getIntelItem(item!.id)?.digestBullets).toEqual(original);
      expect(f.intel.getBudgetStatus().used).toBe(0);
    } finally {
      f.close();
    }
  });

  it("resumes at the text fallback when the last automatic attempt failed to read images", async () => {
    const review = await import("./paperReview.ts");
    const source = vi.spyOn(review, "publicPaper").mockResolvedValue({
      scope: "paper",
      text: "[p.1] Figure 1: Results",
      images: {
        hash: "test",
        pages: [1],
        text: ["Figure 1: Results"],
        render: async () => [{ page: 1, jpeg: "fixture" }],
      },
    });
    const calls: string[] = [];
    const f = fixture(
      async () => response(""),
      async (input) => {
        calls.push(input.agyVision ? "image" : "text");
        if (input.agyVision) throw Error("Image input unavailable");
        const part = "对照实验和训练过程。".repeat(17);
        const data = {
          lead: "已有结论。",
          problem: part,
          method: part,
          design: part,
          results: part,
          contribution: part,
          critique: part,
          ideas: "建议复核。",
        };
        return { exitCode: 0, stdout: JSON.stringify({ result: JSON.stringify(data) }), stderr: "" };
      },
    );
    try {
      const [item] = f.db.upsertIntelItems(papers(f.source, 1));
      f.db.setReadingPreference("jobs:automaticAiLimit", "1");
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().running).toBe(false));
      expect(calls).toEqual(["image"]);
      f.db.setReadingPreference("jobs:automaticAiLimit", "2");
      f.intel.budgetChanged();
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
      expect(calls).toEqual(["image", "text"]);
      expect(f.db.getIntelItem(item!.id)?.digestBullets.at(-1)).toContain("仅文字解读");
    } finally {
      source.mockRestore();
      f.close();
    }
  });

  it("synthesizes the final figure after pausing at the daily limit without resending earlier batches", async () => {
    const review = await import("./paperReview.ts");
    const pages = Array.from({ length: 37 }, (_, i) => i + 1);
    const source = vi.spyOn(review, "publicPaper").mockResolvedValue({
      scope: "paper",
      text: "[p.1] Figure 1: Overview",
      images: {
        hash: "test",
        pages,
        text: pages.map((n) => "Figure " + n + ": Results"),
        render: async (ids) => ids.map((page) => ({ page, jpeg: "image-" + page })),
      },
    });
    const received: string[] = [];
    let synthesis = "";
    const f = fixture(
      async () => response(""),
      async (input) => {
        if (input.agyVision) {
          const images = input.agyVision.images;
          received.push(...images);
          const visual = images.includes("image-37")
            ? [{ page: 37, ref: "Figure 37", note: "附录中的结果与主要结论不一致。" }]
            : [];
          return { exitCode: 0, stdout: JSON.stringify({ visual }), stderr: "" };
        }
        synthesis = input.stdinText!;
        const part = "对照实验和训练过程。".repeat(17);
        const data = {
          lead: "模型获得提升。",
          problem: part,
          method: part,
          design: part,
          results: part,
          contribution: part,
          critique: part,
          ideas: "建议复现。",
        };
        return { exitCode: 0, stdout: JSON.stringify({ result: JSON.stringify(data) }), stderr: "" };
      },
    );
    try {
      const [item] = f.db.upsertIntelItems(papers(f.source, 1));
      f.db.setReadingPreference("jobs:automaticAiLimit", "1");
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().running).toBe(false));
      expect(received.length).toBeGreaterThan(0);
      expect(received.length).toBeLessThan(pages.length);
      expect(f.db.getIntelItem(item!.id)?.digestBullets).toEqual(["旧摘要"]);
      f.db.setReadingPreference("jobs:automaticAiLimit", "100");
      f.intel.budgetChanged();
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0));
      expect(received).toEqual(pages.map((n) => "image-" + n));
      expect(synthesis).toContain("附录中的结果");
      const digest = f.db.getIntelItem(item!.id)!.digestBullets;
      expect(digest.at(-1)).toContain("1–37");
      expect(digest[0]).toContain("图文差异待核实");
    } finally {
      source.mockRestore();
      f.close();
    }
  });
  it("backfills every visible paper across pages without a top-N cut, resumes after budget and keeps read state", async () => {
    const calls: string[] = [];
    const f = fixture(
      async () => response(""),
      async (input) => {
        calls.push(input.stdinText!);
        return respond();
      },
    );
    try {
      f.reading.setBackgroundPaused(true);
      const all = papers(f.source, 205);
      const items = f.db.upsertIntelItems([
        ...all,
        { ...all[0]!, dedupeKey: "excluded", filteredOut: true },
        { ...all[0]!, dedupeKey: "blog", category: "blog" },
      ]);
      f.db.updateIntelItemState({ id: items[0]!.id, markOpened: true });
      f.db.updateIntelItemState({ id: items[1]!.id, dismissed: true });
      f.db.setReadingPreference("jobs:automaticAiLimit", "0");
      f.intel.restoreBackgroundJobs(true);
      expect(f.intel.getBackgroundStatus().remaining).toBe(204);
      expect(calls).toHaveLength(0);
      f.db.setReadingPreference("jobs:automaticAiLimit", "300");
      f.intel.budgetChanged();
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().remaining).toBe(0), { timeout: 10000 });
      expect(calls).toHaveLength(204);
      expect(f.db.getIntelItem(items[0]!.id)?.openedAt).toBeTruthy();
      expect(f.db.getIntelItem(items[0]!.id)?.digestBullets[1]).toContain("仅据摘录");
      expect(f.db.getIntelItem(items[1]!.id)?.digestBullets).toEqual(["旧摘要"]);
      f.intel.backfillPapers();
      expect(f.intel.getBackgroundStatus().remaining).toBe(0);
    } finally {
      f.close();
    }
  }, 15000);

  it("screens new papers before reviewing and preserves a good digest if the item is dismissed during generation", async () => {
    let resolve!: () => void;
    const block = new Promise<void>((r) => {
      resolve = r;
    });
    let started = false;
    const f = fixture(
      async () => response(""),
      async (input) => {
        if (!input.stdinText?.includes("朝夕的论文研究员")) return model(input);
        started = true;
        await block;
        return respond();
      },
    );
    try {
      f.reading.setBackgroundPaused(true);
      const [item] = f.db.upsertIntelItems([{ ...papers(f.source, 1)[0]!, digestBullets: [] }]);
      f.intel.restoreBackgroundJobs(true);
      await vi.waitFor(() => expect(started).toBe(true));
      f.intel.updateItemState({ id: item!.id, dismissed: true });
      resolve();
      await vi.waitFor(() => expect(f.intel.getBackgroundStatus().running).toBe(false));
      expect(f.db.getIntelItem(item!.id)?.digestBullets).toEqual(["内容摘要"]);
    } finally {
      resolve();
      f.close();
    }
  });
});

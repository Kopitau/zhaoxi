import { sources } from "../../../../packages/research-library/src/intake.ts";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildMinimalEpubBuffer,
  openLibraryDatabase,
  type LibraryDatabase,
} from "@wagent/research-library/server";
import type { FetchLike } from "@wagent/model-router";
import {
  legacyPageCopies,
  resolveReadingBlocks,
  splitEntryIntoParagraphBlocks,
} from "../reading/readingEngine.ts";
import { VpsSyncEngine, type VpsSyncConfig } from "./vpsSyncEngine.ts";

const destination = "https://relay.example.test/reading";
const token = "mock-device-token";
const url = "https://paper.example.test/article";
const quote = "A reading notebook keeps the original document next to the translation.";
type Json = Record<string, unknown>;
const temp: { dir: string; db: LibraryDatabase; engine: VpsSyncEngine }[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const { engine, db, dir } of temp.splice(0)) {
    engine.stopBackgroundPolling();
    db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

function fixture(
  override: (
    endpoint: string,
    init: RequestInit,
  ) => Response | undefined | Promise<Response | undefined> = () => undefined,
  config: Partial<VpsSyncConfig> = {},
  pdfPages?: ConstructorParameters<typeof VpsSyncEngine>[0]["pdfPages"],
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-relay-"));
  const db = openLibraryDatabase({ dbPath: path.join(dir, "library.sqlite") });
  const writes: { endpoint: string; body: Json }[] = [];
  const calls: string[] = [];
  const fetchFn: FetchLike = async (input, init = {}) => {
    const remote = new URL(input);
    const endpoint = (remote.pathname + remote.search).split("/api/v1/")[1]!;
    calls.push(endpoint);
    if (init.method === "POST") {
      writes.push({ endpoint, body: typeof init.body === "string" ? (JSON.parse(init.body) as Json) : {} });
    }
    const custom = await override(endpoint, init);
    if (custom) return custom;
    if (endpoint === "health") return Response.json({ status: "ok" });
    if (endpoint === "devices/me") return Response.json({ role: "desktop", status: "active" });
    if (endpoint === "hub/intel") return Response.json({ items: [], profile_revision: 1 });
    if (endpoint === "hub/bilingual/index?limit=400") return Response.json({ items: [] });
    if (endpoint.startsWith("hub/bilingual?key="))
      return Response.json({ status: 404, code: "not_found" }, { status: 404 });
    if (endpoint === "sources" || endpoint.endsWith("/annotations")) return Response.json([]);
    if (endpoint === "hub/mac/sync-bilingual") {
      const payload = JSON.parse(String(init.body)) as { bundles: unknown[] };
      return Response.json({ synced_count: payload.bundles.length, updated_at: "2026-12-01" });
    }
    if (endpoint === "hub/mac/sync-intel") return Response.json(JSON.parse(String(init.body)));
    if (endpoint === "hub/mac/sync-library") return Response.json({});
    return Response.json({}, { status: 404 });
  };
  const configPath = path.join(dir, "vps-sync.json");
  const engine = new VpsSyncEngine({ db, fetchFn, configPath, pdfPages });
  engine.updateConfig({ enabled: true, vpsUrl: destination, deviceToken: token, ...config });
  temp.push({ dir, db, engine });
  return { engine, db, writes, calls, fetchFn, configPath };
}

function translated(db: LibraryDatabase, translation = "初始译文", edited = true) {
  const entry = db.saveEntry({ kind: "web", title: "测试论文", url, body: quote, note: "本地私有笔记" });
  const block = splitEntryIntoParagraphBlocks(entry, [])[0]!;
  const paragraph = db.upsertReadingParagraph({
    entryId: entry.id,
    physicalPage: 1,
    anchor: block.anchor,
    quote,
    note: "本地批注",
    highlighted: true,
    analysisJson: JSON.stringify({ translation, edited, summary: "摘要保留" }),
  });
  return { entry, paragraph };
}

function publishIssue(db: LibraryDatabase, headline: string, updateId?: string, summary = "前言") {
  db.ensureIntelSeeded();
  return db.saveIntelBrief({
    updateId,
    profileRevision: db.getIntelProfile().revision,
    headline,
    overviewBullets: [summary],
    itemIds: db.listIntelItems().map((item) => item.id),
    filteredCount: 0,
    modelId: "local-test",
  });
}

describe("zhaoxi relay contract", () => {
  it("does not reuse a saved bearer on another path, leak headers in errors or follow redirects", async () => {
    const requests: { token: string | null; redirect?: RequestRedirect }[] = [];
    const { engine, configPath } = fixture((endpoint, init) => {
      requests.push({ token: new Headers(init.headers).get("authorization"), redirect: init.redirect });
      if (endpoint === "devices/me") throw new Error(token);
      return undefined;
    });
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    const failed = await engine.testConnection({ vpsUrl: destination + "-new" });
    expect(failed.authenticated).toBe(false);
    expect(requests).toEqual([{ token: null, redirect: "error" }]);
    expect(JSON.stringify(await engine.testConnection())).not.toContain(token);
    expect(JSON.stringify(engine.getStatus())).not.toContain(token);
    expect(engine.updateConfig({ vpsUrl: "https://other.example.test" }).config.hasDeviceToken).toBe(false);
    expect(engine.getStatus().config.enabled).toBe(false);
    expect(() => engine.updateConfig({ vpsUrl: "https://example.test/?api_key=unsafe" })).toThrow();
    expect(() => engine.updateConfig({ vpsUrl: "https://bad:secret@example.test" })).toThrow();
  });

  it("makes a disabled configuration silent and enforces the sync switches and mobile role", async () => {
    const { engine, db, calls, writes } = fixture(
      (endpoint) =>
        endpoint === "devices/me" ? Response.json({ role: "mobile", status: "active" }) : undefined,
      { enabled: false },
    );
    translated(db);
    expect((await engine.syncNow()).ok).toBe(false);
    await engine.pushBilingualBundles();
    expect(calls).toEqual([]);
    engine.updateConfig({ enabled: true, syncLibrary: false, syncIntel: false });
    expect((await engine.syncNow()).ok).toBe(false);
    expect(calls).toEqual([]);
    engine.updateConfig({ syncLibrary: true, syncOriginals: true });
    const result = await engine.syncNow();
    expect(result.warnings.join("")).toContain("手机");
    expect(calls).not.toContain("hub/intel");
    expect(writes).toEqual([]);
    await expect(engine.manageDevice({ deviceId: "a", action: "approve" })).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it.each(["host", "path", "token", "clear"])(
    "saves a replaced connection without carrying over any grants (%s)",
    async (change) => {
      const { db, engine, writes, calls, fetchFn, configPath } = fixture(undefined, {
        syncMode: "push_and_pull",
        syncLibrary: true,
        syncNotes: true,
        syncOriginals: true,
        syncProgress: true,
      });
      db.saveEntry({ kind: "note", title: "Private", body: "This belongs only to the old destination." });
      engine.updateConfig({ coordinateIntel: true });
      const old = engine.getStatus().config;
      expect(old).toMatchObject({
        enabled: true,
        syncLibrary: true,
        syncNotes: true,
        syncOriginals: true,
        syncProgress: true,
        coordinateIntel: true,
      });
      const saved = engine.updateConfig({
        ...old,
        vpsUrl:
          change === "host"
            ? "https://second.example.test/reading"
            : change === "path"
              ? destination + "/other"
              : destination,
        deviceToken: change === "token" ? "replacement" : token,
        clearDeviceToken: change === "clear",
      });
      const empty = {
        enabled: false,
        syncLibrary: false,
        syncIntel: false,
        syncNotes: false,
        syncOriginals: false,
        syncProgress: false,
        coordinateIntel: false,
        syncMode: "pull_only",
      };
      expect(saved.config).toMatchObject(empty);
      expect(saved.config.connectionId).not.toEqual(old.connectionId);
      expect(() => engine.updateConfig({ ...old, enabled: true })).toThrow("连接已更换");
      expect((await engine.syncNow(true)).ok).toBe(false);
      expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
      const reopened = new VpsSyncEngine({ db, fetchFn, configPath });
      try {
        expect(reopened.getStatus().config).toMatchObject(empty);
        expect(() => reopened.updateConfig({ ...old })).toThrow("连接已更换");
        if (change === "clear")
          expect(
            reopened.updateConfig({ enabled: true, deviceToken: "new-after-clear", syncNotes: true }).config,
          ).toMatchObject(empty);
        expect(calls).toEqual([]);
        reopened.updateConfig({ enabled: true, syncLibrary: true });
        expect((await reopened.syncNow()).ok).toBe(true);
        expect(writes).toEqual([]);
      } finally {
        reopened.stopBackgroundPolling();
      }
    },
  );

  it("preserves legacy checkpoints until the first token change and isolates them after explicit reauthorization", async () => {
    const { db, engine, writes, fetchFn, configPath } = fixture(
      (ep) =>
        ep === "actions/library.add_text"
          ? Response.json({ status: "done", result: { source_id: "fixture", version_id: "v1" } })
          : undefined,
      { syncIntel: false, syncLibrary: true, syncNotes: true, syncOriginals: true, syncMode: "push_only" },
    );
    db.saveEntry({ kind: "note", title: "Test", body: "A user-authorized note." });
    expect((await engine.syncNow()).originalsPushed).toBe(1);
    const old = JSON.parse(fs.readFileSync(configPath, "utf8"));
    delete old.connectionId;
    fs.writeFileSync(configPath, JSON.stringify(old));
    const reopened = new VpsSyncEngine({ db, fetchFn, configPath });
    try {
      const original = reopened.getStatus().config;
      const same = reopened.updateConfig({ ...original, vpsUrl: destination + "/", deviceToken: token });
      expect(same.config).toMatchObject({
        enabled: true,
        syncOriginals: true,
        syncNotes: true,
        syncMode: "push_only",
      });
      expect((await reopened.syncNow()).originalsPushed).toBe(0);
      reopened.updateConfig({ ...original, deviceToken: "new-user" });
      expect((await reopened.syncNow()).ok).toBe(false);
      expect(writes.filter((w) => w.endpoint === "actions/library.add_text")).toHaveLength(1);
      reopened.updateConfig({
        enabled: true,
        syncMode: "push_only",
        syncLibrary: true,
        syncNotes: true,
        syncOriginals: true,
      });
      expect((await reopened.syncNow()).originalsPushed).toBe(1);
      expect(writes.filter((w) => w.endpoint === "actions/library.add_text")).toHaveLength(2);
    } finally {
      reopened.stopBackgroundPolling();
    }
  });

  it("stops an in-flight run when switching accounts and coalesces simultaneous manual requests", async () => {
    let resume!: (response: Response) => void;
    const waiting = new Promise<Response>((resolve) => {
      resume = resolve;
    });
    const { engine, calls, writes } = fixture((endpoint) =>
      endpoint === "devices/me" ? waiting : undefined,
    );
    const one = engine.syncNow();
    const two = engine.syncNow();
    expect(calls).toEqual(["devices/me"]);
    engine.updateConfig({ vpsUrl: "https://second.example.test", deviceToken: "other" });
    resume(Response.json({ role: "desktop" }));
    expect((await one).ok).toBe(false);
    expect((await two).ok).toBe(false);
    expect(writes).toEqual([]);
    expect(engine.getStatus().lastSyncAt).toBeNull();
  });

  it("pulls unique Intel items and briefs, keeps both desktops' items, and never subscribes to a remote source", async () => {
    const remote = {
      profile_revision: 8,
      profile: { focusTopics: [{ label: "远端选题" }] },
      brief: { id: "b", itemIds: ["i"], generatedAt: "2026-12-09", headline: "跨设备简报" },
      items: [
        {
          id: "i",
          category: "paper",
          title: "远端论文",
          originalTitle: "Cross-device Source",
          url,
          openedAt: "2026-12-08",
          fetchedAt: "2026-12-07",
        },
      ],
      updated_at: "2026-12-10",
    };
    const { db, engine, writes } = fixture(
      (endpoint) => {
        if (endpoint === "hub/intel") return Response.json({}, { status: 404 });
        if (endpoint === "hub/overview") return Response.json({ intel: remote });
        return undefined;
      },
      { syncLibrary: false },
    );
    db.ensureIntelSeeded();
    const portalId = db.listIntelPortals()[0]!.id;
    db.upsertIntelItems([
      {
        dedupeKey: "local",
        portalId,
        portalName: "本机来源",
        category: "blog",
        title: "本机博客",
        url: "https://example.test/post",
        rawExcerpt: "强化学习与后训练",
        author: null,
        publishedAt: null,
        fetchedAt: "2026-12-08",
        digestBullets: [],
        matchedFocus: [],
        whyItMatters: "",
        relevanceScore: 92,
        filteredOut: false,
        filterReason: null,
      },
    ]);
    const result = await engine.syncNow();
    expect(result.ok).toBe(true);
    expect(result.intelPulled).toBe(1);
    const imported = db.listIntelItems().find((it) => it.title === "远端论文")!;
    expect(imported.originalTitle).toBe("Cross-device Source");
    expect(imported.openedAt).toBeTruthy();
    expect(db.getIntelPortal(imported.portalId)?.enabled).toBe(false);
    expect(db.getLatestIntelBrief()?.itemIds).toEqual([imported.id]);
    const pushed = writes.find((w) => w.endpoint === "hub/mac/sync-intel")!.body;
    expect(pushed.items).toHaveLength(2);
    expect(pushed.profile_revision).toBe(8);
    const briefId = db.getLatestIntelBrief()?.id;
    expect((await engine.syncNow()).intelPulled).toBe(0);
    expect(db.getLatestIntelBrief()?.id).toBe(briefId);
    expect(writes.filter((w) => w.endpoint.endsWith("sync-intel"))).toHaveLength(1);
  });

  it("publishes in-place headline and summary updates once each, including after a restart", async () => {
    let snapshot: Json = { profile_revision: 1, items: [] };
    const { engine, db, writes, fetchFn, configPath } = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json(snapshot);
        if (endpoint === "hub/mac/sync-intel") {
          snapshot = { ...JSON.parse(String(init.body)), updated_at: "2026-12-10" };
          return Response.json(snapshot);
        }
      },
      { syncLibrary: false },
    );
    const issue = publishIssue(db, "共收集 1 条资讯，1 条待中文整理");
    expect((await engine.syncNow()).ok).toBe(true);
    await engine.syncNow();
    expect(writes).toHaveLength(1);
    publishIssue(db, "机器人学习的新进展", issue.id);
    await engine.syncNow();
    await engine.syncNow();
    expect(writes).toHaveLength(2);
    expect(snapshot.brief).toMatchObject({
      id: issue.id,
      generatedAt: issue.generatedAt,
      headline: "机器人学习的新进展",
    });
    const refreshed = publishIssue(db, "机器人学习的新进展", issue.id, "完成中文摘要");
    const next = new VpsSyncEngine({ db, fetchFn, configPath });
    await next.syncNow();
    await next.syncNow();
    expect(snapshot.brief).toEqual(refreshed);
    expect(writes).toHaveLength(3);
  });

  it("updates a remote issue in place without echoing it or erasing the other desktop's revision", async () => {
    const brief = {
      id: "remote-issue",
      generatedAt: "2026-12-08",
      headline: "待中文整理",
      itemIds: ["item-1"],
      overviewBullets: ["原始摘要"],
    };
    const snapshot = {
      profile_revision: 2,
      brief,
      items: [{ id: "item-1", title: "论文", url, fetchedAt: "2026-12-07" }],
    };
    const { engine, db, writes, configPath, fetchFn } = fixture(
      (endpoint) => (endpoint === "hub/intel" ? Response.json(snapshot) : undefined),
      { syncLibrary: false },
    );
    await engine.syncNow();
    const before = db.getLatestIntelBrief()!;
    expect(before.id).not.toBe(brief.id);
    brief.headline = "远端已整理";
    brief.overviewBullets = ["改写后的中文简报"];
    const next = new VpsSyncEngine({ db, fetchFn, configPath });
    await next.syncNow();
    await next.syncNow();
    expect(db.getLatestIntelBrief()).toEqual({
      ...before,
      headline: brief.headline,
      overviewBullets: brief.overviewBullets,
    });
    expect(writes).toHaveLength(0);
  });

  it("preserves a later edit from the other desktop across unrelated writes and retries", async () => {
    let snapshot: Json = {
      profile_revision: 1,
      items: [{ id: "remote-article", title: "论文", url, fetchedAt: "2026-12-07" }],
    };
    let failNextPost = false;
    const { engine, db, writes, configPath, fetchFn } = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json(snapshot);
        if (endpoint === "hub/mac/sync-intel") {
          if (failNextPost) {
            failNextPost = false;
            return Response.json({}, { status: 503 });
          }
          snapshot = JSON.parse(String(init.body));
          return Response.json(snapshot);
        }
      },
      { syncLibrary: false },
    );
    await engine.syncNow();
    const issue = publishIssue(db, "原始标题");
    await engine.syncNow();
    expect(writes).toHaveLength(1);
    const edited = {
      ...issue,
      headline: "另一台电脑更新的标题",
      itemIds: ["remote-article"],
      custom: "保留",
    };
    snapshot.brief = edited;
    db.updateIntelItemState({ id: db.listIntelItems()[0]!.id, markOpened: true });
    failNextPost = true;
    expect((await engine.syncNow()).ok).toBe(false);
    const imported = db.getLatestIntelBrief()!;
    expect(imported.headline).toBe(edited.headline);
    const next = new VpsSyncEngine({ db, fetchFn, configPath });
    expect((await next.syncNow()).ok).toBe(true);
    expect((await next.syncNow()).ok).toBe(true);
    expect(db.getLatestIntelBrief()?.id).toBe(imported.id);
    expect(writes).toHaveLength(3);
    expect(writes[1]!.body.brief).toEqual(edited);
    expect(snapshot.brief).toEqual(edited);
    expect((snapshot.items as Json[])[0]!.openedAt).toBeTruthy();
  });

  it("retains a complete shared snapshot and aliases when a real edit is required, and never rewrites it on idle", async () => {
    const items = Array.from({ length: 216 }, (_, index) => ({
      id: "old-" + index,
      title: "历史条目 " + index,
      url: url + "/" + index,
      fetchedAt: "2026-12-05",
      savedEntryId: "other-entry-" + index,
      savedToModuleId: "other-module",
      openedAt: "2026-12-10",
      dismissed: index % 2 === 0,
      remoteExtension: { notes: ["远端字段"] },
    }));
    items.push({ ...items[1]!, id: "legacy-alias", title: "同网址的早期版本", dismissed: true });
    let snapshot: Json = { profile_revision: 1, items, updated_at: "2026-12-10" };
    const { engine, db, writes } = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json(snapshot);
        if (endpoint === "hub/mac/sync-intel") {
          snapshot = JSON.parse(String(init.body));
          return Response.json(snapshot);
        }
      },
      { syncLibrary: false },
    );
    expect((await engine.syncNow()).intelPulled).toBe(216);
    expect(writes).toHaveLength(0);
    const issue = publishIssue(db, "今日简报");
    await engine.syncNow();
    expect(writes).toHaveLength(1);
    expect(snapshot.items).toHaveLength(items.length);
    expect(snapshot.items).toEqual(expect.arrayContaining(items));
    for (const id of (snapshot.brief as { itemIds: string[] }).itemIds) {
      expect(items.some((row) => row.id === id)).toBe(true);
    }
    expect(db.getLatestIntelBrief()?.id).toBe(issue.id);
    await engine.syncNow();
    await engine.syncNow();
    expect(writes).toHaveLength(1);
  });

  it("defers replacement after a competing change, invalid snapshot, network failure or timeout", async () => {
    let phase = 0;
    let reads = 0;
    const { engine, db, writes } = fixture(
      (endpoint) => {
        if (endpoint !== "hub/intel") return;
        if (phase === 0)
          return Response.json({ profile_revision: 1, items: [], updated_at: "read-" + ++reads });
        if (phase === 1)
          return Response.json({ profile_revision: 1, items: [{ id: "opaque", content: "unrecognized" }] });
        if (phase === 2) return Response.json({ items: [] });
        if (phase === 3) return Response.json({}, { status: 503 });
        if (phase === 4) throw new DOMException("timed out", "TimeoutError");
        if (phase === 5)
          return Response.json({ profile_revision: 1, items: [], brief: { headline: "旧格式未知" } });
        return Response.json({ profile_revision: 1, items: [] });
      },
      { syncLibrary: false },
    );
    publishIssue(db, "只能在完整确认后发布");
    for (; phase < 6; phase++) {
      expect((await engine.syncNow()).ok).toBe(false);
      expect(writes).toHaveLength(0);
    }
    expect((await engine.syncNow()).ok).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("does not mark a changed issue as sent when the relay cannot confirm its contents", async () => {
    let attempt = 0;
    const { engine, db, writes } = fixture(
      (endpoint) => {
        if (endpoint === "hub/mac/sync-intel" && !attempt++)
          return Response.json({ profile_revision: 1, items: [] });
      },
      { syncLibrary: false },
    );
    publishIssue(db, "等待确认的简报");
    expect((await engine.syncNow()).ok).toBe(false);
    expect((await engine.syncNow()).ok).toBe(true);
    expect((await engine.syncNow()).ok).toBe(true);
    expect(writes).toHaveLength(2);
  });

  it("shares approved rules while keeping local director chats, Markdown and glossary notes private", async () => {
    const remoteMessages = [{ id: "old-chat", content: "已存在于服务端的指示" }];
    const { engine, db, writes } = fixture(
      (endpoint) => {
        if (endpoint === "hub/intel")
          return Response.json({
            profile_revision: 1,
            items: [],
            director_messages: remoteMessages,
          });
        if (endpoint === "actions/library.add_text") {
          return Response.json({ status: "done", result: { source_id: "text", version_id: "v" } });
        }
      },
      { syncOriginals: true, syncNotes: false },
    );
    db.ensureIntelSeeded();
    db.appendIntelDirectorMessage({ role: "user", content: "私密采编聊天" });
    db.applyIntelProfilePatch({
      baseRevision: db.getIntelProfile().revision,
      patch: {
        summary: "采编调整草案",
        addFocus: [{ id: "devices", label: "设备感知", weight: 1, expiresAt: null }],
      },
    });
    db.setReadingPreference(
      "translationGlossary",
      JSON.stringify([{ source: "notebook", target: "笔记本", note: "私人术语批注" }]),
    );
    translated(db, "已经手动校订的公开译文");
    const paper = db.saveEntry({
      kind: "note",
      title: "私人标题",
      tags: ["harness-note"],
      body: "# 私人手稿\n\nMy private Markdown report.",
      note: "私人文档笔记",
    });
    const block = splitEntryIntoParagraphBlocks(paper, []).at(-1)!;
    db.upsertReadingParagraph({
      entryId: paper.id,
      anchor: block.anchor,
      quote: block.text,
      physicalPage: 1,
      note: "私人段落备注",
      analysisJson: JSON.stringify({ translation: "私人手稿译文", edited: true }),
    });
    const first = await engine.syncNow();
    expect(first.ok).toBe(true);
    expect(first.originalsPushed).toBe(1);
    expect(first.bilingualPushed).toBe(1);
    const intel = writes.find((w) => w.endpoint.endsWith("sync-intel"))!.body;
    expect(intel.director_messages).toEqual(remoteMessages);
    expect(JSON.stringify(intel.profile)).toContain("设备感知");
    const outgoing = JSON.stringify(writes);
    expect(outgoing).toContain("已经手动校订的公开译文");
    expect(outgoing).toContain("笔记本");
    expect(outgoing).not.toMatch(/私密|私人|私有|本地批注|private Markdown|采编调整草案|harness-note/u);
    expect(outgoing).not.toContain(paper.id);
    expect(db.getEntry(paper.id)?.body).toContain("私人手稿");
    engine.updateConfig({ syncNotes: true });
    expect((await engine.syncNow()).ok).toBe(true);
    expect(JSON.stringify(writes)).toContain("私人手稿");
    expect(JSON.stringify(writes)).toContain("私人术语批注");
    expect(JSON.stringify(writes)).not.toContain("私密采编聊天");
  });

  it.each(["blocked", "dismissed", "changed-during-read"])(
    "does not export a rejected article through its previous briefing, attached original, or bilingual push (%s)",
    async (reason) => {
      let reads = 0;
      const { db, engine, writes, calls } = fixture(
        (ep) => {
          if (ep === "hub/intel" && ++reads === 2 && reason === "changed-during-read") block();
          return undefined;
        },
        { syncIntel: true, syncLibrary: true, syncOriginals: true, syncNotes: true },
      );
      db.ensureIntelSeeded();
      db.applyIntelProfilePatch({
        baseRevision: db.getIntelProfile().revision,
        patch: {
          summary: "测试",
          replaceFocus: [{ id: "rl", label: "强化学习", weight: 2, expiresAt: null }],
          digestFormatPatch: { strictFocus: true, blockedSubjects: [] },
        },
      });
      const block = () =>
        db.applyIntelProfilePatch({
          baseRevision: db.getIntelProfile().revision,
          patch: { summary: "排除推荐", digestFormatPatch: { blockedSubjects: ["recommendations"] } },
        });
      const { entry } = translated(db, "隐藏的正文译文");
      const [hidden, allowed] = db.upsertIntelItems(
        [true, false].map((privateArticle) => ({
          dedupeKey: privateArticle ? "hidden" : "allowed",
          portalId: db.listIntelPortals()[0]!.id,
          portalName: "学术文章",
          category: "paper" as const,
          title: privateArticle ? "强化学习推荐系统" : "机器人与强化学习",
          rawExcerpt: privateArticle ? "A hidden recommender." : "Robotics",
          url: privateArticle ? url : "https://allowed.example.test/rl",
          author: null,
          publishedAt: null,
          fetchedAt: "2026-12-08",
          digestBullets: ["摘要"],
          matchedFocus: ["强化学习"],
          whyItMatters: "",
          relevanceScore: 90,
          filteredOut: false,
          filterReason: null,
        })),
      );
      db.updateIntelItemState({ id: hidden!.id, savedEntryId: entry.id });
      const original = publishIssue(db, "强化学习推荐系统", undefined, "隐藏的前言");
      if (reason === "blocked") block();
      if (reason === "dismissed") db.updateIntelItemState({ id: hidden!.id, dismissed: true });
      const result = await engine.syncNow();
      if (reason === "changed-during-read") {
        expect(result.warnings.join("")).toContain("关注规则");
        expect(writes).toEqual([]);
        expect((await engine.syncNow()).ok).toBe(true);
      } else expect(result.ok).toBe(true);
      expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
      expect(writes.map((row) => row.endpoint)).toEqual(["hub/mac/sync-intel"]);
      const payload = writes[0]!.body;
      expect(payload.items).toMatchObject([{ id: allowed!.id }]);
      expect(payload.brief).toMatchObject({
        headline: allowed!.title,
        overviewBullets: [allowed!.title],
        itemIds: [allowed!.id],
      });
      const sent = JSON.stringify(writes);
      expect(sent).not.toMatch(/强化学习推荐系统|隐藏的前言|隐藏的正文译文|hidden recommender/u);
      expect(sent).not.toContain(hidden!.id);
      expect(sent).not.toContain(entry.id);
      expect(calls.some((path) => path.includes("paper.example.test"))).toBe(false);
      expect(db.getLatestIntelBrief()).toEqual(original);
    },
  );

  it("excludes signed and credentialed URLs from local sources, briefs, catalogs and bilingual exports", async () => {
    const { db, engine, writes } = fixture(undefined, { syncMode: "push_only", syncOriginals: true });
    db.ensureIntelSeeded();
    const urls = [
      url + "?api_key=PRIVATE-URL-1",
      url + "?view=article&X-Amz-Signature=PRIVATE-URL-2",
      url + "?redirect=" + encodeURIComponent(url + "?access_token=PRIVATE-URL-3"),
      url + "?private%5Fkey=PRIVATE-URL-4",
    ];
    for (const target of urls) {
      const entry = db.saveEntry({ kind: "web", url: target, title: "私人资源", body: quote });
      const block = splitEntryIntoParagraphBlocks(entry, [])[0]!;
      db.upsertReadingParagraph({
        entryId: entry.id,
        anchor: block.anchor,
        quote: block.text,
        physicalPage: 1,
        analysisJson: JSON.stringify({ translation: "内部资料译文" }),
      });
    }
    const portalId = db.listIntelPortals()[0]!.id;
    db.upsertIntelItems(
      [...urls, "https://user:PRIVATE-URL-5@example.test/page", url + "?id=123"].map((target) => ({
        dedupeKey: "url:" + target,
        portalId,
        portalName: "公开来源",
        category: "blog",
        title: "资讯",
        url: target,
        rawExcerpt: "原文",
        author: null,
        publishedAt: null,
        fetchedAt: "2026-12-08",
        digestBullets: ["提要"],
        matchedFocus: [db.getIntelProfile().currentFocus[0]!.label],
        whyItMatters: "",
        relevanceScore: 92,
        filteredOut: false,
        filterReason: null,
      })),
    );
    publishIssue(db, "当期简报", undefined, "参见 " + urls[0]);
    const first = await engine.syncNow();
    expect(first.ok).toBe(true);
    expect(first.intelPushed).toBe(1);
    expect(first.originalsPushed).toBe(0);
    expect(first.bilingualPushed).toBe(0);
    expect(writes.map((w) => w.endpoint)).toEqual(["hub/mac/sync-intel"]);
    expect(JSON.stringify(writes)).toContain("?id=123");
    expect(JSON.stringify(writes)).not.toMatch(/PRIVATE-URL|私人资源|内部资料/u);
    expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
    expect(db.listEntries().total).toBe(4);
  });

  it("does not expose a linked private note via Intel or a remembered opt-in after library sync is disabled", async () => {
    const { engine, db, writes } = fixture(undefined, {
      syncMode: "push_only",
      syncLibrary: false,
      syncNotes: true,
      syncOriginals: true,
    });
    db.ensureIntelSeeded();
    const note = db.saveEntry({
      kind: "note",
      title: "个人研究记录",
      body: "Private linked Markdown",
      tags: ["intel"],
    });
    const item = db.upsertIntelItems([
      {
        dedupeKey: "public",
        portalId: db.listIntelPortals()[0]!.id,
        portalName: "公共资讯",
        category: "paper",
        title: "公开文章",
        url,
        rawExcerpt: "强化学习与后训练的公开摘录",
        author: null,
        publishedAt: null,
        fetchedAt: "2026-12-08",
        digestBullets: [],
        matchedFocus: [db.getIntelProfile().currentFocus[0]!.label],
        whyItMatters: "",
        relevanceScore: 92,
        filteredOut: false,
        filterReason: null,
      },
    ])[0]!;
    db.updateIntelItemState({ id: item.id, savedEntryId: note.id });
    expect((await engine.syncNow()).ok).toBe(true);
    engine.updateConfig({ syncLibrary: true, syncNotes: false });
    expect((await engine.syncNow()).ok).toBe(true);
    expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
    expect(writes.map((w) => w.endpoint)).toEqual(["hub/mac/sync-intel"]);
    expect(JSON.stringify(writes)).toContain("公开文章");
    expect(JSON.stringify(writes)).not.toContain(note.id);
    expect(JSON.stringify(writes)).not.toMatch(/个人研究记录|Private linked Markdown/u);
  });

  it.each([false, true])(
    "keeps paginated Markdown behind note consent and never registers resource previews as originals (%s)",
    async (versioned) => {
      const { db, engine, writes } = fixture(
        (ep) => {
          if (ep === "devices/me" && versioned)
            return Response.json(
              { role: "desktop", status: "active" },
              { headers: { "x-wagent-sync": "1" } },
            );
          if (ep === "hub/mac/sync-index") return Response.json([]);
        },
        { syncMode: "push_only", syncIntel: false, syncOriginals: true },
      );
      const pages = [quote, "A very long Markdown appendix."].map((text, i) => ({
        physicalPage: i + 1,
        text,
        extractionStatus: "ok" as const,
      }));
      const note = db.saveEntry({
        title: "Private Markdown",
        kind: "file",
        body: quote,
        tags: ["markdown"],
        pages,
      });
      const block = splitEntryIntoParagraphBlocks(note, pages)[0]!;
      db.upsertReadingParagraph({
        entryId: note.id,
        physicalPage: 1,
        quote: block.text,
        anchor: block.anchor,
        analysisPatch: { translation: "文稿手改", edited: true },
      });
      const resource = { digest: "a".repeat(64), size: 8, mime: "application/octet-stream" };
      db.saveWithResources(
        { title: "Private unlabelled note", kind: "file", body: quote, pages },
        { assets: [{ ...resource, role: "source", name: "private.MD" }] },
      );
      expect((await engine.syncNow()).ok).toBe(true);
      expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
      expect(writes).toEqual([]);
      db.saveWithResources(
        { title: "Office", kind: "note", body: "Office text" },
        { assets: [{ ...resource, role: "source", name: "slides.pptx" }] },
      );
      db.saveEntry({ title: "Video", kind: "video", body: "Transcript only" });
      db.saveWithResources(
        { title: "With image", kind: "note", body: "See the image" },
        { assets: [{ ...resource, role: "image", name: "figure.png" }] },
      );
      engine.updateConfig({ syncNotes: true });
      const result = await engine.syncNow();
      expect(result).toMatchObject({ ok: true, originalsPushed: 0, bilingualPushed: 1 });
      expect(writes.map((w) => w.endpoint)).toEqual(["hub/mac/sync-library", "hub/mac/sync-bilingual"]);
      expect(writes.at(-1)?.body.bundles).toMatchObject([{ kind: "note" }]);
      expect(JSON.stringify(writes)).not.toMatch(/Office text|Transcript only|figure.png|private.MD/u);
    },
  );

  it.each(["txt", "md", "markdown", "html", "htm", "doc", "docx", "ppt", "pptx", "srt", "vtt"])(
    "keeps local documents private at any length, even after relabelling (%s)",
    async (suffix) => {
      const { db, engine, writes, calls } = fixture(undefined, {
        syncIntel: false,
        syncMode: "push_only",
        syncOriginals: true,
        syncNotes: false,
      });
      const pages = [quote, "A document tail."].map((text, i) => ({
        physicalPage: i + 1,
        text,
        extractionStatus: "ok" as const,
      }));
      db.saveEntry({ kind: "note", title: "Short", body: "Secret", tags: [suffix] });
      db.saveEntry({ kind: "file", title: "Labelled", body: quote, pages, tags: [suffix] });
      const unlabelled = db.saveWithResources(
        { kind: "file", title: "File", body: quote, pages },
        {
          assets: [
            {
              role: "source",
              name: "Private." + suffix.toUpperCase(),
              mime: "application/octet-stream",
              size: 20,
              digest: "a".repeat(64),
            },
          ],
        },
      );
      const block = splitEntryIntoParagraphBlocks(unlabelled, pages)[0]!;
      db.upsertReadingParagraph({
        entryId: unlabelled.id,
        physicalPage: 1,
        anchor: block.anchor,
        quote: block.text,
        analysisPatch: { translation: "尚未授权", edited: true },
      });
      expect((await engine.syncNow()).ok).toBe(true);
      await engine.pushBilingualBundles();
      expect(writes).toEqual([]);
      expect(calls.some((e) => e.startsWith("hub/bilingual?key="))).toBe(false);
    },
  );

  it.each(["mobile", "pull_only"])(
    "never probes an unshared private URL or ID when the Hub index is capped (%s)",
    async (mode) => {
      const items = Array.from({ length: 400 }, (_, i) => ({ bundle_key: "opaque:" + i, kind: "paper" }));
      const { db, engine, writes, calls } = fixture(
        (ep) => {
          if (mode === "mobile" && ep === "devices/me")
            return Response.json({ role: "mobile", status: "active" });
          if (ep.startsWith("hub/bilingual/index")) return Response.json({ items });
        },
        { syncMode: mode === "mobile" ? "push_and_pull" : "pull_only", syncIntel: false },
      );
      translated(db);
      db.saveEntry({ kind: "file", title: "Private local ID", body: quote });
      await engine.syncNow();
      expect(writes).toEqual([]);
      expect(calls).toEqual(["devices/me", "sources", "hub/bilingual/index?limit=400"]);
    },
  );

  it.each(["short", "reordered"])(
    "checks a new legacy key just before publishing when an index missed an edit (%s)",
    async (mode) => {
      const key = "url:" + url;
      const items = Array.from({ length: mode === "short" ? 399 : 400 }, (_, i) => ({
        bundle_key: "opaque:" + i,
        kind: "paper",
      }));
      const { db, engine, writes, calls } = fixture(
        (ep) => {
          if (ep === "hub/bilingual/index?limit=400")
            return Response.json(mode === "short" ? { items } : { items, total: 401, has_more: true });
          if (ep === "hub/bilingual/index?limit=400&offset=400")
            return Response.json({
              items: [{ bundle_key: "last", kind: "paper" }],
              total: 401,
              has_more: false,
            });
          if (ep.startsWith("hub/bilingual?key="))
            return Response.json({
              bundle_key: key,
              url,
              kind: "web",
              updated_at: "after-list",
              paragraphs: [{ original: quote, translation: "刚刚保存的手改", edited: true }],
            });
        },
        { syncIntel: false },
      );
      const { entry } = translated(db, "本机版本");
      expect((await engine.syncNow()).warnings.join("")).toContain("冲突");
      expect(db.getEntry(entry.id)?.note).toContain("刚刚保存的手改");
      expect(calls).toContain("hub/bilingual?key=" + encodeURIComponent(key));
      expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
      expect(writes.some((w) => w.endpoint.endsWith("sync-bilingual"))).toBe(false);
    },
  );

  it.each(["proxy", "route", "null", "wrong-key"])(
    "requires authoritative absence before creating a legacy bundle (%s)",
    async (mode) => {
      const { db, engine, writes } = fixture(
        (ep) => {
          if (!ep.startsWith("hub/bilingual?key=")) return;
          if (mode === "proxy") return new Response("<h1>no route</h1>", { status: 404 });
          if (mode === "route") return Response.json({ detail: "Not Found" }, { status: 404 });
          if (mode === "null") return Response.json(null);
          return Response.json({ bundle_key: "incorrect", paragraphs: [] });
        },
        { syncIntel: false },
      );
      translated(db);
      expect((await engine.syncNow()).ok).toBe(false);
      expect(writes.some((w) => w.endpoint.endsWith("sync-bilingual"))).toBe(false);
    },
  );

  it.each(["paged", "capped", "push"])(
    "preserves another device's edit beyond entry 400 (%s)",
    async (mode) => {
      const key = "url:" + url;
      const hidden = {
        bundle_key: key,
        kind: "web",
        title: "Article",
        url,
        updated_at: "new",
        paragraphs: [{ original: quote, translation: "另一端的手改", edited: true }],
      };
      const first = Array.from({ length: 400 }, (_, i) => ({ bundle_key: "opaque:" + i, kind: "paper" }));
      const { db, engine, calls, writes } = fixture(
        (ep) => {
          if (ep === "hub/bilingual/index?limit=400")
            return Response.json(
              mode === "paged" ? { items: first, has_more: true, total: 401 } : { items: first },
            );
          if (ep === "hub/bilingual/index?limit=400&offset=400")
            return Response.json({ items: [hidden], has_more: false, total: 401 });
          if (ep === "hub/bilingual?key=" + encodeURIComponent(key)) return Response.json(hidden);
        },
        { syncIntel: false, syncMode: mode === "push" ? "push_only" : "push_and_pull" },
      );
      const saved = translated(db, "本机手改");
      const result = await engine.syncNow();
      expect(result.warnings.join("")).toContain("冲突");
      if (mode !== "push") expect(db.getEntry(saved.entry.id)?.note).toContain("另一端的手改");
      expect(calls.includes("hub/bilingual/index?limit=400&offset=400")).toBe(mode === "paged");
      expect(calls).toContain("hub/bilingual?key=" + encodeURIComponent(key));
      expect((await engine.pushBilingualBundles()).pushedCount).toBe(0);
      expect(writes.some((w) => w.endpoint.endsWith("/sync-bilingual"))).toBe(false);
    },
  );

  it("checks the actual legacy paragraph edits before posting even when the timestamp is reused", async () => {
    let reads = 0;
    const key = "url:" + url;
    const head = { bundle_key: key, kind: "web", url, updated_at: "same" };
    const { db, engine, writes } = fixture(
      (ep) => {
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items: [head] });
        if (ep.startsWith("hub/bilingual?key=")) {
          const edited = ++reads > 1;
          return Response.json({
            ...head,
            paragraphs: [{ original: quote, translation: edited ? "云端手改" : "旧机翻", edited }],
          });
        }
      },
      { syncIntel: false },
    );
    translated(db, "本机手改");
    const result = await engine.syncNow();
    expect(result.warnings.join("")).toContain("更新了译文");
    expect(reads).toBe(2);
    expect(writes.some((w) => w.endpoint.endsWith("/sync-bilingual"))).toBe(false);
  });

  it("uses a conditional create on a versioned Hub after a capped index and an exact 404", async () => {
    const items = Array.from({ length: 400 }, (_, i) => ({ bundle_key: "opaque:" + i, kind: "paper" }));
    const { db, engine, writes, calls } = fixture(
      (ep) => {
        if (ep === "devices/me")
          return Response.json({ role: "desktop", status: "active" }, { headers: { "x-wagent-sync": "1" } });
        if (ep === "hub/mac/sync-index") return Response.json([]);
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items });
        if (ep === "hub/mac/sync-bilingual") return Response.json({}, { status: 409 });
      },
      { syncIntel: false },
    );
    translated(db);
    expect((await engine.syncNow()).ok).toBe(false);
    expect(calls).toContain("hub/bilingual?key=" + encodeURIComponent("url:" + url));
    const requests = writes.filter((w) => w.endpoint.endsWith("/sync-bilingual"));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.bundles).toMatchObject([{ expected_updated_at: "" }]);
  });

  it.each(["repeat", "incomplete", "wrong-key", "not-found"])(
    "does not treat an uncertain bilingual index as permission to replace a bundle (%s)",
    async (mode) => {
      const items = Array.from({ length: 400 }, (_, i) => ({ bundle_key: "opaque:" + i, kind: "paper" }));
      const { db, engine, writes } = fixture(
        (ep) => {
          if (ep.startsWith("hub/bilingual/index")) {
            if (mode === "repeat") return Response.json({ items, total: 401, has_more: true });
            if (mode === "incomplete") return Response.json({ items, total: 401, has_more: false });
            return Response.json({ items });
          }
          if (ep.startsWith("hub/bilingual?key=") && mode === "not-found")
            return Response.json({}, { status: 404 });
          if (ep.startsWith("hub/bilingual?key=") && mode === "wrong-key")
            return Response.json({
              bundle_key: "another",
              paragraphs: [{ original: quote, translation: "other" }],
            });
        },
        { syncIntel: false },
      );
      translated(db);
      const result = await engine.syncNow();
      expect(result.ok).toBe(false);
      expect(result.warnings.join("")).toMatch(/双语|目录/u);
      expect(writes.some((w) => w.endpoint.endsWith("/sync-bilingual"))).toBe(false);
    },
  );

  it("rejects a signed link embedded inside otherwise public text before posting an original", async () => {
    const { db, engine, writes } = fixture(undefined, { syncOriginals: true, syncMode: "push_only" });
    db.saveEntry({ kind: "web", url, title: "公开标题", body: "See " + url + "?key=PRIVATE-LINK" });
    const result = await engine.syncNow();
    expect(result.warnings.join("")).toContain("含凭据的链接");
    expect(writes.map((w) => w.endpoint)).toEqual(["hub/mac/sync-library"]);
    expect(JSON.stringify([writes, result])).not.toContain("PRIVATE-LINK");
  });

  it("keeps data local until an upload is acknowledged and suppresses duplicate pushes across restarts", async () => {
    let attempts = 0;
    const { db, engine, writes, fetchFn, configPath } = fixture((endpoint) => {
      if (endpoint === "hub/mac/sync-bilingual" && !attempts++) return Response.json({}, { status: 503 });
      return undefined;
    });
    const { paragraph } = translated(db);
    expect((await engine.syncNow()).ok).toBe(false);
    expect((await engine.syncNow()).bilingualPushed).toBe(1);
    expect(JSON.stringify(writes)).not.toContain("本地私有笔记");
    expect(JSON.stringify(writes)).not.toContain("本地批注");
    const previousLength = writes.length;
    const next = new VpsSyncEngine({ db, fetchFn, configPath });
    expect((await next.syncNow()).bilingualPushed).toBe(0);
    expect(writes).toHaveLength(previousLength);
    db.upsertReadingParagraph({
      ...paragraph,
      analysisJson: JSON.stringify({ translation: "新手改译文", edited: true }),
    });
    expect((await next.syncNow()).bilingualPushed).toBe(1);
    expect(JSON.stringify(writes.at(-1))).toContain("新手改译文");
    next.stopBackgroundPolling();
  });

  it("imports bilingual full text in pull-only mode and preserves local manual edits across conflicting remote revisions", async () => {
    let version = 1;
    const { db, engine, writes } = fixture(
      (endpoint) => {
        if (endpoint.startsWith("hub/bilingual/index")) {
          return Response.json({ items: [{ bundle_key: "url:" + url, url, updated_at: "v" + version }] });
        }
        if (endpoint.startsWith("hub/bilingual?key="))
          return Response.json({
            url,
            title: "共享论文",
            paragraphs: [{ original: quote, translation: "另一台译文" + version, edited: true }],
          });
        return undefined;
      },
      { syncMode: "pull_only" },
    );
    expect((await engine.syncNow()).bilingualPulled).toBe(1);
    const entry = db.findEntryByUrl(url)!;
    const state = db.getReadingState(entry.id);
    const p = state.paragraphs[0]!;
    expect(p.analysisJson).toContain("另一台译文1");
    db.upsertReadingParagraph({
      ...p,
      note: "本机批注",
      analysisJson: JSON.stringify({ translation: "我的译文", edited: true }),
    });
    engine.updateConfig({ syncMode: "push_and_pull" });
    version++;
    const result = await engine.syncNow();
    expect(result.warnings.join("")).toContain("冲突");
    expect(db.getReadingState(entry.id).paragraphs[0]?.analysisJson).toContain("我的译文");
    expect(db.getReadingState(entry.id).paragraphs[0]?.note).toBe("本机批注");
    expect(db.getEntry(entry.id)?.note).toContain("另一台译文2");
    expect(writes.filter((w) => w.endpoint.endsWith("sync-bilingual"))).toHaveLength(0);
    const note = db.getEntry(entry.id)?.note;
    await engine.syncNow();
    expect(db.getEntry(entry.id)?.note).toBe(note);
    expect(db.listEntries().total).toBe(1);
  });

  it("adopts edited translations without losing annotations, highlight colour or model analysis", async () => {
    const { db, engine, writes } = fixture((endpoint) => {
      if (endpoint.startsWith("hub/bilingual/index")) {
        return Response.json({ items: [{ bundle_key: "url:" + url, url, updated_at: "remote-change" }] });
      }
      if (endpoint.startsWith("hub/bilingual?key=")) {
        return Response.json({
          title: "合并",
          paragraphs: [{ original: quote, translation: "手动校订", edited: true }],
        });
      }
      return undefined;
    });
    const { entry, paragraph } = translated(db, "自动翻译", false);
    db.upsertReadingParagraph({ ...paragraph, highlightColor: "red" });
    expect((await engine.syncNow()).bilingualPulled).toBe(1);
    const p = db.getReadingState(entry.id).paragraphs[0]!;
    expect(p.note).toBe(paragraph.note);
    expect(p.highlightColor).toBe("red");
    expect(JSON.parse(p.analysisJson!)).toMatchObject({
      translation: "手动校订",
      edited: true,
      summary: "摘要保留",
    });
    expect(writes.filter((w) => w.endpoint.endsWith("sync-bilingual"))).toHaveLength(0);
  });

  it("restores newer EPUB revisions in the original migrated rows with matching book IDs, without resetting local reading", async () => {
    const epub = buildMinimalEpubBuffer({
      title: "新书名",
      chapters: [
        { title: "第一章", html: "<p>第一章正文</p>" },
        { title: "第二章", html: "<p>第二章正文</p>" },
      ],
    });
    const ids = ["source-a", "source-b"];
    const { db, engine, calls, writes } = fixture(
      (path) => {
        if (path === "sources")
          return Response.json(
            ids.map((id) => ({
              id,
              view: "epub",
              title: "新书名",
              version: { seq: 2, id: id + "-v2", size: epub.length },
              progress: 0.4,
              last_read_at: "2026-12-06T07:00:00Z",
            })),
          );
        if (path.endsWith("/file")) return new Response(new Uint8Array(epub));
        if (path.endsWith("/position"))
          return Response.json({
            progress: 0.4,
            locator: path.includes("source-a")
              ? { cfi: "epubcfi(/6/4!/4/2)" }
              : { href: "chapter-2.xhtml", progression: 0.3 },
          });
      },
      { syncMode: "pull_only", syncIntel: false },
    );
    const stubs = ids.map((id) =>
      db.saveEntry({
        kind: "pdf",
        title: "old.pdf",
        note: "私人笔记",
        tags: ["vps-sync", "vps-book"],
        url: "https://former.example/api/v1/sources/" + id + "/file",
        body: "# old.pdf\n\n- 来源：VPS 书库同步（\x60" + id + "\x60）",
      }),
    );
    const first = await engine.syncNow();
    expect(first.warnings).toEqual([]);
    expect(first.libraryPulled).toBe(2);
    expect(db.listEntries().total).toBe(2);
    for (const entry of stubs) {
      expect(db.getEntry(entry.id)).toMatchObject({
        title: "新书名",
        kind: "epub",
        pageCount: 2,
        note: "私人笔记",
      });
      expect(db.getReadingState(entry.id).physicalPage).toBe(2);
    }
    db.setReadingPosition(stubs[0]!.id, 1, JSON.stringify({ anchor: "new", progressPct: 11 }));
    expect((await engine.syncNow()).libraryPulled).toBe(0);
    expect(db.getReadingState(stubs[0]!.id).physicalPage).toBe(1);
    expect(calls.filter((path) => path.endsWith("/position"))).toHaveLength(2);
    expect(calls.filter((path) => path.endsWith("/file"))).toHaveLength(2);
    expect(writes).toEqual([]);
  });

  function bookmarkFixture(twoWay = false) {
    const epub = buildMinimalEpubBuffer({
      title: "两端接着读",
      chapters: [1, 2, 3].map((n) => ({ title: "章节 " + n, html: "<p>这是章节 " + n + " 的正文</p>" })),
    });
    const book = {
      updated: "2026-11-24T02:00:00.000000",
      progress: 4 / 9,
      chapter: 2,
      positionTime: "",
      code: 200,
      sourceId: "observatory",
      role: "desktop",
      version: "book-v1",
      beforeSend: () => {},
      beforeReply: () => {},
      digest: createHash("sha256").update(epub).digest("hex"),
      detailProgress: null as number | null,
      conditional: true,
      tag: '"zx-pos-' + "a".repeat(64) + '"',
      ifMatch: "",
      rejected: false,
    };
    const puts: Json[] = [];
    const source = () => ({
      id: "observatory",
      view: "epub",
      title: "两端接着读",
      version: { seq: 1, id: book.version, size: epub.length },
      progress: book.progress,
      last_read_at: book.updated,
    });
    const relay = fixture(
      (endpoint, init) => {
        if (endpoint === "devices/me") return Response.json({ status: "active", role: book.role });
        if (endpoint === "sources") return Response.json([source()]);
        if (endpoint === "sources/observatory") {
          book.beforeSend();
          return Response.json(source());
        }
        if (endpoint === "sources/observatory/position" && init.method === "PUT") {
          book.ifMatch = new Headers(init.headers).get("if-match") ?? "";
          if (book.rejected) return new Response(null, { status: 412 });
          const body = JSON.parse(String(init.body));
          puts.push(body);
          book.progress = body.progress;
          book.updated = new Date().toISOString().replace("Z", "");
          return Response.json({ ...body, source_id: book.sourceId, updated_at: book.updated + "+00:00" });
        }
        if (endpoint.endsWith("/file")) {
          if (new Headers(init.headers).get("range") === "bytes=0-0") {
            return new Response(new Uint8Array(epub.subarray(0, 1)), {
              status: 206,
              headers: {
                etag: `"${book.digest}"`,
                "content-range": `bytes 0-0/${epub.length}`,
              },
            });
          }
          return new Response(new Uint8Array(epub));
        }
        if (endpoint.endsWith("/position")) {
          book.beforeReply();
          if (book.code !== 200) return new Response(null, { status: book.code });
          return Response.json(
            {
              source_id: book.sourceId,
              updated_at: book.positionTime || book.updated,
              progress: book.detailProgress ?? book.progress,
              locator: { href: "chapter-" + book.chapter + ".xhtml", progression: 0.5 },
            },
            book.conditional
              ? { headers: { ETag: book.tag, "x-zhaoxi-source-version": book.version } }
              : {},
          );
        }
      },
      { syncMode: twoWay ? "push_and_pull" : "pull_only", syncIntel: false },
    );
    const position = () => relay.db.listEntries().items[0]!;
    const advance = () =>
      Object.assign(book, {
        updated: "2026-11-24T02:05:00.000012",
        progress: 8 / 9,
        chapter: 3,
      });
    return { ...relay, book, position, advance, puts };
  }

  it("sends a confirmed bookmark once, with only structural position fields", async () => {
    const { db, engine, puts, position, book, calls } = bookmarkFixture(true);
    await engine.syncNow();
    const { id } = position();
    expect(engine.phoneOption(id)).toBeUndefined();
    db.setReadingPosition(
      id,
      3,
      JSON.stringify({
        progressPct: 84,
        anchor: null,
        quote: "private selection",
        localPath: "/private/paper",
      }),
    );
    const local = db.getReadingPosition(id);
    await engine.syncNow();
    expect(puts).toEqual([]);
    const offer = engine.phoneOption(id)!;
    expect(offer).toMatchObject({
      progressPct: 84,
      remotePct: 44,
      host: "relay.example.test",
      physicalPage: 3,
    });
    await expect(engine.sendPositionToPhone(id, "wrong")).rejects.toThrow();
    expect(puts).toEqual([]);
    const sending = engine.sendPositionToPhone(id, offer.confirmation);
    await expect(engine.sendPositionToPhone(id, offer.confirmation)).rejects.toThrow();
    await sending;
    expect(book.ifMatch).toEqual('"zx-pos-' + "a".repeat(64) + '"');
    expect(puts).toEqual([
      { progress: 0.84, label: "第 3 节", locator: { cfi: "epubcfi(/6/6!)", progression: 0 } },
    ]);
    await expect(engine.sendPositionToPhone(id, offer.confirmation)).rejects.toThrow();
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    expect(puts).toHaveLength(1);
    expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(3);
    expect(db.getReadingPosition(id)).toEqual(local);
    expect(engine.resumeChoice(id, local?.updatedAt)).toBeUndefined();
    expect(engine.phoneOption(id)).toBeUndefined();
  });

  it.each(["role", "newer", "book", "moved", "address", "disabled"])(
    "cancels a stale phone confirmation after a change to %s",
    async (change) => {
      const { db, engine, book, puts, position } = bookmarkFixture(true);
      await engine.syncNow();
      const { id } = position();
      db.setReadingPosition(id, 3, JSON.stringify({ progressPct: 84 }));
      const offer = engine.phoneOption(id)!;
      expect(offer.confirmation).toHaveLength(64);
      if (change === "role") book.role = "mobile";
      if (change === "newer") book.progress = 0.92;
      if (change === "book") book.version = "other-file";
      if (change === "moved")
        book.beforeSend = () => db.setReadingPosition(id, 3, JSON.stringify({ progressPct: 93 }));
      if (change === "address") engine.updateConfig({ vpsUrl: "https://new.invalid" });
      if (change === "disabled") engine.updateConfig({ syncMode: "pull_only" });
      await expect(engine.sendPositionToPhone(id, offer.confirmation)).rejects.toThrow();
      expect(puts).toEqual([]);
    },
  );

  it.each([
    "details",
    "edition",
    "digest",
    "same chapter",
    "missing",
    "conflict",
    "stripped ETag",
    "weak ETag",
  ])("will not replace a phone position after a failed %s check", async (change) => {
    const { db, engine, book, puts, position } = bookmarkFixture(true);
    await engine.syncNow();
    const { id } = position();
    db.setReadingPosition(id, 3, JSON.stringify({ progressPct: 76 }));
    const offer = engine.phoneOption(id)!;
    if (change === "details") book.detailProgress = 0.93;
    if (change === "edition") book.sourceId = "other";
    if (change === "digest") book.digest = "f".repeat(64);
    if (change === "same chapter") book.chapter = 3;
    if (change === "missing") book.code = 404;
    if (change === "conflict") book.rejected = true;
    if (change === "stripped ETag") book.tag = "";
    if (change === "weak ETag") book.tag = "W/" + book.tag;
    await expect(engine.sendPositionToPhone(id, offer.confirmation)).rejects.toThrow();
    expect(puts).toEqual([]);
  });

  it("uses the same detailed checks on older relays without an ETag for positions", async () => {
    const { db, engine, position, book, puts } = bookmarkFixture(true);
    book.conditional = false;
    await engine.syncNow();
    const { id } = position();
    db.setReadingPosition(id, 3, JSON.stringify({ progressPct: 91, note: "private" }));
    await engine.sendPositionToPhone(id, engine.phoneOption(id)!.confirmation);
    expect(book.ifMatch).toBe("");
    expect(puts).toEqual([
      { progress: 0.91, locator: { cfi: "epubcfi(/6/6!)", progression: 0 }, label: "第 3 节" },
    ]);
  });

  it("keeps transfer unavailable to pull-only devices, local namesakes and a phone that read further", async () => {
    const { db, engine, position, puts } = bookmarkFixture();
    await engine.syncNow();
    const { id } = position();
    db.setReadingPosition(id, 3, JSON.stringify({ progressPct: 92 }));
    expect(engine.phoneOption(id)).toBeUndefined();
    engine.updateConfig({ syncMode: "push_and_pull" });
    await engine.syncNow();
    expect(engine.phoneOption(id)).toBeTruthy();
    const local = db.saveEntry({ title: "两端接着读", kind: "note", body: "本机同名内容" });
    db.setReadingPosition(local.id, 1, JSON.stringify({ progressPct: 98 }));
    expect(engine.phoneOption(local.id)).toBeUndefined();
    db.setReadingPosition(id, 1, JSON.stringify({ progressPct: 27 }));
    expect(engine.phoneOption(id)).toBeUndefined();
    expect(puts).toEqual([]);
  });

  it("continues to pick up a phone's next chapter after restart, without fetching unchanged positions", async () => {
    const { engine, db, fetchFn, configPath, calls, writes, position, advance } = bookmarkFixture();
    const first = await engine.syncNow();
    expect(first).toMatchObject({ positionsPulled: 1, libraryPulled: 1, warnings: [] });
    expect(position()).toMatchObject({
      lastReadPage: 2,
      readingProgress: 44,
      lastReadAt: "2026-11-24T02:00:00.000Z",
    });
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    advance();
    const restarted = new VpsSyncEngine({ db, fetchFn, configPath });
    try {
      const next = await restarted.syncNow();
      expect(next).toMatchObject({ positionsPulled: 1, libraryPulled: 0, warnings: [] });
      expect(next.status.lastLibraryChangeAt).toBeTruthy();
      expect(position()).toMatchObject({
        lastReadPage: 3,
        readingProgress: 88,
        lastReadAt: "2026-11-24T02:05:00.000Z",
      });
      expect((await restarted.syncNow()).status.lastLibraryChangeAt).toBe(next.status.lastLibraryChangeAt);
      expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(2);
      expect(calls.filter((p) => p.endsWith("/file"))).toHaveLength(1);
      expect(writes).toEqual([]);
    } finally {
      restarted.stopBackgroundPolling();
    }
  });

  it("leaves a desktop page turn alone, even if it occurs during a position request", async () => {
    const { engine, db, book, calls, position, advance } = bookmarkFixture();
    await engine.syncNow();
    advance();
    book.beforeReply = () =>
      db.setReadingPosition(position().id, 1, JSON.stringify({ anchor: "local", progressPct: 11 }));
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    expect(position()).toMatchObject({ lastReadPage: 1, readingProgress: 11 });
    book.beforeReply = () => {
      throw new Error("should not read again");
    };
    book.updated = "2026-11-24T02:06:00Z";
    expect((await engine.syncNow()).warnings).toEqual([]);
    expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(2);
  });

  it("offers a newer synced bookmark alongside manual progress until a desktop page turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-24T02:02:00Z"));
    const { db, engine, advance, position, calls } = bookmarkFixture();
    await engine.syncNow();
    const { id } = position();
    db.setReadingPosition(id, 1, JSON.stringify({ anchor: "local", progressPct: 15 }));
    const manual = db.getReadingPosition(id)!;
    vi.setSystemTime(new Date("2026-11-24T02:06:00Z"));
    advance();
    const synced = await engine.syncNow();
    expect(synced.positionsPulled).toBe(0);
    expect(synced.status.lastLibraryChangeAt).toEqual("2026-11-24T02:06:00.000Z");
    expect(db.getReadingPosition(id)).toEqual(manual);
    expect(engine.resumeChoice(id, position().lastReadAt)).toMatchObject({
      physicalPage: 3,
      progressPct: 88,
    });
    await engine.syncNow();
    expect(engine.resumeChoice(id, position().lastReadAt)?.physicalPage).toBe(3);
    expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(2);
    db.setReadingPosition(id, 2, JSON.stringify({ anchor: "new", progressPct: 48 }));
    expect(engine.resumeChoice(id, position().lastReadAt)).toBeUndefined();
    engine.updateConfig({ enabled: false });
    expect(engine.resumeChoice(id, manual.updatedAt)).toBeUndefined();
  });

  it("checks the entire position inside the write transaction, including changes in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, engine, position } = bookmarkFixture();
    await engine.syncNow();
    const { id } = position();
    db.setReadingPosition(id, 2, JSON.stringify({ anchor: "first", progressPct: 40 }));
    const first = db.getReadingPosition(id)!;
    db.setReadingPosition(id, 2, JSON.stringify({ anchor: "second", progressPct: 47 }));
    const second = db.getReadingPosition(id)!;
    expect(second.updatedAt).toEqual(first.updatedAt);
    expect(db.restoreReadingPosition(id, first, { ...first, physicalPage: 3 })).toBeNull();
    expect(db.getReadingPosition(id)).toEqual(second);
    expect(db.restoreReadingPosition(id, null, first)).toBeNull();
    expect(db.getReadingPosition(id)).toEqual(second);
  });

  it("rejects stale lists and out-of-order responses, then recovers from missing positions", async () => {
    const { engine, book, position, advance } = bookmarkFixture();
    await engine.syncNow();
    advance();
    book.updated = "2026-11-24T01:59:00Z";
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    advance();
    book.positionTime = "2026-11-24T01:59:00Z";
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    book.code = 404;
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    expect(position()).toMatchObject({ lastReadPage: 2, readingProgress: 44 });
    book.positionTime = "";
    book.updated = "2026-11-24T02:07:00Z";
    book.code = 200;
    book.chapter = 9;
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    book.updated = "2026-11-24T02:09:00Z";
    book.chapter = 3;
    expect((await engine.syncNow()).positionsPulled).toBe(1);
    expect(position()).toMatchObject({ lastReadPage: 3, readingProgress: 88 });
  });

  it("never rolls back a newer detail when the next directory snapshot is still behind", async () => {
    const { engine, book, position, calls } = bookmarkFixture();
    Object.assign(book, {
      updated: "2026-11-24T10:01:00",
      positionTime: "2026-11-24T10:08:00Z",
      progress: 8 / 9,
      chapter: 3,
    });
    expect((await engine.syncNow()).positionsPulled).toBe(1);
    Object.assign(book, {
      updated: "2026-11-24T10:04:00Z",
      positionTime: "",
      progress: 4 / 9,
      chapter: 2,
    });
    expect((await engine.syncNow()).positionsPulled).toBe(0);
    expect(position()).toMatchObject({
      lastReadAt: "2026-11-24T10:08:00.000Z",
      lastReadPage: 3,
      readingProgress: 88,
    });
    expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(1);
    book.updated = "2026-11-24T10:09:00Z";
    expect((await engine.syncNow()).positionsPulled).toBe(1);
    expect(position().lastReadPage).toBe(2); // A deliberate return to an earlier chapter.
  });

  it.each([404, 204, 200])(
    "retries a temporarily absent bookmark (%i) without polling in a loop",
    async (code) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.parse("2026-11-24T12:00:00Z");
      vi.setSystemTime(start);
      const { engine, book, position, calls } = bookmarkFixture();
      book.code = code;
      if (code === 200) book.chapter = 99;
      expect((await engine.syncNow()).positionsPulled).toBe(0);
      expect(position().lastReadPage).toBeNull();
      book.code = 200;
      book.chapter = 2;
      vi.setSystemTime(start + 10_000);
      await engine.syncNow();
      expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(1);
      vi.setSystemTime(start + 31_000);
      expect((await engine.syncNow()).positionsPulled).toBe(1);
      expect(position().lastReadPage).toBe(2);
      vi.setSystemTime(start + 300_000);
      await engine.syncNow();
      expect(calls.filter((p) => p.endsWith("/position"))).toHaveLength(2);
    },
  );

  it("keeps independent desktop bookmarks isolated across workers and mismatched source ids", async () => {
    const { engine, db, book, position, advance } = bookmarkFixture();
    await engine.syncNow();
    advance();
    book.sourceId = "other";
    expect((await engine.syncNow()).warnings).toHaveLength(1);
    book.sourceId = "observatory";
    engine.updateConfig({ workerId: "another-desktop" });
    expect(await engine.syncNow()).toMatchObject({ positionsPulled: 0, warnings: [] });
    expect(db.listEntries().total).toBe(1);
    expect(position()).toMatchObject({ lastReadPage: 2, readingProgress: 44 });
  });

  it("pulls books and notes on an explicit HTTPS port without exposing an invalid library link", async () => {
    const epub = buildMinimalEpubBuffer({
      title: "移动书房",
      chapters: [{ title: "观察", html: "<p>" + quote + "</p>" }],
    });
    const { db, engine, calls, writes } = fixture(
      (endpoint) => {
        if (endpoint === "sources")
          return Response.json([
            {
              id: "book-port",
              title: "移动书房",
              view: "epub",
              version: { id: "v1", final_url: "https://relay.example.test:9443/book" },
            },
            { id: "notes-port", title: "课堂笔记", view: "md", version: { id: "v4" }, parse: {} },
          ]);
        if (endpoint === "sources/book-port/file") return new Response(new Uint8Array(epub));
        if (endpoint === "sources/notes-port/text")
          return Response.json({ blocks: [{ kind: "paragraph", text: "听课记录" }] });
        if (endpoint === "sources/book-port/annotations")
          return Response.json([
            { id: "phone", source_id: "book-port", quote, note: "手机端注记", highlight: true },
          ]);
        return undefined;
      },
      { vpsUrl: "https://relay.example.test:8443/reading", syncMode: "pull_only" },
    );
    const result = await engine.syncNow();
    expect(result.ok).toBe(true);
    expect(result.libraryPulled).toBe(2);
    expect(result.notesPulled).toBe(1);
    expect(db.listEntries().items.every((e) => !e.url)).toBe(true);
    expect((await engine.syncNow()).libraryPulled).toBe(0);
    expect(db.listEntries().items).toHaveLength(2);
    expect(calls.filter((p) => p.endsWith("/file"))).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("syncs real EPUB content and mobile notes into durable local records, then preserves both versions on conflict", async () => {
    const epub = buildMinimalEpubBuffer({
      title: "共享电子书",
      chapters: [{ title: "第一章", html: "<p>" + quote + "</p>" }],
    });
    let remoteText = "手机批注";
    const { db, engine, writes, calls } = fixture(
      (endpoint) => {
        if (endpoint === "sources")
          return Response.json([{ id: "book", view: "epub", title: "共享电子书", version: { id: "v1" } }]);
        if (endpoint === "sources/book/file") return new Response(new Uint8Array(epub));
        if (endpoint.endsWith("/annotations"))
          return Response.json([
            { id: "note", source_id: "book", quote, note: remoteText, highlight: true, question: true },
          ]);
        return undefined;
      },
      { syncMode: "pull_only" },
    );
    const first = await engine.syncNow();
    expect(first.ok).toBe(true);
    expect(first.libraryPulled).toBe(1);
    expect(first.notesPulled).toBe(1);
    const entry = db.getEntry(db.listEntries().items[0]!.id)!;
    expect(entry.kind).toBe("epub");
    expect(entry.blobSha256).toBe(createHash("sha256").update(epub).digest("hex"));
    expect(db.getEntryChapters(entry.id)[0]?.text).toContain(quote);
    const paragraph = db.getReadingState(entry.id).paragraphs[0]!;
    expect(paragraph).toMatchObject({ marked: true, highlighted: true, note: "手机批注" });
    const fullText = vi.spyOn(db, "getEntryPages");
    const state = vi.spyOn(db, "getReadingState");
    expect((await engine.syncNow()).notesPulled).toBe(0);
    expect(fullText).not.toHaveBeenCalled();
    expect(state.mock.calls.every(([, options]) => options?.includePages === false)).toBe(true);
    expect(calls.filter((key) => key.endsWith("/file"))).toHaveLength(1);
    db.upsertReadingParagraph({ ...paragraph, note: "本机版本" });
    remoteText = "手机新版";
    const conflict = await engine.syncNow();
    expect(conflict.warnings.join("")).toContain("批注");
    expect(db.getEntry(entry.id)?.note).toContain("手机新版");
    expect(db.getReadingState(entry.id).paragraphs[0]?.note).toBe("本机版本");
    expect(writes).toEqual([]);
  });

  it("sends an opted-in local original and note using the relay action protocol exactly once", async () => {
    const { db, engine, writes } = fixture(
      (endpoint) => {
        if (endpoint === "actions/library.add_text") {
          return Response.json({ status: "done", result: { source_id: "doc1", version_id: "v" } });
        }
        if (endpoint === "sources")
          return Response.json([{ id: "doc1", title: "共享资料", version: { id: "v" } }]);
        if (endpoint === "actions/reading.highlight" || endpoint === "actions/reading.edit_annotation") {
          return Response.json({ status: "done", result: { annotation_id: "n" } });
        }
        return undefined;
      },
      { syncOriginals: true, syncNotes: true },
    );
    const { entry } = translated(db);
    const first = await engine.syncNow();
    expect(first.ok).toBe(true);
    expect(first.originalsPushed).toBe(1);
    expect(first.notesPushed).toBe(2);
    expect(
      writes
        .filter((w) => w.endpoint === "actions/reading.highlight")
        .map((w) => (w.body.params as Json).note),
    ).toEqual(["本地批注", "本地私有笔记"]);
    expect(writes.find((w) => w.endpoint === "actions/library.add_text")?.body.params).toMatchObject({
      text: entry.body,
    });
    expect(writes.find((w) => w.endpoint === "actions/reading.highlight")?.body.params).toMatchObject({
      source_id: "doc1",
      quote,
      note: "本地批注",
    });
    for (const write of writes.filter((w) => w.endpoint.startsWith("actions/"))) {
      expect(String(write.body.idempotency_key)).toMatch(/^wagent:[a-f0-9]{64}$/u);
    }
    const count = writes.length;
    await engine.syncNow();
    expect(writes).toHaveLength(count);
    expect(db.listEntries().total).toBe(1);
  });

  it("serializes original files as real multipart data and registers only verified content hashes", async () => {
    const original = buildMinimalEpubBuffer({
      title: "电子书",
      chapters: [{ title: "引言", html: "<p>" + quote + "</p>" }],
    });
    const sha256 = createHash("sha256").update(original).digest("hex");
    let attempts = 0;
    const { db, engine, writes } = fixture(
      async (endpoint, init) => {
        if (endpoint === "uploads") {
          expect(init.body).toBeInstanceOf(ArrayBuffer);
          const request = new Request("http://127.0.0.1/fake-upload", init);
          const blob = (await request.formData()).get("file") as File;
          expect(blob.type).toBe("application/epub+zip");
          expect(Buffer.from(await blob.arrayBuffer())).toEqual(original);
          return Response.json({
            size: original.byteLength,
            blob_sha256: attempts++ === 0 ? "bad-hash" : sha256,
          });
        }
        if (endpoint === "actions/library.add_file") {
          return Response.json({ status: "done", result: { source_id: "book", version_id: "v" } });
        }
        return undefined;
      },
      { syncMode: "push_only", syncOriginals: true, syncIntel: false },
    );
    const blobs = path.join(path.dirname(db.dbPath), "blobs");
    fs.mkdirSync(blobs);
    fs.writeFileSync(path.join(blobs, sha256 + ".epub"), original);
    db.saveEntry({ kind: "epub", title: "电子书", blobSha256: sha256, blobBytes: original.length });
    expect((await engine.syncNow()).warnings.join("")).toContain("校验失败");
    expect(writes.filter((w) => w.endpoint === "actions/library.add_file")).toHaveLength(0);
    expect((await engine.syncNow()).originalsPushed).toBe(1);
    expect((await engine.syncNow()).originalsPushed).toBe(0);
    expect(writes.find((w) => w.endpoint === "actions/library.add_file")?.body.params).toMatchObject({
      filename: "电子书.epub",
      kind: "book",
      mime: "application/epub+zip",
      blob_sha256: sha256,
    });
  });

  it("recovers a transient bilingual index timeout once and never replays an uncertain write", async () => {
    let reads = 0;
    const { engine, db, writes } = fixture(
      (endpoint) => {
        if (endpoint === "hub/bilingual/index?limit=400" && ++reads === 1)
          throw new DOMException("timeout", "TimeoutError");
        if (endpoint === "hub/mac/sync-bilingual") throw new DOMException("timeout", "TimeoutError");
        return undefined;
      },
      { syncIntel: false, syncLibrary: true, syncOriginals: false },
    );
    translated(db);
    const result = await engine.syncNow();
    expect(reads).toBe(2);
    expect(writes.filter((w) => w.endpoint === "hub/mac/sync-bilingual")).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.status.lastError).toContain("请求超时");
    expect(result.status.lastSuccessAt).toBeNull();
  });

  it.each([403, 503])("bounds bilingual read attempts after HTTP %i", async (status) => {
    const { engine, calls } = fixture((endpoint) =>
      endpoint === "hub/bilingual/index?limit=400" ? Response.json({}, { status }) : undefined,
    );
    expect((await engine.syncNow()).ok).toBe(false);
    expect(calls.filter((path) => path.startsWith("hub/bilingual/index"))).toHaveLength(
      status === 403 ? 1 : 2,
    );
  });

  it("reports each synchronization phase without presenting a timeout as a successful run", async () => {
    const seen = new Set<string | null>();
    let fail = false;
    const { engine } = fixture(
      (endpoint) => {
        seen.add(engine.getStatus().phase);
        if (fail && endpoint === "hub/intel") throw new DOMException("slow connection", "TimeoutError");
        return undefined;
      },
      { syncMode: "pull_only" },
    );
    expect(engine.getStatus()).toMatchObject({ phase: null, lastSuccessAt: null });
    const success = await engine.syncNow();
    expect(success.ok).toBe(true);
    expect([...seen]).toEqual(["connecting", "intel", "library", "bilingual"]);
    expect(success.status.phase).toBeNull();
    expect(success.status.lastSuccessAt).toBeTruthy();
    fail = true;
    expect((await engine.syncNow()).ok).toBe(false);
    expect(engine.getStatus()).toMatchObject({ phase: null, lastSuccessAt: success.status.lastSuccessAt });
    expect(engine.getStatus().lastError).toContain("请求超时");
    engine.updateConfig({ deviceToken: "second-test-device" });
    expect(engine.getStatus().lastSuccessAt).toBeNull();
  });

  it("uses new polling intervals after settings changes and stops immediately when disabled", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { engine, calls } = fixture(undefined, { pollIntervalMs: 30_000, syncMode: "pull_only" });
    engine.startBackgroundPolling();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(0);
    engine.updateConfig({ pollIntervalMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toContain("devices/me");
    engine.updateConfig({ enabled: false });
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.length).toBe(before);
    engine.stopBackgroundPolling();
  });

  it("retries incomplete source downloads and waits for the first available text before admitting a document", async () => {
    const epub = buildMinimalEpubBuffer({
      title: "临时失败",
      chapters: [{ title: "引言", html: "<p>" + quote + "</p>" }],
    });
    let available = false;
    const { engine, db } = fixture(
      (endpoint) => {
        if (endpoint === "sources")
          return Response.json([
            { id: "book", title: "电子书", view: "epub", version: { id: "v1" } },
            {
              id: "article",
              title: "网页",
              view: "text",
              version: { id: "v1" },
              parse: available ? { id: "run" } : null,
            },
          ]);
        if (endpoint === "sources/book/file") {
          return available ? new Response(new Uint8Array(epub)) : Response.json({}, { status: 503 });
        }
        if (endpoint === "sources/article/text")
          return Response.json({ blocks: [{ text: quote, page: 1 }] });
        return undefined;
      },
      { syncMode: "pull_only", syncIntel: false },
    );
    expect((await engine.syncNow()).warnings.join("")).toContain("503");
    expect(db.listEntries().total).toBe(0);
    available = true;
    expect((await engine.syncNow()).libraryPulled).toBe(2);
    expect(db.listEntries().total).toBe(2);
    expect((await engine.syncNow()).libraryPulled).toBe(0);
    expect(db.listEntries().total).toBe(2);
  });

  it("retries an unconfirmed unread and restore across restarts and clears every remote alias", async () => {
    let items: Json[] = ["article", "alias"].map((id) => ({
      id,
      title: "论文",
      url,
      openedAt: "2026-12-01",
      dismissed: true,
      custom: id,
    }));
    let confirmed = false;
    const { engine, db, fetchFn, configPath, writes } = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json({ items, profile_revision: 1 });
        if (endpoint === "hub/mac/sync-intel") {
          if (confirmed) items = JSON.parse(String(init.body)).items;
          return Response.json({ items, profile_revision: 1 });
        }
      },
      { syncLibrary: false },
    );
    await engine.syncNow();
    const id = db.listIntelItems({ includeDismissed: true })[0]!.id;
    expect(db.getIntelItem(id)?.openedAt).toBeTruthy();
    db.updateIntelItemState({ id, markUnread: true, dismissed: false });
    expect((await engine.syncNow()).ok).toBe(false);
    confirmed = true;
    const next = new VpsSyncEngine({ db, fetchFn, configPath });
    expect((await next.syncNow()).ok).toBe(true);
    for (const row of items) expect(row).toMatchObject({ openedAt: null, dismissed: false, custom: row.id });
    await next.syncNow();
    expect(writes).toHaveLength(2);
    expect(db.getIntelItem(id)).toMatchObject({ openedAt: null, dismissed: false });
  });

  it("converges after offline edits and a phone restore across two independent desktop libraries", async () => {
    let shared: Json = {
      profile_revision: 1,
      items: [{ id: "first", title: "跨设备阅读", url, openedAt: null, dismissed: false }],
    };
    const relay = (endpoint: string, init: RequestInit) => {
      if (endpoint === "hub/intel") return Response.json(shared);
      if (endpoint === "hub/mac/sync-intel") {
        shared = JSON.parse(String(init.body));
        return Response.json(shared);
      }
    };
    const mac = fixture(relay, { syncLibrary: false, deviceToken: "mac-test" });
    const win = fixture(relay, { syncLibrary: false, deviceToken: "win-test" });
    const sync = async (device: typeof mac) => expect((await device.engine.syncNow()).ok).toBe(true);
    await sync(mac);
    await sync(win);
    const a = mac.db.listIntelItems()[0]!.id;
    const b = win.db.listIntelItems()[0]!.id;
    mac.db.updateIntelItemState({ id: a, markOpened: true });
    win.db.updateIntelItemState({ id: b, dismissed: true });
    await sync(mac);
    await sync(win);
    await sync(mac);
    expect(mac.db.getIntelItem(a)).toMatchObject({ openedAt: expect.any(String), dismissed: true });
    expect(win.db.getIntelItem(b)).toMatchObject({ openedAt: expect.any(String), dismissed: true });
    // A phone edits the shared snapshot while the Windows library is offline.
    (shared.items as Json[])[0]!.dismissed = false;
    win.db.updateIntelItemState({ id: b, markUnread: true });
    await sync(win);
    await sync(mac);
    const writes = mac.writes.length + win.writes.length;
    await sync(win);
    await sync(mac);
    expect(mac.db.getIntelItem(a)).toMatchObject({ openedAt: null, dismissed: false });
    expect(win.db.getIntelItem(b)).toMatchObject({ openedAt: null, dismissed: false });
    expect(mac.writes.length + win.writes.length).toBe(writes);
  });

  it("merges independent flag edits and allows a repeated dismissal after a remote restore", async () => {
    let item: Json = { id: "i", title: "论文", url, openedAt: "2026-12-01", dismissed: false };
    const { engine, db, writes } = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json({ items: [item], profile_revision: 1 });
        if (endpoint === "hub/mac/sync-intel") {
          item = JSON.parse(String(init.body)).items[0];
          return Response.json({ items: [item], profile_revision: 1 });
        }
      },
      { syncLibrary: false },
    );
    await engine.syncNow();
    const id = db.listIntelItems()[0]!.id;
    item.openedAt = null;
    db.updateIntelItemState({ id, dismissed: true });
    await engine.syncNow();
    expect(item).toMatchObject({ openedAt: null, dismissed: true });
    expect(db.getIntelItem(id)).toMatchObject({ openedAt: null, dismissed: true });
    item.dismissed = false;
    await engine.syncNow();
    expect(db.getIntelItem(id)?.dismissed).toBe(false);
    expect(writes).toHaveLength(1);
    db.updateIntelItemState({ id, dismissed: true });
    await engine.syncNow();
    expect(item.dismissed).toBe(true);
    expect(writes).toHaveLength(2);
  });

  it("pulls explicit reversals in pull-only mode without pushing personal edits", async () => {
    const item: Json = { id: "i", title: "论文", url, openedAt: "2026-12-01", dismissed: true };
    const { engine, db, writes } = fixture(
      (endpoint) =>
        endpoint === "hub/intel" ? Response.json({ items: [item], profile_revision: 1 }) : undefined,
      { syncLibrary: false, syncMode: "pull_only" },
    );
    await engine.syncNow();
    const id = db.listIntelItems({ includeDismissed: true })[0]!.id;
    item.openedAt = null;
    item.dismissed = false;
    await engine.syncNow();
    expect(db.getIntelItem(id)).toMatchObject({ openedAt: null, dismissed: false });
    const local = db.updateIntelItemState({ id, markOpened: true, dismissed: true });
    await engine.syncNow();
    expect(db.getIntelItem(id)).toEqual(local);
    expect(writes).toHaveLength(0);
    engine.updateConfig({ syncMode: "push_and_pull" });
    await engine.syncNow();
    expect(writes[0]?.body.items).toMatchObject([{ openedAt: local.openedAt, dismissed: true }]);
  });

  it("pushes restorations in push-only mode and leaves other remote edits alone", async () => {
    let item: Json = { id: "i", title: "论文", url, openedAt: "2026-12-01", dismissed: true };
    const { engine, db, writes } = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json({ items: [item], profile_revision: 1 });
        if (endpoint === "hub/mac/sync-intel") {
          item = JSON.parse(String(init.body)).items[0];
          return Response.json({ items: [item], profile_revision: 1 });
        }
      },
      { syncLibrary: false },
    );
    await engine.syncNow();
    engine.updateConfig({ syncMode: "push_only" });
    const id = db.listIntelItems({ includeDismissed: true })[0]!.id;
    db.updateIntelItemState({ id, markUnread: true, dismissed: false });
    await engine.syncNow();
    expect(item).toMatchObject({ openedAt: null, dismissed: false });
    item.openedAt = "2026-12-05";
    await engine.syncNow();
    expect(db.getIntelItem(id)?.openedAt).toBeNull();
    expect(item.openedAt).toBe("2026-12-05");
    expect(writes).toHaveLength(1);
    engine.updateConfig({ syncMode: "push_and_pull" });
    await engine.syncNow();
    expect(db.getIntelItem(id)?.openedAt).toBeTruthy();
    expect(writes).toHaveLength(1);
  });

  it("keeps personal reading state when another machine posts a new version of an Intel item", async () => {
    let remoteVersion = 1;
    const { engine, db, writes } = fixture(
      (endpoint) => {
        if (endpoint === "hub/intel")
          return Response.json({
            items: [
              {
                title: "新闻版本" + remoteVersion,
                originalTitle: remoteVersion === 1 ? "Original" : null,
                id: "remote",
                url,
                fetchedAt: "2026-12-0" + remoteVersion,
              },
            ],
          });
        return undefined;
      },
      { syncMode: "pull_only", syncLibrary: false },
    );
    await engine.syncNow();
    const item = db.listIntelItems()[0]!;
    const before = db.updateIntelItemState({ id: item.id, markOpened: true, dismissed: true });
    remoteVersion++;
    expect((await engine.syncNow()).intelPulled).toBe(1);
    expect(db.getIntelItem(item.id)).toMatchObject({
      title: "新闻版本2",
      originalTitle: "Original",
      openedAt: before.openedAt,
      dismissed: true,
    });
    expect(writes).toHaveLength(0);
  });

  it("rejects stale device decisions and checks each terminal status, including revocation", async () => {
    const { engine, writes } = fixture((endpoint, init) => {
      if (endpoint === "devices/pair/decide") {
        const data = JSON.parse(String(init.body)) as { approve: boolean };
        return Response.json({ id: "pair", status: data.approve ? "active" : "denied" });
      }
      if (endpoint === "devices/pair/revoke") return Response.json({ id: "pair", status: "revoked" });
      if (endpoint === "devices/other/revoke") return Response.json({ id: "different", status: "revoked" });
      return undefined;
    });
    expect((await engine.manageDevice({ deviceId: "pair", action: "approve" })).role).toBe("mobile");
    expect(writes[0]?.body.role).toBe("mobile");
    expect((await engine.manageDevice({ deviceId: "pair", action: "deny" })).status).toBe("denied");
    expect((await engine.manageDevice({ deviceId: "pair", action: "revoke" })).status).toBe("revoked");
    await expect(engine.manageDevice({ deviceId: "other", action: "revoke" })).rejects.toThrow("设备状态");
  });

  it("round-trips text, MCP notes and edits between two isolated desktop databases without echo uploads", async () => {
    const notes = new Map<string, Json>();
    let bundle: Json | null = null;
    let version = 0;
    let body = "";
    const relay = (endpoint: string, init: RequestInit) => {
      const payload = typeof init.body === "string" ? JSON.parse(init.body) : {};
      const done = (result: Json) => Response.json({ status: "done", result });
      if (endpoint === "actions/library.add_text") {
        body = payload.params.text;
        return done({ source_id: "doc", version_id: "original" });
      }
      if (endpoint === "sources")
        return Response.json(
          body
            ? [
                {
                  id: "doc",
                  title: "共同文献",
                  version: { id: "original" },
                  parse: { id: "parse" },
                  view: "text",
                },
              ]
            : [],
        );
      if (endpoint === "sources/doc/text") return Response.json({ blocks: [{ page: 1, text: body }] });
      if (endpoint === "sources/doc/annotations") return Response.json([...notes.values()]);
      if (endpoint === "actions/reading.highlight") {
        const id = "ann" + notes.size;
        notes.set(id, { id, highlight: true, ...payload.params });
        return done({ annotation_id: id });
      }
      if (endpoint === "actions/reading.edit_annotation") {
        const id = payload.params.annotation_id;
        notes.set(id, { ...notes.get(id), ...payload.params });
        return done({ annotation_id: id });
      }
      if (endpoint === "hub/mac/sync-bilingual") {
        version++;
        bundle = { ...payload.bundles[0], source_id: "doc", updated_at: String(version) };
        return Response.json({ synced_count: 1, updated_at: String(version) });
      }
      if (endpoint.startsWith("hub/bilingual/index"))
        return Response.json({ items: bundle ? [bundle] : [] });
      if (endpoint.startsWith("hub/bilingual?") && bundle) return Response.json(bundle);
      return undefined;
    };
    const primary = fixture(relay, { workerId: "primary", syncOriginals: true, syncNotes: true });
    const second = fixture(relay, { workerId: "second", syncOriginals: true, syncNotes: true });
    const { entry } = translated(primary.db);
    expect((await primary.engine.syncNow()).ok).toBe(true);
    expect((await second.engine.syncNow()).ok).toBe(true);
    const other = second.db.getEntry(second.db.listEntries().items[0]!.id)!;
    expect(second.db.listEntries().total).toBe(1);
    expect(other.body).toBe(quote);
    expect(other.note).toBe(entry.note);
    const paragraph = second.db.getReadingState(other.id).paragraphs[0]!;
    expect(paragraph.note).toBe("本地批注");
    expect(paragraph.analysisJson).toContain("初始译文");
    second.db.upsertReadingParagraph({
      ...paragraph,
      note: "副机批注",
      analysisJson: JSON.stringify({ translation: "副机校订", edited: true }),
    });
    second.db.appendNoteIdempotent({
      entryId: other.id,
      idempotencyKey: "research-mcp",
      text: "实验补充结论",
    });
    expect((await second.engine.syncNow()).ok).toBe(true);
    expect((await primary.engine.syncNow()).ok).toBe(true);
    expect(primary.db.getEntry(entry.id)?.note).toContain("实验补充结论");
    const updated = primary.db.getReadingState(entry.id).paragraphs[0]!;
    expect(updated.note).toBe("副机批注");
    expect(updated.analysisJson).toContain("副机校订");
    const count = primary.writes.length + second.writes.length;
    await primary.engine.syncNow();
    await second.engine.syncNow();
    expect(primary.writes.length + second.writes.length).toBe(count);
    expect(notes.size).toBe(2);
  });

  it("keeps section boundaries and translation gaps when compacting a partially translated long document", async () => {
    const primary = fixture(undefined, { syncMode: "push_only", syncIntel: false });
    const paragraphs = Array.from({ length: 590 }, (_, i) => `Paragraph ${i}. ${quote}`);
    const entry = primary.db.saveEntry({
      kind: "web",
      url,
      title: "Long review",
      body: ["## First part", ...paragraphs.slice(0, 295), "## Second part", ...paragraphs.slice(295)].join(
        "\n\n",
      ),
    });
    const blocks = splitEntryIntoParagraphBlocks(entry, []).filter((b) => b.kind !== "heading");
    expect(blocks.length).toBe(590);
    const translated: number[] = [];
    for (const [i, block] of blocks.entries()) {
      if ((i < 160 && i % 2 === 0) || i === 589) {
        primary.db.upsertReadingParagraph({
          entryId: entry.id,
          physicalPage: 1,
          anchor: block.anchor,
          quote: block.text,
          analysisJson: JSON.stringify({ translation: "对照 " + i, edited: i === 589 }),
        });
        translated.push(i);
      }
    }
    const sent = await primary.engine.syncNow();
    expect(sent.warnings).toEqual([]);
    expect(sent.bilingualPushed).toBe(1);
    const packets = primary.writes.find((row) => row.endpoint === "hub/mac/sync-bilingual")!.body
      .bundles as Json[];
    const packet = packets[0]!;
    expect((packet.paragraphs as Json[]).length).toBeLessThanOrEqual(300);
    const second = fixture(
      (path) => {
        if (path.includes("hub/bilingual/index"))
          return Response.json({
            items: [{ bundle_key: packet.bundle_key, url, kind: "web", updated_at: "2026-05-08" }],
          });
        if (path.startsWith("hub/bilingual?")) return Response.json(packet);
      },
      { syncMode: "pull_only", syncIntel: false },
    );
    const received = await second.engine.syncNow();
    expect(received.warnings).toEqual([]);
    const copy = second.db.findEntryByUrl(url)!;
    const state = second.db.getReadingState(copy.id, { includePages: true });
    const content = splitEntryIntoParagraphBlocks(copy, state.pages).filter((t) => t.kind !== "heading");
    expect(content.map((b) => b.text)).toEqual(paragraphs);
    expect(content[294]!.section).toBe("First part");
    expect(content[295]!.section).toBe("Second part");
    const notes = new Map(state.paragraphs.map((p) => [p.quote, JSON.parse(p.analysisJson ?? "{}")]));
    expect(notes.size).toBe(translated.length);
    for (const i of translated)
      expect(notes.get(paragraphs[i]!)).toMatchObject({ translation: "对照 " + i, edited: i === 589 });
  });

  it("round trips segmented PDF text, translated headings and repeated quotes without reusing a page", async () => {
    const geometry = [
      {
        physicalPage: 1,
        text: ["## Opening", quote, "The first observation should be reproducible.", quote].join("\n\n"),
      },
      { physicalPage: 2, text: [quote, "This is the second page of the paper."].join("\n\n") },
    ];
    const { db, engine, writes } = fixture(
      undefined,
      { syncIntel: false, syncMode: "push_only" },
      async () => geometry,
    );
    const entry = db.saveEntry({
      kind: "pdf",
      title: "Geometry",
      url,
      pages: geometry.map((p) => ({
        ...p,
        extractionStatus: "ok" as const,
        text: p.text.replace(/\n+/gu, " "),
      })),
    });
    const blocks = splitEntryIntoParagraphBlocks(entry, geometry);
    expect(blocks.length).toBe(6);
    const translations = ["开头", "第一处", "观察结果", "", "第二页", "第二段"];
    for (const [i, b] of blocks.entries()) {
      if (!translations[i]) continue;
      db.upsertReadingParagraph({
        entryId: entry.id,
        anchor: b.anchor,
        physicalPage: b.physicalPage,
        quote: b.text,
        analysisJson: JSON.stringify({ translation: translations[i], edited: i === 4 }),
      });
    }
    expect((await engine.syncNow()).bilingualPushed).toBe(1);
    const packet = (
      writes.find((w) => w.endpoint.endsWith("sync-bilingual"))!.body.bundles as {
        paragraphs: { kind: string; translation: string }[];
      }[]
    )[0]!;
    expect(packet.paragraphs.map((r) => r.translation)).toEqual(translations);
    expect(packet.paragraphs[0]?.kind).toBe("heading");
    const client = fixture(
      (ep) => {
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items: [packet] });
        if (ep.startsWith("hub/bilingual?key=")) return Response.json(packet);
      },
      { syncMode: "pull_only", syncIntel: false },
    );
    expect((await client.engine.syncNow()).bilingualPulled).toBe(1);
    const local = client.db.findEntryByUrl(url)!;
    const state = client.db.getReadingState(local.id);
    const result = resolveReadingBlocks(local, state.pages, state.paragraphs);
    expect(result.blocks.map((p) => JSON.parse(p.stored?.analysisJson || "{}").translation || "")).toEqual(
      translations,
    );
  });

  it("keeps long whole-page translations paired, and protects unmatched manual changes without blocking other books", async () => {
    const pageText = quote.repeat(52);
    const geometry = [{ physicalPage: 1, text: quote + "\n\n" + quote }];
    const { engine, db, writes } = fixture(
      undefined,
      { syncIntel: false, syncMode: "push_only" },
      async () => geometry,
    );
    for (const [title, saved] of [
      ["Flat PDF", pageText],
      ["Missing anchor", "An unmatched page"],
    ] as const) {
      const e = db.saveEntry({
        kind: "pdf",
        title,
        pages: [{ physicalPage: 1, text: pageText, extractionStatus: "ok" }],
      });
      db.upsertReadingParagraph({
        entryId: e.id,
        physicalPage: 1,
        anchor: "legacy",
        quote: saved,
        analysisJson: JSON.stringify({ translation: "整页手工译文", edited: true }),
      });
    }
    const run = await engine.syncNow();
    expect(run.bilingualPushed).toBe(1);
    expect(run.warnings.join("")).toContain("手工译文");
    const bundle = (writes.find((w) => w.endpoint.endsWith("sync-bilingual"))!.body.bundles as Json[])[0]!;
    expect(bundle.paragraphs).toMatchObject([
      { kind: "wagent-page", original: pageText, translation: "整页手工译文", edited: true },
    ]);
    const other = fixture(
      (ep) => {
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items: [bundle] });
        if (ep.startsWith("hub/bilingual?key=")) return Response.json(bundle);
      },
      { syncMode: "pull_only", syncIntel: false },
    );
    expect((await other.engine.syncNow()).bilingualPulled).toBe(1);
    const book = other.db.getEntry(other.db.listEntries().items[0]!.id)!;
    const saved = other.db.getReadingState(book.id);
    const restored = resolveReadingBlocks(book, saved.pages, saved.paragraphs).blocks;
    expect(restored).toHaveLength(1);
    expect(restored[0]?.text).toBe(pageText);
    expect(JSON.parse(restored[0]!.stored!.analysisJson!)).toMatchObject({
      edited: true,
      translation: "整页手工译文",
    });
  });

  it.each([false, true])(
    "verifies legacy exports against the relay's current edit flags before replacement (%s)",
    async (edited) => {
      const key = "url:" + url;
      const previousSource = "A previous unsegmented page.";
      const oldDigest = (value: unknown) =>
        createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const { engine, db, writes } = fixture(
        (ep) => {
          if (ep.startsWith("hub/bilingual/index"))
            return Response.json({ items: [{ bundle_key: key, url, updated_at: "first" }] });
          if (ep.startsWith("hub/bilingual?key="))
            return Response.json({
              bundle_key: key,
              entry_id: entry.id,
              paragraphs: [{ original: previousSource, translation: "旧版机翻", edited }],
            });
        },
        { syncMode: "push_only", syncIntel: false, workerId: "test-old" },
      );
      const { entry } = translated(db, "已核对", true);
      const scope = oldDigest([destination, "test-old"]);
      db.setReadingPreference(
        "sync:" + oldDigest([scope, "bundle:" + key]),
        JSON.stringify({
          updatedAt: "first",
          entryId: entry.id,
          digest: "legacy",
          baseline: [oldDigest([previousSource, "旧版机翻"])],
        }),
      );
      const result = await engine.syncNow();
      expect(result.ok).toBe(!edited);
      expect(result.bilingualPushed).toBe(edited ? 0 : 1);
      expect(writes.filter((w) => w.endpoint.endsWith("sync-bilingual"))).toHaveLength(edited ? 0 : 1);
    },
  );

  it("retains a paper's equation continuations on a device with only the aligned text", async () => {
    const bundle = {
      bundle_key: "test:paper",
      kind: "paper",
      url,
      paragraphs: [
        { original: "A = ∑", kind: "formula", translation: "" },
        { original: "k αk κ(f, f k), (8)", kind: "formula", translation: "" },
        { original: quote, kind: "paragraph", translation: "原文与译文并排显示。" },
      ],
    };
    const { engine, db } = fixture(
      (ep) => {
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items: [bundle] });
        if (ep.startsWith("hub/bilingual?key=")) return Response.json(bundle);
      },
      { syncMode: "pull_only", syncLibrary: false },
    );
    expect((await engine.syncNow()).bilingualPulled).toBe(1);
    const entry = db.findEntryByUrl(url)!;
    const data = db.getReadingState(entry.id);
    const { blocks } = resolveReadingBlocks(entry, data.pages, data.paragraphs);
    expect(blocks.map((b) => b.kind)).toEqual(["formula", "formula", "paragraph"]);
    expect(blocks[2]?.stored?.analysisJson).toContain("原文与译文并排显示。");
  });

  it("rejects mismatched group lengths without partially assigning another paragraph's translation", async () => {
    const bundle = {
      bundle_key: "entry:manual",
      paragraphs: [{ kind: "wagent-group", original: "a\u2029b", translation: "只有一行", edited: true }],
    };
    const { engine, db } = fixture(
      (ep) => {
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items: [bundle] });
        if (ep.startsWith("hub/bilingual?key=")) return Response.json(bundle);
      },
      { syncMode: "pull_only", syncIntel: false },
    );
    expect((await engine.syncNow()).warnings.join("")).toContain("段落数不符");
    expect(db.listEntries().total).toBe(0);
  });

  it("splits larger UTF-8 requests by bytes and checks acknowledgements without losing a book", async () => {
    const { db, engine, writes } = fixture(undefined, { syncIntel: false, syncMode: "push_only" });
    const titles = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const body = Array.from({ length: 135 }, (_, j) => "测试资料".repeat(115) + " " + j + " " + i).join(
        "\n\n",
      );
      const entry = db.saveEntry({ title: "长文 " + i, kind: "file", body });
      titles.add(entry.title);
      const first = splitEntryIntoParagraphBlocks(entry, [])[0]!;
      db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: first.anchor,
        quote: first.text,
        analysisJson: JSON.stringify({ translation: "正文" }),
      });
    }
    const result = await engine.syncNow();
    expect(result.bilingualPushed).toBe(5);
    const packets = writes.filter((row) => row.endpoint === "hub/mac/sync-bilingual");
    expect(packets.length).toBeGreaterThan(1);
    for (const packet of packets) {
      expect(Buffer.byteLength(JSON.stringify(packet.body))).toBeLessThan(1024 * 1024);
      for (const item of packet.body.bundles as Json[])
        expect(titles.delete(String(item.title))).toBe(true);
    }
    expect(titles.size).toBe(0);
    expect((await engine.syncNow()).bilingualPushed).toBe(0);
  });

  it("does not drop the last page of long translated works or silently truncate to the server batch size", async () => {
    const { db, engine, writes } = fixture(undefined, { syncMode: "push_only", syncIntel: false });
    const body = Array.from({ length: 305 }, (_, i) => quote + " Section " + i + ".").join("\n\n");
    const entry = db.saveEntry({ title: "论文", kind: "file", body });
    for (const [i, block] of splitEntryIntoParagraphBlocks(entry, []).entries()) {
      db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: block.anchor,
        quote: block.text,
        analysisJson: JSON.stringify({ translation: "译文 " + i }),
      });
    }
    for (let i = 0; i < 40; i++) {
      const other = db.saveEntry({ title: "其他资料 " + i, kind: "file", body: quote });
      db.upsertReadingParagraph({
        entryId: other.id,
        physicalPage: 1,
        anchor: "p1",
        quote,
        analysisJson: JSON.stringify({ translation: "其他译文" }),
      });
    }
    expect((await engine.syncNow()).bilingualPushed).toBe(41);
    const batches = writes
      .filter((w) => w.endpoint.endsWith("sync-bilingual"))
      .map((w) => w.body.bundles as Json[]);
    expect(batches.map((batch) => batch.length)).toEqual([40, 1]);
    const long = batches.flat().find((bundle) => bundle.entry_id === entry.id)!;
    expect((long.paragraphs as Json[]).length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(long)).toContain("译文 304");
  });
});

describe("Resumable desktop originals", () => {
  it("continues after a lost acknowledgement without publishing a partial book", async () => {
    const original = Buffer.alloc(147181, 55);
    const digest = createHash("sha256").update(original).digest("hex");
    const offsets: number[] = [];
    let received = 0;
    let published = 0;
    const { db, engine } = fixture(
      (endpoint, init) => {
        if (endpoint === "devices/me")
          return Response.json(
            { role: "desktop", status: "active" },
            { headers: { "x-wagent-sync": "1", "x-wagent-part-bytes": "65536" } },
          );
        if (endpoint === "hub/mac/sync-index") return Response.json([]);
        if (endpoint.startsWith("hub/mac/sync-blob/")) {
          if (init.method === "POST") {
            const start = Number(new URL(endpoint, "https://host.invalid/").searchParams.get("offset"));
            offsets.push(start);
            const bytes = Buffer.from(init.body as ArrayBuffer);
            expect(start).toBe(received);
            expect(new Headers(init.headers).get("x-wagent-part-sha256")).toBe(
              createHash("sha256").update(bytes).digest("hex"),
            );
            received += bytes.byteLength;
            if (offsets.length === 1) throw new DOMException("timeout", "TimeoutError");
          }
          return Response.json({ size: original.length, blob_sha256: digest, offset: received });
        }
        if (endpoint === "hub/mac/sync-source") {
          published++;
          return Response.json({
            id: "doc",
            title: "fixture",
            view: "pdf",
            version: { id: "v1", blob_sha256: digest, size: original.length },
            wagent: { kind: "pdf" },
            annotations: [],
          });
        }
        return undefined;
      },
      { syncOriginals: true, syncIntel: false },
    );
    const blobs = path.join(path.dirname(db.dbPath), "blobs");
    fs.mkdirSync(blobs);
    fs.writeFileSync(path.join(blobs, digest + ".pdf"), original);
    db.saveEntry({ kind: "pdf", title: "fixture", blobSha256: digest, blobBytes: original.length });
    expect((await engine.syncNow()).ok).toBe(false);
    expect(published).toBe(0);
    const final = await engine.syncNow();
    expect(final.ok).toBe(true);
    expect(published).toBe(1);
    expect(offsets).toEqual([0, 65536, 131072]);
    expect(received).toBe(original.length);
  });
});

describe("Pairing a new computer", () => {
  const pairCookie = "fixture_desktop_secret_2b1398887f0befbcbcc5689";
  it("keeps authorization server side and only saves a verified desktop after approval", async () => {
    let approved = false;
    const { engine, configPath, calls } = fixture((ep, init) => {
      const headers = new Headers(init.headers);
      if (ep === "devices/pair") {
        expect(headers.has("authorization")).toBe(false);
        expect(JSON.parse(String(init.body))).toEqual({ name: "书房", role: "desktop" });
        return Response.json(
          { id: "extra", role: "desktop", status: "pending", code: "000421" },
          { headers: { "set-cookie": "zx_device=" + pairCookie + "; HttpOnly; Secure; SameSite=strict" } },
        );
      }
      if (ep === "devices/me") {
        expect(headers.get("authorization")).toBe("Bearer " + pairCookie);
        return Response.json({ id: "extra", role: "desktop", status: approved ? "active" : "pending" });
      }
      return undefined;
    });
    await expect(engine.requestComputer(destination, "书房")).rejects.toThrow("清除旧令牌");
    engine.updateConfig({ clearDeviceToken: true });
    await expect(engine.requestComputer("http://outside.invalid", "书房")).rejects.toThrow("HTTPS");
    const enrollment = await engine.requestComputer(destination, "书房");
    expect(enrollment.code).toBe("000421");
    expect(await engine.requestComputer(destination, "书房")).toEqual(enrollment);
    expect(calls).toEqual(["devices/pair"]);
    await expect(engine.finishComputer("wrong")).rejects.toThrow("失效");
    await expect(engine.finishComputer(enrollment.session)).rejects.toThrow("等待批准");
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(pairCookie);
    expect(JSON.stringify(engine.getStatus())).not.toContain(pairCookie);
    approved = true;
    const confirmed = await engine.finishComputer(enrollment.session);
    expect(confirmed.config).toMatchObject({
      workerId: "书房",
      enabled: false,
      hasDeviceToken: true,
      vpsUrl: destination,
    });
    expect(confirmed.pairing).toBeUndefined();
    expect(JSON.stringify(confirmed)).not.toContain(pairCookie);
    expect(fs.readFileSync(configPath, "utf8")).toContain(pairCookie);
    expect(engine.updateConfig({ enabled: true }).config.enabled).toBe(true);
  });
  it.each([
    ["wrong", "desktop", "active"],
    ["requested", "mobile", "active"],
    ["requested", "desktop", "revoked"],
  ])("rejects an unrelated or unapproved grant (%s %s %s)", async (id, role, status) => {
    const { engine } = fixture((ep) => {
      if (ep === "devices/pair")
        return Response.json(
          { id: "requested", role: "desktop", status: "pending", code: "920105" },
          { headers: { "set-cookie": "zx_device=" + pairCookie + "; HttpOnly; Secure" } },
        );
      if (ep === "devices/me") return Response.json({ id, role, status });
      return undefined;
    });
    engine.updateConfig({ clearDeviceToken: true });
    const enrollment = await engine.requestComputer(destination, "Test");
    await expect(engine.finishComputer(enrollment.session)).rejects.toThrow("未获准");
    expect(engine.getStatus().config.hasDeviceToken).toBe(false);
  });
  it("expires pending requests and redacts network diagnostics without a new device token", async () => {
    vi.useFakeTimers();
    try {
      const { engine } = fixture((ep) => {
        if (ep === "devices/pair")
          return Response.json(
            { id: "request", role: "desktop", status: "pending", code: "920109" },
            { headers: { "set-cookie": "zx_device=" + pairCookie + "; HttpOnly; Secure" } },
          );
        throw new Error(pairCookie);
      });
      engine.updateConfig({ clearDeviceToken: true });
      const start = await engine.requestComputer(destination, "Test");
      await expect(engine.finishComputer(start.session)).rejects.toThrow("未能确认");
      await vi.advanceTimersByTimeAsync(901_000);
      await expect(engine.finishComputer(start.session)).rejects.toThrow("失效");
      expect(engine.getStatus().pairing).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Idle synchronization", () => {
  it("polls only the authenticated revision until either the server or a second SQLite connection changes", async () => {
    let current = "1".repeat(32);
    const { db, engine, calls } = fixture(
      (ep) => {
        if (ep === "devices/me")
          return Response.json(
            { role: "desktop", status: "active" },
            { headers: { "x-wagent-sync": "1", "x-wagent-revision": current } },
          );
        if (ep === "hub/mac/sync-index") return Response.json([]);
        return undefined;
      },
      { syncIntel: false },
    );
    const run = async (background = true) => {
      calls.length = 0;
      const response = await engine.syncNow(background);
      expect(response.ok).toBe(true);
      return [...calls];
    };
    await run();
    await run();
    expect(await run()).toEqual(["devices/me"]);
    expect(await run(false)).toContain("hub/mac/sync-index");
    current = "2".repeat(32);
    expect(await run()).toContain("hub/mac/sync-index");
    expect(await run()).toEqual(["devices/me"]);
    const other = openLibraryDatabase({ dbPath: db.dbPath });
    try {
      other.saveEntry({ kind: "note", title: "新增", body: "同步测试" });
    } finally {
      other.close();
    }
    expect(await run()).toContain("hub/mac/sync-index");
    await run();
    db.setReadingPreference("local-change", "true");
    expect(await run()).toContain("hub/mac/sync-index");
    expect(await run()).toEqual(["devices/me"]);
  });
});

describe("Recovering earlier zhaoxi editions", () => {
  const data = Buffer.from("fixture for two extractors");
  const sha = createHash("sha256").update(data).digest("hex");
  const owner = "entry:initial-desktop";
  const extracted = [
    {
      physicalPage: 1,
      text: quote + "\n\nA separate passage about taking study notes and comparing different editions.",
      extractionStatus: "ok" as const,
    },
  ];
  const flattened = "An old extractor produced very different text on this physical page. ".repeat(7);
  const headers = { "x-wagent-sync": "1", "x-wagent-page-translations": "1" };
  function openPdf(packet: Json | null, old = false) {
    const { engine, db, writes, calls } = fixture(
      (ep) => {
        if (ep === "devices/me") return Response.json({ role: "desktop", status: "active" }, { headers });
        if (ep === "hub/mac/sync-index")
          return Response.json([
            {
              id: "book",
              title: "Document",
              view: "pdf",
              version: { id: "edition-a", size: data.length, blob_sha256: sha },
              wagent: { kind: "pdf", bundle_key: owner },
              annotations: [],
            },
          ]);
        if (ep.startsWith("hub/bilingual/index")) return Response.json({ items: packet ? [packet] : [] });
        if (ep.startsWith("hub/bilingual?")) return Response.json(packet);
      },
      { syncIntel: false, syncMode: "push_and_pull" },
      async () => extracted,
    );
    const folder = path.join(path.dirname(db.dbPath), "blobs");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, sha + ".pdf"), data);
    const entry = db.saveEntry({
      kind: "pdf",
      title: "Document",
      blobSha256: sha,
      blobBytes: data.length,
      pages: old ? [{ ...extracted[0]!, text: flattened }] : extracted,
    });
    const view = () => {
      const state = db.getReadingState(entry.id);
      const result = resolveReadingBlocks(entry, extracted, state.paragraphs);
      return {
        paragraphs: result.blocks,
        pages: legacyPageCopies(entry, state.pages, state.paragraphs, result.used),
      };
    };
    return { db, entry, view, engine, writes, calls };
  }
  const wrap = (rows: Json[], extra: Json = {}) => ({
    source_id: "book",
    bundle_key: owner,
    updated_at: "v1",
    paragraphs: rows,
    ...extra,
  });
  const oldPage = {
    kind: "wagent-page",
    section: "第 1 页",
    original: flattened.trim(),
    translation: "曾经的整页译文",
    edited: true,
  };
  it("recovers whole pages only after verifying the exact PDF and ordered page list", async () => {
    const a = openPdf(wrap([oldPage]));
    const first = await a.engine.syncNow();
    expect(first).toMatchObject({ ok: true, bilingualPulled: 1, bilingualPushed: 0 });
    expect(a.view().pages.map((p) => p.translation)).toEqual([oldPage.translation]);
    expect(a.view().paragraphs.every((p) => !p.stored)).toBe(true);
    expect(await a.engine.syncNow()).toMatchObject({ ok: true, bilingualPulled: 0, bilingualPushed: 0 });
    expect(a.calls.filter((c) => c.startsWith("hub/bilingual?"))).toHaveLength(1);
    const wrong = openPdf(wrap([{ ...oldPage, section: "第 2 页" }]));
    expect((await wrong.engine.syncNow()).warnings.join("")).toContain("页序");
    expect(wrong.view().pages).toHaveLength(0);
  });

  it("keeps the mixed PDF page archive separate from segmented text and personal notes", async () => {
    const a = openPdf(null, true);
    const segment = a.view().paragraphs.find((b) => b.text === quote)!;
    a.db.upsertReadingParagraph({
      entryId: a.entry.id,
      anchor: segment.anchor,
      physicalPage: 1,
      quote,
      analysisPatch: { translation: "精读分段" },
    });
    a.db.upsertReadingParagraph({
      entryId: a.entry.id,
      anchor: "historical",
      physicalPage: 1,
      quote: flattened,
      note: "private test",
      analysisPatch: { translation: "整页旧译", edited: true },
    });
    expect(await a.engine.syncNow()).toMatchObject({ ok: true, bilingualPushed: 1 });
    const bundle = (
      a.writes.find((x) => x.endpoint === "hub/mac/sync-bilingual")!.body.bundles as Json[]
    )[0]!;
    expect(JSON.stringify(bundle)).not.toContain("private test");
    expect(JSON.stringify(bundle.paragraphs)).not.toContain("整页旧译");
    expect(bundle.legacy_pages).toMatchObject({
      blob_sha256: sha,
      version_id: "edition-a",
      page_count: 1,
      pages: [{ page: 1, translation: "整页旧译", edited: true }],
    });
    const b = openPdf({ ...bundle, updated_at: "v2" });
    expect(await b.engine.syncNow()).toMatchObject({ ok: true, bilingualPulled: 1, bilingualPushed: 0 });
    expect(b.view().pages.map((p) => p.translation)).toEqual(["整页旧译"]);
    expect(
      b
        .view()
        .paragraphs.map((p) => p.stored?.analysisJson)
        .join(),
    ).toContain("精读分段");
    expect(await b.engine.syncNow()).toMatchObject({ ok: true, bilingualPulled: 0, bilingualPushed: 0 });
    const stale = openPdf({
      ...bundle,
      legacy_pages: { ...(bundle.legacy_pages as Json), version_id: "another-version" },
      updated_at: "v2",
    });
    expect((await stale.engine.syncNow()).warnings.join()).toContain("不匹配");
    expect(stale.view().pages).toHaveLength(0);
  });

  it("uses a standalone note's exact old entry key and does not duplicate its text", async () => {
    let remote: Json = {};
    const { db, engine, writes } = fixture(
      (ep) => {
        if (ep === "devices/me") return Response.json({ role: "desktop", status: "active" }, { headers });
        if (ep === "hub/mac/sync-index") return Response.json([remote]);
        if (ep === "hub/mac/sync-source") return Response.json(remote);
      },
      { syncIntel: false, syncNotes: true, syncOriginals: true },
    );
    const note = db.saveEntry({ title: "Old notebook", kind: "note", body: quote });
    remote = {
      id: "standalone",
      view: "md",
      title: note.title,
      version: {
        id: "original",
        blob_sha256: createHash("sha256").update(note.body).digest("hex"),
        size: Buffer.byteLength(note.body),
      },
      wagent: { kind: "note", bundle_key: "entry:" + note.id },
      annotations: [],
    };
    expect((await engine.syncNow()).ok).toBe(true);
    expect((await engine.syncNow()).ok).toBe(true);
    expect(db.listEntries().total).toBe(1);
    expect(writes.filter((w) => w.endpoint === "hub/mac/sync-source").length).toBeLessThanOrEqual(1);
  });
});

it("imports only a preview of the remote interests without overwriting local choices", async () => {
  const topic = { id: "cloud", label: "论文", weight: 1, quota: 3, expiresAt: null };
  const { db, engine } = fixture(
    (endpoint) =>
      endpoint === "hub/intel"
        ? Response.json({
            items: [],
            profile_revision: 9,
            profile: {
              focusTopics: [topic],
              digestFormat: { strictFocus: true, excludedTopics: ["广告"] },
              preferredModel: "remote-model",
            },
          })
        : undefined,
    { syncMode: "pull_only", syncIntel: true },
  );
  const before = db.getIntelProfile();
  await engine.syncNow();
  expect(engine.getSharedFocus()).toEqual({
    focusTopics: [topic],
    strictFocus: true,
    excludedTopics: ["广告"],
  });
  expect(db.getIntelProfile()).toEqual(before);
  engine.updateConfig({deviceToken:"replacement-token"});
  expect(engine.getSharedFocus()).toBeNull();
  engine.updateConfig({ syncIntel: false });
  expect(engine.getSharedFocus()).toBeNull();
});

describe("cross-device editorial conflicts", () => {
  const localTopic = { id: "a", label: "后训练", weight: 10, expiresAt: null };
  const cloudTopic = { id: "b", label: "强化学习", weight: 8, expiresAt: null };
  const edit = (db: LibraryDatabase, label: string) => {
    db.applyIntelProfilePatch({
      baseRevision: db.getIntelProfile().revision,
      patch: { replaceFocus: [{ ...localTopic, label }], summary: "本机编辑" },
    });
  };
  function pair() {
    let remote: Json = {
      profile_revision: 2,
      profile: {
        focusTopics: [cloudTopic],
        digestFormat: { strictFocus: true, excludedTopics: ["广告"] },
        customFlag: "preserve",
      },
      items: [],
    };
    const local = fixture(
      (endpoint, init) => {
        if (endpoint === "hub/intel") return Response.json(remote);
        if (endpoint === "hub/mac/sync-intel") {
          remote = JSON.parse(String(init.body));
          return Response.json(remote);
        }
      },
      { syncLibrary: false },
    );
    local.db.ensureIntelSeeded();
    return { ...local, remote: () => remote };
  }
  it("does not overwrite unrelated cloud choices solely because the local revision is higher", async () => {
    const { engine, db, remote } = pair();
    edit(db, "分析");
    edit(db, localTopic.label);
    publishIssue(db, "本机改了简报");
    expect((await engine.syncNow()).ok).toBe(true);
    expect(remote().profile).toMatchObject({ focusTopics: [cloudTopic] });
    expect(db.getIntelProfile().currentFocus).toEqual([localTopic]);
  });

  it("publishes only the confirmed focus fields then propagates subsequent edits from the common base", async () => {
    const { engine, db, remote } = pair();
    edit(db, localTopic.label);
    expect((await engine.syncNow()).ok).toBe(true);
    const conflict = engine.getStatus().focusConflict!;
    expect(conflict.current.focusTopics).toEqual([localTopic]);
    expect(conflict.incoming.focusTopics).toEqual([cloudTopic]);
    expect((await engine.publishSharedFocus(conflict.confirmation)).focusConflict).toBeUndefined();
    expect(remote().profile).toMatchObject({ customFlag: "preserve", focusTopics: [localTopic] });
    expect(remote().profile).not.toHaveProperty("preferredModel");
    expect(remote().profile_revision).toBe(3);
    edit(db, "新方向");
    expect((await engine.syncNow()).ok).toBe(true);
    expect(remote().profile).toMatchObject({ focusTopics: [{ label: "新方向" }] });
    expect(remote().profile_revision).toBe(4);
  });

  it("a focus-only confirmation leaves a new unsynced issue and unrelated remote metadata alone", async () => {
    const { engine, db, remote } = pair();
    edit(db, localTopic.label);
    await engine.syncNow();
    const approval = engine.getStatus().focusConflict!.confirmation;
    publishIssue(db, "稍后同步的本机简报");
    const portals = [{ id: "cloud", name: "远端来源" }];
    const messages = [{ role: "user", text: "远端记录" }];
    remote().portals = portals;
    remote().director_messages = messages;
    await engine.publishSharedFocus(approval);
    expect(remote()).toMatchObject({
      profile: { focusTopics: [localTopic] },
      items: [],
      brief: null,
      portals,
      director_messages: messages,
    });
    expect(db.getLatestIntelBrief()?.headline).toBe("稍后同步的本机简报");
  });

  it("does not publish a signed link embedded in an editorial rule", async () => {
    const { engine, db, remote } = pair();
    edit(db, "https://example.test/feed?token=LOCAL_SECRET");
    publishIssue(db, "普通简报");
    await engine.syncNow();
    expect(JSON.stringify(remote())).not.toContain("LOCAL_SECRET");
    expect(engine.getStatus().focusConflict).toBeUndefined();
  });

  it("keeps a legacy omission distinct from explicitly clearing blocked subjects", async () => {
    const { engine, db, remote } = pair();
    const set = (blockedSubjects: ("recommendations" | "databases")[]) =>
      db.applyIntelProfilePatch({
        baseRevision: db.getIntelProfile().revision,
        patch: {
          summary: "主题排除",
          digestFormatPatch: { blockedSubjects, blockedSubjectsInExcerpt: false },
        },
      });
    edit(db, localTopic.label);
    set(["databases"]);
    await engine.syncNow();
    expect(engine.getSharedFocus()).not.toHaveProperty("blockedSubjects");
    expect(engine.getSharedFocus()).not.toHaveProperty("blockedSubjectsInExcerpt");
    expect(db.getIntelProfile().digestFormat.blockedSubjects).toEqual(["databases"]);
    await engine.publishSharedFocus(engine.getStatus().focusConflict!.confirmation);
    expect(remote().profile).toMatchObject({
      digestFormat: { blockedSubjects: ["databases"], blockedSubjectsInExcerpt: false },
    });
    set([]);
    expect((await engine.syncNow()).ok).toBe(true);
    expect(remote().profile).toMatchObject({ digestFormat: { blockedSubjects: [] } });
    const settings = (remote().profile as Json).digestFormat as Json;
    settings.blockedSubjects = ["recommendations"];
    settings.blockedSubjectsInExcerpt = true;
    await engine.syncNow();
    expect(engine.getStatus().focusConflict).toBeUndefined();
    expect(db.getIntelProfile().digestFormat.blockedSubjectsInExcerpt).toBe(true);
    expect(db.getIntelProfile().digestFormat.blockedSubjects).toEqual(["recommendations"]);
  });

  it("adopts a cloud-only edit once, persists agreement across restart and never echoes legacy defaults", async () => {
    const { db, engine, remote, fetchFn, configPath, writes } = pair();
    await engine.syncNow();
    expect(db.getIntelProfile().currentFocus).toEqual([cloudTopic]);
    expect(engine.getStatus().focusConflict).toBeUndefined();
    const rev = db.getIntelProfile().revision;
    const restarted = new VpsSyncEngine({ db, fetchFn, configPath });
    await restarted.syncNow();
    expect(db.getIntelProfile().revision).toBe(rev);
    (remote().profile as Json).focusTopics = [{ ...cloudTopic, label: "云端修改" }];
    await restarted.syncNow();
    expect(db.getIntelProfile().currentFocus[0]?.label).toBe("云端修改");
    expect(writes).toHaveLength(0);
    edit(db, "本机修改");
    await restarted.syncNow();
    expect(remote().profile).toMatchObject({ focusTopics: [{ label: "本机修改" }] });
    expect(writes).toHaveLength(1);
  });
  it("shows simultaneous edits, applies cloud locally without posting, and protects stale approvals", async () => {
    const { db, engine, remote, writes } = pair();
    await engine.syncNow();
    edit(db, "本机更新");
    (remote().profile as Json).focusTopics = [{ ...cloudTopic, label: "云端更新" }];
    await engine.syncNow();
    const conflict = engine.getStatus().focusConflict!;
    expect(conflict.firstContact).toBe(false);
    expect(db.getIntelProfile().currentFocus[0]?.label).toBe("本机更新");
    remote().profile_revision = 9;
    await expect(engine.publishSharedFocus(conflict.confirmation, "cloud")).rejects.toThrow("变化");
    const latest = engine.getStatus().focusConflict!;
    await engine.publishSharedFocus(latest.confirmation, "cloud");
    expect(db.getIntelProfile().currentFocus[0]?.label).toBe("云端更新");
    expect(engine.getStatus().focusConflict).toBeUndefined();
    await engine.syncNow();
    expect(writes).toHaveLength(0);
  });
  it("previews a union, keeps local weights for shared names and publishes only after confirmation", async () => {
    const { db, engine, remote, writes } = pair();
    edit(db, localTopic.label);
    const colliding = { ...cloudTopic, id: "a" };
    (remote().profile as Json).focusTopics = [colliding, { ...localTopic, id: "b", weight: 0.2 }];
    await engine.syncNow();
    const conflict = engine.getStatus().focusConflict!;
    expect(conflict.firstContact).toBe(true);
    expect(conflict.merged?.focusTopics.map((t) => t.label)).toEqual(["后训练", "强化学习"]);
    expect(conflict.merged?.focusTopics[0]?.weight).toBe(10);
    expect(conflict.merged?.focusTopics[1]?.id).not.toBe("a");
    expect(writes).toHaveLength(0);
    await engine.publishSharedFocus(conflict.confirmation, "merge");
    expect(db.getIntelProfile().currentFocus).toEqual(conflict.merged?.focusTopics);
    expect(remote().profile).toMatchObject({
      focusTopics: conflict.merged?.focusTopics,
      digestFormat: { excludedTopics: ["广告"] },
    });
    expect(engine.getStatus().focusConflict).toBeUndefined();
    await engine.syncNow();
    expect(writes).toHaveLength(1);
  });
  it("rejects an oversized merge without losing choices", async () => {
    const { db, engine, remote, writes } = pair();
    edit(db, localTopic.label);
    (remote().profile as Json).focusTopics = Array.from({ length: 24 }, (_, i) => ({
      ...cloudTopic,
      id: "r" + i,
      label: "主题" + i,
    }));
    await engine.syncNow();
    const conflict = engine.getStatus().focusConflict!;
    expect(conflict.merged).toBeNull();
    await expect(engine.publishSharedFocus(conflict.confirmation, "merge")).rejects.toThrow("超过");
    expect(writes).toHaveLength(0);
    expect(db.getIntelProfile().currentFocus).toEqual([localTopic]);
  });
  it("only follows opted-in catalog switches, ignores private and invalid sources and resets on re-pairing", async () => {
    const { db, engine, remote, writes } = pair();
    const a = sources.find((s) => s.name.includes("ICLR"))!;
    const b = sources.find((s) => s.name.includes("ICCV"))!;
    const custom = db.upsertIntelPortal({
      ...a,
      target: "https://private.example/feed",
      name: "private",
      enabled: true,
    });
    db.upsertIntelPortal({ ...a, enabled: true });
    db.upsertIntelPortal({ ...b, enabled: true });
    engine.updateConfig({ sourceMode: "publish" });
    expect((await engine.syncNow()).ok).toBe(true);
    const selection = (remote().profile as Json).sourceSelection;
    expect(selection).toBeDefined();
    expect(JSON.stringify(selection)).not.toMatch(/private|http/);
    const other = fixture((endpoint) => (endpoint === "hub/intel" ? Response.json(remote()) : undefined), {
      syncMode: "pull_only",
      syncLibrary: false,
    });
    const archived = other.db.upsertIntelPortal({ ...b, enabled: false });
    other.db.deleteIntelPortal(archived.id);
    await other.engine.syncNow();
    const active = () => other.db.listIntelPortals().filter((p) => p.enabled && p.target === a.target);
    expect(active()).toHaveLength(0);
    other.engine.updateConfig({ sourceMode: "follow" });
    expect((await other.engine.syncNow()).ok).toBe(true);
    expect(active()).toHaveLength(1);
    expect(other.db.getIntelPortal(archived.id)?.archived).toBe(true);
    expect(other.db.listIntelPortals().some((p) => p.target === custom.target)).toBe(false);
    const after = other.db.getIntelProfile().revision;
    await other.engine.syncNow();
    expect(other.db.getIntelProfile().revision).toBe(after);
    db.toggleIntelPortal(db.listIntelPortals().find((p) => p.target === a.target)!.id, false);
    await engine.syncNow();
    await other.engine.syncNow();
    expect(active()).toHaveLength(0);
    (remote().profile as Json).sourceSelection = { "https://example.test/untrusted": true };
    await other.engine.syncNow();
    expect(other.db.listIntelPortals().some((p) => p.target.includes("untrusted"))).toBe(false);
    expect(other.engine.updateConfig({ deviceToken: "replaced" }).config.sourceMode).toBe("local");
    expect(writes).toHaveLength(2);
  });
  it("converges two independent desktops across alternating edits and a simultaneous edit without echo writes", async () => {
    let snapshot: Json = { items: [], profile_revision: 1 };
    const connect = (workerId: string) =>
      fixture(
        (endpoint, init) => {
          if (endpoint === "hub/intel") return Response.json(snapshot);
          if (endpoint === "hub/mac/sync-intel") {
            snapshot = JSON.parse(String(init.body));
            return Response.json(snapshot);
          }
        },
        { workerId, syncLibrary: false },
      );
    const mac = connect("mac"),
      win = connect("windows");
    const sync = async (side: typeof mac) => {
      const result = await side.engine.syncNow();
      expect(result.warnings).toEqual([]);
      return result.status.focusConflict;
    };
    edit(mac.db, "强化学习");
    await sync(mac);
    await sync(win);
    expect(win.db.getIntelProfile().currentFocus[0]?.label).toBe("强化学习");
    for (const [a, b, label] of [
      [win, mac, "后训练"],
      [mac, win, "工具调用"],
      [win, mac, "长上下文"],
    ] as const) {
      edit(a.db, label);
      expect(await sync(a)).toBeUndefined();
      expect(await sync(b)).toBeUndefined();
      expect(b.db.getIntelProfile().currentFocus[0]?.label).toBe(label);
    }
    edit(mac.db, "推理");
    edit(win.db, "评测");
    await sync(mac);
    const conflict = await sync(win);
    expect(conflict?.firstContact).toBe(false);
    await win.engine.publishSharedFocus(conflict!.confirmation, "merge");
    expect(await sync(mac)).toBeUndefined();
    expect(mac.db.getIntelProfile().currentFocus).toEqual(win.db.getIntelProfile().currentFocus);
    expect(mac.db.getIntelProfile().currentFocus.map((t) => t.label)).toEqual(["评测", "推理"]);
    const count = mac.writes.length + win.writes.length;
    for (const side of [mac, win, mac, win]) expect(await sync(side)).toBeUndefined();
    expect(mac.writes.length + win.writes.length).toBe(count);
  });
  it("rejects outdated approvals after remote, local or device changes", async () => {
    const { engine, db, remote, writes } = pair();
    edit(db, localTopic.label);
    await engine.syncNow();
    const staleRemote = engine.getStatus().focusConflict!.confirmation;
    remote().profile_revision = 20;
    await expect(engine.publishSharedFocus(staleRemote)).rejects.toThrow("变化");
    const staleLocal = engine.getStatus().focusConflict!.confirmation;
    edit(db, "另一方向");
    await expect(engine.publishSharedFocus(staleLocal)).rejects.toThrow("变化");
    const staleDevice = engine.getStatus().focusConflict!.confirmation;
    engine.updateConfig({ deviceToken: "another-device" });
    await expect(engine.publishSharedFocus(staleDevice)).rejects.toThrow("变化");
    expect(writes).toEqual([]);
    expect(remote().profile).toMatchObject({ focusTopics: [cloudTopic] });
  });
});

it("syncs a longer paper review at the same collection timestamp without replacing local read flags", async () => {
  const when = "2026-12-07T00:00:00Z";
  const digestBullets = ["策略优化研究", "研究问题 · 正文选段｜如何稳定训练？", "关键结果｜结果对奖励敏感。"];
  const { db, engine } = fixture(
    (endpoint) =>
      endpoint === "hub/intel"
        ? Response.json({
            profile_revision: 1,
            items: [
              {
                id: "remote-id",
                title: "论文解读",
                url,
                category: "paper",
                digestBullets,
                fetchedAt: when,
                matchedFocus: ["RL / Post-Training"],
                whyItMatters: "与训练有关",
              },
            ],
          })
        : undefined,
    { syncLibrary: false },
  );
  db.ensureIntelSeeded();
  const [local] = db.upsertIntelItems([
    {
      portalId: db.listIntelPortals()[0]!.id,
      portalName: "本机来源",
      dedupeKey: "id",
      category: "paper",
      title: "论文解读",
      url,
      rawExcerpt: "研究材料",
      author: null,
      publishedAt: null,
      fetchedAt: when,
      digestBullets: ["摘要"],
      matchedFocus: ["RL / Post-Training"],
      whyItMatters: "与训练有关",
      relevanceScore: 80,
      filteredOut: false,
      filterReason: null,
    },
  ]);
  db.updateIntelItemState({ id: local!.id, markOpened: true });
  expect((await engine.syncNow()).intelPulled).toBe(1);
  expect(db.getIntelItem(local!.id)?.digestBullets).toEqual(digestBullets);
  expect(db.getIntelItem(local!.id)?.openedAt).toBeTruthy();
});

it("syncs a regenerated review of equal depth at the same collection timestamp without replacing local read flags", async () => {
  const when = "2026-12-07T00:00:00Z";
  const digestBullets = ["策略优化研究", "研究问题 · 正文选段｜如何稳定训练？", "独立评价 · 1797560000000｜结果对奖励敏感。"];
  const { db, engine } = fixture(
    (endpoint) =>
      endpoint === "hub/intel"
        ? Response.json({
            profile_revision: 1,
            items: [
              {
                id: "remote-id",
                title: "论文解读",
                url,
                category: "paper",
                digestBullets,
                fetchedAt: when,
                matchedFocus: ["RL / Post-Training"],
                whyItMatters: "与训练有关",
              },
            ],
          })
        : undefined,
    { syncLibrary: false },
  );
  db.ensureIntelSeeded();
  const [local] = db.upsertIntelItems([
    {
      portalId: db.listIntelPortals()[0]!.id,
      portalName: "本机来源",
      dedupeKey: "id",
      category: "paper",
      title: "论文解读",
      url,
      rawExcerpt: "研究材料",
      author: null,
      publishedAt: null,
      fetchedAt: when,
      digestBullets: ["策略优化研究", "研究问题 · 正文选段｜如何稳定训练？", "独立评价｜旧的评价"],
      matchedFocus: ["RL / Post-Training"],
      whyItMatters: "与训练有关",
      relevanceScore: 80,
      filteredOut: false,
      filterReason: null,
    },
  ]);
  db.updateIntelItemState({ id: local!.id, markOpened: true });
  expect((await engine.syncNow()).intelPulled).toBe(1);
  expect(db.getIntelItem(local!.id)?.digestBullets).toEqual(digestBullets);
  expect(db.getIntelItem(local!.id)?.openedAt).toBeTruthy();
});

describe("large bilingual libraries", () => {
  const headers = { "x-wagent-sync": "1", "x-wagent-bundle-rows": "6000" };
  const desktop = () => Response.json({ role: "desktop", status: "active" }, { headers });

  it("sends every alternating translation past 300 only to a capable server", async () => {
    let upgraded = false;
    const f = fixture(ep => ep === "hub/mac/sync-index" ? Response.json([]) : ep === "devices/me" && upgraded ? desktop() : undefined, {
      syncMode: "push_only", syncIntel: false, syncOriginals: false,
    });
    const parts = Array.from({ length: 654 }, (_, i) => "Segment " + i + ". " + quote);
    for (const n of [1, 2]) {
      const entry = f.db.saveEntry({ kind: "web", title: "Long " + n, url: url + n, body: parts.join("\n\n") });
      for (const [i, b] of splitEntryIntoParagraphBlocks(entry, []).entries()) {
        if (i % 2) f.db.upsertReadingParagraph({
          entryId: entry.id, physicalPage: 1, anchor: b.anchor, quote: b.text,
          analysisJson: JSON.stringify({ translation: "第" + i + "段", edited: i === 653 }),
        });
      }
    }
    const old = await f.engine.syncNow();
    expect(old.bilingualPushed).toBe(0);
    expect(old.warnings).toHaveLength(1);
    expect(old.status).toMatchObject({ connected: true, lastSuccessAt: null });
    expect(old.warnings[0]).toContain("2 份双语文献");
    upgraded = true;
    const next = await f.engine.syncNow();
    expect(next.warnings).toEqual([]);
    expect(next.bilingualPushed).toBe(2);
    const records = f.writes.filter(w => w.endpoint === "hub/mac/sync-bilingual").flatMap(w => w.body.bundles as Json[]);
    for (const b of records) {
      const rows = b.paragraphs as Json[];
      expect(rows.map(r => r.original)).toEqual(parts);
      expect(rows[653]).toMatchObject({ translation: "第653段", edited: true });
    }
  });

  it("conditionally restores evicted documents without trusting an old receipt", async () => {
    const f = fixture(ep => ep === "hub/mac/sync-index" ? Response.json([]) : ep === "devices/me" ? desktop() : undefined, {
      syncMode: "push_only", syncIntel: false, syncOriginals: false,
    });
    translated(f.db);
    expect((await f.engine.syncNow()).bilingualPushed).toBe(1);
    expect((await f.engine.syncNow()).bilingualPushed).toBe(1);
    const records = f.writes.filter(w => w.endpoint === "hub/mac/sync-bilingual");
    expect((records[1]!.body.bundles as Json[])[0]!.expected_updated_at).toBe("");
  });

  it("aborts if a later page belongs to a changed index of the same size", async () => {
    const f = fixture(ep => ep === "hub/mac/sync-index" ? Response.json([]) : ep === "devices/me" ? desktop() : ep.startsWith("hub/bilingual/index")
      ? Response.json({ items: [{ bundle_key: ep }], total: 2, has_more: !ep.includes("offset"), revision: ep }) : undefined,
      { syncMode: "push_only", syncIntel: false });
    translated(f.db);
    expect((await f.engine.syncNow()).warnings.join()).toContain("双语包目录在读取时已变化");
    expect(f.writes.some(w => w.endpoint === "hub/mac/sync-bilingual")).toBe(false);
  });
});

it("shares one daily edition by reference and protects concurrent phone read receipts", async () => {
  const { localDaily, recordDaily } = await import("../intel/dailyEdition.ts");
  let snapshot: Json = { profile_revision: 1, profile: {}, items: [], updated_at: "t1", read_marks: true };
  const publisher = fixture((endpoint, init) => {
    if (endpoint === "hub/intel") return Response.json(snapshot);
    if (endpoint === "hub/mac/sync-intel") {
      const body = JSON.parse(String(init.body));
      expect(body.expected_updated_at).toBe(snapshot.updated_at);
      snapshot = { ...body, updated_at: "t2", read_marks: true };
      return Response.json(snapshot);
    }
  }, { sourceMode: "publish", syncLibrary: false });
  publisher.db.ensureIntelSeeded();
  const profile = publisher.db.getIntelProfile();
  const today = new Date().toISOString();
  const articles = publisher.db.upsertIntelItems([0, 1, 2].map((index) => ({
    portalId: publisher.db.listIntelPortals()[0]!.id,
    portalName: "Source " + index, category: "paper" as const,
    title: "研究问题 " + index, url: "https://example.org/daily/" + index,
    author: null, publishedAt: today, fetchedAt: today, rawExcerpt: "论文",
    matchedFocus: [profile.currentFocus[index]!.label], filteredOut: false, filterReason: null,
    dedupeKey: "daily-test-" + index, relevanceScore: 89,
    digestBullets: ["摘要", "研究问题 · 论文正文｜任务", "方法与原理｜" + "比较不同实验条件。".repeat(100),
      "关键结果｜结果", "独立评价｜评价", "研究启发｜启发"], whyItMatters: "关注",
  })));
  recordDaily(publisher.db, { action: "enable" });
  recordDaily(publisher.db, { action: "less", id: articles[0]!.id });
  expect((await publisher.engine.syncNow()).warnings).toEqual([]);
  const shared = (snapshot.profile as Json).dailyEdition as ReturnType<typeof localDaily>;
  expect(shared.picks).toHaveLength(3);
  expect(JSON.stringify(shared)).not.toMatch(/feedback|events|比较不同实验条件|less/);
  const follower = fixture((ep) => ep === "hub/intel" ? Response.json(snapshot) : undefined,
    { sourceMode: "follow", syncLibrary: false, syncMode: "pull_only" });
  follower.db.ensureIntelSeeded();
  expect((await follower.engine.syncNow()).warnings).toEqual([]);
  const received = localDaily(follower.db, () => { throw Error("missing shared edition"); });
  expect(received.picks.map(p => follower.db.getIntelItem(p.id)?.title))
    .toEqual(shared.picks.map(p => publisher.db.getIntelItem(p.id)?.title));
  expect(follower.writes).toEqual([]);
});

it("compresses large snapshots only after the versioned relay advertises support", async () => {
  const shared = { profile_revision: 1, profile: {}, items: [], updated_at: "v1", read_marks: true,
    gzip_intel: true, director_messages: [{ id: "example", message: "内容".repeat(17000) }] };
  let bytes = 0;
  const publisher = fixture((ep, init) => {
    if (ep === "devices/me") return Response.json({role:"desktop",status:"active"}, {headers:{"x-wagent-sync":"1"}});
    if (ep === "hub/intel") return Response.json(shared);
    if (ep === "hub/mac/sync-intel-gzip") {
      const body = init.body as Uint8Array;
      bytes = body.byteLength;
      const decoded = JSON.parse(gunzipSync(body).toString("utf8"));
      expect(decoded.expected_updated_at).toBe("v1");
      expect(decoded.director_messages).toEqual(shared.director_messages);
      return Response.json(decoded);
    }
  }, { sourceMode: "publish", syncLibrary: false });
  publisher.db.ensureIntelSeeded();
  expect((await publisher.engine.syncNow()).warnings).toEqual([]);
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(8000);
  expect(publisher.calls).not.toContain("hub/mac/sync-intel");
});

it("syncs study subjects, plans, modules and attached books bidirectionally without duplicates", async () => {
  const remoteSubjects: Array<{
    id: string;
    name: string;
    goal: string;
    sort_order: number;
    created_at: string;
    plans: Array<{
      id: string;
      subject_id: string;
      name: string;
      mode: "plan" | "library";
      target_date: string | null;
      sort_order: number;
      created_at: string;
      modules: Array<{
        id: string;
        plan_id: string;
        name: string;
        goal: string;
        sort_order: number;
        created_at: string;
        items: Array<{ id: string; module_id: string; source_id: string; status: string; sort_order: number }>;
      }>;
    }>;
  }> = [];
  let seq = 0;
  const epubBytes = Buffer.from("PK\x03\x04dummy-epub-study-sync");
  const digest = createHash("sha256").update(epubBytes).digest("hex");
  const catalog = [
    {
      id: "src_study_1",
      title: "MIT 18.02 多元微积分",
      kind: "epub",
      version: { id: "ver_study_1", seq: 1, blob_sha256: digest, size: epubBytes.length },
      wagent: { kind: "epub" },
      annotations: [],
    },
  ];
  const relayHandler = (ep: string, init: RequestInit) => {
    if (ep === "devices/me")
      return Response.json({ role: "desktop", status: "active" }, { headers: { "x-wagent-sync": "1" } });
    if (ep === "hub/mac/sync-library") return Response.json({ synced_count: 1 });
    if (ep === "hub/mac/sync-index") return Response.json(catalog);
    if (ep === "hub/bilingual/index?limit=400") return Response.json({ items: [] });
    if (ep.endsWith("/annotations")) return Response.json([]);
    if (ep === "hub/study" && (!init.method || init.method === "GET"))
      return Response.json({ subjects: remoteSubjects, unfiled_source_ids: [] });
    if (ep === "hub/study/subjects" && init.method === "POST") {
      const b = JSON.parse(String(init.body));
      const s = { id: `sub_${++seq}`, name: b.name, goal: b.goal ?? "", sort_order: seq, created_at: "2026-01-01T00:00:00Z", plans: [] };
      remoteSubjects.push(s);
      return Response.json(s);
    }
    if (ep === "hub/study/plans" && init.method === "POST") {
      const b = JSON.parse(String(init.body));
      const s = remoteSubjects.find((x) => x.id === b.subject_id)!;
      const p = { id: `pln_${++seq}`, subject_id: s.id, name: b.name, mode: b.mode, target_date: b.target_date ?? null, sort_order: seq, created_at: "2026-01-01T00:00:00Z", modules: [] };
      s.plans.push(p);
      return Response.json(p);
    }
    if (ep === "hub/study/modules" && init.method === "POST") {
      const b = JSON.parse(String(init.body));
      const p = remoteSubjects.flatMap((x) => x.plans).find((x) => x.id === b.plan_id)!;
      const m = { id: `mod_${++seq}`, plan_id: p.id, name: b.name, goal: b.goal ?? "", sort_order: seq, created_at: "2026-01-01T00:00:00Z", items: [] };
      p.modules.push(m);
      return Response.json(m);
    }
    if (ep === "hub/study/items" && init.method === "POST") {
      const b = JSON.parse(String(init.body));
      const m = remoteSubjects.flatMap((x) => x.plans).flatMap((x) => x.modules).find((x) => x.id === b.module_id)!;
      const it = { id: `itm_${++seq}`, module_id: m.id, source_id: b.source_id, status: b.status ?? "todo", sort_order: seq };
      m.items.push(it);
      return Response.json(it);
    }
    if (ep.startsWith("hub/study/items/") && init.method === "PATCH") {
      const itemId = ep.slice("hub/study/items/".length);
      const b = JSON.parse(String(init.body));
      const it = remoteSubjects.flatMap((x) => x.plans).flatMap((x) => x.modules).flatMap((x) => x.items).find((x) => x.id === itemId)!;
      it.status = b.status;
      return Response.json(it);
    }
  };

  // Desktop A (Mac): has the book & study hierarchy -> pushes to Hub
  const desktopA = fixture(relayHandler, { syncIntel: false, syncLibrary: true, syncOriginals: false, syncNotes: false, syncProgress: false });
  const entryA = desktopA.db.saveEntry({ kind: "epub", title: "MIT 18.02 多元微积分", body: "", blobSha256: digest, blobBytes: epubBytes.length });
  const subA = desktopA.db.upsertStudySubject({ name: "00 · 数学复健", goal: "打牢微积分" });
  const planA = desktopA.db.upsertStudyPlan({ subjectId: subA.id, name: "核心学习路线", mode: "plan" });
  const modA = desktopA.db.upsertStudyModule({ planId: planA.id, name: "MIT 18.02 多元微积分" });
  desktopA.db.upsertStudyItemRecord({ moduleId: modA.id, entryId: entryA.id, addedFrom: "manual", status: "reading" });

  expect((await desktopA.engine.syncNow()).warnings).toEqual([]);
  expect(remoteSubjects).toHaveLength(1);
  expect(remoteSubjects[0]!.plans[0]!.modules[0]!.items[0]!.source_id).toBe("src_study_1");
  expect(remoteSubjects[0]!.plans[0]!.modules[0]!.items[0]!.status).toBe("reading");

  // Desktop B (Windows): has the synced book, empty study tree -> pulls full hierarchy from Hub
  const desktopB = fixture(relayHandler, { syncIntel: false, syncLibrary: true, syncOriginals: false, syncNotes: false, syncProgress: false });
  const entryB = desktopB.db.saveEntry({ kind: "epub", title: "MIT 18.02 多元微积分", body: "", blobSha256: digest, blobBytes: epubBytes.length });
  expect((await desktopB.engine.syncNow()).warnings).toEqual([]);
  const treeB = desktopB.db.listStudyTree();
  expect(treeB.subjects.map((s) => s.name)).toEqual(["00 · 数学复健"]);
  expect(treeB.plans.map((p) => p.name)).toEqual(["核心学习路线"]);
  expect(treeB.modules.map((m) => m.name)).toEqual(["MIT 18.02 多元微积分"]);
  expect(treeB.items).toHaveLength(1);
  expect(treeB.items[0]!.entryId).toBe(entryB.id);
  expect(treeB.items[0]!.status).toBe("reading");

  // Second sync on both desktops must be 100% idempotent (zero duplicates)
  expect((await desktopA.engine.syncNow()).warnings).toEqual([]);
  expect((await desktopB.engine.syncNow()).warnings).toEqual([]);
  expect(remoteSubjects).toHaveLength(1);
  expect(desktopB.db.listStudyTree().items).toHaveLength(1);
});

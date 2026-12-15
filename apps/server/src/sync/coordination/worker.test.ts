import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRouter, type CliSpawner, type FetchLike } from "@wagent/model-router";
import { openLibraryDatabase } from "@wagent/research-library/server";
import { IntelEngine } from "../../intel/intelEngine.ts";
import { ReadingEngine } from "../../reading/readingEngine.ts";
import { VpsSyncEngine } from "../vpsSyncEngine.ts";
import { CollectionQueue, coordinationConfig } from "./collector.ts";
import { leaseDuration, queuePath } from "./protocol.ts";
import { unconfirmed } from "./holds.ts";

type Payload = Record<string, unknown>;
const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const hub = "https://relay.example.test/base";
const target = "https://feeds.example.test/articles";
const url = "https://public.example.test/rlhf";
const title = "RLHF paper";
const body =
  "This article discusses reinforcement learning after pretraining. It has a complete body for desktop tests.";
const topic = { id: "focus", label: "后训练", weight: 5, expiresAt: null };
const settings = coordinationConfig.parse({
  hubUrl: hub,
  topics: ["后训练"],
  sources: [{ name: "Paper", category: "paper", adapter: "rss", target }],
});

async function cluster(count = 1, options: { text?: string; excerpt?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-workers-"));
  let now = Date.now();
  const store = new CollectionQueue(path.join(dir, "queue.sqlite"), settings, () => now);
  cleanup.push(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await store.collect(new AbortController().signal, async ({ portal }) => ({
    rows: Array.from({ length: count }, (_, i) => ({
      portalId: portal.id,
      portalName: portal.name,
      category: portal.category,
      url: i ? url + "-" + i : url,
      dedupeKey: String(i),
      title,
      rawExcerpt: options.excerpt ?? body,
      author: null,
      publishedAt: null,
    })),
    warnings: [],
  }));
  let snapshot: Payload = { profile_revision: 99, items: [] };
  let bundle: Payload | undefined;
  const requests: { host: string; endpoint: string; data: Payload }[] = [];
  const calls: string[] = [];
  const overrides = {
    async model(_role: string, _isTranslation: boolean) {},
    async request(_role: string, _endpoint: string, _data: Payload): Promise<Response | undefined> {
      return undefined;
    },
  };
  function device(name: string, role: "desktop" | "mobile" = "desktop") {
    const libraryDir = path.join(dir, name);
    fs.mkdirSync(libraryDir);
    const db = openLibraryDatabase({ dbPath: path.join(libraryDir, "library.sqlite") });
    const spawner: CliSpawner = async (input) => {
      const prompt = input.stdinText!;
      const isTranslation = prompt.includes('"translations"');
      calls.push(name + (isTranslation ? ":translation" : ":summary"));
      await overrides.model(name, isTranslation);
      const data = isTranslation
        ? { translations: [{ idx: 0, translation: "一段关于后训练的中文译文。" }] }
        : {
            items: [
              {
                index: 0,
                title: "后训练论文",
                digestBullets: ["文章要点"],
                whyItMatters: "强化学习相关",
                matchedFocus: ["后训练"],
                relevanceScore: 0.9,
              },
            ],
          };
      return { stdout: JSON.stringify({ result: JSON.stringify(data) }), stderr: "", exitCode: 0 };
    };
    const modelRouter = new ModelRouter({
      config: { failoverOrder: ["agy"] },
      env: {},
      binaryLocator: (name) => (name === "agy" ? "/fake/agy" : null),
      spawner,
    });
    const reading = new ReadingEngine({
      db,
      libraryDir,
      modelRouter,
      fetchOptions: {
        dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHop: async () => ({
          statusCode: 200,
          headers: { "content-type": "text/plain" },
          body: Buffer.from(options.text ?? body),
        }),
      },
    });
    const intel = new IntelEngine({ db, modelRouter });
    db.ensureIntelSeeded();
    for (const p of db.listIntelPortals()) db.toggleIntelPortal(p.id, false);
    const portal = db.upsertIntelPortal({
      name: "Matching",
      category: "paper",
      adapter: "rss",
      target,
      enabled: true,
    });
    db.applyIntelProfilePatch({
      baseRevision: db.getIntelProfile().revision,
      patch: { summary: "test", replaceFocus: [topic], digestFormatPatch: { strictFocus: true } },
    });
    const fetchFn: FetchLike = async (input, init = {}) => {
      const endpoint = input.slice((hub + "/api/v1/").length);
      const data = JSON.parse(String(init.body ?? "{}"));
      requests.push({ host: name, endpoint, data });
      const intercepted = await overrides.request(name, endpoint, data);
      if (intercepted) return intercepted;
      if (endpoint === "devices/me") return Response.json({ id: name, role, status: "active" });
      if (endpoint === "hub/intel") return Response.json(snapshot);
      if (endpoint === "hub/mac/sync-intel") {
        snapshot = data;
        return Response.json(data);
      }
      if (endpoint === "hub/bilingual/index?limit=400")
        return Response.json({ items: bundle ? [bundle] : [] });
      if (endpoint.startsWith("hub/bilingual?key="))
        return bundle
          ? Response.json(bundle)
          : Response.json({ status: 404, code: "not_found" }, { status: 404 });
      if (endpoint === "hub/mac/sync-bilingual") {
        bundle = { ...data.bundles[0], updated_at: "round-1" };
        return Response.json({ synced_count: data.bundles.length, updated_at: "round-1" });
      }
      if (endpoint.startsWith(queuePath + "/offers?")) return Response.json(store.page());
      if (endpoint === queuePath + "/claim")
        return Response.json({ lease: store.claim(name, data.id, data.source) });
      const action = endpoint.slice(queuePath.length + 1);
      if (action === "renew" || action === "complete" || action === "fail" || action === "release")
        return Response.json({ ok: store.update(name, action, data) });
      return Response.json({}, { status: 404 });
    };
    const engine = new VpsSyncEngine({ db, fetchFn, configPath: path.join(libraryDir, "sync.json") });
    engine.enableCoordinationSupport({ intel, reading });
    engine.updateConfig({
      vpsUrl: hub,
      deviceToken: "secret-" + name,
      workerId: name,
      enabled: true,
      syncLibrary: false,
    });
    cleanup.push(() => {
      engine.stopBackgroundPolling();
      intel.close();
      reading.close();
      db.close();
    });
    return {
      db,
      reading,
      intel,
      engine,
      portal,
      enable: (limit = 3) => engine.updateConfig({ coordinateIntel: true, coordinationLimit: limit }),
    };
  }
  return { store, device, requests, calls, overrides, advance: (ms: number) => (now += ms) };
}

describe("desktop translation worker", () => {
  it("is off by default, refuses mobile/one-way operation and requires new consent on pairing changes", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    await mac.engine.syncNow();
    const phone = c.device("phone", "mobile");
    phone.enable();
    await phone.engine.syncNow();
    mac.enable();
    expect(mac.engine.updateConfig({ syncMode: "pull_only" }).config.coordinateIntel).toBe(false);
    await mac.engine.syncNow();
    mac.engine.updateConfig({ syncMode: "push_and_pull" });
    mac.enable();
    expect(
      mac.engine.updateConfig({ deviceToken: "replaced", coordinateIntel: true }).config.coordinateIntel,
    ).toBe(false);
    expect(c.requests.some((r) => r.endpoint.includes(queuePath))).toBe(false);
    expect(c.calls).toEqual([]);
  });
  it("allows a single paired desktop to translate, keeps it unread and acknowledges only after Hub confirmation", async () => {
    const c = await cluster();
    const mac = c.device("mac"),
      win = c.device("win");
    mac.enable();
    win.enable();
    await Promise.all([mac.engine.syncNow(), win.engine.syncNow()]);
    await vi.waitFor(() => expect(c.store.page().complete).toBe(1));
    const owner = c.calls[0]!.split(":")[0]!;
    expect(c.calls).toEqual([owner + ":summary", owner + ":translation"]);
    const source = owner === "mac" ? mac : win;
    expect(source.engine.delegatedPortals()?.has(source.portal.id)).toBe(true);
    const saved = source.db.listIntelItems()[0]!;
    expect(saved.openedAt).toBeNull();
    expect(saved.savedEntryId).toBeTruthy();
    expect(source.reading.getDocumentView(saved.savedEntryId!)!.translatedCount).toBe(1);
    const endpoints = c.requests.map((r) => r.endpoint);
    expect(endpoints.indexOf(queuePath + "/complete")).toBeGreaterThan(
      endpoints.indexOf("hub/mac/sync-bilingual"),
    );
    expect(JSON.stringify(c.requests)).not.toContain("secret-");
    await (owner === "mac" ? win : mac).engine.syncNow();
    expect(c.calls).toHaveLength(2);
    expect(c.store.page().working).toBe(0);
  });
  it("respects the automatic model budget both before and during a lease", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    mac.enable();
    mac.db.setReadingPreference("jobs:automaticAiLimit", "0");
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("budget"));
    expect(c.requests.some((r) => r.endpoint.endsWith("/claim"))).toBe(false);
    mac.db.setReadingPreference("jobs:automaticAiLimit", "1");
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("budget"));
    expect(c.calls).toEqual(["mac:summary"]);
    expect(c.store.page().pending).toBe(1);
    expect(c.requests.some((r) => r.endpoint.endsWith("/release"))).toBe(true);
    mac.db.setReadingPreference("jobs:automaticAiLimit", "2");
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(c.store.page().complete).toBe(1));
    expect(c.calls).toEqual(["mac:summary", "mac:translation"]);
    expect(mac.intel.getBudgetStatus().used).toBe(2);
  });

  it("honors local source switches, strict topics, exclusions, pauses and the daily limit", async () => {
    const c = await cluster(2);
    const { db, engine, portal, enable } = c.device("mac");
    enable(1);
    db.toggleIntelPortal(portal.id, false);
    await engine.syncNow();
    await vi.waitFor(() => expect(engine.getStatus().coordination?.phase).toBe("idle"));
    db.toggleIntelPortal(portal.id, true);
    const set = (label: string, excluded: string[] = []) =>
      db.applyIntelProfilePatch({
        baseRevision: db.getIntelProfile().revision,
        patch: {
          summary: "topic",
          replaceFocus: [{ ...topic, label }],
          digestFormatPatch: { excludedTopics: excluded },
        },
      });
    set("无关的主题");
    await engine.syncNow();
    await vi.waitFor(() => expect(engine.getStatus().coordination?.phase).toBe("idle"));
    set(topic.label, ["rlhf"]);
    await engine.syncNow();
    await vi.waitFor(() => expect(engine.getStatus().coordination?.phase).toBe("idle"));
    set(topic.label);
    engine.pauseCoordination(true);
    await engine.syncNow();
    expect(c.store.page().pending).toBe(2);
    expect(c.calls).toEqual([]);
    engine.pauseCoordination(false);
    await engine.syncNow();
    await vi.waitFor(() => expect(c.store.page().complete).toBe(1));
    await engine.syncNow();
    await vi.waitFor(() => expect(engine.getStatus().coordination?.phase).toBe("limit"));
    expect(c.calls).toHaveLength(2);
    expect(c.store.page().pending).toBe(1);
  });
  it("rechecks source permissions for every batch, including split and retry requests", async () => {
    const text = Array.from({ length: 25 }, (_, i) => body + " Paragraph number " + i + ".").join("\n\n");
    const c = await cluster(1, { text });
    const mac = c.device("mac");
    mac.enable();
    c.overrides.model = async (_, translating) => {
      if (translating) mac.db.toggleIntelPortal(mac.portal.id, false);
    };
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("error"));
    expect(c.calls).toEqual(["mac:summary", "mac:translation"]);
    expect(c.store.page()).toMatchObject({ pending: 1, working: 0, complete: 0 });
    expect(c.requests.some((r) => r.endpoint.endsWith("/release"))).toBe(true);
    expect(c.requests.some((r) => r.endpoint.endsWith("/sync-bilingual"))).toBe(false);
    expect(mac.db.listIntelItems()[0]?.openedAt).toBeNull();
  });

  it("reapplies the desktop's blocked subjects to excerpts before claiming a matching offer", async () => {
    const c = await cluster(1, { excerpt: body + " The implementation uses a SQL database." });
    const { db, engine, enable } = c.device("mac");
    enable();
    const block = (blockedSubjects: ("databases" | "recommendations")[]) =>
      db.applyIntelProfilePatch({
        baseRevision: db.getIntelProfile().revision,
        patch: { summary: "明确排除", digestFormatPatch: { blockedSubjects } },
      });
    block(["databases"]);
    await engine.syncNow();
    await vi.waitFor(() => expect(engine.getStatus().coordination?.phase).toBe("idle"));
    expect(c.calls).toEqual([]);
    expect(c.requests.some((r) => r.endpoint.endsWith("/claim"))).toBe(false);
    block([]);
    await engine.syncNow();
    await vi.waitFor(() => expect(c.store.page().complete).toBe(1));
    expect(c.calls).toEqual(["mac:summary", "mac:translation"]);
  });

  it("rejects an expired worker's late result before upload or completion", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    mac.enable();
    c.overrides.model = async (_, translating) => {
      if (!translating) return;
      c.advance(leaseDuration + 1);
      const offer = c.store.page().rows[0]!;
      expect(c.store.claim("win", offer.id, offer.source)).toBeTruthy();
    };
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("error"));
    expect(c.store.page()).toMatchObject({ working: 1, complete: 0 });
    // Ordinary sync must not bypass a lease that was taken over by another device.
    await mac.engine.syncNow();
    expect(
      c.requests.some((r) => r.endpoint.endsWith("/complete") || r.endpoint.endsWith("/sync-bilingual")),
    ).toBe(false);
  });
  it("renews a long translation and cancels publication when the user pauses", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const c = await cluster();
    const mac = c.device("mac");
    mac.enable();
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    c.overrides.model = async (_, translating) => {
      if (translating) await slow;
    };
    await mac.engine.syncNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(mac.engine.getStatus().coordination?.phase).toBe("translating");
    for (let i = 0; i < 4; i++) {
      c.advance(leaseDuration / 3);
      await vi.advanceTimersByTimeAsync(leaseDuration / 3);
      expect(c.store.page().working).toBe(1);
    }
    expect(c.requests.filter((r) => r.endpoint.endsWith("/renew"))).toHaveLength(4);
    mac.engine.pauseCoordination(true);
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(c.store.page().pending).toBe(1);
    expect(
      c.requests.some((r) => r.endpoint.endsWith("/complete") || r.endpoint.endsWith("/sync-bilingual")),
    ).toBe(false);
    expect(mac.engine.getStatus().coordination?.phase).toBe("paused");
  });

  it("does not start a model after a credential change during claim or link a private imported note", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    mac.enable();
    c.overrides.request = async (_, endpoint) => {
      if (endpoint.endsWith("/claim")) mac.engine.updateConfig({ deviceToken: "new-session" });
      return undefined;
    };
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(c.requests.some((r) => r.endpoint.endsWith("/claim"))).toBe(true));
    expect(c.calls).toHaveLength(0);
    c.advance(leaseDuration + 1);
    const win = c.device("win");
    win.db.saveEntry({ kind: "note", url, title: "Local note", body: "private reminder" });
    win.enable();
    await win.engine.syncNow();
    await vi.waitFor(() => expect(win.engine.getStatus().coordination?.phase).toBe("idle"));
    expect(c.calls).toHaveLength(0);
    expect(c.requests.filter((r) => r.endpoint.endsWith("/claim"))).toHaveLength(1);
    expect(JSON.stringify(c.requests)).not.toContain("private reminder");
  });

  it("clears the fence after the Hub committed a complete translation but its acknowledgement was lost", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    mac.enable();
    c.overrides.request = async (device, endpoint, data) => {
      if (!endpoint.endsWith("/complete")) return;
      expect(c.store.update(device, "complete", data as { id: string; token: string })).toBe(true);
      return Response.json({}, { status: 503 });
    };
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("error"));
    expect(c.store.page().complete).toBe(1);
    expect(unconfirmed(mac.db).entries.size).toBe(1);
    await mac.engine.syncNow();
    expect(unconfirmed(mac.db).entries.size).toBe(0);
    expect(c.calls).toEqual(["mac:summary", "mac:translation"]);
    expect(c.requests.filter((r) => r.endpoint.endsWith("/sync-bilingual"))).toHaveLength(1);
  });

  it("reuses an already published translation when another device finishes the interrupted claim", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    const win = c.device("win");
    mac.enable();
    win.enable();
    c.overrides.request = async (device, endpoint) => {
      if (device === "mac" && endpoint.endsWith("/complete")) return Response.json({}, { status: 503 });
    };
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("error"));
    expect(c.store.page().complete).toBe(0);
    c.advance(5 * 60_000);
    await win.engine.syncNow();
    await vi.waitFor(() => expect(c.store.page().complete).toBe(1));
    expect(c.calls).toEqual(["mac:summary", "mac:translation"]);
    expect(win.db.listIntelItems()[0]?.openedAt).toBeNull();
  });

  it("reuses saved paragraphs after an unconfirmed push without billing the same model twice", async () => {
    const c = await cluster();
    const mac = c.device("mac");
    mac.enable();
    let once = true;
    c.overrides.request = async (_, endpoint) => {
      if (endpoint.endsWith("/sync-bilingual") && once) {
        once = false;
        return Response.json({}, { status: 503 });
      }
    };
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(mac.engine.getStatus().coordination?.phase).toBe("error"));
    expect(c.store.page().complete).toBe(0);
    c.advance(5 * 60_000);
    await mac.engine.syncNow();
    await vi.waitFor(() => expect(c.store.page().complete).toBe(1));
    expect(c.calls).toEqual(["mac:summary", "mac:translation"]);
  });
});

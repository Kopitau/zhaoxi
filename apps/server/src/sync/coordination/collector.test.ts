import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPublicSource } from "../../intel/intelEngine.ts";
import { CollectionQueue, coordinationConfig } from "./collector.ts";
import { createCoordinationServer } from "./server.ts";
import {
  leaseDuration,
  maxTries,
  pageSize,
  queuePage,
  queuePath,
  sourceKey,
  taskKey,
  validateOffer,
} from "./protocol.ts";

const config = coordinationConfig.parse({
  hubUrl: "https://relay.example.test/reading/",
  topics: ["强化学习"],
  excludedTitles: ["广告"],
  sources: [
    {
      name: "论文",
      adapter: "rss",
      category: "paper",
      target: "https://feeds.example.test/paper",
      maxItems: 50,
      intervalMinutes: 15,
    },
    {
      name: "文章",
      adapter: "rss",
      category: "blog",
      target: "https://feeds.example.test/blog",
      maxItems: 10,
      intervalMinutes: 15,
    },
  ],
});
const portal = config.sources[0]!;
const a = sourceKey(portal),
  b = sourceKey(config.sources[1]!);
const controller = new AbortController();
const paper = "https://arxiv.org/abs/2501.12345v1";
const id = taskKey(paper);
const stub: typeof collectPublicSource = async ({ portal }) => ({
  rows: [
    {
      dedupeKey: "x",
      portalId: portal.id,
      portalName: portal.name,
      category: portal.category,
      title: "Progress in RLHF",
      url: portal.id === a ? paper : "https://huggingface.co/papers/2501.12345",
      author: null,
      publishedAt: null,
      rawExcerpt: "A public article about reinforcement learning.",
    },
  ],
  warnings: [],
});

const stores: CollectionQueue[] = [];
const dirs: string[] = [];
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-coordinator-"));
  dirs.push(dir);
  const file = path.join(dir, "coordinator.sqlite");
  let time = Date.parse("2026-12-01T00:00:00Z");
  const open = (options = config) => {
    const store = new CollectionQueue(file, options, () => time);
    stores.push(store);
    return store;
  };
  return {
    store: open(),
    advance: (ms: number) => {
      time += ms;
    },
    open,
    file,
  };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("optional VPS collection and fenced translation leases", () => {
  it("collects while desktops are offline and keeps public, matching, unique papers only", async () => {
    const { store, open } = setup();
    const requestHop = vi.fn(async () => ({
      statusCode: 200,
      headers: { "content-type": "application/rss+xml" },
      body: Buffer.from(`<rss><channel>
      <item><title>RLHF study</title><link>${paper}</link></item>
      <item><title>Database indexes</title><link>https://example.test/db</link></item>
      <item><title>广告 RLHF</title><link>https://example.test/ad</link></item>
      <item><title>RLHF private</title><link>https://example.test/private?api_key=SECRET</link></item>
      </channel></rss>`),
    }));
    await store.collect(controller.signal, (args) =>
      collectPublicSource({
        ...args,
        options: {
          ...args.options,
          requestHop,
          dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
        },
      }),
    );
    const page = queuePage.parse(store.page());
    expect(requestHop).toHaveBeenCalledTimes(2);
    expect(page).toMatchObject({ version: 1, pending: 1, working: 0, complete: 0, failed: 0 });
    expect(page.rows.map((r) => r.id)).toEqual([id, id]);
    expect(JSON.stringify(page)).not.toMatch(/Database|广告|SECRET|private/u);
    const resumed = open();
    await resumed.collect(controller.signal, stub);
    expect(resumed.page()).toEqual(page);
  });
  it("claims across aliases once, fences expired and foreign holders, and makes completion idempotent", async () => {
    const { store, advance, open } = setup();
    await store.collect(controller.signal, stub);
    const other = open();
    const first = store.claim("mac", id, a)!;
    expect(other.claim("win", id, b)).toBeNull();
    expect(other.update("win", "renew", first)).toBe(false);
    expect(store.update("mac", "complete", { ...first, token: "other" })).toBe(false);
    advance(leaseDuration - 1);
    expect(store.update("mac", "renew", first)).toBe(true);
    advance(leaseDuration - 1);
    expect(other.claim("win", id, b)).toBeNull();
    advance(1);
    expect(store.update("mac", "complete", first)).toBe(false);
    const second = other.claim("win", id, b)!;
    expect(second.token).not.toEqual(first.token);
    expect(store.update("mac", "renew", first)).toBe(false);
    expect(store.update("mac", "fail", first)).toBe(false);
    expect(other.update("win", "complete", second)).toBe(true);
    expect(other.update("win", "complete", second)).toBe(true);
    expect(other.update("mac", "complete", second)).toBe(false);
    advance(24 * 60 * 60_000);
    await store.collect(controller.signal, stub);
    expect(open().page()).toMatchObject({ pending: 0, complete: 1, rows: [] });
    expect(store.claim("mac", id, a)).toBeNull();
  });
  it("defers failed work with a finite model budget, allows deliberate retry, and handles paused releases", async () => {
    const { store, advance } = setup();
    await store.collect(controller.signal, stub);
    const paused = store.claim("mac", id, a)!;
    expect(store.update("mac", "release", paused)).toBe(true);
    for (let i = 0; i < maxTries; i++) {
      const held = store.claim("win", id, b)!;
      expect(held).not.toBeNull();
      expect(store.update("win", "fail", held)).toBe(true);
      expect(store.page().rows).toHaveLength(0);
      advance(5 * 60_000);
    }
    expect(store.page()).toMatchObject({ failed: 1 });
    expect(store.claim("win", id, a)).toBeNull();
    expect(store.retryFailed()).toBe(1);
    expect(store.page()).toMatchObject({ failed: 0, pending: 1 });
    expect(store.claim("win", id, a)).not.toBeNull();
  });
  it("persists health and retry dates, does not overlap fetches and recovers after rate limiting", async () => {
    const { store, open, advance } = setup();
    const other = open();
    const fetch = vi.fn<typeof collectPublicSource>(async (args) => {
      if (args.portal.id === b) throw Error("HTTP 429 sensitive-token");
      return stub(args);
    });
    await Promise.all([store.collect(controller.signal, fetch), other.collect(controller.signal, fetch)]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(other.page().sources.find((p) => p.source === b)?.status).toBe("limited");
    expect(JSON.stringify(other.page())).not.toContain("sensitive-token");
    advance(15 * 60_000);
    await store.collect(controller.signal, fetch);
    expect(fetch).toHaveBeenCalledTimes(3);
    advance(15 * 60_000);
    await other.collect(controller.signal, stub);
    expect(store.page().sources.every((p) => p.status === "ok")).toBe(true);
    expect(store.page().pending).toBe(1);
  });
  it("does not leave pending work from a withdrawn topic or share a queue between Hub deployments", async () => {
    const { store, open } = setup();
    await store.collect(controller.signal, stub);
    expect(() => open({ ...config, hubUrl: "https://other.example.test" })).toThrow("独立");
    const next = open({ ...config, topics: ["另一个方向"] });
    expect(next.page().pending).toBe(0);
    expect(() => store.claim("mac", id, a)).toThrow("配置已变更");
    expect(next.claim("win", id, b)).toBeNull();
  });
  it("never applies a configuration change or resets active work while inspecting health", async () => {
    const { store, file } = setup();
    await store.collect(controller.signal, stub);
    const lease = store.claim("mac", id, a)!;
    const changed = { ...config, topics: ["另一个主题"] };
    for (const mode of ["status", "retry"] as const) {
      expect(() => new CollectionQueue(file, changed, Date.now, mode)).toThrow("配置已变化");
      expect(() => new CollectionQueue(file + ".missing", config, Date.now, mode)).toThrow("尚未初始化");
    }
    const report = new CollectionQueue(file, config, () => Date.parse("2026-12-01T00:00:00Z"), "status");
    stores.push(report);
    expect(report.page()).toMatchObject({ working: 1, pending: 0 });
    expect(() => report.update("mac", "complete", lease)).toThrow();
    expect(store.update("mac", "renew", lease)).toBe(true);
    expect(fs.existsSync(file + ".missing")).toBe(false);
  });

  it("withdraws stale offers when the server's blocked subjects change and checks excerpts", async () => {
    const { store, open } = setup();
    const fetch: typeof collectPublicSource = async (args) => {
      const result = await stub(args);
      return {
        ...result,
        rows: result.rows.map((row) => ({ ...row, rawExcerpt: row.rawExcerpt + " A recommender." })),
      };
    };
    await store.collect(controller.signal, fetch);
    expect(store.page().pending).toBe(1);
    const next = open({ ...config, blockedSubjects: ["recommendations"] });
    expect(next.page().pending).toBe(0);
    await next.collect(controller.signal, fetch);
    expect(next.page().pending).toBe(0);
    expect(() => store.claim("mac", id, a)).toThrow("配置已变更");
    expect(coordinationConfig.safeParse({ ...config, blockedSubjects: ["unknown"] }).success).toBe(false);
  });

  it("pages past unmatched offers so a later source is not starved", async () => {
    const { store } = setup();
    await store.collect(controller.signal, async (args) => {
      const [first] = (await stub(args)).rows;
      return {
        rows: Array.from({ length: args.portal.maxItems }, (_, i) => ({
          ...first!,
          url: "https://example.test/" + args.portal.id + "/" + i,
        })),
        warnings: [],
      };
    });
    const first = store.page();
    expect(first.rows).toHaveLength(pageSize);
    expect(first.next).toBeGreaterThan(0);
    const second = store.page(first.next);
    expect(second.next).toBe(0);
    expect(second.rows.some((row) => row.source === b)).toBe(true);
  });
  it("rejects hidden credentials, untrusted sources, forged IDs and local-only devices", async () => {
    for (const target of [
      "https://user:pw@example.test",
      "https://example.test/?api%5Fkey=secret",
      "http://127.0.0.1",
      "https://192.168.0.1",
      "https://host.local/",
    ]) {
      expect(coordinationConfig.safeParse({ ...config, sources: [{ ...portal, target }] }).success).toBe(
        false,
      );
    }
    expect(coordinationConfig.safeParse({ ...config, deviceToken: "not-allowed" }).success).toBe(false);
    const { store, file } = setup();
    await store.collect(controller.signal, stub);
    const row = store.page().rows[0]!;
    expect(validateOffer({ ...row, url: "https://altered.example.test/" }).success).toBe(false);
    let role = "mobile",
      status = "active",
      device = "phone";
    const request = vi.fn(async (url: string, init: RequestInit = {}) => {
      expect(url).toBe(config.hubUrl + "/api/v1/devices/me");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer private-test-credential");
      return Response.json({ role, status, id: device });
    });
    const server = createCoordinationServer(store, config.hubUrl, request);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("port");
      const endpoint = "http://127.0.0.1:" + addr.port + "/api/v1/" + queuePath + "/";
      const call = (path: string, body?: unknown) =>
        fetch(endpoint + path, {
          method: body ? "POST" : "GET",
          headers: { authorization: "Bearer private-test-credential", "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
      expect((await fetch(endpoint + "offers")).status).toBe(401);
      expect((await call("offers")).status).toBe(403);
      role = "desktop";
      status = "local";
      expect((await call("offers")).status).toBe(403);
      status = "active";
      device = "desktop1";
      expect((await call("offers")).status).toBe(200);
      expect((await call("claim", { id, source: a, role: "desktop" })).status).toBe(400);
      const result = (await (await call("claim", { id, source: a })).json()) as {
        lease: { id: string; token: string };
      };
      const ticket = { id: result.lease.id, token: result.lease.token };
      expect(await (await call("renew", ticket)).json()).toEqual({ ok: true });
      device = "desktop2";
      expect(await (await call("complete", ticket)).json()).toEqual({ ok: false });
      device = "desktop1";
      status = "revoked";
      expect((await call("complete", ticket)).status).toBe(403);
      expect(store.page().working).toBe(1);
      for (const name of [file, file + "-wal"])
        if (fs.existsSync(name)) {
          expect(fs.readFileSync(name).includes("private-test-credential")).toBe(false);
          expect(fs.readFileSync(name).includes(ticket.token)).toBe(false);
        }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

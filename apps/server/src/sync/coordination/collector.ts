import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { exclusionReason } from "../../../../../packages/research-library/src/intake.ts";
import { collectPublicSource } from "../../intel/intelEngine.ts";
import {
  digest,
  leaseDuration,
  maxTries,
  pageSize,
  publicUrl,
  sourceKey,
  taskKey,
  validateOffer,
  type Offer,
  type Lease,
  type QueuePage,
  type SourceHealth,
} from "./protocol.ts";

const source = z
  .object({
    name: z.string().trim().min(1).max(200),
    adapter: z.enum(["rss", "web_index", "hf_daily_papers", "hf_trending", "github_releases", "arxiv"]),
    category: z.enum(["paper", "blog", "hf", "custom"]),
    target: z.string().max(2048).refine(publicUrl),
    intervalMinutes: z.number().int().min(15).max(10_080).default(360),
    maxItems: z.number().int().min(1).max(50).default(8),
  })
  .strict();
const word = z.string().trim().min(1).max(200);
export const coordinationConfig = z
  .object({
    // The authority is operator configuration only. Never derive it from a Host
    // header, a candidate link or any other field sent by the desktop.
    hubUrl: z
      .string()
      .trim()
      .max(2048)
      .refine((value) => {
        const url = URL.parse(value);
        return url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
      })
      .transform((value) => value.replace(/\/+$/u, "")),
    port: z.number().int().min(1024).max(65535).default(4791),
    topics: z.array(word).min(1).max(24),
    excludedTitles: z.array(word).max(100).default([]),
    blockedSubjectsInExcerpt: z.boolean().default(true),
    blockedSubjects: z
      .array(z.enum(["recommendations", "databases"]))
      .max(2)
      .refine((rows) => new Set(rows).size === rows.length)
      .default([]),
    sources: z
      .array(source)
      .min(1)
      .max(80)
      .refine((rows) => new Set(rows.map(sourceKey)).size === rows.length),
  })
  .strict();
export type CoordinationConfig = z.infer<typeof coordinationConfig>;
type Filter = z.infer<typeof source>;
type FetchSource = typeof collectPublicSource;
type Clock = () => number;
type LeaseRequest = Pick<Lease, "id" | "token">;

// Each candidate may have several approved sources. A lease is per story,
// including across arXiv aliases; the device selects an enabled source.
export class CollectionQueue {
  private readonly db: DatabaseSync;
  private readonly sources: Map<string, Filter>;
  private readonly profile: Parameters<FetchSource>[0]["profile"];
  private readonly policy: string;

  constructor(
    filename: string,
    config: CoordinationConfig,
    private readonly now: Clock = Date.now,
    mode: "collect" | "status" | "retry" = "collect",
  ) {
    this.sources = new Map(config.sources.map((s) => [sourceKey(s), s]));
    this.profile = {
      currentFocus: config.topics.map((label, i) => ({ id: "q-" + i, label, weight: 1, expiresAt: null })),
      digestFormat: {
        strictFocus: true,
        excludedTopics: config.excludedTitles,
        blockedSubjects: config.blockedSubjects,
        blockedSubjectsInExcerpt: config.blockedSubjectsInExcerpt,
        style: "3_sentence_summary",
        language: "zh-CN",
        includeWhyItMatters: true,
        maxItemsPerRun: 50,
      },
      categoryRules: [],
    };
    this.policy = digest(
      JSON.stringify([
        config.topics,
        config.excludedTitles,
        Array.from(this.sources.keys()).sort(),
        ...(config.blockedSubjects.length ? [config.blockedSubjects.slice().sort()] : []),
        ...(config.blockedSubjectsInExcerpt === false ? ["titles-only"] : []),
      ]),
    );
    if (mode !== "collect" && !existsSync(filename)) throw Error("尚未初始化协调数据库。");
    this.db = new DatabaseSync(filename, { readOnly: mode === "status" });
    try {
      this.db.exec("PRAGMA busy_timeout=5000;");
      if (mode !== "collect") {
        // Looking at health or retrying failures must never enact an edited
        // policy, reset cursors or withdraw active leases from the running server.
        const row = this.db.prepare("SELECT * FROM settings WHERE singleton=1").get();
        if (row?.hub !== digest(config.hubUrl) || row.policy !== this.policy)
          throw Error("配置已变化，请先检查配置并重启采集服务。");
        return;
      }
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS settings (singleton INTEGER PRIMARY KEY, hub TEXT NOT NULL, policy TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS sources (
          source TEXT PRIMARY KEY, name TEXT NOT NULL, last_at INTEGER, next_at INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'idle', received INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
          cursor INTEGER NOT NULL DEFAULT 0, fetching TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
          due INTEGER NOT NULL DEFAULT 0, token TEXT, owner TEXT, updated INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS offers (
          seq INTEGER PRIMARY KEY, source TEXT NOT NULL REFERENCES sources(source) ON DELETE CASCADE,
          id TEXT NOT NULL REFERENCES tasks(id), url TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(source,id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS offers_by_task ON offers(id);
        CREATE INDEX IF NOT EXISTS tasks_by_state ON tasks(state,due);
      `);
      this.transaction(() => {
        const hub = digest(config.hubUrl);
        const previous = this.db.prepare("SELECT * FROM settings WHERE singleton=1").get();
        if (previous && previous.hub !== hub) throw Error("请为不同服务器使用独立的协调数据库。");
        if (previous && previous.policy !== this.policy) {
          // A removed source or topic must never leave orphan work available.
          // Keep the success ledger so a settings change does not rebill old stories.
          this.db.exec("DELETE FROM sources; DELETE FROM tasks WHERE state!='complete';");
        }
        this.db.prepare("REPLACE INTO settings VALUES(1,?,?)").run(hub, this.policy);
        const save = this.db.prepare(`INSERT INTO sources(source,name) VALUES (?,?)
          ON CONFLICT(source) DO UPDATE SET name=excluded.name`);
        for (const [id, portal] of this.sources) save.run(id, portal.name);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private assertPolicy() {
    if (this.db.prepare("SELECT policy FROM settings WHERE singleton=1").get()?.policy !== this.policy)
      throw Error("协调配置已变更，请重启旧进程。");
  }

  async collect(signal: AbortSignal, fetch: FetchSource = collectPublicSource) {
    const profile = this.profile;
    for (const [id, portal] of this.sources) {
      signal.throwIfAborted();
      this.assertPolicy();
      const collecting = randomUUID(),
        start = this.now();
      const lock = this.db
        .prepare(
          `UPDATE sources SET fetching=?,next_at=?,cursor=cursor+1
        WHERE source=? AND next_at<=? RETURNING cursor,failures`,
        )
        .get(collecting, start + 10 * 60_000, id, start);
      if (!lock) continue;
      const known = new Set(
        this.db
          .prepare("SELECT url FROM offers WHERE source=?")
          .all(id)
          .map((row) => String(row.url)),
      );
      let status: SourceHealth["status"] = "ok";
      const accepted: Offer[] = [];
      try {
        const result = await fetch({
          portal: { ...portal, id },
          profile,
          known,
          cursor: Number(lock.cursor) - 1,
          options: { signal: AbortSignal.any([signal, AbortSignal.timeout(8 * 60_000)]) },
        });
        for (const row of result.rows.slice(0, portal.maxItems)) {
          if (!row.url || !publicUrl(row.url) || exclusionReason(row, profile)) continue;
          const safe = validateOffer({
            id: taskKey(row.url),
            source: id,
            url: row.url,
            title: row.title,
            author: row.author,
            publishedAt: row.publishedAt,
            rawExcerpt: row.rawExcerpt.slice(0, 8000),
          });
          if (safe.success) accepted.push(safe.data);
        }
        if (result.warnings.length) status = "partial";
        else if (!accepted.length) status = "empty";
      } catch (error) {
        status = /429|限流/u.test(String(error)) ? "limited" : "error";
      }
      const time = this.now();
      const failures = status === "error" || status === "limited" ? Number(lock.failures) + 1 : 0;
      const minutes = Math.max(
        portal.intervalMinutes,
        failures ? Math.min(1440, 15 * 2 ** Math.min(failures, 7)) : 0,
      );
      this.transaction(() => {
        this.assertPolicy();
        if (
          !this.db
            .prepare(
              `UPDATE sources SET last_at=?,next_at=?,status=?,received=?,failures=?,fetching=NULL
          WHERE source=? AND fetching=?`,
            )
            .run(
              time,
              signal.aborted ? time : time + minutes * 60_000,
              status,
              accepted.length,
              failures,
              id,
              collecting,
            ).changes
        )
          return;
        if (signal.aborted) return;
        const add = this.db.prepare("INSERT OR IGNORE INTO tasks(id,updated) VALUES(?,?)");
        const offer = this.db.prepare("INSERT OR IGNORE INTO offers(source,id,url,data) VALUES(?,?,?,?)");
        for (const row of accepted) {
          add.run(row.id, time);
          offer.run(id, row.id, row.url, JSON.stringify(row));
        }
      });
      signal.throwIfAborted();
    }
  }

  page(after = 0): QueuePage {
    this.assertPolicy();
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT o.seq,o.data FROM offers o JOIN tasks t ON o.id=t.id
      WHERE o.seq>? AND t.state!='complete' AND t.due<=? AND t.attempts<? ORDER BY o.seq LIMIT ?`,
      )
      .all(after, now, maxTries, pageSize + 1);
    const summary = this.db
      .prepare(
        `SELECT
      count(*) FILTER (WHERE state='complete') AS complete,
      count(*) FILTER (WHERE state='working' AND due>?) AS working,
      count(*) FILTER (WHERE state!='complete' AND attempts>=? AND due<=?) AS failed,
      count(*) AS total FROM tasks`,
      )
      .get(now, maxTries, now)!;
    const complete = Number(summary.complete),
      working = Number(summary.working),
      failed = Number(summary.failed);
    const sources = this.db
      .prepare(
        "SELECT source,name,last_at AS lastAt,next_at AS nextAt,received,status FROM sources ORDER BY name",
      )
      .all() as unknown as SourceHealth[];
    return {
      version: 1,
      sources,
      complete,
      working,
      failed,
      pending: Number(summary.total) - complete - working - failed,
      next: rows.length > pageSize ? Number(rows[pageSize - 1]!.seq) : 0,
      rows: rows.slice(0, pageSize).map((row) => JSON.parse(String(row.data)) as Offer),
    };
  }

  claim(device: string, id: string, source: string): Lease | null {
    this.assertPolicy();
    const now = this.now(),
      token = randomUUID();
    const result = this.db
      .prepare(
        `UPDATE tasks SET state='working', owner=?, token=?, due=?, attempts=attempts+1, updated=?
      WHERE id=? AND state!='complete' AND due<=? AND attempts<? AND EXISTS
      (SELECT 1 FROM offers WHERE offers.id=tasks.id AND source=?)`,
      )
      .run(digest(device), digest(token), now + leaseDuration, now, id, now, maxTries, source);
    return result.changes ? { id, token, ttlMs: leaseDuration } : null;
  }

  update(device: string, action: "renew" | "complete" | "fail" | "release", lease: LeaseRequest) {
    this.assertPolicy();
    const now = this.now(),
      owner = digest(device),
      token = digest(lease.token);
    // Never trust a client-supplied clock. An expired lease cannot commit, even
    // when the original worker reconnects after another worker has taken over.
    const row = this.db
      .prepare(
        `UPDATE tasks SET state=?, updated=?, due=?,
      attempts=attempts-?, token=CASE WHEN ? THEN NULL ELSE token END,
      owner=CASE WHEN ? THEN NULL ELSE owner END
      WHERE id=? AND owner=? AND token=? AND state='working' AND due>?`,
      )
      .run(
        action === "complete" ? "complete" : action === "renew" ? "working" : "pending",
        now,
        action === "renew" ? now + leaseDuration : action === "fail" ? now + 5 * 60_000 : now,
        Number(action === "release"),
        Number(action === "release" || action === "fail"),
        Number(action === "release" || action === "fail"),
        lease.id,
        owner,
        token,
        now,
      );
    if (row.changes) return true;
    return (
      action === "complete" &&
      Boolean(
        this.db
          .prepare("SELECT 1 FROM tasks WHERE id=? AND owner=? AND token=? AND state='complete'")
          .get(lease.id, owner, token),
      )
    );
  }

  retryFailed() {
    this.assertPolicy();
    const now = this.now();
    return Number(
      this.db
        .prepare(
          `UPDATE tasks SET state='pending',attempts=0,token=NULL,owner=NULL
      WHERE attempts>=? AND state!='complete' AND due<=?`,
        )
        .run(maxTries, now).changes,
    );
  }
}

import { confirmResult, holdResult, type Hold } from "./holds.ts";
import { canonicalIntelKey, type IntelItemRecord, type IntelPortalRecord } from "@wagent/research-library";
import type { LibraryDatabase } from "@wagent/research-library/server";
import {
  focusReason,
  matchedTopicLabels,
  exclusionReason,
} from "../../../../../packages/research-library/src/intake.ts";
import { AutomaticBudgetError } from "../../intel/modelBudget.ts";
import type { IntelEngine } from "../../intel/intelEngine.ts";
import type { ReadingEngine } from "../../reading/readingEngine.ts";
import type { VpsSyncConfig, VpsDeviceRole } from "../vpsSyncEngine.ts";
import {
  claimReply,
  digest,
  leaseReply,
  publicUrl,
  queuePage,
  queuePath,
  sourceKey,
  taskKey,
  type Lease,
  type Offer,
  type QueuePage,
} from "./protocol.ts";

type Phase =
  | "idle"
  | "checking"
  | "paused"
  | "busy"
  | "budget"
  | "limit"
  | "curating"
  | "translating"
  | "sharing"
  | "error";
export type CoordinationState = {
  phase: Phase;
  claimedToday: number;
  message?: string;
  lastChecked?: number;
  lastCompleted?: number;
  title?: string;
  queue?: Omit<QueuePage, "rows" | "next" | "version">;
};
export type CoordinationEngines = { intel: IntelEngine; reading: ReadingEngine };
export interface CoordinationClient {
  config: VpsSyncConfig;
  signal: AbortSignal;
  json(endpoint: string, body?: unknown, timeoutMs?: number): Promise<unknown>;
}
export function canCoordinate(config: VpsSyncConfig) {
  return !!(
    config.enabled &&
    config.deviceToken &&
    config.vpsUrl.startsWith("https://") &&
    config.syncMode === "push_and_pull" &&
    config.syncIntel &&
    config.coordinateIntel
  );
}
const summaryKey = (config: VpsSyncConfig) =>
  "coordination:" + digest(JSON.stringify([config.vpsUrl, config.deviceToken]));
const localDay = (ms: number) => {
  const date = new Date(ms);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join("-");
};
type Selection = { portal: IntelPortalRecord; labels: string[]; existing?: IntelItemRecord; offer: Offer };
class Withdrawn extends Error {}
class LeaseLost extends Error {}
const empty = (): CoordinationState => ({ phase: "idle", claimedToday: 0 });

// No provider receives the lease, device token or service configuration.
// The ordinary HTTP/synchronization path remains the only writer of content.
export class DesktopCoordinator {
  private active?: AbortController;
  private nextCheck = 0;
  private after = 0;
  private paused = false;
  private state: CoordinationState = empty();

  constructor(
    private readonly db: LibraryDatabase,
    private readonly engines: CoordinationEngines,
    private readonly publish: (entryId: string, signal: AbortSignal, permit: Hold) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  status(): CoordinationState {
    return this.state;
  }

  pause(paused: boolean) {
    this.paused = paused;
    if (paused) this.active?.abort();
    this.state = { ...this.state, phase: paused ? "paused" : "idle", title: undefined, message: undefined };
    this.nextCheck = 0;
  }

  reset() {
    this.active?.abort();
    this.active = undefined;
    this.state = empty();
    this.after = 0;
    this.nextCheck = 0;
  }

  private saved(config: VpsSyncConfig) {
    let data;
    try {
      data = JSON.parse(this.db.getReadingPreference(summaryKey(config)) || "{}");
    } catch {
      throw Error("invalid budget");
    }
    const day = localDay(this.now());
    if (
      !data ||
      !Array.isArray(data.sources ?? []) ||
      !Number.isSafeInteger(data.count ?? 0) ||
      data.count < 0
    )
      throw Error("invalid budget");
    return {
      day,
      count: data.day === day ? Number(data.count || 0) : 0,
      sources: (data.sources ?? []) as string[],
    };
  }

  // A restart should not cause the desktop's scheduled collection to compete
  // with the VPS for a source that it has already confirmed as delegated.
  managed(config: VpsSyncConfig) {
    const ids = new Set<string>();
    if (!canCoordinate(config)) return ids;
    const keys = new Set(this.saved(config).sources);
    for (const p of this.db.listIntelPortals()) {
      if (p.enabled && p.authMode === "none" && keys.has(sourceKey(p))) ids.add(p.id);
    }
    return ids;
  }

  private sources() {
    return this.db
      .listIntelPortals()
      .filter((p) => p.enabled && p.authMode === "none" && publicUrl(p.target));
  }

  private selection(
    offer: Offer,
    rows: readonly IntelItemRecord[],
    sources: readonly IntelPortalRecord[],
  ): Selection | undefined {
    const portal = sources.find((p) => sourceKey(p) === offer.source);
    if (!portal) return;
    const profile = this.db.getIntelProfile();
    const text = offer.title + "\n" + offer.rawExcerpt;
    const labels = matchedTopicLabels(text, profile);
    // Opt-in to the queue never broadens local topics or reverses dismissals.
    if (!labels.length || exclusionReason({ ...offer, category: portal.category }, profile)) return;
    if (rows.some((row) => row.dismissed || row.filteredOut)) return;
    const existing = rows.find((row) => row.savedEntryId) ?? rows.find((row) => row.portalId === portal.id);
    if (existing && focusReason(existing, profile)) return;
    if (existing?.portalId !== portal.id && existing && !existing.savedEntryId) return;
    const entry = existing?.savedEntryId
      ? this.db.getEntry(existing.savedEntryId)
      : this.db.findEntryByUrl(offer.url);
    // A feed URL can name a private, previously imported note. Never attach
    // that note or opt a non-Intel library entry into a broader sync scope.
    if (
      entry &&
      (!entry.tags.includes("intel") ||
        !entry.url ||
        !publicUrl(entry.url) ||
        !["web", "pdf", "wechat"].includes(entry.kind))
    )
      return;
    if (!existing && entry) return;
    return { portal, offer, labels, existing };
  }

  private related(offers: readonly Offer[]) {
    const matches = new Map(offers.map((o) => [o.id, [] as IntelItemRecord[]]));
    for (let offset = 0; ; offset += 200) {
      const rows = this.db.listIntelItems({ limit: 200, offset, includeDismissed: true });
      for (const row of rows) {
        if (row.url && publicUrl(row.url)) matches.get(taskKey(row.url))?.push(row);
      }
      if (rows.length < 200) break;
    }
    return matches;
  }

  private eligible(offers: readonly Offer[]) {
    if (!offers.length) return;
    const sources = this.sources();
    const related = this.related(offers);
    for (const offer of offers) {
      const selection = this.selection(offer, related.get(offer.id) ?? [], sources);
      if (selection) return selection;
    }
  }

  private busy() {
    const { intel, reading } = this.engines;
    const c = intel.getBackgroundStatus(),
      t = reading.getBackgroundStatus();
    return (
      c.paused || c.running || c.remaining || c.resumeAt || t.paused || t.running || t.queued || t.resumeAt
    );
  }

  async poll(client: CoordinationClient, role: VpsDeviceRole | null, force = false) {
    if (
      this.active ||
      !canCoordinate(client.config) ||
      role !== "desktop" ||
      this.paused ||
      client.signal.aborted ||
      (!force && this.now() < this.nextCheck)
    )
      return;
    const active = (this.active = new AbortController());
    const signal = AbortSignal.any([active.signal, client.signal]);
    this.state = { ...this.state, phase: "checking", title: undefined, message: undefined };
    this.nextCheck = this.now() + 60_000;
    try {
      const payload = await client.json(queuePath + "/offers?after=" + this.after, undefined, 20_000);
      signal.throwIfAborted();
      const { rows, next, version, ...queue } = queuePage.parse(payload);
      const saved = this.saved(client.config);
      const keys = queue.sources.map((s) => s.source).sort();
      const record = () => {
        this.db.setReadingPreference(summaryKey(client.config), JSON.stringify({ ...saved, sources: keys }));
      };
      if (JSON.stringify(saved.sources) !== JSON.stringify(keys)) record();
      this.state = {
        ...this.state,
        phase: "idle",
        lastChecked: this.now(),
        queue,
        claimedToday: saved.count,
      };
      if (saved.count >= client.config.coordinationLimit) {
        this.state.phase = "limit";
        return;
      }
      if (this.engines.intel.getBudgetStatus().exhausted) {
        this.state.phase = "budget";
        return;
      }
      if (this.busy()) {
        this.state.phase = "busy";
        return;
      }
      const chosen = this.eligible(rows);
      if (!chosen) {
        this.after = next;
        return;
      }
      const { id, source } = chosen.offer;
      const started = this.now();
      const { lease } = claimReply.parse(await client.json(queuePath + "/claim", { id, source }, 20_000));
      if (!lease || lease.id !== id) return;
      this.after = 0;
      await this.work(client, lease, started, chosen.offer, signal, () => {
        saved.count++;
        record();
        this.state.claimedToday = saved.count;
      });
      signal.throwIfAborted();
      this.state = { ...this.state, phase: "idle", title: undefined, lastCompleted: this.now() };
      this.nextCheck = this.now() + 15_000;
    } catch (error) {
      if (signal.aborted || this.active !== active) return;
      if (error instanceof AutomaticBudgetError) {
        this.state = { ...this.state, phase: "budget", title: undefined };
        return;
      }
      const message =
        error instanceof Withdrawn
          ? "来源或关注规则已变化，已放回任务。"
          : error instanceof LeaseLost
            ? "领取期限已过或无法续期，已停止本机处理。"
            : this.state.phase === "checking"
              ? "未能读取协调队列，请确认服务器已部署扩展且设备仍有电脑权限。"
              : this.state.phase === "sharing"
                ? "同步未获确认，已保留本机译文，稍后核对。"
                : "暂未取得完整资料或译文，已保留已完成的内容。";
      this.state = { ...this.state, phase: "error", title: undefined, message };
      this.nextCheck = this.now() + 5 * 60_000;
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  private async work(
    client: CoordinationClient,
    lease: Lease,
    started: number,
    offer: Offer,
    outer: AbortSignal,
    charge: () => void,
  ) {
    const { id, token, ttlMs } = lease;
    const lost = new AbortController();
    const signal = AbortSignal.any([outer, lost.signal]);
    let deadline = started + ttlMs;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let renewal: Promise<void> | undefined;
    const stop = () => {
      clearTimeout(expiry);
      clearInterval(heartbeat);
    };
    const check = () => {
      outer.throwIfAborted();
      if (this.now() >= deadline || lost.signal.aborted) {
        lost.abort();
        throw new LeaseLost();
      }
    };
    const watch = () => {
      clearTimeout(expiry);
      expiry = setTimeout(() => lost.abort(), Math.max(0, deadline - this.now()));
      expiry.unref();
    };
    const report = async (action: string) => {
      const response = await client.json(queuePath + "/" + action, { id, token }, 15_000);
      return leaseReply.parse(response).ok;
    };
    const renew = () => {
      if (renewal) return renewal;
      renewal = (async () => {
        check();
        const before = this.now();
        if (!(await report("renew"))) throw new LeaseLost();
        check();
        deadline = before + ttlMs;
        watch();
      })().finally(() => {
        renewal = undefined;
      });
      return renewal;
    };
    try {
      check();
      const candidate = this.eligible([offer]);
      if (!candidate || this.busy()) throw new Withdrawn();
      if (this.engines.intel.getBudgetStatus().exhausted) throw new AutomaticBudgetError();
      const revision = this.db.getIntelProfile().revision;
      const { portal, labels, existing } = candidate;
      const current = () => {
        check();
        const source = this.db.getIntelPortal(portal.id);
        if (
          !source?.enabled ||
          source.authMode !== "none" ||
          sourceKey(source) !== offer.source ||
          this.db.getIntelProfile().revision !== revision
        )
          throw new Withdrawn();
      };
      watch();
      heartbeat = setInterval(
        () => {
          void renew().catch(() => lost.abort());
        },
        Math.floor(ttlMs / 3),
      );
      heartbeat.unref();
      current();
      charge();
      this.state = { ...this.state, phase: "curating", title: offer.title };
      let item =
        existing ??
        this.db.upsertIntelItems([
          {
            dedupeKey: "url:" + canonicalIntelKey({ id, portalId: portal.id, url: offer.url }),
            portalId: portal.id,
            portalName: portal.name,
            category: portal.category,
            title: offer.title,
            originalTitle: offer.title,
            url: offer.url,
            author: offer.author,
            publishedAt: offer.publishedAt,
            fetchedAt: new Date(this.now()).toISOString(),
            rawExcerpt: offer.rawExcerpt,
            digestBullets: [],
            whyItMatters: "",
            relevanceScore: 0,
            matchedFocus: labels,
            filteredOut: false,
            filterReason: null,
          },
        ])[0];
      if (!item) throw new Withdrawn();
      holdResult(this.db, lease, item.id, item.savedEntryId);
      const itemId = item.id;
      const authorizeModel = () => {
        current();
        const latest = this.db.getIntelItem(itemId);
        if (
          !latest?.url ||
          latest.dismissed ||
          latest.filteredOut ||
          taskKey(latest.url) !== id ||
          focusReason(latest, this.db.getIntelProfile())
        )
          throw new Withdrawn();
      };
      if (item.portalId === portal.id)
        item = await this.engines.intel.curateCoordinatedItem(item, signal, authorizeModel);
      else if (!item.savedEntryId || !item.digestBullets.length) throw new Withdrawn();
      current();
      this.state = { ...this.state, phase: "translating", title: item.title };
      const { entry } = await this.engines.reading.resolveCoordinatedItem(item, signal);
      current();
      if (
        !entry.tags.includes("intel") ||
        !entry.url ||
        !publicUrl(entry.url) ||
        !["web", "pdf", "wechat"].includes(entry.kind)
      )
        throw new Withdrawn();
      const permit = holdResult(this.db, lease, item.id, entry.id);
      await this.engines.reading.pretranslateEntry(entry.id, {
        signal,
        automatic: true,
        authorizeModel: () => {
          authorizeModel();
          if (this.db.getIntelItem(itemId)?.savedEntryId !== entry.id) throw new Withdrawn();
        },
      });
      current();
      const view = this.engines.reading.getDocumentView(entry.id);
      const latest = this.db.getIntelItem(item.id);
      if (
        !latest ||
        latest.savedEntryId !== entry.id ||
        latest.dismissed ||
        latest.filteredOut ||
        focusReason(latest, this.db.getIntelProfile())
      )
        throw new Withdrawn();
      if (
        !view ||
        view.truncatedPages ||
        view.scanPages.length ||
        !view.totalParagraphs ||
        view.paragraphs.some((p) => p.translatable && !p.translation && !p.edited)
      )
        throw Error("incomplete");
      this.state = { ...this.state, phase: "sharing" };
      // Obtain fresh permission before sending any completed work. A lost
      // acknowledgement leaves local translations available to the next try.
      await renew();
      current();
      await this.publish(entry.id, signal, permit);
      current();
      if (!(await report("complete"))) throw new LeaseLost();
      check();
      confirmResult(this.db, permit);
    } catch (error) {
      stop();
      if (!lost.signal.aborted && !client.signal.aborted) {
        await report(
          outer.aborted || error instanceof Withdrawn || error instanceof AutomaticBudgetError
            ? "release"
            : "fail",
        ).catch(() => false);
      }
      if (lost.signal.aborted) throw new LeaseLost();
      throw error;
    } finally {
      stop();
      lost.abort();
    }
  }
}

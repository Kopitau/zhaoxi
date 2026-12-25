import { recentTopics, sourceDate } from "../../../../packages/research-library/src/recentTopics.ts";
import { matchedTopicLabels } from "../../../../packages/research-library/src/intake.ts";
import { afterEach, describe, expect, it } from "vitest";
import { openLibraryDatabase } from "@wagent/research-library/server";
import type { IntelItemRecord } from "@wagent/research-library";
import {
  dailyControls,
  importDaily,
  localDaily,
  publishDaily,
  rankDaily,
  recordDaily,
} from "./dailyEdition.ts";

const now = Date.parse("2026-12-25T03:00:00Z");
const rl = "RL / Post-Training",
  agent = "Agent Eval / Tool-Use",
  mem = "Long-Context & Memory";
const digest = [
  "先问一个问题",
  "研究问题 · 论文正文｜为什么",
  "方法与原理｜" + "提供了可供核对的原文证据。".repeat(72),
  "关键结果｜对比",
  "独立评价｜观察",
  "研究启发｜启发",
];
const library = () => {
  const db = openLibraryDatabase({ dbPath: ":memory:" });
  db.ensureIntelSeeded();
  return db;
};
let db = library();
afterEach(() => {
  db.close();
  db = library();
});
function item(
  id: string,
  t = rl,
  ext: Partial<IntelItemRecord> = {},
): IntelItemRecord & { dedupeKey: string } {
  return {
    id,
    dedupeKey: id,
    portalId: db.listIntelPortals()[0]!.id,
    portalName: id,
    category: "paper",
    title: id + " 论文",
    url: "https://example.org/" + id,
    author: null,
    publishedAt: new Date(now - 86400000).toISOString(),
    fetchedAt: new Date(now).toISOString(),
    rawExcerpt: "文章摘要",
    digestBullets: digest,
    whyItMatters: "课程",
    matchedFocus: [t],
    relevanceScore: 90,
    filteredOut: false,
    filterReason: null,
    savedEntryId: null,
    savedToModuleId: null,
    sentToT3At: null,
    dismissed: false,
    ...ext,
  };
}
const rank = (items: IntelItemRecord[]) =>
  rankDaily(items, db.getIntelProfile(), [], { enabled: false, events: [] }, now);
describe("daily reading", () => {
  it("ignores passive state and excludes duplicates, blocked stories, incomplete or disputed summaries", () => {
    const a = item("a");
    const entries = [
      a,
      item("alias", rl, { url: a.url }),
      item("bad", agent, { filteredOut: true }),
      item("short", rl, { digestBullets: ["短摘要"] }),
      item("dispute", agent, { digestBullets: ["图文差异待核实", ...digest.slice(1)] }),
      item("old", rl, { openedAt: "today" }),
      item("no", rl, { dismissed: true }),
    ];
    expect(rank(entries).picks.map((p) => p.id)).toEqual(["a"]);
    expect(rank([{ ...a, dismissed: true }, entries[1]!]).picks).toEqual([]);
    expect(rank([item("excluded", rl, { title: "数据库与推荐系统" })]).picks).toEqual([]);
  });
  it("separates publication date from collection date and limits repeated methods across labels", () => {
    const pool = [
      item("GRPO one"),
      item("GRPO two", agent),
      item("GRPO three", mem),
      item("GRPO four", rl),
      item("news", agent),
      item("more", mem),
    ];
    const result = rank(pool);
    expect(result.picks).toEqual(rank([...pool].reverse()).picks);
    expect(result.picks.length).toBe(4);
    expect(result.picks.filter((p) => p.id.startsWith("GRPO")).length).toBeLessThanOrEqual(2);
    const old = rank(Array.from({ length: 1000 }, (_, i) => item("old-" + i, mem, { publishedAt: null })));
    expect(old.picks.some((p) => p.role === "new")).toBe(false);
    expect(old.radar).toHaveLength(0);
  });
  it("freezes a day, checks exclusions again and suppresses repeats across the Shanghai rollover", () => {
    const stories = db.upsertIntelItems([item("a"), item("b", agent)]);
    const first = localDaily(db, () => stories, now);
    expect(first.picks.length).toBe(2);
    expect(
      localDaily(
        db,
        () => {
          throw Error("cache miss");
        },
        now + 100,
      ).picks,
    ).toEqual(first.picks);
    db.updateIntelItemState({ id: first.picks[0]!.id, dismissed: true });
    expect(localDaily(db, () => stories, now + 1000).picks.length).toBe(1);
    expect(localDaily(db, () => stories, Date.parse("2026-12-25T16:00:00Z")).picks).toHaveLength(0);
  });
  it("learns only by opt-in, supports correction, pause and clearing without sharing feedback", () => {
    const items = db.upsertIntelItems([item("a"), item("b", agent)]),
      id = items[0]!.id;
    const act = (action: Parameters<typeof recordDaily>[1]["action"]) => recordDaily(db, { action, id }, now);
    expect(act("save").count).toBe(0);
    act("enable");
    act("more");
    expect(act("less").count).toBe(1);
    expect(act("undo").count).toBe(0);
    act("study");
    act("pause");
    expect(act("save").count).toBe(1);
    const remote = publishDaily(db, items, new Map([[id, "cloud"]]), now);
    expect(remote.picks.some((p) => p.id === "cloud")).toBe(true);
    expect(JSON.stringify(remote)).not.toMatch(/study|events|enabled|whyItMatters|原文证据/);
    act("clear");
    expect(dailyControls(db, now).count).toBe(0);
    importDaily(db, remote, items, new Map([["cloud", id]]), now);
    expect(localDaily(db, () => items, now).picks.map((p) => p.id)).toEqual([id]);
  });
});

describe("recent technical discussions", () => {
  it("recognizes arXiv RSS timestamps and links JEPA to an active architecture topic", () => {
    const a = item("j1", rl, {
      title: "Post-training JEPA world models",
      publishedAt: "Mon, 21 Dec 2026 00:00:00 -0500",
    });
    const b = item("j2", agent, {
      title: "360-JEPA",
      publishedAt: "Mon, 14 Dec 2026 22:02:43 +0000",
      digestBullets: ["only a lead"],
    });
    expect(sourceDate(a)).toBe(Date.parse("2026-12-21T05:00:00Z"));
    expect(rank([a, b]).radar.map((p) => p.id)).toEqual(["j1"]);
    expect(rank([a, b]).picks.map((p) => p.id)).toEqual(["j1"]);
    expect(recentTopics([a, b], now)).toEqual([{ name: "JEPA", ids: ["j1", "j2"] }]);
    const arch = "模型与 Agent RSI、架构与训练";
    const profile = { currentFocus: [{ label: arch, weight: 1 }], digestFormat: {} };
    expect(matchedTopicLabels("A^2-JEPA: From Continuation to Consequences", profile)).toEqual([arch]);
    expect(matchedTopicLabels("world models", profile)).toEqual([arch]);
    expect(matchedTopicLabels("A^2-JEPA", { ...profile, currentFocus: [] })).toEqual([]);
  });
  it("requires separate evidence, no fabricated freshness or dismissal leaks", () => {
    const a = item("a", rl, { title: "JEPA control", url: "https://arxiv.org/abs/2612.12345v2" });
    const b = item("b", agent, { title: "JEPA ablations" });
    for (const update of [
      { dismissed: true },
      { filteredOut: true },
      { publishedAt: "2026" },
      { publishedAt: null },
      { publishedAt: "2099-11-01" },
      { title: a.title },
      { url: "https://huggingface.co/papers/2612.12345" },
    ]) {
      expect(recentTopics([a, { ...b, ...update }], now)).toEqual([]);
    }
    const c = item("c", mem, { title: "ORBIT results", portalName: "arXiv · cs.AI" });
    const d = item("d", mem, { title: "A look at ORBIT", portalName: "arXiv · cs.LG" });
    expect(recentTopics([c, d], now)).toEqual([]);
    expect(recentTopics([c, { ...d, portalName: "Research Blog" }], now)[0]?.name).toBe("ORBIT");
  });
});

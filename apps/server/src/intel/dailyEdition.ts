import { recentTopics, sourceDate } from "../../../../packages/research-library/src/recentTopics.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { IntelItemRecord, IntelProfileRecord } from "@wagent/research-library";
import type { LibraryDatabase } from "@wagent/research-library/server";
import { activeTopics, projectedFocus } from "../../../../packages/research-library/src/intake.ts";
import { storyKey, mergeStory } from "../../../../packages/research-library/src/intelDedupe.ts";
import { completeReview, paperSource } from "../../../../packages/research-library/src/paperDigest.ts";

const DAY = 86_400_000;
const HISTORY = "intel:daily:v1";
const CONTROL = "intel:daily-feedback:v1";
const roles = z.enum(["core", "follow", "new", "explore"]);
const slot = z.object({
  id: z.string().min(1).max(512),
  topic: z.string().max(200),
  role: roles,
  recent: z.boolean(),
  engineering: z.boolean(),
  track: z.number().int().min(0).max(6),
});
const editionSchema = z.object({
  version: z.literal(1),
  day: z.string().regex(/^\d{4}-\d\d-\d\d$/),
  picks: z.array(slot).max(4),
  radar: z.array(slot).max(32),
});
export type Edition = z.infer<typeof editionSchema>;
const historySchema = z
  .array(
    z.object({
      edition: editionSchema,
      works: z.array(z.string()).max(4),
      revision: z.number(),
      sourceDates: z.boolean().optional(),
      shared: z.boolean(),
    }),
  )
  .max(16);
const action = z.enum(["more", "less", "save", "study", "unsave", "undo", "enable", "pause", "clear"]);
const preferences = z.object({
  enabled: z.boolean(),
  events: z
    .array(
      z.object({
        work: z.string(),
        id: z.string(),
        topic: z.string(),
        method: z.string(),
        time: z.number(),
        action,
      }),
    )
    .max(500),
});
type Preferences = z.infer<typeof preferences>;
type History = z.infer<typeof historySchema>;
type Slot = z.infer<typeof slot>;
export const dailyAction = z.object({ action, id: z.string().min(1).max(512).optional() }).strict();
const stamp = (time: number) => new Date(time + 8 * 3600_000).toISOString().slice(0, 10);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const work = (it: IntelItemRecord) => hash(storyKey(it));
const norm = (s: string) => s.trim().toLowerCase();
function read(db: LibraryDatabase, key: string): unknown {
  try {
    return JSON.parse(db.getReadingPreference(key) ?? "null");
  } catch {
    return null;
  }
}
function history(db: LibraryDatabase, now: number): History {
  return (historySchema.safeParse(read(db, HISTORY)).data ?? []).filter(
    (x) => x.edition.day >= stamp(now - 14 * DAY) && x.edition.day <= stamp(now),
  );
}
function prefs(db: LibraryDatabase, now: number): Preferences {
  const value = preferences.safeParse(read(db, CONTROL)).data ?? { enabled: false, events: [] };
  return {
    enabled: value.enabled,
    events: value.events.filter((e) => e.time <= now && e.time >= now - 28 * DAY),
  };
}

const subjects = [
  /AI4S|molecul|material|crystal|protein|biolog|材料|晶体|分子|蛋白|生物/i,
  /embodied|robot|tactile|\bVLA\b|机器人|具身|触觉|机械臂/i,
  /long.context|memory|kv.?cache|上下文|记忆/i,
  /coding|code |harness|编程|代码|框架/i,
  /tool.use|function.call|benchmark|agent eval|评测|工具|函数调用/i,
  /\b(?:RL|GRPO|PPO|RLVR|DPO|SFT|RLHF)\b|reinforcement|post.train|强化学习|后训练|奖励/i,
  /RSI|self.improv|自我改进|自我演化/i,
];
const tracks = [6, 5, 3, 2, 2, 1, 4];
function track(s: string) {
  return tracks[subjects.findIndex((re) => re.test(s))] ?? 0;
}
function method(title: string) {
  const key = title.match(
    /\b(?:GRPO|PPO|DPO|RLHF|RLVR|VLA|RSI|KV[ -]?cache|LoRA)\b|递归自我改进|可验证奖励强化学习|self.improvement/iu,
  )?.[0];
  if (!key) return "";
  return /自我改进|self.improvement/iu.test(key)
    ? "rsi"
    : key.includes("可验证")
      ? "rlvr"
      : norm(key).replace(/[ -]/g, "");
}
function primary(it: IntelItemRecord, topics: ReturnType<typeof activeTopics>) {
  const labels = new Set(it.matchedFocus.map(norm));
  const matched = topics.filter((t) => labels.has(norm(t.label)));
  const title = it.title + " " + (it.originalTitle ?? "");
  for (const re of subjects)
    if (re.test(title)) {
      const t = matched.find((t) => re.test(t.label));
      if (t) return t.label;
    }
  return matched.sort((a, b) => b.weight - a.weight)[0]?.label;
}
export function dailyControls(db: LibraryDatabase, now = Date.now()) {
  const { enabled, events } = prefs(db, now);
  return {
    enabled,
    count: events.length,
    recent: events
      .slice(-12)
      .reverse()
      .map(({ id, time, action }) => ({ id, time, action })),
  };
}

export function recordDaily(db: LibraryDatabase, input: z.infer<typeof dailyAction>, now = Date.now()) {
  const state = prefs(db, now);
  const { action, id } = input;
  if (action === "clear") state.events = [];
  else if (action === "pause" || action === "enable") state.enabled = action === "enable";
  else if (id) {
    if (action === "undo") state.events = state.events.filter((e) => e.id !== id);
    else if (action === "unsave")
      state.events = state.events.filter((e) => e.id !== id || e.action !== "save");
    else if (state.enabled) {
      const it = db.getIntelItem(id),
        profile = db.getIntelProfile();
      if (!it || it.dismissed || projectedFocus(it, profile).filteredOut) return dailyControls(db, now);
      const topic = primary(it, activeTopics(profile));
      if (!topic) return dailyControls(db, now);
      const key = work(it);
      state.events = state.events.filter(
        (e) =>
          e.work !== key ||
          (e.action !== action &&
            !(["more", "less"].includes(e.action) && ["more", "less"].includes(action))),
      );
      state.events.push({
        id,
        topic,
        work: key,
        time: now,
        action,
        method: method(it.title + " " + (it.originalTitle ?? "")),
      });
      state.events = state.events.slice(-500);
    } else return dailyControls(db, now);
  }
  db.setReadingPreference(CONTROL, JSON.stringify(state));
  return dailyControls(db, now);
}

function learned(p: Preferences, now: number) {
  const delta = new Map<string, number>(),
    penalties = new Set<string>();
  const unique = new Map<string, { topic: string; value: number }>();
  if (p.enabled)
    for (const e of p.events) {
      if (e.action === "less") {
        if (e.time >= now - 14 * DAY) penalties.add(e.method || e.topic);
        continue;
      }
      const strength = e.action === "save" ? 1 : 3;
      const value = strength * Math.pow(0.5, (now - e.time) / (14 * DAY));
      if ((unique.get(e.work)?.value ?? 0) < value) unique.set(e.work, { topic: e.topic, value });
    }
  for (const e of unique.values()) delta.set(e.topic, Math.min(1, (delta.get(e.topic) ?? 0) + e.value / 6));
  return { delta, penalties };
}

export function rankDaily(
  items: readonly IntelItemRecord[],
  profile: IntelProfileRecord,
  prior: History,
  feedback: Preferences,
  now: number,
): Edition {
  const topics = activeTopics(profile);
  const seen = new Set(prior.flatMap((row) => row.works));
  const covered = prior
    .filter((row) => row.edition.day >= stamp(now - 6 * DAY))
    .flatMap((row) => row.edition.picks.map((p) => p.topic));
  const { delta, penalties } = learned(feedback, now);
  const groups = new Map<string, IntelItemRecord[]>();
  for (const raw of items) {
    const item = projectedFocus(raw, profile);
    const key = storyKey(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const maxWeight = Math.max(...topics.map((t) => t.weight), 0.01);
  const candidates = [];
  for (const aliases of groups.values()) {
    const item = aliases.length === 1 ? aliases[0]! : mergeStory(aliases);
    if (item.filteredOut || item.dismissed || !completeReview(item.digestBullets)) continue;
    const topic = primary(item, topics);
    if (!topic) continue;
    const title = item.title + " " + (item.originalTitle ?? "");
    const m = method(title);
    const risk = item.digestBullets.some((b) =>
      /图文差异待核实|evidence conflict|visual discrepancy/iu.test(b),
    );
    const scope = paperSource(item.digestBullets);
    const age = (now - sourceDate(item)) / DAY;
    const recent = age >= 0 && age < 7;
    const engineering =
      item.category === "blog" || /technical report|技术报告|github\.com\//iu.test(title + " " + item.url);
    const weight = topics.find((t) => t.label === topic)!.weight / maxWeight;
    const quality = risk ? 0 : scope === "sample" || scope === "articleSample" ? 0.6 : 1;
    const rel = Math.max(0, Math.min(1, item.relevanceScore / (item.relevanceScore <= 1 ? 1 : 100)));
    const coverage = covered.filter((x) => x === topic).length;
    // A curated daily source is an editorial signal, not an independent count of endorsements.
    const featured = aliases.some((a) => /^(?:Hugging ?Face|HF) Daily(?: Papers)?$/i.test(a.portalName));
    const score =
      25 * weight +
      15 * (delta.get(topic) ?? 0) +
      25 * rel +
      20 * quality +
      (recent ? 10 - age : 0) +
      (engineering ? 5 : 0) +
      (recent && featured ? 4 : 0) -
      (penalties.has(m) || penalties.has(topic) ? 15 : 0);
    const identity = norm(item.originalTitle || item.title).replace(/[^\p{L}\p{N}]+/gu, "");
    const slot = { id: item.id, topic, recent, engineering, track: track(topic) };
    candidates.push({ item, m, identity, coverage, score, risk, slot, work: work(item) });
  }
  candidates.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  const picks: Slot[] = [],
    radar: Slot[] = [];
  const selected: typeof candidates = [];
  const recentCandidates = candidates.filter((c) => c.slot.recent && !c.risk);
  for (const t of topics.slice(0, 32)) {
    const choice = recentCandidates.find((c) => c.slot.topic === t.label);
    if (choice) radar.push({ ...choice.slot, role: "new" });
  }
  const pool = candidates.filter((c) => !seen.has(c.work) && !c.item.openedAt && !c.risk);
  for (const role of ["core", "follow", "new", "explore"] as const) {
    let best: (typeof pool)[number] | undefined,
      value = -Infinity;
    for (const c of pool) {
      if (role === "new" && !c.slot.recent) continue;
      if (selected.some((old) => old.work === c.work || (!!c.identity && old.identity === c.identity)))
        continue;
      const count = (fn: (x: typeof c) => boolean) => selected.filter(fn).length;
      const same = count((old) => old.slot.topic === c.slot.topic);
      if (same >= 2 || count((old) => old.item.portalName === c.item.portalName) >= 2) continue;
      const repeated = c.m ? count((old) => old.m === c.m) : 0;
      if (repeated >= 2) continue;
      const tags = c.item.matchedFocus;
      const overlap = tags.reduce(
        (n, t) => n + Math.max(0, count((old) => old.item.matchedFocus.includes(t)) - 1),
        0,
      );
      const priority =
        role === "core" && c.slot.track === 1
          ? 15
          : role === "follow" && c.slot.engineering
            ? 12
            : role === "explore"
              ? same === 0 && c.coverage === 0
                ? 100
                : 18 / (1 + c.coverage)
              : 0;
      const candidate =
        c.score + priority - 12 * same - 12 * repeated - (9 * overlap) / Math.max(1, tags.length);
      if (candidate > value) {
        best = c;
        value = candidate;
      }
    }
    if (best) {
      selected.push(best);
      picks.push({ ...best.slot, role });
    }
  }
  return { version: 1, day: stamp(now), picks, radar };
}

function remap(edition: Edition, allowed: Map<string, IntelItemRecord>, ids?: Map<string, string>): Edition {
  function list(slots: Slot[], radar = false) {
    const seen = new Set<string>();
    return slots.flatMap((s) => {
      const id = ids ? ids.get(s.id) : s.id;
      const item = id && allowed.get(id);
      if (
        !item ||
        !item.matchedFocus.includes(s.topic) ||
        item.dismissed ||
        item.filteredOut ||
        !completeReview(item.digestBullets) ||
        item.digestBullets.some((b) => /图文差异待核实|evidence conflict|visual discrepancy/iu.test(b))
      )
        return [];
      const key = radar ? s.topic : storyKey(item);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ ...s, id: item.id }];
    });
  }
  return { ...edition, picks: list(edition.picks), radar: list(edition.radar, true) };
}

function persist(
  db: LibraryDatabase,
  edition: Edition,
  rows: Map<string, IntelItemRecord>,
  shared: boolean,
  now: number,
) {
  if (!shared && !edition.picks.length && !edition.radar.length) return;
  const prior = history(db, now).filter((r) => r.edition.day !== edition.day);
  const works = edition.picks.flatMap((p) => {
    const it = rows.get(p.id);
    return it ? [work(it)] : [];
  });
  const next = JSON.stringify([
    ...prior,
    { edition, works, revision: db.getIntelProfile().revision, sourceDates: true, shared },
  ]);
  if (db.getReadingPreference(HISTORY) !== next) db.setReadingPreference(HISTORY, next);
}

export function localDaily(db: LibraryDatabase, load: () => readonly IntelItemRecord[], now = Date.now()) {
  const profile = db.getIntelProfile(),
    rows = history(db, now);
  const today = rows.find((r) => r.edition.day === stamp(now));
  if (
    today?.sourceDates &&
    today.revision === profile.revision &&
    (today.shared || today.edition.picks.length)
  ) {
    const active = new Set(activeTopics(profile).map((t) => t.label));
    const allowed = new Map<string, IntelItemRecord>();
    for (const pick of [...today.edition.picks, ...today.edition.radar]) {
      const item = db.getIntelItem(pick.id);
      if (item && active.has(pick.topic)) allowed.set(item.id, projectedFocus(item, profile));
    }
    const issue = remap(today.edition, allowed);
    if (issue.picks.length || today.shared) return issue;
  }
  const items = load();
  const edition = rankDaily(
    items,
    profile,
    rows.filter((r) => r.edition.day !== stamp(now)),
    prefs(db, now),
    now,
  );
  persist(db, edition, new Map(items.map((i) => [i.id, i])), false, now);
  return edition;
}

// The relay sees only references to already shareable stories, never feedback,
// local notes, private documents, free-form recommendation text or prompt data.
export function publishDaily(
  db: LibraryDatabase,
  items: readonly IntelItemRecord[],
  remoteIds: Map<string, string>,
  now = Date.now(),
) {
  const issue = localDaily(db, () => items, now);
  const eligible = new Map(items.map((it) => [it.id, it]));
  const allowed = remap(issue, eligible);
  const translate = (slots: Slot[]) => slots.map((s) => ({ ...s, id: remoteIds.get(s.id) ?? s.id }));
  const themes = recentTopics(items, now).map(({ name, ids }) => ({
    name,
    ids: ids.map((id) => remoteIds.get(id) ?? id),
  }));
  return { ...allowed, picks: translate(allowed.picks), radar: translate(allowed.radar), themes };
}

export function importDaily(
  db: LibraryDatabase,
  raw: unknown,
  items: readonly IntelItemRecord[],
  ids: Map<string, string>,
  now = Date.now(),
) {
  const parsed = editionSchema.safeParse(raw);
  if (!parsed.success || parsed.data.day !== stamp(now)) return;
  const allowed = new Map(items.map((it) => [it.id, it]));
  const edition = remap(parsed.data, allowed, ids);
  persist(db, edition, allowed, true, now);
}

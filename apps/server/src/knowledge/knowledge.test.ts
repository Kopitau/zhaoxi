import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWagentRuntime, type WagentRuntime } from "../runtime.ts";
import { openLibraryDatabase } from "@wagent/research-library/server";
import { startWagentHttpServer, type WagentHttpServer } from "../httpServer.ts";
import { knowledge, searchSchema, verifyAnswer } from "./knowledge.ts";
import { readPassages } from "./passages.ts";
import { exportFiles } from "./export.ts";

let runtime: WagentRuntime, server: WagentHttpServer, libraryDir: string;
beforeEach(async () => {
  libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-knowledge-"));
  runtime = createWagentRuntime({ libraryDir, modelRouterOptions: { env: {}, binaryLocator: () => null } });
  server = await startWagentHttpServer(runtime, { port: 0, webDistDir: null });
});
afterEach(async () => {
  await server.close();
  runtime.close();
  fs.rmSync(libraryDir, { recursive: true, force: true });
});
function note(title: string, body: string) {
  return runtime.db.saveEntry({ kind: "note", title, body });
}
function search(query: string, extra: Record<string, unknown> = {}) {
  return knowledge(runtime).search(searchSchema.parse({ query, ...extra }));
}
const post = (path: string, body: unknown) =>
  fetch(server.baseUrl + "/api/knowledge/" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const sample = "Reinforcement learning can use delayed rewards.";
it("matches bilingual concepts locally, distinguishes exact search and preserves collection preferences", async () => {
  const profile = runtime.db.getIntelProfile();
  const a = note("学习范式", sample);
  const b = note("学习策略", "主动回忆与间隔复习可以结合。");
  const c = note("领域词", "The argonaute signal persists.");
  runtime.reading.saveGlossary([{ source: "argonaute", target: "阿尔戈信号" }]);
  expect((await search("强化学习", { mode: "exact" })).hits).toHaveLength(0);
  expect((await search("强化学习")).hits[0]).toMatchObject({ entryId: a.id, reason: "关联术语" });
  expect((await search("spaced repetition")).hits[0]?.entryId).toBe(b.id);
  expect((await search("阿尔戈信号")).hits[0]?.entryId).toBe(c.id);
  expect((await search("rewards", { entries: [b.id] })).hits).toHaveLength(0);
  expect(runtime.db.getIntelProfile()).toEqual(profile);
  expect(runtime.reading.getBackgroundStatus().queued).toBe(0);
});

it("finds related contexts in the collection and surfaces citations on a later physical page", async () => {
  note("a", "anemone symbiosis reef shelters");
  note("b", "anemone symbiosis reef spawning");
  const related = note("c", "Clownfish seek reef symbiosis.");
  for (let i = 0; i < 12; i++) note("无关 " + i, "Different content in a small library.");
  expect(
    (await search("anemone")).hits.some((hit) => hit.entryId === related.id && hit.reason === "相近语境"),
  ).toBe(true);
  const book = runtime.db.saveEntry({
    kind: "file",
    title: "多页记录",
    pages: [
      { physicalPage: 1, text: "第一页", extractionStatus: "ok" },
      {
        physicalPage: 2,
        text: "[00:01:49.250] Distinguished evidence in the second chapter.",
        extractionStatus: "ok",
      },
    ],
  });
  const hit = (await search("distinguished")).hits[0]!;
  expect(hit).toMatchObject({ entryId: book.id, page: 2, seconds: 109.25 });
  expect(hit.anchor).toBe(runtime.reading.getDocumentView(book.id)!.paragraphs.at(-1)?.anchor);
});

it("refreshes indexed highlights, edits and questions across connections; removed items cannot be queried", async () => {
  const entry = note("测试", "Before the first edit.");
  const first = (await search("Before")).hits[0]!;
  const other = openLibraryDatabase({ dbPath: runtime.dbPath });
  try {
    other.upsertReadingParagraph({
      entryId: entry.id,
      physicalPage: 1,
      anchor: first.anchor!,
      quote: first.original,
      highlighted: true,
      marked: true,
      note: "与延时奖励相关",
      analysisJson: JSON.stringify({ translation: "译文经核对", edited: true }),
    });
    other.upsertReadingQuestion({
      entryId: entry.id,
      physicalPage: 1,
      anchor: first.anchor!,
      question: "如何复现？",
      answer: "从这份实验记录开始。",
    });
    expect((await search("延时奖励", { kind: "highlight" })).hits[0]?.note).toBe("与延时奖励相关");
    expect((await search("译文经核对", { kind: "edited" })).hits[0]?.edited).toBe(true);
    expect((await search("复现", { kind: "question" })).hits[0]?.anchor).toBe(first.anchor);
    expect((await search("", { kind: "marked" })).total).toBe(1);
    other.deleteEntry({ id: entry.id, expectedRevision: entry.revision });
    expect((await search("Before")).total).toBe(0);
    expect(
      (await post("ask", { question: "summarize", choices: [{ key: first.key, entryId: entry.id }] })).status,
    ).toBe(400);
  } finally {
    other.close();
  }
});

it("only sends checked excerpts to the model, rejects invented evidence and stale selections", async () => {
  const a = note("A", sample);
  const b = note("B", "Rewards provide a signal.");
  note("C", "UNSELECTED PRIVATE MATERIAL");
  const hits = (await search("reward", { mode: "exact" })).hits;
  const chosen = [a, b].map((doc) => hits.find((h) => h.entryId === doc.id)!);
  const claims = [
    {
      text: "这两份资料都讨论了奖励。",
      citations: [
        { id: 1, quote: "delayed rewards" },
        { id: 2, quote: "Rewards provide a signal." },
      ],
    },
  ];
  const generate = vi.spyOn(runtime.modelRouter, "generateJson").mockResolvedValue({
    provider: "agy",
    model: "mock",
    rawText: "",
    attempts: [],
    durationMs: 1,
    data: { claims },
  });
  const input = {
    question: "哪些结论是共同的？",
    query: "reward",
    choices: chosen.map(({ entryId, key }) => ({ entryId, key })),
  };
  const response = await post("ask", input);
  expect(await response.json()).toMatchObject({ claims });
  expect(generate.mock.calls[0]![0].prompt).not.toContain("UNSELECTED");
  expect(
    verifyAnswer(
      { claims: [{ text: "错引", citations: [{ id: 1, quote: "Rewards provide a signal." }] }] },
      chosen,
    ),
  ).toBe(false);
  expect(verifyAnswer({ claims: [{ text: "无证据", citations: [] }] }, chosen)).toBe(false);
  expect(verifyAnswer({ claims: [{ text: "虚构", citations: [{ id: 42, quote: sample }] }] }, chosen)).toBe(
    false,
  );
  runtime.db.updateEntry({ id: a.id, expectedRevision: a.revision, body: "Completely different." });
  expect((await post("ask", input)).status).toBe(400);
  expect(generate).toHaveBeenCalledTimes(1);
});

it("exports related personal notes and selected attachments without including an unselected source", async () => {
  const first = note("A/../B", "研究假设及其背景。");
  const second = note("阅读心得", "一道待验证的问题。");
  const privateDoc = note("第三份私有资料", "未选择的资料");
  const p = runtime.reading.getDocumentView(first.id)!.paragraphs[0]!;
  runtime.reading.saveManualTranslation({
    entryId: first.id,
    physicalPage: 1,
    anchor: p.anchor,
    quote: p.original,
    highlighted: true,
    note: "这是一条批注。",
  });
  const link = { leftId: first.id, rightId: second.id, note: "观点不同" };
  expect((await post("link", link)).ok).toBe(true);
  runtime.db.resources.link(first.id, privateDoc.id, "另一个关联");
  const data = { entries: [first.id, second.id], attachments: true, format: "obsidian" };
  const res = await post("export", data);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  expect(Object.keys(files)).toHaveLength(4);
  expect(Object.keys(files).every((name) => !name.split("/").includes(".."))).toBe(true);
  const joined = Object.values(files)
    .map((file) => strFromU8(file))
    .join("\n");
  expect(joined).toContain("这是一条批注。");
  expect(joined).toContain("[[笔记 002 阅读心得]]");
  expect(joined).not.toContain("第三份私有资料");
  expect(joined).not.toContain("另一个关联");
  expect(readPassages(runtime.db, first)[0]?.highlighted).toBe(true);
  expect((await post("link", { ...link, note: null })).ok).toBe(true);
  expect(exportFiles(runtime, [first.id, second.id], false, false)[0]?.text).not.toContain("观点不同");
});

it("keeps an exact citation when only the highlight, colour or review flag changes", async () => {
  const entry = note("划重点", "A perennial reference for highlighting.");
  const p = runtime.reading.getDocumentView(entry.id)!.paragraphs[0]!;
  const row = (await search("perennial")).hits[0]!;
  const choice = { entryId: entry.id, key: row.key };
  const response = await post("note", { title: "结论", body: "点击[出处 1](#source-1)", choices: [choice] });
  const { entryId } = (await response.json()) as { entryId: string };
  for (const highlighted of [true, false]) {
    runtime.reading.saveManualTranslation({
      entryId: entry.id,
      anchor: p.anchor,
      physicalPage: p.physicalPage,
      quote: p.original,
      highlighted,
      highlightColor: "blue",
      marked: highlighted,
    });
    expect(
      (await search("perennial", { mode: "exact" })).hits.find((h) => h.entryId === entry.id),
    ).toMatchObject({ key: row.key, highlighted });
    expect(await (await post("reference", { noteId: entryId, ordinal: 1 })).json()).toMatchObject({
      moved: false,
      anchor: p.anchor,
    });
    expect((await post("locate", choice)).status).toBe(200);
  }
  const text = await (
    await post("export", { entries: [entryId, entry.id], attachments: false, format: "markdown" })
  ).text();
  expect(text).not.toContain("出处已更新");
});

it("rejects stale passage links after a change to a cited annotation even if the source revision is unchanged", async () => {
  const article = note("正文", "A single statement for an annotation.");
  const p = runtime.reading.getDocumentView(article.id)!.paragraphs[0]!;
  const set = (text: string) =>
    runtime.reading.saveManualTranslation({
      entryId: article.id,
      physicalPage: 1,
      anchor: p.anchor,
      quote: p.original,
      note: text,
    });
  set("预期的证据");
  const row = (await search("预期的证据")).hits[0]!;
  const choice = { entryId: article.id, key: row.key };
  const response = await post("note", { title: "调查", body: "参见[出处 1](#source-1)", choices: [choice] });
  const { entryId } = (await response.json()) as { entryId: string };
  const lookup = async () => await (await post("reference", { noteId: entryId, ordinal: 1 })).json();
  expect(await lookup()).toMatchObject({ moved: false, anchor: p.anchor });
  expect((await post("locate", choice)).ok).toBe(true);
  set("来源笔记已经改写");
  expect(runtime.db.getEntry(article.id)?.revision).toBe(article.revision);
  expect(await lookup()).toMatchObject({ moved: true });
  expect((await post("locate", choice)).status).toBe(400);
  const text = await (
    await post("export", { entries: [entryId, article.id], attachments: false, format: "markdown" })
  ).text();
  expect(text).toContain("出处已更新");
  expect(text).not.toContain("#source-1");
});

it("retains knowledge identity across editable tag changes and indexes a long note at its actual paragraph", async () => {
  const body = "这是长笔记第一个部分。".repeat(19000) + "\n\n末段唯一命中 ZXSECTION";
  const saved = await post("note", { title: "中文长文", body, choices: [] });
  expect(saved.status).toBe(201);
  const { entryId } = (await saved.json()) as { entryId: string };
  const res = await fetch(server.baseUrl + "/api/library/entries/" + entryId, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: 1, tags: ["自定义"] }),
  });
  expect(res.ok).toBe(true);
  expect(runtime.db.getEntry(entryId)?.tags).toEqual(
    expect.arrayContaining(["知识笔记", "markdown", "自定义"]),
  );
  const results = await search("ZXSECTION", { mode: "exact", kind: "notes" });
  expect(results.total).toBe(1);
  expect(results.hits[0]!.anchor).toBe(runtime.reading.getDocumentView(entryId)?.paragraphs.at(-1)?.anchor);
  const exported = exportFiles(runtime, [entryId], false, false)[0]?.text;
  expect(exported?.split("ZXSECTION")).toHaveLength(2);
});

it("rechecks a concurrent library edit before displaying a hit and stops cancelled searches", async () => {
  const a = note("并发测试", "BeforeUpdate");
  const other = openLibraryDatabase({ dbPath: runtime.dbPath });
  try {
    const old = search("BeforeUpdate");
    other.updateEntry({ id: a.id, body: "AfterUpdate", expectedRevision: 1 });
    expect((await old).hits).toHaveLength(0);
    const pending = search("AfterUpdate", { mode: "exact" });
    other.deleteEntry({ id: a.id, expectedRevision: 2 });
    const removed = await pending;
    expect(removed.total).toBe(0);
    expect(removed.sources).toHaveLength(0);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      knowledge(runtime).search(searchSchema.parse({ query: "Word" }), ctrl.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    other.close();
  }
});

it("uses the actual search term within normalized, bilingual and hard-wrapped excerpts", async () => {
  const a = note("混合语料", "甲".repeat(1800) + "Reinforcement learning and ＬＯＮＧＴＥＳＴ");
  const b = note("长词", "甲".repeat(2398) + "CROSSCHUNK" + "尾".repeat(500));
  const first = (await search("强化学习", { entries: [a.id] })).hits[0]!;
  expect(first.original).toContain("Reinforcement learning");
  expect((await search("longtest", { mode: "exact" })).hits[0]?.original).toContain("ＬＯＮＧＴＥＳＴ");
  const match = (await search("CROSSCHUNK", { mode: "exact", entries: [b.id] })).hits;
  expect(match).toHaveLength(1);
  expect(match[0]!.original).toContain("CROSSCHUNK");
  expect(
    knowledge(runtime).choices({
      query: "强化学习",
      question: "术语",
      choices: [{ entryId: a.id, key: first.key }],
    })[0]!.original,
  ).toBe(first.original);
});

it("never sends a different excerpt after the glossary changes", async () => {
  const paper = note("术语", "PRIVATE_UNSELECTED" + "甲".repeat(1770) + "TrueEvidence");
  runtime.reading.saveGlossary([{ source: "命中词", target: "TrueEvidence" }]);
  const hit = (await search("命中词")).hits[0]!;
  expect(hit.original).not.toContain("PRIVATE_UNSELECTED");
  expect(hit.original).toContain("TrueEvidence");
  const generate = vi.spyOn(runtime.modelRouter, "generateJson");
  runtime.reading.saveGlossary([]);
  const response = await post("ask", {
    question: "分析",
    choices: [{ entryId: paper.id, key: hit.key, query: "命中词" }],
  });
  expect(response.status).toBe(400);
  expect(generate).not.toHaveBeenCalled();
});

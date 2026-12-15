import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMinimalEpubBuffer } from "@wagent/research-library/server";
import { dispatchCodingHandoff, openDraftProject } from "./handoff.ts";
import { startWagentHttpServer, type WagentHttpServer } from "./httpServer.ts";
import { createRelayTransport, RelayConfigurationError } from "./sync/relayTransport.ts";
import { createWagentRuntime, type WagentRuntime } from "./runtime.ts";

describe("standalone desktop service", () => {
  let dir: string;
  let runtime: WagentRuntime;
  let server: WagentHttpServer | undefined;
  function open() {
    return createWagentRuntime({
      libraryDir: dir,
      modelRouterOptions: { env: {}, binaryLocator: () => null },
    });
  }
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-desktop-"));
    runtime = open();
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    runtime.close();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    server = await startWagentHttpServer(runtime, { port: 0, webDistDir: null });
    return server.baseUrl;
  }
  const post = (base: string, url: string, body: unknown, method = "POST") =>
    fetch(base + url, {
      method,
      headers: { "Content-Type": "application/json", origin: base },
      body: JSON.stringify(body),
    });

  it("updates only notes at the expected revision and protects annotated paragraphs", async () => {
    const base = await start();
    const entry = runtime.db.saveEntry({ kind: "note", title: "笔记", body: "正文不应丢失批注。" });
    const url = "/api/library/entries/" + entry.id;
    const p = runtime.reading.getDocumentView(entry.id)!.paragraphs[0]!;
    runtime.reading.saveManualTranslation({
      entryId: entry.id,
      anchor: p.anchor,
      physicalPage: 1,
      quote: p.original,
      note: "保留批注",
    });
    const put = (body: string, expectedRevision?: number) =>
      post(base, url, { body, expectedRevision }, "PATCH");
    expect((await put("no revision")).status).toBe(400);
    expect((await put("更换段落", entry.revision)).status).toBe(409);
    const changed = await put("新增标题\n\n" + entry.body, entry.revision);
    expect(changed.status).toBe(200);
    expect(runtime.reading.getDocumentView(entry.id)?.paragraphs.some((row) => row.note === "保留批注")).toBe(
      true,
    );
    expect((await put("旧版草稿", entry.revision)).status).toBe(409);
    expect(runtime.db.getEntry(entry.id)?.body).toContain("新增标题");
    const web = runtime.db.saveEntry({
      kind: "web",
      title: "Web",
      body: "Original",
      url: "https://example.org/paper",
    });
    expect(
      (
        await post(
          base,
          "/api/library/entries/" + web.id,
          { body: "edit", expectedRevision: web.revision },
          "PATCH",
        )
      ).status,
    ).toBe(400);
  });

  it("rejects edits which move a mark between identical paragraphs or arrive from a stale reader", async () => {
    const base = await start();
    const same = "重复章节中的相同结论。";
    const entry = runtime.db.saveEntry({
      kind: "note",
      title: "重复",
      body: ["# 甲", same, "# 乙", same].join("\n\n"),
    });
    const url = "/api/library/entries/" + entry.id;
    const last = runtime.reading.getDocumentView(entry.id)!.paragraphs.at(-1)!;
    const mark = {
      physicalPage: 1,
      anchor: last.anchor,
      quote: last.original,
      note: "仅限乙",
      highlighted: true,
      translation: "Only B",
    };
    expect((await post(base, url + "/paragraph", mark)).status).toBe(200);
    expect(
      (await post(base, url, { body: "# 前言\n\n" + entry.body, expectedRevision: entry.revision }, "PATCH"))
        .status,
    ).toBe(409);
    const view = runtime.reading.getDocumentView(entry.id)!;
    expect(view.paragraphs.filter((p) => p.note).map((p) => p.section)).toEqual(["乙"]);
    const original = runtime.db.saveEntry({ kind: "note", title: "旧版本", body: "旧稿" });
    const p = runtime.reading.getDocumentView(original.id)!.paragraphs.at(-1)!;
    runtime.db.updateEntry({ id: original.id, expectedRevision: original.revision, body: "新稿" });
    for (const expectedRevision of [undefined, original.revision]) {
      expect(
        (
          await post(base, "/api/library/entries/" + original.id + "/paragraph", {
            ...mark,
            anchor: p.anchor,
            quote: p.original,
            expectedRevision,
          })
        ).status,
      ).toBe(409);
    }
    expect(runtime.db.getReadingState(original.id).paragraphs.length).toBe(0);
  });

  it.each([
    "# 甲\n\n章节  A 中的相同结论。\n\n# 乙\n\n章节 A 中的相同结论。",
    "alpha\n\n重复句。\n\nbeta\n\n重复句。",
  ])(
    "protects repeated marks even with whitespace variants or changed neighbouring context",
    async (body) => {
      const base = await start();
      const e = runtime.db.saveEntry({ kind: "note", title: "重复正文", body });
      const target = runtime.reading.getDocumentView(e.id)!.paragraphs.at(-1)!;
      runtime.reading.saveManualTranslation({
        entryId: e.id,
        physicalPage: target.physicalPage,
        anchor: target.anchor,
        quote: target.original,
        note: "仅对末段",
        translation: "Only here.",
      });
      const edited = body.startsWith("#") ? "# 前言\n\n" + body : "beta\n\n重复句。\n\nalpha\n\n重复句。";
      expect(
        (
          await post(
            base,
            "/api/library/entries/" + e.id,
            { body: edited, expectedRevision: e.revision },
            "PATCH",
          )
        ).status,
      ).toBe(409);
      expect(runtime.db.getEntry(e.id)?.body).toBe(body);
      expect(runtime.reading.getDocumentView(e.id)!.paragraphs.at(-1)?.note).toBe("仅对末段");
    },
  );

  it("prevents source edits from breaking both primary and secondary answer citations", async () => {
    const base = await start();
    const entry = runtime.db.saveEntry({ kind: "note", title: "引用", body: "首段证据。\n\n第二段证据。" });
    const [a, b] = runtime.reading.getDocumentView(entry.id)!.paragraphs;
    runtime.db.upsertReadingQuestion({
      entryId: entry.id,
      physicalPage: 1,
      anchor: a!.anchor,
      question: "证据？",
      answer: "参见原文",
      sourcesJson: JSON.stringify([{ anchor: b!.anchor }]),
    });
    const patch = (body: string) =>
      post(base, "/api/library/entries/" + entry.id, { body, expectedRevision: entry.revision }, "PATCH");
    expect((await patch("首段证据。")).status).toBe(409);
    expect((await patch("新段落。\n\n第二段证据。")).status).toBe(409);
    expect((await patch(entry.body + "\n\n新段落。")).status).toBe(200);
  });

  it("keeps the personal library on loopback and rejects requests from other web pages", async () => {
    await expect(startWagentHttpServer(runtime, { host: "0.0.0.0", port: 0 })).rejects.toThrow("本机");
    const base = await start();
    expect((await fetch(base + "/api/health")).ok).toBe(true);
    for (const headers of [
      { origin: "https://example.com" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { host: "example.org" },
    ]) {
      const code = await new Promise<number | undefined>((resolve, reject) => {
        http
          .get(base + "/api/health", { headers }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on("error", reject);
      });
      expect(code).toBe(403);
    }
    expect((await fetch(base + "/api/jobs", { method: "PATCH", body: '{"paused":true}' })).status).toBe(
      403,
    );
    expect(runtime.getJobs().intel.paused).toBe(false);
  });

  it("requires explicit preview or dispatch intent and a named handoff target", async () => {
    const base = await start();
    const input = { target: "t3code", title: "阅读笔记", prompt: "整理这份资料", workdir: dir };
    for (const body of [
      input,
      { ...input, dryRun: "true" },
      { ...input, dryRun: null },
      { ...input, dryRun: false, target: undefined },
      { ...input, dryRun: false, target: "unknown" },
      { ...input, dryRun: false, workdir: "" },
    ]) {
      expect((await post(base, "/api/handoff/send", body)).status).toBe(400);
    }
    const preview = await post(base, "/api/handoff/send", { ...input, dryRun: true });
    expect(await preview.json()).toMatchObject({ ok: true, dispatched: false });
  });

  it("prepares only the allowed handoff instructions and rechecks the library before sending", async () => {
    const base = await start();
    const entry = runtime.db.saveEntry({ kind: "note", title: "读书", body: "本机内容" });
    const preview = (entryId?: string) =>
      post(base, "/api/handoff/send", { entryId, target: "t3code", prompt: "本周小结", dryRun: true });
    for (const mode of ["write", "read", "off"]) {
      const policy = await post(
        base,
        "/api/preferences/mcp",
        { http: mode, stdio: "write", models: true },
        "PUT",
      );
      expect(policy.status).toBe(200);
      const result = await preview(entry.id);
      if (mode === "off") {
        expect(result.status).toBe(400);
        expect(JSON.stringify(await result.json())).not.toContain(entry.id);
        const textOnly = await preview();
        expect(textOnly.status).toBe(200);
        expect((await textOnly.json()).fullPrompt).not.toMatch(/library_|mcp/iu);
      } else {
        expect(result.status).toBe(200);
        const prompt = (await result.json()).fullPrompt;
        expect(prompt).toContain("library_get_reading_notes");
        expect(prompt.includes("library_append_note")).toBe(mode === "write");
        expect(prompt).not.toContain("本机内容");
        expect((await preview("deleted")).status).toBe(400);
      }
    }
  });

  it("does not accidentally launch paid work on malformed job preferences", async () => {
    const base = await start();
    const backfill = vi.spyOn(runtime.intel, "backfillUntranslatedItems");
    const retry = vi.spyOn(runtime.reading, "retryFailed");
    for (const body of [
      { backfill: "false" },
      { retry: 1 },
      { reviewReading: "true" },
      { retryReviewed: [] },
      { retryReviewed: ["entry:not-reviewed"] },
      { retryReviewed: true },
      { retryReading: true },
      { retryReading: "" },
      { retryReading: "intel:" },
      { paused: "false" },
      { translateFiles: "false" },
      { dailyTime: "25:61" },
      { dailyTime: null },
    ]) {
      expect((await post(base, "/api/jobs", body, "PATCH")).status).toBe(400);
    }
    expect(backfill).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(
      (await post(base, "/api/jobs", { dailyTime: "08:05", paused: true, backfill: true }, "PATCH")).ok,
    ).toBe(true);
    expect(runtime.getJobs().intel.paused).toBe(true);
    const review = await post(base, "/api/jobs", { reviewReading: true }, "PATCH");
    expect(await review.json()).toMatchObject({
      review: { reviewed: 0, resolved: 0, remaining: 0 },
      reading: { paused: true },
    });
    expect(retry).not.toHaveBeenCalled();
    expect(backfill).not.toHaveBeenCalled();
  });

  it("opens a damaged schedule in paused mode and persists a repaired schedule", () => {
    runtime.db.setReadingPreference("jobs:dailyTime", "{bad");
    runtime.db.setReadingPreference("jobs:paused", '["false"]');
    runtime.db.setReadingPreference("jobs:lastRun", "false");
    runtime.close();
    runtime = open();
    expect(runtime.getJobs()).toMatchObject({
      dailyTime: "",
      lastRun: null,
      intel: { paused: true },
      reading: { paused: true },
    });
    expect(runtime.getJobs().lastError).toContain("无法读取");
    runtime.updateJobs({ dailyTime: "08:05", paused: false });
    runtime.close();
    runtime = open();
    expect(runtime.getJobs()).toMatchObject({
      dailyTime: "08:05",
      lastError: null,
      intel: { paused: false },
    });
  });

  it("retains local notes and blocks a broken, unsafe, or unreadable transport profile", async () => {
    const address = "https://sync.example.test";
    const file = path.join(dir, "vps-transport.json");
    for (const raw of [
      "{",
      '{"origin":"http://sync.example.test","sshHost":"local"}',
      '{"origin":"https://sync.example.test","sshHost":"-q"}',
    ]) {
      fs.writeFileSync(file, raw, { mode: 0o600 });
      const route = createRelayTransport(file);
      expect(route.matches(address)).toBe(false);
      await expect(route.fetch(address, {})).rejects.toThrow(RelayConfigurationError);
      route.close();
    }
    fs.writeFileSync(file, JSON.stringify({ origin: address, sshHost: "accepted.host" }));
    const valid = createRelayTransport(file);
    expect(valid.matches(address + "/api")).toBe(true);
    expect(valid.matches(address + ".unrelated.example")).toBe(false);
    expect(valid.matches(address + ":9000/api")).toBe(false);
    valid.close();
    fs.chmodSync(file, 0o666);
    const writable = createRelayTransport(file);
    await expect(writable.fetch(address, {})).rejects.toThrow(RelayConfigurationError);
    writable.close();
  });

  it("never reads the stored provider key back to the webview or carries it to another origin", async () => {
    const base = await start();
    const secret = randomUUID();
    const save = (data: object) =>
      post(base, "/api/preferences/models", { apiProvider: "openai-compatible", ...data }, "PUT");
    const saved = await save({ apiKey: secret, baseUrl: "https://provider.example/v1" });
    expect(saved.ok).toBe(true);
    expect(await saved.text()).not.toContain(secret);
    expect(fs.statSync(runtime.configPath).mode & 0o077).toBe(0);
    expect((await save({ baseUrl: "https://other.example/v1" })).status).toBe(400);
    expect((await save({ baseUrl: "http://public.example/v1", apiKey: secret })).status).toBe(400);
    const state = await (await fetch(base + "/api/preferences/models")).json();
    expect(JSON.stringify(state)).not.toContain(secret);
    expect(state.api["openai-compatible"]).toMatchObject({
      hasKey: true,
      baseUrl: "https://provider.example/v1",
    });
  });

  it("creates a study subject, plan and ordered module together and handles a browser retry", async () => {
    const base = await start();
    const entry = runtime.db.saveEntry({ kind: "note", title: "My source", body: "A chapter." });
    const request = {
      action: "create",
      name: "学习",
      mode: "plan",
      entryIds: [entry.id],
      requestId: randomUUID(),
    };
    for (let i = 0; i < 2; i++) expect((await post(base, "/api/study", request)).ok).toBe(true);
    const tree = await (await fetch(base + "/api/study")).json();
    expect(tree.subjects).toHaveLength(1);
    expect(tree.plans).toHaveLength(1);
    expect(tree.modules).toHaveLength(1);
    expect(tree.items[0].entry.id).toBe(entry.id);
    expect(
      (await post(base, "/api/study", { ...request, entryIds: [randomUUID()], requestId: randomUUID() }))
        .ok,
    ).toBe(false);
    expect(runtime.db.listStudyTree().subjects).toHaveLength(1);
  });

  it("streams EPUBs into the library and keeps chapter titles, last paragraphs and image links intact", async () => {
    const base = await start();
    runtime.updateJobs({ paused: true });
    const file = buildMinimalEpubBuffer({
      title: "Textbook",
      chapters: [
        { title: "An opening", html: "<p>First chapter.</p><img alt='Plate' src='images/one.jpg'/>" },
        { title: "An ending", html: "<p>Last chapter.</p>" },
      ],
    });
    const result = await fetch(base + "/api/library/upload-epub?filename=book.epub", {
      method: "POST",
      headers: { "content-type": "application/epub+zip" },
      body: new Uint8Array(file),
    });
    expect(result.status).toBe(201);
    const { entry } = await result.json();
    expect(runtime.getJobs()).toMatchObject({ translateFiles: false, reading: { queued: 0 } });
    const path = base + "/api/library/entries/" + entry.id;
    const view = await (await fetch(path + "/view")).json();
    expect(view.sections).toHaveLength(2);
    expect(view.sections.at(-1)).toMatchObject({ startPage: 2, endPage: 2 });
    const markers = view.paragraphs.filter((p: { original: string }) =>
      p.original.includes("epub-asset://"),
    );
    expect(markers).toHaveLength(1);
    expect(markers[0].translatable).toBe(false);
    expect(view.paragraphs.at(-1).original).toContain("Last chapter.");
    expect(runtime.db.getDocumentBlob(entry.id, "pdf")).toBeNull();
    expect(runtime.db.getDocumentBlob(entry.id, "epub")).toEqual({
      blobSha256: entry.blobSha256,
      pageCount: 2,
    });
    const chapters = runtime.db.getChapterLocations(entry.id);
    expect(chapters).toHaveLength(2);
    expect(Object.keys(chapters[0]!).sort()).toEqual(["chapterIndex", "href"]);
    expect(chapters[0]?.chapterIndex).toBe(1);
    const links = await fetch(path + "/epub-links?page=1");
    expect(links.status).toBe(200);
    expect(await links.json()).toEqual({ links: [] });
    for (const value of ["", "0", "1.5", "3", "1e1", "-2"]) {
      expect((await fetch(path + "/epub-links?page=" + value)).status).toBe(400);
    }
    const cover = await fetch(path + "/epub-cover");
    expect(cover.status).toBe(204);
    expect(cover.headers.get("cache-control")).toContain("private");
    expect(await cover.text()).toBe("");
    runtime.db.setReadingPosition(entry.id, 2);
    expect(runtime.db.listEntries().items.find((item) => item.id === entry.id)).toMatchObject({
      contentsPreview: "An opening　·　An ending",
      lastReadPage: 2,
      lastChapterTitle: "An ending",
    });
    expect((await fetch(path + "/epub-image?path=..%2Fmissing.png")).status).toBe(404);
    expect((await fetch(path + "/epub-image?path=OEBPS%2Fchapter-1.xhtml")).status).toBe(404);
  });

  it("only queues a local document for a model after opt-in, separate from automatic news translation", async () => {
    runtime.updateJobs({ paused: true, translateFiles: true });
    runtime.close();
    runtime = open();
    expect(runtime.getJobs().translateFiles).toBe(true);
    const base = await start();
    const upload = async (title: string) => {
      const file = buildMinimalEpubBuffer({
        title,
        chapters: [{ title: "Introduction", html: `<p>${title}.</p>` }],
      });
      const response = await fetch(base + "/api/library/upload-epub?filename=manual.epub", {
        method: "POST",
        headers: { "content-type": "application/epub+zip" },
        body: new Uint8Array(file),
      });
      expect(response.status).toBe(201);
      await response.json();
    };
    await upload("An English reference");
    expect(runtime.getJobs().reading.queued).toBe(1);
    expect((await post(base, "/api/jobs", { translateFiles: false }, "PATCH")).ok).toBe(true);
    await upload("A private document");
    expect(runtime.getJobs().reading.queued).toBe(1);
  });

  it("hands off a single literal prompt to the T3 CLI only after a valid project was chosen", async () => {
    const bin = path.join(dir, "t3");
    fs.writeFileSync(
      bin,
      '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "$@" > argv.txt\necho \'{"threadId":"new-thread"}\'\n',
      { mode: 0o700 },
    );
    const request = {
      target: "t3code" as const,
      title: "书库任务",
      prompt: "阅读原文与批注",
      entryId: randomUUID(),
    };
    expect((await dispatchCodingHandoff(request, () => bin)).dispatched).toBe(false);
    const preview = await dispatchCodingHandoff({ ...request, workdir: dir, dryRun: true }, () => bin);
    expect(preview.dispatched).toBe(false);
    const log = path.join(dir, "argv.txt");
    expect(fs.existsSync(log)).toBe(false);
    await expect(openDraftProject("", undefined, () => bin)).rejects.toThrow("项目目录");
    await expect(openDraftProject(dir, undefined, () => bin)).resolves.toEqual({
      opened: true,
      dispatched: false,
    });
    expect(fs.readFileSync(log, "utf8")).toBe("app\n" + dir + "\n");
    const result = await dispatchCodingHandoff({ ...request, workdir: dir }, () => bin);
    expect(result.dispatched).toBe(true);
    expect(result.message).toContain("new-thread");
    expect(fs.readFileSync(log, "utf8")).toBe(result.args.join("\n") + "\n");
    expect(result.args.slice(0, 6)).toEqual(["thread", "start", "--title", "书库任务", "--json", dir]);
    expect(result.fullPrompt).toContain(request.entryId);
    fs.writeFileSync(bin, "#!/bin/sh\nexit 2\n");
    const failure = await dispatchCodingHandoff({ ...request, workdir: dir }, () => bin);
    expect(failure.dispatched).toBe(false);
  });
});

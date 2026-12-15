import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildMinimalEpubBuffer } from "@wagent/research-library/server";
import { manageBackups, restoreOnStartup } from "./backups.ts";
import { createWagentRuntime, type WagentRuntime } from "../runtime.ts";
import { mcpAccess, saveMcpAccess } from "../mcp/access.ts";
import { stage, publish, resourcePath } from "../materials/storage.ts";

let root: string, app: WagentRuntime;
const open = () =>
  createWagentRuntime({
    libraryDir: root,
    enableBackgroundSync: true,
    modelRouterOptions: { env: {}, binaryLocator: () => null },
  });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-restore-"));
  app = open();
});
afterEach(() => {
  app.close();
  fs.rmSync(root, { recursive: true, force: true });
});
const manage = (body?: unknown) => manageBackups(app.db, root, body);
const note = (title: string) => app.db.saveEntry({ kind: "note", title, body: "一段独立的正文" });
async function snapshot() {
  const list = await manage({ action: "create" });
  const item = list.items[0]!;
  return { id: item.id, database: item.database, action: "restore", confirmation: "恢复" };
}

it("backs up the live WAL, resources and books and restores a rollback copy only on restart", async () => {
  const entry = note("Original");
  const initial = app.reading.getDocumentView(entry.id)!.paragraphs[0]!;
  app.reading.saveManualTranslation({
    entryId: entry.id,
    physicalPage: 1,
    anchor: initial.anchor,
    quote: initial.original,
    translation: "保留译文",
    highlighted: true,
  });
  const book = await app.reading.ingestEpubBuffer({
    buffer: buildMinimalEpubBuffer({
      title: "测试",
      chapters: [{ title: "章节一", html: "<p>章节正文</p>" }],
    }),
    autoPretranslate: false,
  });
  const file = await stage(
    root,
    (async function* () {
      yield Buffer.from("local media");
    })(),
    200,
  );
  const asset = publish(root, file, "media", "local.mp4", "video/mp4");
  app.db.saveWithResources({ kind: "video", title: "采访", body: "一段材料" }, { assets: [asset] });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ mock: "not copied" }));
  const restore = await snapshot();
  const list = await manage();
  expect(list.items[0]).toMatchObject({ files: 2, entries: 3, missing: 0 });
  expect(fs.existsSync(path.join(list.path, restore.id, "config.json"))).toBe(false);
  const edited = note("Changed after backup");
  saveMcpAccess(app.db, { http: "off", stdio: "read", models: false });
  app.vpsSync.updateConfig({
    vpsUrl: "https://relay.example.test/",
    deviceToken: "mock-only",
    enabled: true,
  });
  await manage({ action: "verify", id: restore.id });
  expect((await manage(restore)).pending).toBe(restore.id);
  expect(app.db.getEntry(edited.id)).toBeTruthy();
  const originalPath = path.join(root, "blobs", book.blobSha256 + ".epub");
  app.db.deleteEntry({ id: book.id, expectedRevision: book.revision });
  fs.unlinkSync(originalPath);
  app.close();
  expect(await restoreOnStartup(root)).toBe(true);
  app = open();
  expect(app.db.getEntry(edited.id)).toBeNull();
  expect(app.db.getEntry(book.id)).toBeTruthy();
  expect(fs.existsSync(originalPath)).toBe(true);
  expect(app.reading.getDocumentView(entry.id)?.paragraphs[0]).toMatchObject({
    highlighted: true,
    translation: "保留译文",
  });
  expect(app.getJobs().reading.paused).toBe(true);
  expect(app.vpsSync.getStatus().config.enabled).toBe(false);
  expect(mcpAccess(app.db)).toEqual({ http: "off", stdio: "read", models: false });
  const result = await manage();
  expect(result.last).toMatchObject({ ok: true });
  expect(result.pending).toBeNull();
  const before = result.items.find((row) => row.reason === "rollback")!;
  expect(before.entries).toBe(3);
  expect(await restoreOnStartup(root)).toBe(false);
  await manage({ ...restore, id: before.id, database: before.database });
  app.close();
  expect(await restoreOnStartup(root)).toBe(true);
  app = open();
  expect(app.db.getEntry(edited.id)?.title).toBe(edited.title);
  expect(app.db.getEntry(book.id)).toBeNull();
});

it("rejects stale confirmation and checksum changes without replacing a running library", async () => {
  note("A");
  const request = await snapshot();
  await expect(manage({ ...request, confirmation: "" })).rejects.toThrow();
  await expect(manage({ ...request, id: "../../unrelated" })).rejects.toThrow();
  await expect(manage({ ...request, database: "0".repeat(64) })).rejects.toThrow("变化");
  await manage(request);
  expect((await manage({ action: "cancel", id: request.id })).pending).toBeNull();
  expect(await restoreOnStartup(root)).toBe(false);
  await manage(request);
  const b = note("Second");
  app.close();
  fs.appendFileSync(path.join(root, "backups", request.id, "library.sqlite"), "unexpected");
  expect(await restoreOnStartup(root)).toBe(false);
  app = open();
  expect(app.db.getEntry(b.id)?.title).toBe("Second");
  expect((await manage()).last).toMatchObject({ ok: false });
});

it("detects missing and damaged attachments before restore", async () => {
  const file = await stage(
    root,
    (async function* () {
      yield Buffer.from("attachment");
    })(),
    100,
  );
  const asset = publish(root, file, "media", "audio.mp3", "audio/mpeg");
  app.db.saveWithResources({ kind: "video", title: "音频", body: "正文" }, { assets: [asset] });
  const request = await snapshot();
  fs.writeFileSync(resourcePath(path.join(root, "backups", request.id), file.digest), "changed");
  await expect(manage(request)).rejects.toThrow("损坏");
  fs.unlinkSync(resourcePath(root, file.digest));
  const result = await manage({ action: "create" });
  const partial = result.items.find((item) => item.missing > 0)!;
  expect(partial.missing).toBe(1);
  await expect(manage({ action: "verify", id: partial.id })).rejects.toThrow("缺少");
});

it("does not replace the library when its rollback would strand a newer, missing original", async () => {
  note("First");
  const request = await snapshot();
  const extra = note("Edited later");
  const file = await stage(
    root,
    (async function* () {
      yield Buffer.from("independent new asset");
    })(),
    200,
  );
  app.db.saveWithResources(
    { kind: "video", title: "新资料", body: "内容" },
    { assets: [publish(root, file, "media", "new.mp3", "audio/mpeg")] },
  );
  fs.unlinkSync(resourcePath(root, file.digest));
  await manage(request);
  app.close();
  expect(await restoreOnStartup(root)).toBe(false);
  app = open();
  expect(app.db.getEntry(extra.id)?.title).toBe("Edited later");
  expect((await manage()).last).toMatchObject({
    ok: false,
    message: expect.stringContaining("无法完整回退"),
  });
});

it("keeps the local budget, handles abandoned locks and never replays a committed request", async () => {
  note("Original");
  const request = await snapshot();
  app.updateJobs({ automaticAiLimit: 1, screenBeforeModel: true });
  const { reserveAutomaticAttempt, budgetStatus } = await import("../intel/modelBudget.ts");
  reserveAutomaticAttempt(app.db);
  await manage(request);
  app.close();
  const dir = path.join(root, "backups");
  const filename = path.join(dir, "restore-pending.json");
  const ticket = fs.readFileSync(filename);
  fs.writeFileSync(path.join(dir, "restore-active.json"), JSON.stringify({ pid: 2147483647 }));
  expect(await restoreOnStartup(root)).toBe(true);
  app = open();
  expect(budgetStatus(app.db)).toMatchObject({ limit: 1, used: 1, exhausted: true });
  expect(app.db.getReadingPreference("jobs:screenBeforeModel")).toBe("true");
  expect(mcpAccess(app.db)).toEqual({ http: "write", stdio: "write", models: true });
  const added = note("New content after commit");
  app.close();
  fs.writeFileSync(filename, ticket);
  expect(await restoreOnStartup(root)).toBe(true);
  app = open();
  expect(app.db.getEntry(added.id)?.title).toBe(added.title);
  expect((await manage()).items.filter((i) => i.reason === "rollback")).toHaveLength(1);
});

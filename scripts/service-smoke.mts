// Boots the actual distribution twice, with a throwaway home and no existing
// models, pairings or libraries. Never point it at a user's running service.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { scannedPdf } from "../apps/server/src/reading/scanFixture.ts";

const service = path.resolve(process.argv[2] || "apps/desktop/build/service");
const packagedNode = path.join(service, "runtime/node.exe");
const bin =
  process.env.WAGENT_TEST_NODE ||
  (process.platform === "win32" && fs.existsSync(packagedNode) ? packagedNode : process.execPath);
assert(fs.existsSync(path.join(service, "server.mjs")), "Run node scripts/bundle-service.mjs first");
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
  headless: true,
});
const home = fs.mkdtempSync(path.join(os.tmpdir(), "zx service 离线-"));
const library = path.join(home, "library");
const faults: string[] = [];
async function boot() {
  const proc = spawn(bin, [path.join(service, "server.mjs")], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      WAGENT_HOME: home,
      WAGENT_LIBRARY_DIR: library,
      WAGENT_PORT: "0",
      WAGENT_DESKTOP: "1",
      WAGENT_WEB_DIST: path.join(service, "web"),
      PATH: process.platform === "win32" ? process.env.SystemRoot + "\\System32" : "/usr/bin:/bin",
      SystemRoot: process.env.SystemRoot,
      TEMP: home,
      TMP: home,
      TMPDIR: home,
    },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const stopped = once(proc, "exit");
  let url;
  try {
    const lines = createInterface({ input: proc.stdout });
    const timer = setTimeout(() => proc.kill(), 45000);
    try {
      for await (const line of lines) {
        url = /^\[wagent-server\] listening on (http:\/\/127\.0\.0\.1:\d+)$/u.exec(line)?.[1];
        if (url) break;
      }
    } finally {
      clearTimeout(timer);
    }
    assert(url);
  } catch (e) {
    proc.kill();
    throw e;
  }
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1080, height: 760 } });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  page.on("pageerror", (e) => faults.push(e.message));
  await context.route("**/*", (route) => {
    const target = new URL(route.request().url());
    if (target.origin === url || ["blob:", "data:"].includes(target.protocol)) return route.continue();
    faults.push("External browser request " + target.origin);
    return route.abort();
  });
  async function request(endpoint: string, method = "GET", body?: BodyInit, mime?: string) {
    const response = await fetch(url + endpoint, {
      method,
      headers: { origin: url, ...(mime ? { "content-type": mime } : {}) },
      body,
      signal: AbortSignal.timeout(45000),
    });
    const payload = await response.json();
    assert.ok(response.ok, endpoint + " " + JSON.stringify(payload).slice(0, 180));
    return payload;
  }
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const audit = async (name: string) => {
    if (process.env.WAGENT_AUDIT_SHOTS)
      await page.screenshot({ path: path.join(process.env.WAGENT_AUDIT_SHOTS, name + ".png") });
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("dialog[open],.dialog-body,.zx-backup,.segmented")]
        .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
        .map((el) => el.className),
    );
    assert.deepEqual(overflow, [], name + " overflow");
    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    assert.deepEqual(
      axe.violations
        .filter((v) => v.impact === "critical" || v.impact === "serious")
        .map((v) => [v.id, v.nodes[0]?.target, v.nodes[0]?.failureSummary]),
      [],
      name,
    );
  };
  async function upload(title: string) {
    const data = new FormData();
    data.append("meta", JSON.stringify({ name: title + ".md" }));
    data.append("file", new Blob(["# " + title + "\n\n正文及笔记。"]), "note.md");
    return request("/api/library/materials", "POST", data);
  }
  return {
    url,
    request,
    page,
    button,
    audit,
    upload,
    async close() {
      await context.close();
      proc.stdin.end();
      const timer = setTimeout(() => proc.kill("SIGKILL"), 6000);
      try {
        assert.equal((await stopped)[0], 0);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
let server: Awaited<ReturnType<typeof boot>> | undefined;
try {
  server = await boot();
  const { request, page, button, audit } = server;
  assert.equal((await request("/api/health")).libraryDir, library);
  await request("/api/jobs", "PATCH", JSON.stringify({ paused: true }), "application/json");
  const { entry } = await request(
    "/api/library/upload-pdf?filename=test.pdf",
    "POST",
    scannedPdf(process.env.WAGENT_AUDIT_CJK === "1"),
    "application/pdf",
  );
  const view = await request(
    "/api/library/entries/" + entry.id + "/ocr",
    "POST",
    JSON.stringify({ page: 1 }),
    "application/json",
  );
  assert.match(view.paragraphs[0].original, /Research/iu);
  if (process.env.WAGENT_AUDIT_CJK === "1") {
    const recognized = view.paragraphs
      .filter((p: { physicalPage: number }) => p.physicalPage === 1)
      .map((p: { original: string }) => p.original)
      .join("")
      .replace(/\s/gu, "");
    assert.match(recognized, /强化学习/u);
    console.log("Chinese and English scanned text passed offline");
  }
  await server.upload("备份中的资料");
  await page.goto(server.url);
  await button("偏好设置").click();
  await button("书库备份").click();
  await button("创建备份").click();
  await button("校验完整性").click();
  await button("已验证").waitFor();
  await audit("backup");
  await request(
    "/api/library/import-markdown",
    "POST",
    JSON.stringify({ title: "恢复后应被移除", body: "后写入的笔记" }),
    "application/json",
  );
  await button("连接助手").click();
  await page.getByLabel("允许有读写权限的助手").uncheck();
  await page.getByLabel("HTTP 权限").selectOption("off");
  await page.getByLabel("stdio 权限").selectOption("read");
  await button("保存助手权限").click();
  await page.getByText(/权限已保存/).waitFor();
  const policy = { http: "off", stdio: "read", models: false };
  assert.deepEqual(await request("/api/preferences/mcp"), policy);
  assert.equal((await fetch(server.url + "/mcp")).status, 403);
  await page.setViewportSize({ width: 680, height: 430 });
  await audit("access-narrow");
  await button("书库备份").click();
  for (const cancel of [true, false]) {
    await button("恢复此版本").click();
    assert(await button("安排下次启动恢复").isDisabled());
    await page.getByLabel("输入“恢复”确认").fill("恢复");
    if (cancel) await audit("restore-narrow");
    await button("安排下次启动恢复").click();
    await button("取消恢复").waitFor();
    if (cancel) {
      await button("取消恢复").click();
      await button("取消恢复").waitFor({ state: "detached" });
    }
  }
  assert.equal((await request("/api/library/entries")).total, 3);
  await server.close();
  server = undefined;
  // Force restore to obtain the actual files from the snapshot.
  fs.rmSync(path.join(library, "blobs"), { recursive: true });
  fs.rmSync(path.join(library, "resources"), { recursive: true });
  server = await boot();
  const next = server.request;
  const list = await next("/api/library/backups");
  assert.equal(list.last?.ok, true);
  assert.equal(list.pending, null);
  assert.equal(list.items.find((item: { reason: string }) => item.reason === "rollback")?.entries, 3);
  assert.equal((await next("/api/library/entries")).total, 2);
  assert.equal((await next("/api/jobs")).reading.paused, true);
  assert.deepEqual(await next("/api/preferences/mcp"), policy);
  assert.equal(fs.readdirSync(path.join(library, "blobs")).filter((f) => f.endsWith(".pdf")).length, 1);
  assert.equal(fs.readdirSync(path.join(library, "resources")).length, 1);
  const restored = await next("/api/library/entries/" + entry.id + "/view");
  assert.match(restored.paragraphs[0].original, /Research/iu);
  assert.match(restored.paragraphs.at(-1).original, /Preserve the original/u);
  await server.page.goto(server.url);
  await server.button("偏好设置").click();
  await server.button("书库备份").click();
  await server.page.getByText(/已恢复书库/).waitFor();
  await server.audit("restored");
  // Optional real Office and video fixtures can be supplied outside the repo.
  const office = process.env.WAGENT_AUDIT_OFFICE?.split(path.delimiter).filter(Boolean) ?? [];
  for (const file of office) {
    const form = new FormData();
    form.set("meta", JSON.stringify({ name: path.basename(file) }));
    const source = fs.readFileSync(file);
    form.set("file", new Blob([source]), path.basename(file));
    const { entry } = await next("/api/library/materials", "POST", form);
    const doc = await next("/api/library/entries/" + entry.id + "/view");
    assert(doc.paragraphs.length > 0);
    const fetched = await fetch(server.url + doc.localFiles.source.url);
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), source);
    console.log(
      "Office fixture",
      path.extname(file),
      doc.totalPages,
      "pages",
      doc.paragraphs.length,
      "paragraphs",
    );
  }
  const video = process.env.WAGENT_AUDIT_VIDEO;
  if (video) {
    const form = new FormData();
    form.set("meta", JSON.stringify({ name: "本地视频.mp4", transcript: "srt" }));
    form.set("file", new Blob([fs.readFileSync(video)]), "local.mp4");
    form.set("transcript", "1\n00:00:01,000 --> 00:00:03,000\n第一段电影字幕");
    const { entry } = await next("/api/library/materials", "POST", form);
    const doc = await next("/api/library/entries/" + entry.id + "/view");
    assert.equal(doc.media.kind, "video");
    await server.page.keyboard.press("Escape");
    await server.button("书库").click();
    await server.page.locator(".dr-open-entry").filter({ hasText: entry.title }).first().click();
    await server.button("显示画面").click();
    await server.button("从 00:00:01 播放").click();
    await server.page.waitForFunction(() => {
      const video = document.querySelector("video");
      return video && video.videoWidth > 0 && video.currentTime > 1.1 && video.readyState >= 2;
    });
    await server.button("定位当前字幕").click();
    await server.page.locator("video").evaluate((video: HTMLVideoElement) => video.pause());
    console.log("Packaged in-app local video playback and timed captions passed");
  }
  assert.deepEqual(faults, []);
  console.log(
    "Packaged service passed offline OCR, backup, policy changes, cancel, restart, rollback snapshot, document restoration and UI checks.",
  );
} catch (e) {
  console.error(faults);
  if (server)
    console.error(
      (
        await server.page
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-900),
    );
  throw e;
} finally {
  try {
    await server?.close();
  } finally {
    await browser.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

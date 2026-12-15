// Regression for existing Windows libraries with three local topics, more
// topics on paired devices and no always-visible WebView2 scrollbars.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Locator } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";
import { sources, conferences } from "../packages/research-library/src/intake.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "zx-topic-layout-"));
const shots = process.env.WAGENT_AUDIT_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const runtime = createWagentRuntime({
  libraryDir: home,
  modelRouterOptions: { env: {}, binaryLocator: () => null },
  enableScheduler: false,
  enableBackgroundSync: false,
});
runtime.updateJobs({ paused: true });
const { db } = runtime;
db.ensureIntelSeeded();
const server = await startWagentHttpServer(runtime, {
  port: 0,
  host: "127.0.0.1",
  webDistDir: path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist"),
});
const overlay = process.env.AUDIT_SCROLLBARS === "overlay";
const browser = await chromium
  .launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    ...(overlay ? {} : { ignoreDefaultArgs: ["--hide-scrollbars"] }),
    args: [
      "--disable-background-networking",
      "--disable-sync",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      ...(!overlay ? ["--disable-features=OverlayScrollbar"] : []),
    ],
  })
  .catch(async (e) => {
    await server.close();
    runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
    throw e;
  });
const sets = [
  [1366, 768, 1],
  [1229, 690, 1.25],
  [1100, 590, 1.25],
  [1024, 534, 1.5],
  [905, 510, 1.5],
  [768, 432, 2],
  [680, 430, 2],
  [626, 316, 2],
  [552, 275, 2],
  [1020, 384, 2],
];
const seenAtPoint = async (node: Locator) =>
  node.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
    );
  });
const oldTopics = db
  .getIntelProfile()
  .currentFocus.filter((t) => t.id !== "focus-agent")
  .map((t) => ({ ...t, weight: t.id === "focus-post-training" ? 0.9 : t.weight }));
const extra = [
  "通用智能体与工具调用",
  "天体物理和空间科学技术报告",
  "机器人与视觉",
  "AI Coding / Agent Harness",
];
const topics = [
  ...oldTopics,
  ...extra.map((label, i) => ({ id: "new-" + i, label, weight: 1, expiresAt: null })),
];
const many = [
  ...topics,
  ...Array.from({ length: 17 }, (_, i) => ({
    id: "subject-" + i,
    label:
      i === 16
        ? "最后一项跨领域技术创新研究方向 · LongCrossDisciplinaryTopicWithoutBreaks"
        : "资料分析与实验复现方向 " + (i + 1),
    weight: 1,
    expiresAt: null,
  })),
];
const update = (list: typeof topics) =>
  db.applyIntelProfilePatch({
    baseRevision: db.getIntelProfile().revision,
    patch: { summary: "验收主题", replaceFocus: list },
  });
const portal = db.listIntelPortals().find((p) => p.category === "paper")!;
for (const [i, t] of many.entries()) {
  db.upsertIntelItems([
    {
      portalId: portal.id,
      portalName: "公开目录",
      category: "paper",
      title: "测试文章 · " + t.label,
      url: "https://example.invalid/articles/" + i,
      dedupeKey: "topic-" + i,
      fetchedAt: new Date(Date.UTC(2026, 7, 1, i)).toISOString(),
      publishedAt: null,
      author: null,
      rawExcerpt: "Test",
      matchedFocus: [t.label],
      whyItMatters: "与主题匹配",
      digestBullets: ["测试文字。"],
      relevanceScore: 1,
      filteredOut: false,
      filterReason: null,
    },
  ]);
}
for (const preset of sources.filter(
  (s) =>
    conferences.some((c) => c.target === s.target) ||
    (s.category === "blog" && !s.target.includes("api.github.com")),
)) {
  const existing = db.listIntelPortals().find((p) => p.target === preset.target);
  db.upsertIntelPortal({ ...preset, id: existing?.id, enabled: true });
}
const errors: string[] = [];
try {
  for (const [width, height, scale] of sets) {
    if (process.env.AUDIT_WIDTHS && !process.env.AUDIT_WIDTHS.split(",").includes(String(width))) continue;
    update(oldTopics);
    const context = await browser.newContext({
      viewport: { width, height },
      locale: "zh-CN",
      deviceScaleFactor: scale,
      serviceWorkers: "block",
    });
    await context.addInitScript(() => {
      Object.defineProperty(window, "__WAGENT_WINDOWS__", { value: true });
      Object.defineProperty(navigator, "platform", { value: "Win32" });
      if (innerWidth === 1100 || innerWidth === 768) localStorage.setItem("wagent.theme", "dark");
    });
    let cloud = true;
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/intel/bootstrap" && cloud) {
        const response = await route.fetch();
        const json = await response.json();
        json.cloudFocus = {
          focusTopics: topics,
          strictFocus: true,
          excludedTopics: ["广告"],
          blockedSubjects: ["databases", "recommendations"],
          blockedSubjectsInExcerpt: true,
        };
        return route.fulfill({ response, json });
      }
      if (url.origin === server.baseUrl || ["data:", "blob:"].includes(url.protocol)) return route.continue();
      errors.push("Unexpected request");
      return route.abort();
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => errors.push(err.message));
    page.setDefaultTimeout(5500);
    const shot = async (name: string) => {
      if (shots)
        await page.screenshot({
          path: path.join(shots, width + "-" + name + ".png"),
          scale: "css",
          animations: "disabled",
        });
    };
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const nav = page.locator(".feed-nav");
    const show = async () => {
      if (!(await nav.isVisible())) await button("切换筛选栏").click();
      await nav.waitFor();
    };
    const dialog = page.getByRole("dialog");
    const viewport = nav.locator(".nav-scroll");
    const rows = nav.locator(".topic-link");
    const layout = async () => {
      const broken = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll<HTMLElement>(
            ".topbar,.feed-nav,.nav-folders,.nav-scroll,.nav-switch,.nav-foot,.topic-link span,.intel-director-content,dialog[open],.intel-director-dock,.topic-name textarea,.feed-head,.detail-tools,.topic-save",
          ),
        )
          .filter((el) => {
            const r = el.getBoundingClientRect();
            if (r.width < 1) return false;
            return (
              r.left < -1 ||
              r.right > innerWidth + 1 ||
              el.scrollWidth > el.clientWidth + 2 ||
              (el.matches("textarea,.topic-link span") && el.scrollHeight > el.clientHeight + 2)
            );
          })
          .map((e) => [e.className, e.clientWidth, e.scrollWidth, e.clientHeight, e.scrollHeight]),
      );
      assert.deepEqual(broken, [], String(width) + " overflow " + JSON.stringify(broken));
    };
    await page.goto(server.baseUrl);
    await page.locator(".feed-item").first().waitFor();
    await show();
    await rows.first().waitFor();
    await shot("three");
    assert.equal(await rows.count(), 3);
    assert.equal(await nav.locator(".cloud-topic").count(), 4);
    assert.equal(await nav.locator(".cloud-topic").last().getAttribute("title"), extra[3]);
    const before = db.getIntelProfile().revision;
    if (width >= 1100) {
      await nav.getByRole("button", { name: "采编偏好" }).click();
      await dialog.getByLabel("采编指令", { exact: true }).waitFor();
      await nav.getByRole("button", { name: "调整关注主题" }).click();
      const input = dialog.getByLabel("主题名称", { exact: true }).first();
      await input.fill("仅修改未保存的草稿");
      await dialog.getByRole("button", { name: "对话调整" }).click();
      await nav.getByRole("button", { name: "调整关注主题" }).click();
      assert.equal(await input.inputValue(), "仅修改未保存的草稿");
      await nav.getByRole("button", { name: "采编偏好" }).click();
      await dialog.getByLabel("采编指令", { exact: true }).waitFor();
    }
    await nav.getByRole("button", { name: /核对云端 7 个主题/ }).click();
    await dialog.getByText(/本机 3 个，云端 7 个/).waitFor();
    await button("填入下方，保存后生效").click();
    assert.equal(await dialog.getByLabel("主题名称", { exact: true }).count(), 7);
    assert.equal(db.getIntelProfile().revision, before);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(db.getIntelProfile().revision, before);
    await show();
    await nav.getByRole("button", { name: /核对云端 7 个主题/ }).click();
    await button("填入下方，保存后生效").click();
    await dialog.getByLabel("主题名称", { exact: true }).last().scrollIntoViewIfNeeded();
    await shot("editor");
    await layout();
    assert(await seenAtPoint(button("保存主题")));
    assert(
      await dialog
        .locator(".topic-save")
        .evaluate(
          (el) =>
            Math.abs(el.parentElement!.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom) <=
            1,
        ),
      "Gap under sticky save at " + width,
    );
    await button("保存主题").click();
    await dialog.getByText("主题已更新。").waitFor();
    assert.equal(db.getIntelProfile().currentFocus.length, 7);
    assert.equal(await nav.locator(".cloud-topic").count(), 0);
    assert.deepEqual(db.getIntelProfile().digestFormat.blockedSubjects, ["databases", "recommendations"]);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await show();
    await rows.last().waitFor();
    assert.equal(await rows.count(), 7);
    await shot("seven");
    await layout();
    await rows.last().click();
    assert((await page.locator(".feed-item").first().innerText()).includes(extra[3]));
    await show();
    await button("资料类型").click();
    await nav.getByRole("button", { name: /会议论文/ }).click();
    await show();
    await nav.getByRole("button", { name: /信息源管理/ }).click();
    await dialog.locator(".source-coverage").getByText("8/8").waitFor();
    await dialog.locator(".source-coverage").getByText("15/15").waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    cloud = false;
    update(many);
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await page.locator(".feed-item").first().waitFor();
    await show();
    await rows.last().waitFor();
    assert.equal(await rows.count(), 24);
    await shot("many");
    await layout();
    const down = button("向下滚动筛选列表");
    await down.waitFor();
    for (let k = 0; k < 24 && (await down.isEnabled()); k++) {
      const last = await viewport.evaluate((el) => el.scrollTop);
      await down.click();
      await page.waitForFunction((last) => document.querySelector(".nav-scroll")!.scrollTop > last, last);
      if (await viewport.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1)) break;
    }
    assert(await seenAtPoint(rows.last()), "Bottom control failed " + width);
    await shot("bottom");
    const edge = await rows.last().evaluate((el) => {
      const scroll = el.closest(".nav-scroll")!;
      const track = scroll.getBoundingClientRect(),
        b = el.getBoundingClientRect(),
        label = el.firstElementChild!.getBoundingClientRect();
      return {
        top: b.top - track.top,
        bottom: track.bottom - b.bottom,
        full: track.height,
        button: b.height,
        label: [label.top - track.top, track.bottom - label.bottom],
        scroll: [scroll.scrollTop, scroll.scrollHeight, scroll.clientHeight],
      };
    });
    assert(
      edge.bottom >= -1 && edge.top >= -1,
      "Final topic cut off at " + width + " " + JSON.stringify(edge),
    );
    await button("向上滚动筛选列表").click();
    await page.waitForFunction(() => {
      const n = document.querySelector(".nav-scroll")!;
      return n.scrollTop + n.clientHeight < n.scrollHeight - 1;
    });
    await down.click();
    await page.waitForFunction(() => {
      const n = document.querySelector(".nav-scroll")!;
      return n.scrollTop + n.clientHeight >= n.scrollHeight - 1;
    });
    await shot("bottom");
    await viewport.focus();
    await page.keyboard.press("Home");
    assert(await seenAtPoint(rows.first()));
    await page.keyboard.press("End");
    assert(await seenAtPoint(rows.last()));
    await viewport.hover();
    await page.mouse.wheel(0, -2000);
    await page.waitForFunction(() => document.querySelector(".nav-scroll")!.scrollTop < 1);
    assert(await seenAtPoint(rows.first()));
    if (width === 1100 || width === 680) {
      const audit = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      assert.deepEqual(
        audit.violations
          .filter((v) => ["critical", "serious"].includes(v.impact ?? ""))
          .map((v) => [v.id, v.nodes[0]?.target]),
        [],
      );
    }
    await viewport.hover();
    await page.mouse.wheel(0, 3000);
    await page.waitForFunction(() => {
      const el = document.querySelector(".nav-scroll")!;
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    });
    await rows.last().click();
    assert((await page.locator(".feed-item").first().innerText()).includes("最后一项"));
    console.log(
      width,
      height,
      scale,
      "3 local / 7 remote / 24 scroll passed",
      overlay ? "overlay" : "classic",
    );
    await context.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(home, { recursive: true, force: true });
}

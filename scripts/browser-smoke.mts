import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { buildMinimalEpubBuffer } from "../packages/research-library/src/server/epubExtract.ts";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";

// Always use a throwaway library. No provider, external fetch, or scheduler is started.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-ui-"));
const runtime = createWagentRuntime({
  libraryDir: dir,
  modelRouterOptions: { env: {}, binaryLocator: () => null },
});
const { db } = runtime;
runtime.updateJobs({ paused: true });
db.ensureIntelSeeded();
// This scenario tests navigating across a mixed, explicitly unfiltered feed.
db.applyIntelProfilePatch({
  baseRevision: db.getIntelProfile().revision,
  patch: { summary: "查看全部演示材料", digestFormatPatch: { strictFocus: false } },
});
const server = await startWagentHttpServer(runtime, {
  port: 0,
  webDistDir: path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist"),
});
const errors: string[] = [];
const browser = await chromium
  .launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    headless: true,
  })
  .catch(async (error) => {
    await server.close();
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  });
try {
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1370, height: 896 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server.baseUrl || ["data:", "blob:"].includes(url.protocol)) return route.continue();
    errors.push("Unexpected network request: " + url.origin);
    return route.abort();
  });
  // Simulate the native bridge without downloading or installing a release.
  for (const mac of [true, false]) {
    const desktop = await browser.newPage();
    await desktop.route("**/*", route => new URL(route.request().url()).origin === server.baseUrl
      ? route.continue() : route.abort());
    await desktop.clock.install();
    await desktop.addInitScript({content: `
      if (${mac}) Object.defineProperty(window, "__WAGENT_MAC__", {value:true});
      const actions = [];
      window.__TAURI_INTERNALS__ = {
        invoke: async (cmd, args) => {
          if (cmd !== "desktop_update") return;
          if (args.action === "version") return "0.4.2";
          actions.push(args.action);
          document.body.dataset.updates = actions.join(",");
          if (actions.length === 1) throw Error("offline");
          return ${mac} ? "ready:0.4.3" : "available:0.4.3";
        },
      };
    `});
    await desktop.goto(server.baseUrl);
    await desktop.locator(".first-issue").waitFor();
    const action = mac ? "download" : "check";
    await desktop.clock.runFor(18000);
    assert.equal(await desktop.locator("body").getAttribute("data-updates"), action);
    await desktop.clock.runFor(18000);
    await desktop.evaluate(() => window.dispatchEvent(new Event("online")));
    await desktop.locator('[title="有软件更新"]').waitFor({timeout:5000});
    await desktop.clock.fastForward(7 * 3600000);
    assert.equal(await desktop.locator("body").getAttribute("data-updates"), action + "," + action);
    await desktop.close();
  }
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 400) errors.push(r.status() + " " + r.url());
  });
  page.setDefaultTimeout(6500);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const audit = async (name: string) => {
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    assert.deepEqual(
      result.violations.map((v) => [v.id, v.nodes[0]?.target, v.nodes[0]?.failureSummary]),
      [],
      name,
    );
  };
  await page.goto(server.baseUrl);
  await page.locator(".first-issue").waitFor();
  await audit("First issue");
  await page.setViewportSize({ width: 680, height: 430 });
  await audit("First issue, small window");
  await page
    .locator(".first-issue")
    .getByRole("button", { name: /关注主题 ·/ })
    .click();
  await page.locator(".feed-nav .topic-link").first().waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".feed-nav").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1370, height: 896 });
  const title = "Action Decision Models";
  db.saveEntry({
    kind: "note",
    title,
    body: "## Abstract\n\nTwo approaches to selecting an action were tested.",
  });
  db.saveEntry({
    kind: "note",
    title: "相关研究",
    body: "A review of Action Decision Models and planning.",
  });
  const portal = db.listIntelPortals()[0]!;
  const item = {
    portalId: portal.id,
    portalName: portal.name,
    category: portal.category,
    author: null,
    publishedAt: null,
    fetchedAt: new Date().toISOString(),
    rawExcerpt: "What makes an action helpful?",
    digestBullets: ["研究人员比较了两种选择动作的方法。"],
    whyItMatters: "可以对比两种方法在长程任务中的表现。",
    relevanceScore: 91,
    matchedFocus: ["动作选择"],
    filteredOut: false,
    filterReason: null,
  };
  const [raw, translated, other] = db.upsertIntelItems([
    { ...item, url: "https://example.org/paper", dedupeKey: "raw", title, digestBullets: [] },
    {
      ...item,
      url: "https://example.org/paper?utm_source=archive",
      dedupeKey: "translated",
      title: "如何选择下一步动作",
      originalTitle: title,
    },
    {
      ...item,
      url: "https://example.org/robot",
      dedupeKey: "other",
      title: "机器人如何学习新的动作",
      relevanceScore: 82,
    },
  ]);
  const original = "A robot learns by comparing the outcomes of two actions.";
  const translation = "机器人通过比较两个动作的结果来学习。";
  const article = db.saveEntry({ kind: "web", title: other!.title, url: other!.url, body: original });
  db.updateIntelItemState({ id: other!.id, savedEntryId: article.id });
  const paragraph = runtime.reading.getDocumentView(article.id)!.paragraphs[0]!;
  runtime.reading.saveManualTranslation({
    entryId: article.id,
    physicalPage: paragraph.physicalPage,
    anchor: paragraph.anchor,
    quote: original,
    translation,
  });
  const unfinished = db.saveEntry({
    kind: "note",
    title: "复核译文样本",
    body: "First translated paragraph.\n\nSecond untranslated paragraph.",
  });
  const first = runtime.reading.getDocumentView(unfinished.id)!.paragraphs[0]!;
  runtime.reading.saveManualTranslation({
    entryId: unfinished.id,
    physicalPage: first.physicalPage,
    anchor: first.anchor,
    quote: first.original,
    translation: "首段已翻译。",
  });
  db.jobs.claim("entry", unfinished.id, { hash: "sample" });
  db.jobs.fail("entry", unfinished.id, "已保留译文，尚有 99 段需重试。");
  runtime.reading.restoreBackgroundJobs();
  db.saveIntelBrief({
    profileRevision: db.getIntelProfile().revision,
    headline: "旧版摘要",
    overviewBullets: [],
    itemIds: [raw!.id, other!.id],
    filteredCount: 0,
    modelId: "fixture",
  });
  await page.reload({ waitUntil: "networkidle" });
  const brief = page.locator(".brief-link");
  await brief.waitFor();
  assert.equal(await page.locator(".feed-item").count(), 2);
  await audit("Feed");
  const order = page.getByLabel("资讯排序");
  await button("从零开始").click();
  const guide = page.getByRole("dialog", { name: "从零开始 · 阅读路线" });
  await guide.getByRole("heading", { name: /线性回归/ }).waitFor();
  await guide.getByText("看参考答案").click();
  await guide.getByText(/8 秒是预测值/).waitFor();
  await audit("Foundation guide");
  await button("我读懂了，继续").click();
  await guide.getByRole("heading", { name: /Softmax/ }).waitFor();
  await page.keyboard.press("Escape");
  await button("从零开始").click();
  await guide.getByRole("heading", { name: /Softmax/ }).waitFor();
  await guide.getByLabel("学习方向").selectOption("1");
  await button("按这条路线排序").click();
  assert.equal(await order.inputValue(), "foundation");
  await page.locator(".foundation-next").getByText(/状态、动作/).waitFor();
  const focusStage = page.locator(".track-focus");
  await focusStage.click();
  assert.equal(await focusStage.getAttribute("aria-pressed"), "true");
  await focusStage.click();
  await order.selectOption("newest");
  assert.equal(await page.locator(".foundation-next").count(), 0);
  await order.selectOption("recommend");
  const readiness = page.getByRole("group", { name: "按阅读状态筛选" });
  await readiness.getByRole("button", { name: "已翻译 1" }).click();
  assert.equal(await page.locator(".feed-item").count(), 1);
  assert((await page.locator(".feed-item").innerText()).includes(other!.title));
  await page.locator(".feed-item").click();
  await page.waitForLoadState("networkidle");
  assert.equal(await page.locator(".feed-status").getByText("已翻译", { exact: true }).count(), 1);
  await readiness.getByRole("button", { name: "全部 2" }).click();
  await page
    .locator(".feed-nav")
    .getByRole("button", { name: /信息源管理/ })
    .click();
  await page.getByText("从推荐目录添加来源").click();
  await button("ICLR · 跨年论文集").waitFor();
  await audit("Source catalog");
  await page.keyboard.press("Escape");
  await button("采编偏好").click();
  await page.getByRole("dialog").getByRole("button", { name: "关注主题", exact: true }).click();
  const strict = page.getByRole("checkbox", { name: "严格匹配关注主题" });
  await strict.check();
  await page.getByPlaceholder(/例如 推荐系统/).fill("数据库，recommender");
  await audit("Strict focus");
  await page.keyboard.press("Escape");
  assert(!db.getIntelProfile().digestFormat.strictFocus);

  await page.locator(".feed-nav").getByRole("button", { name: "稍后读", exact: true }).click();
  const query = page.getByRole("textbox", { name: "搜索", exact: true });
  await query.fill("Action Decision");
  await button("在全部资讯中搜索").waitFor();
  await page.setViewportSize({ width: 680, height: 780 });
  assert.equal(await page.locator(".feed-list").evaluate((el) => el.clientWidth), 680);
  await audit("Filtered search");
  await button("在全部资讯中搜索").click();
  assert.equal(await query.inputValue(), "Action Decision");
  await page.locator(".feed-item").first().waitFor();
  await page.setViewportSize({ width: 1370, height: 896 });
  await query.fill("");
  await brief.click();
  assert.equal(await page.locator(".issue-copy strong").first().textContent(), translated!.title);
  await audit("Issue");
  await page.locator(".issue-articles button").last().click();
  assert.equal(await page.locator(".story h2").textContent(), other!.title);
  assert.equal(await page.getByRole("link", { name: "访问原站" }).getAttribute("href"), other!.url);
  const profileBeforeStudy = db.getIntelProfile();
  const rowsBeforeStudy = db.listEntries().total;
  const queueBeforeStudy = runtime.getJobs().reading.queued;
  await button("加入学习模块").click();
  await page.getByLabel("新科目名称").waitFor();
  await audit("Study from feed");
  await page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(db.listEntries().total, rowsBeforeStudy);
  assert.equal(runtime.getJobs().reading.queued, queueBeforeStudy);
  assert.deepEqual(db.getIntelProfile(), profileBeforeStudy);
  await button("查看原文").click();
  const prose = page.locator(".torto-unit .torto-prose").first();
  await prose.waitFor();
  assert((await prose.innerText()).includes(original));
  assert.equal(context.pages().length, 1);
  await button("返回资讯").click();
  await button("打开精读").click();
  await prose.waitFor();
  assert((await prose.innerText()).includes(translation));
  await button("返回资讯").click();
  const settings = button("偏好设置");
  await settings.focus();
  await page.keyboard.press("Enter");
  await page.locator("dialog[open]").waitFor();
  await audit("Preferences");
  await page.getByRole("dialog").getByRole("button", { name: "收集与翻译", exact: true }).click();
  await page.getByRole("checkbox", { name: "每日自动收集" }).check();
  assert.equal(await page.getByLabel("每日收集时间", { exact: true }).inputValue(), "08:00");
  await page.getByLabel("每日收集时间 2").fill("08:00");
  assert(await button("保存收集时间").isDisabled());
  await page.getByLabel("每日收集时间 2").fill("18:30");
  await button("保存收集时间").click();
  await page.getByText("收集时间已保存。").waitFor();
  assert.deepEqual(runtime.getJobs().dailyTimes, ["08:00", "18:30"]);
  const fileOptIn = page.getByRole("checkbox", { name: "自动翻译新导入的 PDF 和 EPUB" });
  assert.equal(await fileOptIn.isChecked(), false);
  for (const enable of [true, false]) {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith("/api/jobs") && r.request().method() === "PATCH",
    );
    await fileOptIn.click();
    assert.equal((await (await saved).json()).translateFiles, enable);
    assert.equal(runtime.getJobs().translateFiles, enable);
  }
  // Opening the article above may have queued a warmup while the worker is paused.
  const queuedBeforeReview = runtime.getJobs().reading.queued;
  await page.getByText(/查看全文翻译失败项/).click();
  await button("仅复核本地译文").click();
  await page.getByText(/查看待译原文/).click();
  await page.getByText(/Second untranslated paragraph/).waitFor();
  await page.getByRole("checkbox", { name: /仅显示复核时符合/ }).check();
  assert(await button("仅补译已筛选的 1 篇（调用模型）").isDisabled());
  assert.equal(runtime.getJobs().reading.queued, queuedBeforeReview);
  assert.equal(db.jobs.restore("entry").find((job) => job.target_id === unfinished.id)?.state, "failed");
  await audit("Translation preferences");
  await button("模型服务").click();
  await audit("Model preferences");
  await button("连接助手").click();
  await audit("MCP preferences");
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });
  assert(await settings.evaluate((button) => document.activeElement === button));
  await button("设备同步").click();
  await page.getByRole("checkbox", { name: "自动同步" }).waitFor();
  await audit("Device sync");
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });
  // Use a simulated paired desktop. Changing a preview must never post a decision.
  const topicA = { id: "a", label: "后训练", weight: 1, expiresAt: null };
  const topicB = { id: "b", label: "长上下文", weight: 1, expiresAt: null };
  const local = { focusTopics: [topicA], strictFocus: true, excludedTopics: [] };
  const cloud = { ...local, focusTopics: [topicB] };
  const status = runtime.vpsSync.getStatus();
  const paired = {
    ...status,
    connected: true,
    deviceRole: "desktop",
    config: {
      ...status.config,
      enabled: true,
      hasDeviceToken: true,
      vpsUrl: "https://example.invalid",
      syncIntel: true,
      syncMode: "push_and_pull",
    },
  };
  const decisions: unknown[] = [];
  await page.route("**/api/vps/status", (route) =>
    route.fulfill({
      json: {
        ...paired,
        focusConflict: {
          confirmation: "verified",
          firstContact: false,
          current: local,
          incoming: cloud,
          merged: { ...local, focusTopics: [topicA, topicB] },
        },
      },
    }),
  );
  await page.route("**/api/vps/publish-focus", (route) => {
    decisions.push(route.request().postDataJSON());
    return route.fulfill({ json: paired });
  });
  await page.setViewportSize({ width: 680, height: 430 });
  await button("设备同步").click();
  await page.getByText("两端都修改了关注规则，请核对差异").click();
  await page.getByText("仅本机有 · 后训练").waitFor();
  await page.getByText("仅云端有 · 长上下文").waitFor();
  for (const choice of ["采用本机规则", "合并规则"]) {
    await button(choice).click();
    await button("确认" + choice).waitFor();
    await button("取消").click();
  }
  assert.deepEqual(decisions, []);
  await button("采用云端规则").click();
  await audit("Focus confirmation");
  await button("确认采用云端规则").click();
  await page.getByText(/关注规则已对齐/).waitFor();
  assert.deepEqual(decisions, [{ confirmation: "verified", choice: "cloud" }]);
  const mode = page.getByRole("combobox", { name: /推荐来源开关/ });
  await mode.selectOption("follow");
  await page
    .getByText(/可能增加翻译用量/)
    .first()
    .waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });
  await page.unroute("**/api/vps/status");
  await page.unroute("**/api/vps/publish-focus");
  await page.setViewportSize({ width: 1370, height: 896 });
  await button("书库").click();
  await page.locator(".dr-open-entry").first().waitFor();
  await audit("Library");
  await page.keyboard.press("Control+k");
  const input = page.locator(".dr-find-field input");
  assert(await input.evaluate((e) => e === document.activeElement));
  await input.fill("Action Decision");
  await input.press("Enter");
  await page.locator(".dr-ztitle").waitFor();
  assert.equal(await page.locator(".dr-ztitle").textContent(), title);
  await audit("Focus reader");
  await button("返回书库").click();
  const mdText = [
    "# 数学笔记",
    "",
    "[跳转](#公式)",
    "",
    "## 公式",
    "",
    "$x^2$ 和脚注[^1]",
    "",
    "| 方法 | 结果 |",
    "| --- | --- |",
    "| PPO | 12 |",
    "",
    "```python",
    "def square(x):",
    "    return x*x",
    "```",
    "",
    "```mermaid",
    "graph LR",
    "A --> B",
    "```",
    "",
    "![本地配图](assets/example.png)",
    "",
    "![外部](https://example.org/blocked.png)",
    "",
    "<script>alert(1)</script>",
    "",
    "[^1]: 例子",
  ].join("\n");
  await page.locator('input[type="file"]').setInputFiles({
    name: "数学笔记.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(mdText),
  });
  await page.locator(".md-prose table").waitFor();
  await page.locator(".md-code img").waitFor();
  assert.equal(await page.locator(".md-prose .katex").count(), 1);
  assert.equal(await page.locator(".md-prose .hljs-keyword").first().textContent(), "def");
  assert.equal(await page.locator(".md-prose script").count(), 0);
  await page.getByRole("link", { name: "跳转" }).click();
  await page.locator(".md-prose .footnotes").waitFor();
  const mdFolder = path.join(dir, "导入的文件夹");
  fs.mkdirSync(path.join(mdFolder, "assets"), { recursive: true });
  fs.copyFileSync("apps/web/dist/folio.png", path.join(mdFolder, "assets", "example.png"));
  await page.locator("input[webkitdirectory]").setInputFiles(mdFolder);
  await page.locator('img[alt="本地配图"]').waitFor();
  await page.waitForFunction(
    () => document.querySelector<HTMLImageElement>('img[alt="本地配图"]')!.naturalWidth > 0,
  );
  await button("编辑").click();
  const editor = page.getByRole("textbox", { name: "Markdown 源码" });
  assert.equal(await editor.inputValue(), mdText);
  const reloadPicker = page.waitForEvent("filechooser");
  await button("从文件载入").click();
  await (
    await reloadPicker
  ).setFiles({
    name: "revised.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(mdText + "\n\n追加的测试段落。"),
  });
  await page.waitForFunction(() => document.querySelector("textarea")?.value.endsWith("追加的测试段落。"));
  await page.keyboard.press("Escape");
  await button("继续编辑").click();
  await button("保存到书库").click();
  await page.getByText("追加的测试段落。", { exact: true }).waitFor();
  await button("精读").click();
  await button("Markdown 原版").click();
  await page.getByText("追加的测试段落。", { exact: true }).waitFor();
  await button("返回书库").click();
  await page.locator('input[type="file"]').setInputFiles(
    ["first", "second"].map((name) => ({
      name: name + ".md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# " + name + "\n\nReading material."),
    })),
  );
  await page.getByText("已导入 2 / 2 份资料").waitFor();
  fs.writeFileSync(path.join(mdFolder, "intro.md"), "# Folder note");
  fs.writeFileSync(path.join(mdFolder, "assets", "sub.md"), "# Nested note");
  fs.writeFileSync(path.join(mdFolder, "private.txt"), "not markdown");
  const picker = page.waitForEvent("filechooser");
  await button("导入目录").click();
  await (await picker).setFiles(mdFolder);
  await page.getByText(/将创建 2 份独立/).waitFor();
  await button("确认导入").click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.getByText("Nested note", { exact: true }).first().waitFor();
  const book = buildMinimalEpubBuffer({
    title: "光的传播",
    chapters: Array.from({ length: 24 }, (_, i) => ({
      title: `第${i + 1}章　光路实验`,
      html: `<p>第${i + 1}次观测的记录。</p>`,
    })),
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: "光的传播.epub",
    mimeType: "application/epub+zip",
    buffer: book,
  });
  const chapter = page.getByLabel("跳转章节", { exact: true });
  await chapter.waitFor();
  await button("目录与图表").click();
  const sections = page.getByRole("searchbox", { name: "筛选目录" });
  await sections.fill("20");
  await sections.press("Enter");
  await page.waitForFunction(
    () => document.querySelector<HTMLInputElement>('[aria-label="跳转章节"]')?.value === "20",
  );
  await page.getByLabel("上一章", { exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector<HTMLInputElement>('[aria-label="跳转章节"]')?.value === "19",
  );
  await page.getByText("下一章", { exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector<HTMLInputElement>('[aria-label="跳转章节"]')?.value === "20",
  );
  await audit("EPUB");
  await button("工作台").click();
  const group = page.getByRole("group", { name: "检索范围" });
  await group.waitFor();
  assert.equal(await button("本章").getAttribute("aria-pressed"), "true");
  await audit("EPUB question scope");
  const scopes: unknown[] = [];
  await page.route("**/ask-stream", async (route) => {
    scopes.push(route.request().postDataJSON().chapterPage);
    const result = { text: "隔离回答 " + scopes.length, sources: [] };
    await route.fulfill({
      contentType: "text/event-stream; charset=utf-8",
      body: `event: done\ndata: ${JSON.stringify(result)}\n\n`,
    });
  });
  const prompt = page.getByRole("textbox", { name: "输入问题" });
  await prompt.fill("本章讨论了什么？");
  await prompt.press("Enter");
  await page.locator(".dr-chat-assistant").filter({ hasText: "隔离回答 1" }).waitFor();
  await button("全书").click();
  await prompt.fill("全书的重点是什么？");
  await prompt.press("Enter");
  await page.locator(".dr-chat-assistant").filter({ hasText: "隔离回答 2" }).waitFor();
  assert.deepEqual(scopes, [20, undefined]);
  await button("术语").click();
  const source = page.getByRole("textbox", { name: "原文术语" });
  const translatedName = page.getByRole("textbox", { name: "中文译名" });
  for (const [from, to] of [
    ["refracton", "折射"],
    ["reflection", "反射"],
  ] as const) {
    await source.fill(from);
    await translatedName.fill(to);
    await button("添加").click();
    await page.locator(".dr-term strong").filter({ hasText: from }).waitFor();
  }
  await page.getByRole("button", { name: /^refracton/ }).click();
  await source.fill("Reflection");
  assert(await button("更新").isDisabled());
  await page.getByRole("alert").filter({ hasText: "已存在" }).waitFor();
  await source.fill("refraction");
  await button("更新").click();
  await page.locator(".dr-term strong").filter({ hasText: "refraction" }).waitFor();
  assert.deepEqual(await page.locator(".dr-term strong").allTextContents(), ["refraction", "reflection"]);
  await button("关闭工作台").click();
  await button("返回书库").click();
  await page.locator(".dr-open-entry").filter({ hasText: "光的传播" }).first().click();
  await chapter.waitFor();
  assert.equal(await chapter.inputValue(), "20");
  await button("返回书库").click();
  await button("学习").click();
  await page.locator(".collection-name input.input").fill("具身智能的决策方法与评估");
  await page.locator(".study-choice input").first().check();
  await button("创建学习计划").click();
  await page.locator(".study-item").waitFor();
  await page.locator(".study-status").selectOption("done");
  await page.locator(".study-status.done").waitFor();
  await audit("Study");
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator(".study-status").inputValue(), "done");
  await button("偏好设置").click();
  await button("深色").click();
  await page.keyboard.press("Escape");
  await audit("Study (dark)");
  await button("资讯").click();
  await page.locator(".feed-item").first().waitFor();
  await audit("Feed (dark)");
  for (const width of [1440, 1110, 1010, 760, 680, 390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.locator(".feed-item").first().click();
    await page.locator(".story h2").waitFor();
    assert(await page.locator(".story").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(errors, []);
  console.log(
    "Browser smoke test passed. Feed, brief, search, reading, EPUB import/navigation/resume and question scopes, study, keyboard, themes and 7 window widths.",
  );
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

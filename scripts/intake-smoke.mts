import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";
import { recordHealth } from "../apps/server/src/intel/portalHealth.ts";
import { scannedPdf } from "../apps/server/src/reading/scanFixture.ts";

// Standalone local smoke. Never inherit a personal library, credentials or provider.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-intake-ui-"));
const runtime = createWagentRuntime({
  libraryDir: dir,
  modelRouterOptions: { env: {}, binaryLocator: () => null },
});
runtime.updateJobs({ paused: true });
const { db } = runtime;
const server = await startWagentHttpServer(runtime, {
  host: "127.0.0.1",
  port: 0,
  webDistDir: path.resolve(process.argv[2] ?? process.env.WAGENT_AUDIT_DIST ?? "apps/web/dist"),
});
const browser = await chromium
  .launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
  })
  .catch(async (error) => {
    await server.close();
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
  const errors: string[] = [];
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server.baseUrl || ["data:", "blob:"].includes(url.protocol)) return route.continue();
    errors.push("Unexpected external request");
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  const dialog = page.getByRole("dialog");
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  async function audit(label: string) {
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    assert.deepEqual(
      result.violations.map((v) => [v.id, v.nodes[0]?.target, v.nodes[0]?.failureSummary]),
      [],
      label,
    );
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), label + " overflows");
  }
  await page.goto(server.baseUrl);
  await page.locator(".first-issue").waitFor();
  assert(!db.listIntelPortals().some((p) => p.enabled));
  await btn("管理信息源").click();
  await dialog.getByText("按关键词或社区添加来源").click();
  await dialog.getByLabel("检索门户").selectOption("hn");
  await dialog.getByLabel("检索词").fill("post-training");
  await btn("预览来源设置").click();
  assert.match(
    await dialog.getByLabel(/来源地址或查询式/).inputValue(),
    /^https:\/\/hn\.algolia\.com\/api\/v1\/search_by_date\?query=post-training/u,
  );
  await page.keyboard.press("Escape");
  await dialog.getByText("从推荐目录添加来源").click();
  await btn("NeurIPS · 跨年论文集").click();
  await dialog.getByRole("checkbox", { name: "启用 NeurIPS · 跨年论文集" }).waitFor();
  assert(db.listIntelPortals().some((p) => p.name.startsWith("NeurIPS") && p.enabled));
  await dialog.getByText("从推荐目录添加来源").click();
  await btn("批量启停").click();
  await dialog.getByRole("searchbox").fill("NeurIPS");
  await dialog.getByRole("checkbox", { name: /全选当前列表/ }).check();
  await btn("暂停选中").click();
  await btn("批量启停").waitFor();
  assert(!db.listIntelPortals().some((p) => p.enabled));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const p = db.listIntelPortals().find((row) => row.name.startsWith("NeurIPS"))!;
  recordHealth(db, p, "limited", 0);
  recordHealth(db, p, "ok", 4);
  await page.reload();
  await btn("管理信息源").click();
  await dialog.getByText(/最近 2 次中 1 次正常/).click();
  await dialog.getByText(/已限流 · 0 条/).waitFor();
  await audit("Source history");
  await btn("归档 NeurIPS · 跨年论文集").click();
  await btn("确认归档").click();
  await dialog.getByText(/已归档来源/).click();
  assert(!db.listIntelPortals().some((row) => row.id === p.id));
  await btn("恢复 NeurIPS · 跨年论文集").click();
  await dialog.getByRole("checkbox", { name: "启用 NeurIPS · 跨年论文集" }).waitFor();
  assert.equal(db.getIntelPortal(p.id)?.enabled, false);
  await page.keyboard.press("Escape");
  const msg = db.appendIntelDirectorMessage({
    role: "assistant",
    content: "等待确认",
    proposedPatch: {
      summary: "拟调整采编频率",
      upsertPortals: [
        {
          id: p.id,
          name: p.name,
          adapter: p.adapter,
          category: p.category,
          target: p.target,
          maxItems: 2,
          intervalMinutes: 720,
        },
      ],
    },
  });
  await page.reload();
  await btn("采编偏好").click();
  await page.locator(".intel-director-dock").waitFor();
  await dialog.getByText(/当前 · .*间隔 180 分钟/).waitFor();
  await dialog.getByText(/拟改为 · .*间隔 720 分钟.*每次 2 条/).waitFor();
  await btn("忽略").click();
  await dialog.getByText("已忽略这条建议。").waitFor();
  assert.equal(db.listIntelDirectorMessages().find((m) => m.id === msg.id)?.patchStatus, "ignored");
  assert.equal(db.getIntelPortal(p.id)?.intervalMinutes, 180);
  await dialog.getByRole("button", { name: "关注主题", exact: true }).click();
  await audit("Docked director");
  assert(await dialog.getByRole("checkbox", { name: "严格匹配关注主题" }).isChecked());
  const blocked = dialog.getByRole("checkbox", { name: "推荐算法与推荐系统" });
  assert(await blocked.isChecked());
  await blocked.uncheck();
  const excerpts = dialog.getByRole("checkbox", { name: "同时检查来源摘录" });
  assert(await excerpts.isChecked());
  await excerpts.uncheck();
  await dialog.getByRole("spinbutton", { name: "方向每期上限" }).first().fill("2");
  await dialog.getByText("常用主题与排除词").click();
  await btn("填入推荐系统、数据库相关排除词").click();
  await page.setViewportSize({ width: 680, height: 660 });
  await audit("Topic quotas");
  await btn("保存主题").click();
  await dialog.getByText("主题已更新。").waitFor();
  assert.equal(db.getIntelProfile().currentFocus[0]?.quota, 2);
  assert.deepEqual(db.getIntelProfile().digestFormat.blockedSubjects, ["databases"]);
  assert.equal(db.getIntelProfile().digestFormat.blockedSubjectsInExcerpt, false);
  assert(db.getIntelProfile().digestFormat.excludedTopics?.includes("数据库"));
  await btn("分类与简报").click();
  await dialog.getByLabel("至少包含一个关键词").fill("GRPO，PPO");
  await dialog.getByLabel("摘要方式").selectOption("table");
  await dialog.getByLabel("简报语言").selectOption("en");
  await dialog.getByLabel("每期总上限").fill("5");
  await btn("保存分类与简报规则").click();
  await dialog.getByText(/规则已保存/).waitFor();
  assert.equal(db.getIntelProfile().digestFormat.style, "table");
  assert.equal(db.getIntelProfile().digestFormat.language, "en");
  assert.equal(db.getIntelProfile().digestFormat.maxItemsPerRun, 5);
  assert.deepEqual(db.getIntelProfile().categoryRules.find((r) => r.category === "paper")?.mustInclude, [
    "GRPO",
    "PPO",
  ]);
  await audit("Editable rules");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await btn("偏好设置").click();
  await dialog.getByRole("button", { name: "收集与翻译", exact: true }).click();
  await dialog.getByText(/本机每日后台模型预算/).click();
  const limit = dialog.getByRole("spinbutton", { name: /每日调用上限/ });
  await limit.fill("0");
  await btn("保存后台预算").click();
  await dialog.getByText(/自动模型调用已关闭/).waitFor();
  assert.equal(runtime.getJobs().intel.budget.limit, 0);
  const screen = dialog.getByRole("checkbox", { name: /严格匹配时先在本机筛选/ });
  assert(await screen.isChecked());
  for (const value of [false, true]) {
    const saved = page.waitForResponse(
      (res) => res.url().endsWith("/api/jobs") && res.request().method() === "PATCH",
    );
    await screen.click();
    assert.equal((await (await saved).json()).intel.screenBeforeModel, value);
    await dialog.getByText("本地预筛设置已更新。").waitFor();
  }
  assert.equal(runtime.getJobs().intel.screenBeforeModel, true);
  await audit("Background model budget");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await btn("偏好设置").click();
  await dialog.getByRole("button", { name: "收集与翻译", exact: true }).click();
  await dialog.getByText(/本机每日后台模型预算/).click();
  assert.equal(await limit.inputValue(), "0");
  assert(await screen.isChecked());
  await limit.fill("");
  await btn("保存后台预算").click();
  await dialog.getByText("后台预算已保存。").waitFor();
  assert.equal(runtime.getJobs().intel.budget.limit, null);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const pdf = await runtime.reading.ingestPdfBuffer({
    title: "本地原件",
    buffer: process.env.WAGENT_FIGURE_PDF ? fs.readFileSync(process.env.WAGENT_FIGURE_PDF) : scannedPdf(),
    autoPretranslate: false,
  });
  const [article] = db.upsertIntelItems([
    {
      title: "离线原文",
      url: "https://openreview.net/forum?id=offline",
      portalId: p.id,
      portalName: p.name,
      category: "paper",
      dedupeKey: "offline-paper",
      author: null,
      publishedAt: null,
      fetchedAt: new Date().toISOString(),
      rawExcerpt: "Study abstract on GRPO",
      digestBullets: [
        "研究使用规则奖励改进策略学习。",
        "研究问题 · 正文选段｜怎样提高训练稳定性？",
        "方法与原理｜" + "比较不同奖励如何影响更新方向，并控制训练步数。".repeat(16),
        "关键结果｜" + "实验报告了不同条件下的表现，仍缺少跨任务复核。".repeat(16),
        "独立评价｜还需检验跨任务泛化。",
        "研究启发｜可比较奖励稀疏程度。",
        "图表与证据｜图 1 展示流程。",
        "原图核对｜PDF 第 1 页\nFigure 1 · p.1　流程包含失败分支。",
      ],
      whyItMatters: "与强化学习相关",
      matchedFocus: ["RL / Post-Training"],
      relevanceScore: 1,
      filteredOut: false,
      filterReason: null,
    },
  ]);
  await page.reload();
  await page.setViewportSize({ width: 1100, height: 736 });
  await btn("采编偏好").click();
  await dialog.waitFor();
  await audit("Article with docked director");
  assert(await page.locator(".intel").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const status = page.getByRole("group", { name: "按阅读状态筛选" });
  await status.getByRole("button", { name: /^已总结/ }).click();
  await page.locator(".feed-item").getByText("已总结 · 选段", { exact: true }).first().waitFor();
  await status.getByRole("button", { name: /^已翻译/ }).click();
  await btn("取消状态筛选").click();
  assert.equal(await status.getByRole("button", { name: /^全部/ }).getAttribute("aria-pressed"), "true");
  const review = page.locator(".paper-review");
  await review.getByText("正文选段", { exact: true }).waitFor();
  await review.getByText("已结合原图", { exact: true }).waitFor();
  await review.getByText(/流程包含失败分支/).waitFor();
  assert.equal(await review.getByText("AI 分析").count(), 2);
  assert.equal(await review.getByText("图 1 展示流程。").isVisible(), false);
  await review.getByText("图表与证据").click();
  await review.getByText("图 1 展示流程。").waitFor();
  await btn("关联书库 PDF").click();
  await dialog.getByRole("radio", { name: /本地原件/ }).check();
  await audit("Manual PDF link");
  await btn("确认关联").click();
  await btn("更换或解除 PDF 关联").waitFor();
  const gallery = review.locator(".paper-originals");
  assert(await gallery.evaluate((node) => node.hasAttribute("open")));
  const image = gallery.locator("canvas");
  await image.waitFor({ state: "visible", timeout: 20000 });
  if (process.env.WAGENT_FIGURE_PDF) {
    await review.locator(".paper-lead-figure canvas").waitFor({ state: "visible" });
    const list = gallery.getByLabel("选择论文图表");
    await list.waitFor({ timeout: 20000 });
    await gallery.getByText(/正在索引/).waitFor({ state: "hidden", timeout: 20000 });
    const names = await list.locator("option").allTextContents();
    console.log("PDF captions", names);
    assert(names.some((name) => name.startsWith("图 ")));
    assert(names.some((name) => name.startsWith("表 ")));
    const target = process.env.WAGENT_FIGURE_TARGET;
    if (target) {
      const opt = names.findIndex((n) => n.startsWith(target + " ·"));
      assert(opt >= 0, target);
      await list.selectOption(String(opt));
    }
    await image.waitFor({ state: "visible" });
    if (process.env.WAGENT_FIGURE_SHOT)
      fs.writeFileSync(
        process.env.WAGENT_FIGURE_SHOT,
        Buffer.from((await image.evaluate((c: HTMLCanvasElement) => c.toDataURL())).split(",")[1]!, "base64"),
      );
    await btn("查看整页").click();
    await btn("返回图表").click();
  } else await gallery.getByText(/未识别到图注/).waitFor();
  await btn("放大原图").click();
  await btn("适应宽度").click();
  await gallery.locator("summary").click();
  await image.waitFor({ state: "detached" });
  await page.keyboard.press("Control+Shift+T");
  const linkPdf = dialog.getByRole("checkbox", { name: /附带本机关联 PDF/ });
  await linkPdf.waitFor();
  assert(!(await linkPdf.isChecked()));
  async function draft() {
    const pending = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/handoff/send",
    );
    await btn("复制任务").click();
    const response = await pending;
    const raw = response.request().postDataJSON();
    assert.equal(raw.dryRun, true);
    assert.equal(response.status(), 200);
    const value = await response.json();
    assert.equal(value.dispatched, false);
    return { raw, text: value.fullPrompt as string };
  }
  const whenPrivate = await draft();
  assert(!whenPrivate.raw.localPdf && !whenPrivate.raw.entryId && !whenPrivate.text.includes(pdf.id));
  await linkPdf.check();
  const whenShared = await draft();
  assert.equal(whenShared.raw.entryId, pdf.id);
  assert.equal(whenShared.raw.localPdf.itemId, article!.id);
  assert(whenShared.text.includes(pdf.id));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(db.getIntelItem(article!.id)?.openedAt, null);
  assert.equal(db.getIntelItem(article!.id)?.savedEntryId, null);
  await page.reload();
  await btn("更换或解除 PDF 关联").click();
  await btn("解除关联").click();
  await btn("确认解除").click();
  await btn("关联书库 PDF").waitFor();
  const stale = await fetch(server.baseUrl + "/api/handoff/send", {
    method: "POST",
    headers: { origin: server.baseUrl, "content-type": "application/json" },
    body: JSON.stringify(whenShared.raw),
  });
  assert.equal(stale.status, 400);
  assert.equal(db.getIntelItem(article!.id)?.openedAt, null);
  assert.equal(db.getEntry(pdf.id)?.title, "本地原件");
  // Start with one existing paused conference, then try a stale confirmation.
  const beforeGroup = db.getIntelProfile().currentFocus;
  const priorPortal = db
    .listIntelPortals()
    .find((item) => item.target === "https://proceedings.neurips.cc/")!;
  assert(priorPortal && !priorPortal.enabled);
  await page
    .locator(".feed-nav")
    .getByRole("button", { name: /信息源管理/ })
    .click();
  await dialog.getByText("从推荐目录添加来源").click();
  await btn("启用本组 · 8（预览跨年会议）").click();
  assert.equal(db.getIntelPortal(priorPortal.id)?.enabled, false);
  db.toggleIntelPortal(priorPortal.id, true);
  await btn("确认启用本组").click();
  await dialog.getByText(/来源或偏好已变更/).waitFor();
  assert.equal(db.listIntelPortals().filter((x) => x.enabled && x.name.includes("跨年论文集")).length, 1);
  await btn("启用本组 · 7（预览跨年会议）").click();
  await btn("确认启用本组").click();
  await dialog.locator(".source-coverage").getByText("8/8").waitFor();
  await btn("启用本组 · 15（预览企业技术文章与报告）").click();
  await btn("确认启用本组").click();
  await dialog.locator(".source-coverage").getByText("15/15").waitFor();
  assert(
    !db.listIntelPortals().some((p) => p.enabled && p.target.startsWith("https://api.github.com/orgs/")),
  );
  assert.deepEqual(db.getIntelProfile().currentFocus, beforeGroup);
  assert.equal(db.getIntelPortal(priorPortal.id)?.intervalMinutes, priorPortal.intervalMinutes);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  // Simulate a pristine r1 bootstrap on a local-only route. Preview
  // never submits a write or overwrites the profile in the temporary db.
  const base = db.getIntelProfile();
  await page.route("**/api/intel/bootstrap?*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.profile.revision = 1;
    json.profile.currentFocus = json.profile.currentFocus
      .filter((t: { id: string }) => t.id !== "focus-agent")
      .map((t: { id: string; weight: number }) => ({
        id: t.id,
        label: (t as { label?: string }).label,
        weight: t.id === "focus-post-training" ? 0.9 : t.weight,
        expiresAt: null,
      }));
    json.profile.digestFormat = {
      style: "3_sentence_summary",
      language: "zh-CN",
      maxItemsPerRun: 18,
      includeWhyItMatters: true,
    };
    await route.fulfill({ response, json });
  });
  await page.reload();
  await btn("新版关注规则待确认").click();
  await btn("预览新版关注规则").click();
  assert(await dialog.getByRole("checkbox", { name: "严格匹配关注主题" }).isChecked());
  assert(await dialog.getByRole("checkbox", { name: "推荐算法与推荐系统" }).isChecked());
  await page.keyboard.press("Escape");
  assert.deepEqual(db.getIntelProfile(), base);
  assert.deepEqual(errors, []);
  console.log(
    "Intake smoke passed: opt-in, source preview, bulk toggles, archive/restore, history, proposal diff, focus controls, digest rules, budget, local screening, reversible PDF links and legacy upgrade preview.",
  );
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

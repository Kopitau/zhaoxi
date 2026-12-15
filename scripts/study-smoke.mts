// Usage: pnpm build:web && pnpm exec tsx scripts/study-smoke.mts
// Isolated learner history, no external resources, real providers or user settings.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";

const dist = path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist");
const images = process.env.STUDY_SCREENSHOTS;
assert(fs.existsSync(path.join(dist, "index.html")));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-learning-"));
const issues: string[] = [];
const forbid = async (): Promise<never> => {
  issues.push("Unexpected model or network call");
  throw Error("No external calls during learner tests");
};
const runtime = createWagentRuntime({
  libraryDir: dir,
  modelRouterOptions: { env: {}, binaryLocator: () => null, fetchFn: forbid, spawner: forbid },
  enableBackgroundSync: false,
  enableScheduler: false,
});
runtime.updateJobs({ paused: true });
const { db } = runtime;
db.ensureIntelSeeded();
const profile = db.getIntelProfile();
const entry = db.saveEntry({
  kind: "note",
  title: "光学实验手册",
  tags: ["markdown"],
  body:
    "# 透镜与焦点\n\n" +
    Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 组观测，调整透镜与光源的位置并记录亮度变化。`).join(
      "\n\n",
    ),
});
const rows = runtime.reading.getDocumentView(entry.id)!.paragraphs;
const source = rows[10]!;
const savedPosition = JSON.stringify({ anchor: rows[3]!.anchor, progressPct: 20 });
db.setReadingPosition(entry.id, 1, savedPosition);
db.upsertReadingParagraph({
  entryId: entry.id,
  physicalPage: source.physicalPage,
  anchor: source.anchor,
  quote: source.original,
  marked: true,
  note: "透镜怎样改变成像距离？",
});
db.createStudyCollection({
  name: "光学实验与测量",
  mode: "plan",
  entryIds: [entry.id],
  requestId: randomUUID(),
});
const initialModule = db.listStudyTree().modules[0]!;
db.upsertStudyModule({ ...initialModule, goal: "说明光源、透镜、成像屏的相对位置" });
const server = await startWagentHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: dist });
const browser = await chromium
  .launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    args: [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    ],
    headless: true,
  })
  .catch(async (err) => {
    await server.close();
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  });
try {
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 1210, height: 800 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const target = new URL(route.request().url());
    if (target.origin === server.baseUrl || ["data:", "blob:"].includes(target.protocol))
      return route.continue();
    issues.push("Unexpected external request: " + target.hostname);
    return route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => issues.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 400) issues.push(r.url() + " " + r.status());
  });
  page.setDefaultTimeout(8000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const command = (name: string) => dialog.getByRole("button", { name, exact: true });
  const capture = async (label: string) => {
    if (images) {
      fs.mkdirSync(images, { recursive: true });
      await page.screenshot({ path: path.join(images, label + ".png") });
    }
    const violations = (
      await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
    ).violations;
    for (const v of violations) {
      if (v.impact === "serious" || v.impact === "critical")
        issues.push(
          label +
            " " +
            v.id +
            " " +
            JSON.stringify(v.nodes.slice(0, 2).map((n) => [n.target, n.failureSummary])),
        );
    }
    const overflow = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          ".study-layout,.study-scroll,.study-item,dialog[open],dialog[open] .dialog-body",
        ),
      )
        .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
        .map((el) => el.className),
    );
    assert.deepEqual(overflow, [], label + " horizontal overflow");
  };
  await page.goto(server.baseUrl);
  await button("学习").click();
  await button("设为课程").click();
  await dialog.getByLabel("课程来源或学期").fill("公开课 · 春季学期");
  await dialog.getByLabel("讲师（可选）").fill("授课团队");
  await command("保存课程").click();
  await button("编辑课程信息").waitFor();
  const role = page.getByRole("combobox", { name: /资料用途/ });
  await role.selectOption("textbook");
  await page.waitForFunction(
    () => document.querySelector<HTMLSelectElement>(".material-role")?.value === "textbook",
  );
  await button("阶段小结").click();
  assert.equal(await command("练习与复习").count(), 0);
  await dialog.getByRole("textbox", { name: "阶段小结" }).fill("完成了透镜实验，下一步比较不同焦距。");
  await dialog.getByRole("checkbox", { name: "开启本阶段练习与复习" }).check();
  await command("保存阶段设置").click();
  await command("练习与复习").waitFor();
  await capture("stage");
  await command("问题清单").click();
  await dialog.getByText(/从待弄懂和批注添加/).click();
  await command("从批注创建问题").click();
  assert.equal(
    await dialog.getByRole("textbox", { name: "问题", exact: true }).inputValue(),
    "透镜怎样改变成像距离？",
  );
  await dialog.getByLabel("参考答案或思路（可选）").fill("比较调整前后物距和像距。");
  await dialog.getByLabel("加入本阶段练习").check();
  await command("保存问题").click();
  await command("标记已解决").waitFor();
  await capture("question");
  await dialog
    .getByRole("button", { name: /查看出处/ })
    .first()
    .click();
  await page.locator(".torto-unit.is-focused").filter({ hasText: source.original }).waitFor();
  await page.locator(".dr-study-path").filter({ hasText: "光学实验与测量" }).waitFor();
  await button("工作台").click();
  await button("速读").click();
  await page.locator(".dr-study-goals").filter({ hasText: "说明光源、透镜、成像屏的相对位置" }).waitFor();
  await button("查看学习归属").click();
  await command("已加入此模块").waitFor();
  assert(await command("已加入此模块").isDisabled());
  await capture("assigned");
  await command("取消").click();
  await button("返回学习").click();
  await page.locator(".study-status.reading").waitFor();
  await capture("course");
  assert.equal(
    db.getReadingState(entry.id).locationJson,
    savedPosition,
    "A link to a question overwrote the reading bookmark.",
  );
  await button("继续阅读").click();
  await button("精读").click();
  await page.locator(".torto-unit.is-focused").filter({ hasText: rows[3]!.original }).waitFor();
  await page.locator(".torto-unit").last().click();
  await button("返回学习").click();
  await button("标记已读完").waitFor();
  assert.equal(db.listStudyTree().items[0]!.progressPct, 99);
  assert.equal(db.listStudyTree().items[0]!.status, "reading");
  await button("标记已读完").click();
  await page.locator(".study-status.done").waitFor();
  assert.equal(db.listEntries().total, 1);
  assert.equal(db.listStudyTree().items[0]!.entryId, entry.id);
  await button("问题清单 · 1 待解决").click();
  await command("标记已解决").click();
  await command("已解决 1").click();
  await command("重新打开").waitFor();
  await command("练习与复习").click();
  await command("开始复习").click();
  assert.equal(await dialog.getByText("比较调整前后物距和像距。").count(), 0);
  await dialog.getByLabel("我的回答（可选）").fill("先固定光源，记录两组距离。");
  await command("核对答案").click();
  await dialog.getByText("比较调整前后物距和像距。").waitFor();
  await capture("exercise");
  await command("较熟悉").click();
  await dialog.getByText(/下次复习 /).waitFor();
  await command("练习记录").click();
  await dialog.getByText("先固定光源，记录两组距离。").waitFor();
  await page.setViewportSize({ width: 680, height: 430 });
  await capture("review-small");
  await command("关闭").click();
  await capture("course-small");
  await button("阶段小结").click();
  await dialog.getByLabel("开启本阶段练习与复习").uncheck();
  await command("保存阶段设置").click();
  await dialog.getByText("阶段设置已保存。").waitFor();
  await command("关闭").click();
  await page.reload();
  if (!(await button("阶段小结").isVisible())) await button("学习").click();
  await button("阶段小结").waitFor();
  assert.equal(await page.getByRole("button", { name: /练习与复习/ }).count(), 0);
  assert.equal(await role.inputValue(), "textbook");
  const overview = db.studyPractice.overview();
  assert.equal(overview.cards[0]!.grade, "familiar");
  assert.equal(overview.stages[0]!.enabled, false);
  assert.equal(overview.cards[0]!.attempts, 1);
  assert.equal(overview.cards[0]!.resolved, true);
  assert.equal(db.studyPractice.history(overview.cards[0]!.id).length, 1);
  assert.equal(db.listStudyTree().items[0]!.status, "done");
  assert.deepEqual(db.getIntelProfile(), profile);
  const second = db.upsertStudyModule({ planId: initialModule.planId, name: "进阶实验" });
  const added = db.saveEntry({ kind: "note", title: "实验附录", body: "第二份资料。" });
  db.upsertStudyItemRecord({ moduleId: initialModule.id, entryId: added.id });
  await page.setViewportSize({ width: 1210, height: 800 });
  await page.reload();
  if (!(await button("学习").getAttribute("aria-current"))) await button("学习").click();
  const materials = page.locator(".study-item");
  await materials.nth(1).waitFor();
  const main = page.locator(".study-open").filter({ hasText: entry.title });
  const appendix = page.locator(".study-open").filter({ hasText: added.title });
  await appendix.dragTo(main);
  await materials.first().filter({ hasText: added.title }).waitFor();
  assert.equal(db.listStudyTree().items[0]!.entryId, added.id);
  await main.dragTo(page.locator(".module-name").filter({ hasText: second.name }));
  await command("确认移动").waitFor();
  await dialog.getByText(/已关联的问题和练习记录将保留在原阶段/).waitFor();
  assert.equal(await dialog.getByLabel("目标模块").inputValue(), second.id);
  await command("确认移动").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(db.listStudyTree().items.find((i) => i.entryId === entry.id)?.moduleId, second.id);
  assert.equal(db.studyPractice.overview().cards[0]!.itemId, null);
  assert.equal(db.studyPractice.history(overview.cards[0]!.id).length, 1);
  assert.equal(db.listEntries({}).total, 2);
  assert.deepEqual(issues, []);
  console.log(
    "Course, stages, library notes, linked questions, anchored reading, opt-in practice, due dates, history, disable/reload, drag reorder and inter-module movement passed.",
  );
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

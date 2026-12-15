// Isolated UI acceptance for imports, references, local knowledge search and export.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-knowledge-ui-"));
let modelCalls = 0;
const runtime = createWagentRuntime({
  libraryDir: dir,
  modelRouterOptions: {
    env: {},
    config: { failoverOrder: ["agy"] },
    binaryLocator: (name) => (name === "agy" ? "/mock/agy" : null),
    spawner: async (input) => {
      modelCalls++;
      const sources = JSON.parse(input.stdinText!.split("\n").at(-1)!) as { id: number; original: string }[];
      assert.equal(sources.length, 2);
      const citations = sources.map((s) => ({ id: s.id, quote: s.original.slice(0, 12) }));
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({ claims: [{ text: "两份材料都讨论了训练方法。", citations }] }),
      };
    },
  },
});
runtime.updateJobs({ paused: true });
const server = await startWagentHttpServer(runtime, {
  port: 0,
  webDistDir: path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist"),
});
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
  headless: true,
});
const errors: string[] = [];
const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 840 } });
const page = await context.newPage();
const capture = async (name: string) => {
  if (process.env.WAGENT_AUDIT_SHOTS)
    await page.screenshot({ path: path.join(process.env.WAGENT_AUDIT_SHOTS, name + ".png") });
};
page.on("pageerror", (e) => errors.push(e.message));
page.on("response", (r) => {
  if (r.status() >= 400) errors.push(r.url() + " " + r.status());
});
await page.route("**/*", (route) => {
  const url = new URL(route.request().url());
  if (url.origin === server.baseUrl || ["blob:", "data:"].includes(url.protocol)) return route.continue();
  errors.push("Unexpected request to " + url.origin);
  return route.abort();
});
page.setDefaultTimeout(7500);
const button = (name: string) => page.getByRole("button", { name, exact: true });
const open = async (title: string) =>
  page.locator(".dr-open-entry").filter({ hasText: title }).first().click();
const screenshotCheck = async (name: string) => {
  await capture(name);
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("body,.dr-shelf-page,.zx-kn,.zx-kn-ask,dialog[open]")]
      .filter((n) => n.offsetWidth && n.scrollWidth > n.clientWidth + 3)
      .map((n) => n.className),
  );
  assert.deepEqual(overflow, [], name + " overflow");
  const audit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  assert.deepEqual(
    audit.violations
      .filter((v) => ["serious", "critical"].includes(v.impact ?? ""))
      .map((v) => [v.id, v.nodes[0]?.target, v.nodes[0]?.failureSummary]),
    [],
    name,
  );
};
try {
  const group = path.join(dir, "课程");
  fs.mkdirSync(path.join(group, "章节"), { recursive: true });
  fs.writeFileSync(
    path.join(group, "章节", "一.md"),
    "# 课程导读\n\n![插图](../示意图.png)\n\n[后文](../附录.md#细节)\n\n![外站图片](https://example.invalid/x.png)",
  );
  fs.writeFileSync(
    path.join(group, "附录.md"),
    "# 课程附录\n\n" +
      "已有正文。\n\n".repeat(40) +
      "## 细节\n\n进阶内容。\n\n" +
      "已有正文。\n\n".repeat(40),
  );
  fs.writeFileSync(
    path.join(group, "示意图.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yMKkAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  fs.writeFileSync(path.join(group, "私有图片.png"), "this should never be imported");
  for (const [title, text] of [
    ["偏好学习", "Reinforcement learning is based on environmental rewards."],
    ["实验记录", "Reinforcement learning can also rely on human feedback."],
  ] as const) {
    const e = runtime.db.saveEntry({ kind: "note", title, body: text });
    const p = runtime.reading.getDocumentView(e.id)!.paragraphs[0]!;
    runtime.reading.saveManualTranslation({
      entryId: e.id,
      physicalPage: 1,
      anchor: p.anchor,
      quote: text,
      note: "需要再读这份材料。",
      highlighted: true,
    });
  }
  await page.goto(server.baseUrl);
  await button("书库").click();
  const picker = page.waitForEvent("filechooser");
  await button("导入目录").click();
  await (await picker).setFiles(group);
  await button("确认导入").click();
  await open("课程导读");
  await page.waitForFunction(
    () => document.querySelector<HTMLImageElement>('.md-prose img[alt="插图"]')?.naturalWidth === 1,
  );
  assert.equal(runtime.db.resources.files().length, 3);
  const outline = page.getByRole("navigation", { name: "Markdown 目录" });
  await outline.waitFor();
  await page.setViewportSize({ width: 680, height: 610 });
  await outline.waitFor({ state: "hidden" });
  await button("文档目录").click();
  await outline.waitFor();
  await button("文档目录").click();
  await outline.waitFor({ state: "hidden" });
  await page.getByRole("link", { name: "后文" }).click();
  await page.getByRole("heading", { name: "细节" }).waitFor();
  await page.waitForFunction(() => (document.querySelector(".md-scroll")?.scrollTop ?? 0) > 100);
  await button("返回上一份资料").click();
  await button("返回书库").click();
  await page.setViewportSize({ width: 1280, height: 840 });
  await button("知识检索").click();
  const query = page.getByLabel("知识库关键词");
  await query.fill("强化学习");
  await button("检索").click();
  await page.getByText("2 份资料 · 2 个片段").waitFor();
  await button("每份选一条（最多 5 份）").click();
  await page.getByLabel("跨资料问题").fill("两份材料在讨论什么？");
  await button("向所选资料提问").click();
  await button("保存回答与出处").waitFor();
  assert.equal(modelCalls, 1);
  await screenshotCheck("knowledge");
  await page.locator(".zx-kn-quote").first().click();
  await button("返回书库").click();
  await button("保存回答与出处").click();
  await button("保存笔记").click();
  await page.getByText("已保存为知识笔记。").waitFor();
  await button("书架").click();
  await open("两份材料在讨论什么");
  await page.locator('.md-prose a[href="#source-1"]').first().click();
  await button("返回上一份资料").click();
  await button("返回书库").click();
  await button("笔记与摘录").click();
  await page.getByText("需要再读这份材料。", { exact: true }).first().waitFor();
  await page.setViewportSize({ width: 680, height: 430 });
  await screenshotCheck("notes-narrow");
  await button("展开问答").click();
  assert(await page.getByLabel("跨资料问题").isVisible());
  await button("收起问答").click();
  assert(!(await page.getByLabel("跨资料问题").isVisible()));
  await button("导出笔记").click();
  await button("选择当前结果").click();
  const pending = page.waitForEvent("download");
  await button("导出所选资料的笔记").click();
  const exported = await pending;
  assert(fs.readFileSync(await exported.path(), "utf8").includes("需要再读这份材料。"));
  await button("书架").click();
  const wav = Buffer.alloc(44 + 8000 * 2 * 4);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  await page.locator('.dr-shelf-tools input[type="file"]').setInputFiles([
    { name: "课程音频.wav", mimeType: "audio/wav", buffer: wav },
    {
      name: "课程音频.srt",
      mimeType: "application/x-subrip",
      buffer: Buffer.from("1\n00:00:01,000 --> 00:00:03,000\n第二部分"),
    },
  ]);
  await page.waitForFunction(() => document.querySelector("video")?.duration === 4);
  await button("从 00:00:01 播放").click();
  await page.waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) >= 1);
  await button("定位当前字幕").click();
  await capture("media");
  assert.deepEqual(errors, []);
  console.log(
    "Offline knowledge acceptance passed. Folder attachments, relative links, two-source citations, notes, export and timed audio.",
  );
} catch (e) {
  console.error(
    "UI errors",
    errors,
    await page
      .locator("body")
      .innerText()
      .then((s) => s.slice(0, 900)),
  );
  await capture("knowledge-error");
  throw e;
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

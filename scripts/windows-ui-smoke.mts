// Usage: pnpm exec tsx scripts/windows-ui-smoke.mts [screenshot-directory]
// AUDIT_WIDTHS=680,720 selects individual profiles. AUDIT_SCROLLBARS=overlay
// tests auto-hidden scrollbars instead of the classic desktop layout.
// Use WAGENT_AUDIT_DIST to test a packaged service/web directory. No live library, provider, command,
// account, external website or system clipboard participates in this test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Locator, type Route } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { buildMinimalEpubBuffer } from "../packages/research-library/src/server/epubExtract.ts";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";

const output = path.resolve(
  process.argv[2] || process.env.WAGENT_AUDIT_DIR || path.join(os.tmpdir(), "wagent-win-audit"),
);
fs.mkdirSync(output, { recursive: true });
const dist = path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist");
assert(fs.existsSync(path.join(dist, "index.html")), "Build the web application before running this test.");
const profiles = [
  { width: 1366, height: 768, scale: 1 },
  { width: 1229, height: 690, scale: 1.25 },
  { width: 900, height: 520, scale: 1.5 },
  { width: 852, height: 445, scale: 2 },
  { width: 768, height: 432, scale: 2 },
  { width: 720, height: 432, scale: 2 },
  { width: 680, height: 430, scale: 2 },
].filter(
  ({ width }) => !process.env.AUDIT_WIDTHS || process.env.AUDIT_WIDTHS.split(",").includes(String(width)),
);
assert(profiles.length > 0, "Select at least one supported width in AUDIT_WIDTHS.");
const windowsUA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0";
const executable = process.env.CHROME_PATH;
// Windows can reserve a gutter for every scrollable panel. Headless Chromium
// normally hides all scrollbars, masking clipping in small split views.
const classic = process.env.AUDIT_SCROLLBARS !== "overlay";
const browser = await chromium.launch({
  ...(executable ? { executablePath: executable } : { channel: "chrome" }),
  ...(classic ? { ignoreDefaultArgs: ["--hide-scrollbars"] } : {}),
  args: [
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    ...(classic ? ["--disable-features=OverlayScrollbar"] : []),
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
  ],
  headless: true,
});
const failures: string[] = [];
const root = "D:\\应用与工具\\Research Desk\\zhaoxi\\service";
const localMcp = { command: root + "\\runtime\\node.exe", script: root + "\\mcp.mjs" };
const project = "D:\\研究项目\\Light & Motion";
const chapterTitles = [
  "光与运动",
  "透镜成像",
  "测量误差",
  "开放问题",
  ...Array.from({ length: 20 }, (_, i) => "实验附录 " + (i + 1)),
];
const epub = buildMinimalEpubBuffer({
  title: "光学实验记录",
  chapters: chapterTitles.map((title, i) => ({
    title,
    html:
      "<p>第" +
      (i + 1) +
      "组记录。</p>" +
      "<p>研究团队将光源放在不同位置，在同样的曝光时间下比较了三组观测值。为了避免混淆，每次只调整一个变量，并重复测量。</p>".repeat(
        7,
      ),
  })),
});

async function run({ width, height, scale }: (typeof profiles)[number]) {
  const label = width + "x" + height + "-" + scale * 100;
  const note = (issue: string) => {
    const msg = label + " " + issue;
    if (!failures.includes(msg)) {
      failures.push(msg);
      console.error(msg);
    }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-win-smoke-"));
  const noModel = async (): Promise<never> => {
    note("Unexpected live model call");
    throw new Error("Network disabled");
  };
  const runtime = createWagentRuntime({
    libraryDir: dir,
    modelRouterOptions: { env: {}, binaryLocator: () => null, fetchFn: noModel, spawner: noModel },
    enableBackgroundSync: false,
    enableScheduler: false,
  });
  runtime.updateJobs({ paused: true, translateFiles: false });
  const db = runtime.db;
  db.ensureIntelSeeded();
  // This scenario tests navigating across a mixed, explicitly unfiltered feed.
  db.applyIntelProfilePatch({
    baseRevision: db.getIntelProfile().revision,
    patch: { summary: "查看全部演示材料", digestFormatPatch: { strictFocus: false } },
  });
  const portal = db.listIntelPortals()[0]!;
  const items = db.upsertIntelItems(
    Array.from({ length: 12 }, (_, i) => ({
      portalId: portal.id,
      portalName: "开放研究周刊",
      category: portal.category,
      author: "Research Team",
      title: i === 0 ? "光源位置如何影响测量结果？" : "光学测量中的误差与复现方法 · 第 " + (i + 1) + " 期",
      originalTitle: "Measuring the Effects of Light Placement on Experimental Results " + (i + 1),
      rawExcerpt: "We repeated the observations and compared the recordings.",
      url: "https://example.invalid/articles/" + i,
      dedupeKey: "story-" + i,
      relevanceScore: 98 - i,
      matchedFocus: ["光学实验"],
      filteredOut: false,
      filterReason: null,
      digestBullets: [
        "光源移动后，同一片透镜的成像清晰度出现了变化。",
        "研究人员固定曝光时间和焦距，在十二种照明条件下重复拍摄，并比较边缘细节。",
      ],
      whyItMatters: "复现实验时，可以先核对光源位置，再比较成像质量。",
      fetchedAt: new Date(1797004800000 - 86400000 * i).toISOString(),
      publishedAt: null,
    })),
  );
  db.saveIntelBrief({
    profileRevision: db.getIntelProfile().revision,
    headline: "光学研究简报",
    overviewBullets: ["光源位置与成像"],
    itemIds: items.map((item) => item.id),
    filteredCount: 0,
    modelId: "local-fixture",
  });
  for (let i = 0; i < 7; i++)
    db.saveEntry({
      kind: "note",
      title: "记录样本 " + (i + 1),
      body: "照明实验记录。信号强度随观测位置变化。",
    });

  const server = await startWagentHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: snapshot });
  const context = await browser.newContext({
    userAgent: windowsUA,
    locale: "zh-CN",
    viewport: { width, height },
    screen: { width, height },
    deviceScaleFactor: scale,
    colorScheme: "light",
    serviceWorkers: "block",
  });
  await context.addInitScript({
    content: [
      'Object.defineProperty(window, "__WAGENT_WINDOWS__", { value: true });',
      'window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => { if (cmd === "desktop_update") return args.action === "version" ? "0.3.2" : "latest"; if (cmd === "sync_frame") sessionStorage.setItem("frame-dark", String(args.dark)); } };',
      'Object.defineProperty(navigator, "platform", { value: "Win32" });',
      'Object.defineProperty(navigator, "clipboard", { value: {writeText: async (text) => sessionStorage.setItem("audit-copy", text)} });',
    ].join("\n"),
  });
  let held: Route | undefined;
  let received!: () => void;
  const holdReady = new Promise<void>((resolve) => {
    received = resolve;
  });
  let sendCount = 0;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (["blob:", "data:"].includes(url.protocol)) return route.continue();
    if (url.origin !== server.baseUrl) {
      note("External request blocked: " + url.origin);
      return route.abort();
    }
    if (url.pathname === "/api/mcp/stdio-command") return route.fulfill({ json: localMcp });
    if (url.pathname === "/api/handoff/targets")
      return route.fulfill({
        json: {
          targets: [
            { id: "codex", label: "Codex CLI", available: true, binaryPath: "C:\\Programs\\codex.exe" },
            { id: "t3code", label: "T3 Code", available: false },
          ],
        },
      });
    if (url.pathname === "/api/handoff/send") {
      const body = req.postDataJSON();
      if (body.target !== "codex" || body.workdir !== project) note("Incorrect handoff path or target");
      if (body.dryRun)
        return route.fulfill({ json: { ok: true, fullPrompt: body.prompt, dispatched: false } });
      if (++sendCount === 1) {
        held = route;
        received();
        return;
      }
      return route.fulfill({ json: { ok: true, message: "模拟助手已接收", dispatched: true } });
    }
    if (
      req.method() !== "GET" &&
      !(
        req.method() === "POST" &&
        ["/api/library/import-markdown", "/api/library/materials"].includes(url.pathname)
      ) &&
      !(req.method() === "PATCH" && /^\/api\/library\/entries\/[^/]+$/.test(url.pathname)) &&
      !/^\/api\/(?:library\/(?:upload-(?:epub|pdf)|entries\/[^/]+\/position)|study|intel\/items\/[^/]+)$/u.test(
        url.pathname,
      )
    ) {
      note("Unexpected mutation blocked: " + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.on("pageerror", (e) => note("Script error: " + e.message));
  page.on("response", (r) => {
    if (r.status() >= 400) note("HTTP " + r.status() + " " + r.url());
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const press = (key: string) => page.keyboard.press(key);
  const closeDialog = async () => {
    await press("Escape");
    await dialog.waitFor({ state: "detached" });
  };
  const capture = async (name: string, axe = false) => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(output, label + "-" + name + ".png"), animations: "disabled" });
    const result = await page.evaluate(() => {
      const issues: string[] = [];
      const dialog = document.querySelector("dialog[open]");
      const root = dialog ?? document.body;
      if (document.documentElement.scrollWidth > innerWidth + 1) issues.push("horizontal window overflow");
      const [visible] = [
        (el: Element) => {
          const b = el.getBoundingClientRect();
          return (
            b.width > 0 &&
            b.height > 0 &&
            b.bottom > 0 &&
            b.right > 0 &&
            b.left < innerWidth &&
            b.top < innerHeight
          );
        },
      ] as const;
      for (const el of document.querySelectorAll(
        "dialog[open], .topbar, .dr-zrow1, .dr-split-trans, .dr-shelf-header, .dr-flyout, .feed-nav, .study-layout, .story",
      )) {
        if (!visible(el)) continue;
        const b = el.getBoundingClientRect();
        if (b.left < -1 || b.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 2)
          issues.push("overflow in " + el.className);
        if (el.matches("dialog, .dr-flyout, .feed-nav") && (b.top < -1 || b.bottom > innerHeight + 1))
          issues.push("popup outside viewport " + el.className);
      }
      for (const el of root.querySelectorAll(
        ".story-overview p, .dr-split-p-text, .torto-unit p, .study-item strong",
      )) {
        if (!visible(el)) continue;
        const size = parseFloat(getComputedStyle(el).fontSize);
        if (size < 13) issues.push("small body text " + size + "px " + el.className);
      }
      const visibleText = [
        root instanceof HTMLElement ? root.innerText : "",
        ...[...root.querySelectorAll("[title],[aria-label],[placeholder]")]
          .filter(visible)
          .map((node) =>
            [
              node.getAttribute("title"),
              node.getAttribute("aria-label"),
              node.getAttribute("placeholder"),
            ].join(" "),
          ),
      ].join("\n");
      const bad = visibleText.match(
        /⌘|⌥|macOS|访达|菜单栏|~\/Projects|\/Applications\/|\/Users\/|Option\+/iu,
      );
      if (bad) issues.push("Mac-only UI: " + bad[0]);
      return [...new Set(issues)];
    });
    for (const problem of result) note(name + " " + problem);
    if (axe && (scale === 1 || scale === 2)) {
      const result = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      for (const v of result.violations) note(name + " " + v.id + " " + JSON.stringify(v.nodes[0]?.target));
    }
  };
  const canHit = (locator: Locator) =>
    locator.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return b.top >= -1 && b.bottom <= innerHeight + 1 && !!at && el.contains(at);
    });
  const click = async (locator: Locator) => {
    await locator.scrollIntoViewIfNeeded();
    if (!(await canHit(locator))) note("Control obscured: " + String(locator).slice(-160));
    await locator.click();
  };
  let step = "startup";
  try {
    // Generate a local, synthetic multi-page PDF without any remote assets.
    const plain = await context.newPage();
    await plain.setContent(
      "<style>body{font:16px/1.45 Arial;margin:42px}h1{font-size:25px}</style>" +
        "<h1>Optics and Measurement</h1><h2>Abstract</h2>" +
        Array.from(
          { length: 15 },
          (_, i) =>
            "<p>Experiment " +
            (i + 1) +
            ". We compare variations in light intensity across twelve controlled positions. The exposure time remains constant while the source moves closer to the lens. Repeated measurements constrain the uncertainty.</p>",
        ).join(""),
    );
    const pdf = await plain.pdf({ format: "A4" });
    await plain.setContent("<h1>Independent observation</h1><p>This page tests local PDF import.</p>");
    const secondPdf = await plain.pdf({ format: "A4" });
    await plain.close();
    const paper = await runtime.reading.ingestPdfBuffer({
      buffer: pdf,
      filename: "观察实验.pdf",
      title: "光源位置与测量精度",
      autoPretranslate: false,
    });
    const view = runtime.reading.getDocumentView(paper.id)!;
    assert(view.totalPages > 1 && view.translatableCount > 1, "PDF fixture is not readable");
    for (const p of view.paragraphs.filter((p) => p.translatable))
      db.upsertReadingParagraph({
        entryId: paper.id,
        physicalPage: p.physicalPage,
        anchor: p.anchor,
        quote: p.original,
        analysisPatch: {
          translation:
            "第 " +
            (/Experiment (\d+)\./u.exec(p.original)?.[1] ?? String(p.index)) +
            " 组实验在十二个位置记录光照强度。移动光源时保持曝光时间不变，并通过多次观测估算测量误差。",
        },
      });

    await page.goto(server.baseUrl);
    await page.locator(".feed-item").first().waitFor();
    assert.equal(await page.locator("html").getAttribute("data-desktop"), "windows");
    assert.equal(await page.evaluate(() => window.devicePixelRatio), scale);
    assert.equal(await page.locator(".brand").innerText(), "zhaoxi");
    for (const [i, section] of ["资讯", "书库", "学习"].entries()) {
      assert((await button(section).getAttribute("title"))?.includes("Ctrl+" + (i + 1)));
    }
    await capture("01-inbox", true);
    step = "filters";
    const toggleFilters = button("切换筛选栏");
    const filter = async (name: string) => {
      if (await toggleFilters.isVisible()) await click(toggleFilters);
      const row = page.locator(".feed-nav button").filter({ hasText: name }).first();
      await row.waitFor();
      if (name === "未读") await capture("01b-filters");
      await click(row);
    };
    await filter("未读");
    await filter("全部资讯");
    const nav = page.locator(".feed-nav");
    if (await toggleFilters.isVisible()) {
      await click(toggleFilters);
      await nav.waitFor();
      await press("Escape");
      await nav.waitFor({ state: "hidden" });
      await click(toggleFilters);
    }
    const sourceSettings = nav.getByRole("button", { name: /信息源管理/u });
    if (!(await canHit(sourceSettings))) note("Source management hidden below the drawer");
    const scroller = nav.locator(".nav-scroll");
    const deepFilter = scroller.locator("section button").last();
    await deepFilter.scrollIntoViewIfNeeded();
    if (!(await canHit(deepFilter))) note("Last filter hidden under source settings");
    await click(sourceSettings);
    await dialog.waitFor();
    await capture("01c-sources");
    await closeDialog();
    const shade = button("关闭筛选");
    if (await shade.isVisible()) await click(shade);
    step = "keyboard search";
    await press("Control+k");
    const search = page.getByRole("textbox", { name: "搜索", exact: true });
    assert(await search.evaluate((el) => el === document.activeElement));
    await search.fill("光源位置");
    await page.locator(".feed-item").filter({ hasText: "光源位置" }).first().waitFor();
    await search.fill("");
    await press("Tab");
    await click(page.locator(".feed-item").first());
    await page.locator(".story h2").waitFor();
    await capture("02-story");
    step = "handoff";
    await click(button("交给助手"));
    await dialog.waitFor();
    const dirInput = page.getByLabel("项目目录", { exact: true });
    assert.match((await dirInput.getAttribute("placeholder")) ?? "", /D:\\Projects/u);
    await dirInput.fill(project);
    await capture("03-handoff", true);
    if (!(await canHit(button("发送任务")))) note("Send action not visible before scrolling");
    await click(button("复制任务"));
    await dialog.getByText("任务说明已复制。").waitFor();
    await click(button("发送任务"));
    await button("停止等待").waitFor();
    await Promise.race([holdReady, page.waitForTimeout(2_000)]);
    assert(held && sendCount === 1, "handoff was not intercepted");
    await capture("04-waiting");
    await click(button("停止等待"));
    await page.getByText(/已停止等待/u).waitFor();
    await held.abort().catch(() => {});
    held = undefined;
    await click(button("发送任务"));
    await page.getByText("模拟助手已接收", { exact: true }).waitFor();
    assert.equal(sendCount, 2);
    await closeDialog();

    step = "preferences";
    await press("Control+,");
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /Ctrl\+K/u);
    await capture("05-settings", true);
    await click(button("连接助手"));
    const command = page.getByRole("textbox", { name: "stdio 命令" });
    const script = page.getByRole("textbox", { name: "stdio 参数" });
    await command.waitFor();
    assert.equal(await command.inputValue(), localMcp.command);
    assert.equal(await script.inputValue(), localMcp.script);
    await capture("06-windows-paths", true);
    await click(dialog.locator(".row").filter({ has: script }).getByRole("button"));
    assert.equal(await page.evaluate(() => sessionStorage.getItem("audit-copy")), localMcp.script);
    await click(dialog.getByRole("button", { name: "收集与翻译", exact: true }));
    await dialog.getByText(/系统托盘/u).waitFor();
    assert.equal(
      await dialog.getByRole("checkbox", { name: "自动翻译新导入的 PDF 和 EPUB" }).isChecked(),
      false,
    );
    await capture("07-jobs");
    await click(button("外观与快捷键"));
    await click(button("深色"));
    await page.waitForSelector('html[data-theme="dark"]');
    assert.equal(await page.evaluate(() => sessionStorage.getItem("frame-dark")), "true");
    await closeDialog();
    await capture("08-dark-story");
    await press("Control+2");
    await page.locator(".dr-open-entry").first().waitFor();
    step = "library";
    await capture("09-dark-library", true);
    await press("Control+k");
    const field = page.locator(".dr-find-field input");
    assert(await field.evaluate((el) => el === document.activeElement));
    await field.fill(paper.title);
    await field.press("Enter");
    await page.locator(".dr-ztitle").waitFor();
    step = "PDF split";
    await click(button("1:1 对照"));
    const original = page.getByRole("region", { name: "原版 PDF" });
    const translated = page.getByRole("region", { name: "对照译文" });
    await translated.waitFor();
    await original.locator("canvas").first().waitFor();
    await translated
      .getByText(/十二个位置/u)
      .first()
      .waitFor();
    await page.waitForTimeout(280);
    for (const panel of [original, translated]) {
      const rect = await panel.boundingBox();
      assert(
        rect && rect.width >= 240 && rect.height >= 220,
        "Cannot read the PDF panel " + JSON.stringify(rect),
      );
    }
    await capture("10-pdf-split", true);
    step = "PDF navigation and zoom";
    const pageNumber = page.getByLabel("跳转页码", { exact: true });
    await click(button("下一页"));
    await page.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="跳转页码"]')?.value === "2",
    );
    await click(button("返回上一阅读位置"));
    await page.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="跳转页码"]')?.value === "1",
    );
    await click(button("下一页"));
    await page.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="跳转页码"]')?.value === "2",
    );
    await pageNumber.fill("1");
    await pageNumber.press("Enter");
    await page.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="跳转页码"]')?.value === "1",
    );
    const openReaderSettings = button("阅读设置与功能");
    const zoomPanel = page.getByRole("region", { name: "阅读设置", exact: true });
    const canvas = original.locator("canvas").first();
    const baseWidth = (await canvas.boundingBox())!.width;
    await click(openReaderSettings);
    await zoomPanel.waitFor();
    await capture("10b-reading-settings");
    for (let i = 0; i < 4; i++) await click(button("放大"));
    await press("Escape");
    await zoomPanel.waitFor({ state: "hidden" });
    assert((await canvas.boundingBox())!.width > baseWidth * 1.38, "Zoom did not enlarge the PDF");
    await original.hover();
    await page.mouse.wheel(90, 0);
    await page.waitForFunction(() => (document.querySelector(".dr-pdf-scroll")?.scrollLeft ?? 0) > 0);
    await capture("10c-pdf-zoom");
    await click(openReaderSettings);
    await click(zoomPanel.getByTitle("恢复默认比例"));
    await press("Escape");
    await zoomPanel.waitFor({ state: "hidden" });
    assert(Math.abs((await canvas.boundingBox())!.width - baseWidth) < 2, "PDF zoom was not reset");
    await translated.hover();
    await page.mouse.wheel(0, 340);
    await page.waitForFunction(() => (document.querySelector(".dr-split-trans")?.scrollTop ?? 0) > 0);
    await click(button("专注"));
    await page.locator(".torto-unit").first().waitFor();
    await capture("11-focus");
    await click(button("工作台"));
    await button("关闭工作台").waitFor();
    const checkWorkbench = async (name: string) => {
      await capture(name);
      const side = await page.locator(".dr-sidebar").boundingBox();
      const column = await page.locator(".torto-canvas").boundingBox();
      assert(
        side && column && side.width >= 240 && column.width >= 300,
        "Insufficient room for the workbench",
      );
      if (column.x + column.width > side.x + 1) note(name + " Reader text extends behind the workbench");
      if (!(await canHit(button("关闭工作台")))) note(name + " Cannot close the workbench");
    };
    await checkWorkbench("12-sidepanel");
    if (width === 1366) {
      // Exercise a live resize, with a focused input, across all desktop breakpoints.
      await page.setViewportSize({ width: 680, height: 430 });
      await checkWorkbench("12b-resized-to-680");
      await page.setViewportSize({ width, height });
      await checkWorkbench("12c-restored");
    }
    await click(button("关闭工作台"));
    await click(button("返回书库"));
    await page.locator(".dr-open-entry").first().waitFor();
    step = "Markdown import";
    await page.locator('input[type="file"]').setInputFiles({
      name: "学习资料.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(
        "# 光学笔记\n\n## 观察与记录\n\n观察 $x^2$ 的变化。\n\n| 试验 | 计数 |\n| --- | --- |\n| A | 8 |\n\n```python\nprint(42)\n```",
      ),
    });
    await page.locator(".md-prose table").waitFor();
    await capture("12d-markdown", true);
    await click(button("编辑"));
    const draft = page.getByRole("textbox", { name: "Markdown 源码" });
    await draft.fill((await draft.inputValue()) + "\n\n新段落");
    await press("Control+s");
    await page.getByText("新段落", { exact: true }).waitFor();
    await click(button("精读"));
    await click(button("Markdown 原版"));
    await click(button("返回书库"));
    await page.locator(".dr-open-entry").first().waitFor();
    step = "EPUB import";
    await page.locator('input[type="file"]').setInputFiles({
      name: "光学实验记录.epub",
      mimeType: "application/epub+zip",
      buffer: epub,
    });
    const chapter = page.getByLabel("跳转章节", { exact: true });
    await chapter.waitFor();
    await click(button("目录与图表"));
    const chapterSearch = page.getByRole("searchbox", { name: "筛选目录" });
    await chapterSearch.fill(chapterTitles[2]!);
    await chapterSearch.press("Enter");
    await page.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="跳转章节"]')?.value === "3",
    );
    await capture("13-epub", true);
    await click(button("返回书库"));
    await page.locator(".dr-open-entry").first().waitFor();
    step = "study";
    await press("Control+3");
    await page.locator(".collection-name input.input").waitFor();
    await press("Control+k");
    assert(
      await page
        .locator(".first-collection .search-field input")
        .evaluate((el) => el === document.activeElement),
    );
    await page.locator(".collection-name input.input").fill("光学实验与测量");
    await page.locator(".study-choice input").first().check();
    await capture("14-new-study");
    const visibleChoices = await page.locator(".collection-page").evaluate((scroller) => {
      const { top, bottom } = scroller.getBoundingClientRect();
      return [...scroller.querySelectorAll(".study-choice")].filter((choice) => {
        const row = choice.getBoundingClientRect();
        return row.top >= top && row.bottom <= bottom + 0.5;
      }).length;
    });
    assert(
      visibleChoices >= 3,
      `Only ${visibleChoices} complete study choices visible at ${width}×${height}`,
    );
    await click(button("创建学习计划"));
    await page.locator(".study-item").first().waitFor();
    await page.locator(".study-status").first().selectOption("reading");
    await page.locator(".study-status.reading").first().waitFor();
    await capture("15-study", true);
    await press("Control+1");
    await page.locator(".feed-item").first().waitFor();
    await press("Control+,");
    await dialog.waitFor();
    await click(button("浅色"));
    await closeDialog();
    await page.waitForSelector('html[data-theme="light"]');
    assert.equal(await page.evaluate(() => sessionStorage.getItem("frame-dark")), "false");
    await press("Control+3");
    await page.locator(".study-item").first().waitFor();
    await capture("16-light-study");
    assert.equal(db.listStudyTree().items[0]?.status, "reading");
    step = "PDF file import";
    await press("Control+2");
    await page.locator(".dr-open-entry").first().waitFor();
    await page.locator('input[type="file"]').setInputFiles({
      name: "独立观察记录.pdf",
      mimeType: "application/pdf",
      buffer: secondPdf,
    });
    await page.locator(".dr-ztitle").waitFor();
    await click(button("PDF 原版"));
    await page.locator(".dr-pdf-scroll canvas").first().waitFor();
    assert.match(await page.locator(".dr-ztitle").innerText(), /独立观察记录/u);
    await capture("17-pdf-import");
    if (width === 680) {
      step = "compact navigation";
      await press("Escape");
      await page.locator(".dr-open-entry").first().waitFor();
      for (const compact of [420, 320]) {
        await page.setViewportSize({ width: compact, height: 720 });
        for (const index of [2, 1]) {
          await press("Control+" + index);
          await page
            .locator(index === 2 ? ".dr-open-entry" : ".feed-item")
            .first()
            .waitFor();
          const aligned = await page.evaluate(() => {
            const header = document.querySelector(".topbar")!.getBoundingClientRect();
            const nav = document.querySelector(".topbar nav")!.getBoundingClientRect();
            const buttons = document.querySelector(".topbar .quick-actions")!.getBoundingClientRect();
            const search = document.querySelector(".topbar .search-field")?.getBoundingClientRect();
            return (
              document.querySelector(".topbar .brand span")!.getBoundingClientRect().right < nav.left &&
              nav.right <= buttons.left &&
              buttons.right <= innerWidth &&
              document.documentElement.scrollWidth <= innerWidth + 1 &&
              (!search || (search.top >= nav.bottom && search.bottom <= header.bottom))
            );
          });
          assert(aligned, `Navigation clipped at width ${compact}, tab ${index}`);
        }
      }
      await page.setViewportSize({ width, height });
    }
    assert(runtime.getJobs().reading.paused && runtime.getJobs().intel.paused);
    console.log(
      label + " completed, both themes, keyboard, mock cancellation, library, PDF, EPUB and study",
    );
  } catch (error) {
    note(step + " " + (error instanceof Error ? error.message.slice(0, 600) : String(error)));
    await capture("failure-" + step.replace(/\W+/gu, "-")).catch(() => {});
  } finally {
    await held?.abort().catch(() => {});
    await context.close();
    await server.close();
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Keep lazy-loaded assets, in particular the PDF worker, on the same build
// throughout the run even when a developer is rebuilding the web application.
const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-win-web-"));
try {
  fs.cpSync(dist, snapshot, { recursive: true });
  for (const profile of profiles) await run(profile);
  assert.equal(failures.length, 0, failures.join("\n"));
  console.log(
    "Windows browser simulation passed at " +
      profiles.length +
      " effective display sizes. Screenshots: " +
      output,
  );
} finally {
  fs.rmSync(snapshot, { recursive: true, force: true });
  await browser.close();
}

// Usage: pnpm build:web && pnpm exec tsx scripts/reader-smoke.mts
// This uses an isolated database, no paid model, and the same offline OCR worker
// as the app. Set WAGENT_AUDIT_DIST when validating a separately packaged build.
// Optional WAGENT_AUDIT_PDF lists local sample PDFs separated by the platform path delimiter.
// WAGENT_AUDIT_PDF_REFS sets exact per-file marker counts, e.g. 39,50.
// Only aggregate anchor coverage is printed. Set WAGENT_AUDIT_PDF_IMAGES to a
// private temporary folder for visual inspection. Keep samples out of source control.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { referenceParagraph, referenceTarget } from "../apps/web/src/components/reader/citationTarget.ts";
import { buildMinimalEpubBuffer } from "../packages/research-library/src/server/epubExtract.ts";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";
import { scannedPdf } from "../apps/server/src/reading/scanFixture.ts";

const dist = path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist");
assert(fs.existsSync(path.join(dist, "index.html")), "Build the web application before running this test.");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zhaoxi-reader-"));
const failures: string[] = [];
const forbid = async (): Promise<never> => {
  failures.push("A provider was called");
  throw Error("No network or providers in reader fixture");
};
const runtime = createWagentRuntime({
  libraryDir: dir,
  modelRouterOptions: { env: {}, binaryLocator: () => null, fetchFn: forbid, spawner: forbid },
  enableBackgroundSync: false,
  enableScheduler: false,
});
runtime.updateJobs({ paused: true });
runtime.db.ensureIntelSeeded();
const server = await startWagentHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: dist });
const browser = await chromium
  .launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    headless: true,
    args: [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    ],
  })
  .catch(async (e) => {
    await server.close();
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  });
try {
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 1240, height: 820 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (["blob:", "data:"].includes(url.protocol) || url.origin === server.baseUrl) return route.continue();
    failures.push("Blocked external resource: " + url.hostname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(9500);
  page.on("pageerror", (error) => failures.push(error.message));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const open = async (title: string) => {
    await page.locator(".dr-open-entry").filter({ hasText: title }).first().click();
    await page.locator(".dr-ztitle").waitFor();
  };
  const location = async (label: string, expected: number) =>
    page.waitForFunction(
      ({ label, expected }) =>
        document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.value === String(expected),
      { label, expected },
    );
  const jump = async (label: string, value: number) => {
    const field = page.getByLabel(label, { exact: true });
    await field.fill(String(value));
    await field.press("Enter");
    await location(label, value);
  };
  const bookTitle = "跨章实验手册";
  const epub = buildMinimalEpubBuffer({
    title: bookTitle,
    chapters: Array.from({ length: 21 }, (_, i) => ({
      title: `第${i + 1}章 实验`,
      html:
        "<p>Measure the relative distance between the optical instrument and sample, then write down the observation.</p>" +
        Array.from(
          { length: 18 },
          (_, j) =>
            `<p>单元 ${i + 1}-${j + 1}。记录本次实验的结果，并将变量与上一次实验进行比较。探究观测数据中的规律。</p>`,
        ).join(""),
    })),
  });
  const book = await runtime.reading.ingestEpubBuffer({
    buffer: epub,
    filename: bookTitle + ".epub",
    autoPretranslate: false,
  });
  const english = runtime.reading
    .getDocumentView(book.id)!
    .paragraphs.find((p) => p.physicalPage === 4 && p.original.startsWith("Measure"))!;
  assert(english.translatable);
  runtime.db.upsertReadingParagraph({
    entryId: book.id,
    physicalPage: english.physicalPage,
    anchor: english.anchor,
    quote: english.original,
    note: "复查光学距离",
    highlighted: true,
    analysisPatch: { translation: "测量仪器和样品之间的相对距离，记录观测结果。" },
  });
  const totals = runtime.reading.getDocumentView(book.id)!;
  const richBookTitle = "图文排版实验";
  const richBook = buildMinimalEpubBuffer({
    title: richBookTitle,
    chapters: [
      {
        title: "实验记录",
        html: [
          '<p>引言与公式 <math alttext="x + y"><mi>x</mi></math>。</p>',
          '<ol start="3"><li>取样</li><li>比较</li></ol>',
          "<blockquote><p>第一条记录。</p><p>第二条记录。</p></blockquote>",
          '<pre><code class="language-python">if n &lt; 3:\n    print(n)\n\nprint(4)</code></pre>',
          "<table><tr><th>记录</th><th>次数</th></tr><tr><td>A|B</td><td>2</td></tr></table>",
          "<script>badCode()</script>",
        ].join(""),
      },
    ],
  });
  await runtime.reading.ingestEpubBuffer({
    buffer: richBook,
    filename: richBookTitle + ".epub",
    autoPretranslate: false,
  });
  const scanTitle = "扫描页与文字页";
  const scan = await runtime.reading.ingestPdfBuffer({
    buffer: scannedPdf(),
    filename: scanTitle + ".pdf",
    title: scanTitle,
    autoPretranslate: false,
  });
  const pageCount = Number(process.env.WAGENT_AUDIT_LONG_PDF_PAGES ?? 28);
  assert(Number.isSafeInteger(pageCount) && pageCount >= 28 && pageCount <= 500);
  const plain = await context.newPage();
  await plain.setContent(
    "<style>body{font:16px/1.5 Arial;margin:36px} section+section{break-before:page} h1{font-size:23px}</style>" +
      Array.from(
        { length: pageCount },
        (_, i) =>
          `<section><h1>Light source ${i + 1}</h1>` +
          Array.from(
            { length: 8 },
            (_, j) =>
              `<p>Measurement ${i + 1}.${j + 1}. The lens is moved a short distance while the light source remains fixed. We record changes at the detector and compare the results.</p>`,
          ).join("") +
          "</section>",
      ).join(""),
  );
  const longTitle = "长文对照实验";
  const long = await runtime.reading.ingestPdfBuffer({
    buffer: await plain.pdf({ format: "A4" }),
    filename: longTitle + ".pdf",
    title: longTitle,
    autoPretranslate: false,
  });
  await plain.close();
  const longView = runtime.reading.getDocumentView(long.id)!;
  assert.equal(longView.totalPages, pageCount);
  for (const p of longView.paragraphs.filter((p) => p.translatable)) {
    runtime.db.upsertReadingParagraph({
      entryId: long.id,
      physicalPage: p.physicalPage,
      anchor: p.anchor,
      quote: p.original,
      analysisPatch: {
        translation: `第 ${p.physicalPage} 页实验。光源保持不动时，将透镜移动一小段距离。记录检测器数值的变化，并与对照实验比较。`,
      },
    });
  }
  const optionalPapers = [];
  for (const file of (process.env.WAGENT_AUDIT_PDF || "").split(path.delimiter).filter(Boolean)) {
    const title = "隔离论文样本 " + (optionalPapers.length + 1);
    const paper = await runtime.reading.ingestPdfBuffer({
      buffer: fs.readFileSync(file),
      filename: "sample.pdf",
      title,
      autoPretranslate: false,
    });
    await runtime.reading.ensureGeometricPdfPages(paper.id);
    optionalPapers.push({ title, view: runtime.reading.getDocumentView(paper.id)! });
  }
  const group = crypto.randomUUID();
  const filler = Array.from({ length: 36 }, (_, i) => `第 ${i + 1} 条记录，观察实验的过程及结果。`).join(
    "\n\n",
  );
  const repeated = "光学系统中重复出现的校准方法。";
  const article = runtime.db.saveEntry({
    kind: "web",
    url: "https://example.invalid/optical-tests",
    title: "网页字符定位",
    body: ["# 网页校准 📐", repeated, filler, repeated, filler].join("\n\n"),
  });
  const articleTarget = runtime.reading
    .getDocumentView(article.id)!
    .paragraphs.filter((row) => row.original === repeated);
  assert.equal(articleTarget.length, 2);
  const addDocument = async (name: string, body: string) => {
    const data = new FormData();
    data.set("meta", JSON.stringify({ name, folder: { name, group } }));
    data.set("file", new Blob([body]), name);
    const res = await fetch(server.baseUrl + "/api/library/materials", {
      method: "POST",
      headers: { origin: server.baseUrl },
      body: data,
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { entry: { id: string; title: string } }).entry;
  };
  const first = await addDocument(
    "实验说明.md",
    ["# 实验说明", filler, "[继续到手册](手册.md#procedure)", filler].join("\n\n"),
  );
  const second = await addDocument(
    "手册.md",
    ["# 手册", filler, "## Procedure", filler, "[查看明细](明细.md)", filler].join("\n\n"),
  );
  const third = await addDocument("明细.md", "# 明细\n\n实验完成。");
  await page.goto(server.baseUrl);
  await button("书库").click();
  await open(scanTitle);
  await button("识别本页文字").click();
  assert.deepEqual(runtime.reading.getDocumentView(scan.id)?.scanPages, [1]);
  await button("识别第 1 页").click();
  await page.getByRole("dialog").getByRole("button", { name: "查看识别文字" }).click({ timeout: 45000 });
  const right = page.getByRole("region", { name: "对照译文" });
  const left = page.getByRole("region", { name: "原版 PDF" });
  assert.match(await right.locator('[data-trans-page="1"]').innerText(), /2026/);
  assert.match(await right.locator('[data-trans-page="2"]').innerText(), /Preserve the original/);
  assert.deepEqual(runtime.reading.getDocumentView(scan.id)?.ocrPages, [1]);
  await button("返回书库").click();
  console.log("Mixed PDF offline OCR, native text preservation and split view passed.");

  await open(longTitle);
  await button("1:1 对照").click();
  await right.locator(".dr-split-p").first().waitFor();
  assert.equal(await right.locator("[data-trans-page]").count(), pageCount);
  assert((await right.locator("[data-trans-page]:not([aria-hidden=true])").count()) < 12);
  await jump("跳转页码", 17);
  const originalPage = left.locator('[data-pdf-page="17"]');
  const translatedPage = right.locator('[data-trans-page="17"]');
  await originalPage.locator("[data-anchor]").first().waitFor();
  await translatedPage
    .getByText(/第 17 页实验/)
    .first()
    .waitFor();
  const text = translatedPage.locator("article").first();
  await text.click();
  const selected = await text.getAttribute("data-anchor");
  assert(selected);
  await page.keyboard.press("1");
  const layer = originalPage.locator(`[data-anchor="${selected}"]`).first();
  await layer.waitFor();
  await page.waitForFunction(
    (anchor) =>
      !!document
        .querySelector<HTMLElement>(`.dr-pdf-text [data-anchor="${anchor}"]`)
        ?.style.getPropertyValue("--dr-highlight"),
    selected,
  );
  await page.keyboard.press("2");
  await page.getByLabel("我的批注").fill("原译文共用批注");
  await button("保存").click();
  await page.waitForFunction(
    (anchor) =>
      document.querySelector<HTMLElement>(`.dr-pdf-text [data-anchor="${anchor}"]`)?.dataset.note === "true",
    selected,
  );
  await button("专注").click();
  await page.locator(".torto-unit.is-focused").filter({ hasText: "原译文共用批注" }).waitFor();
  await button("1:1 对照").click();
  await jump("跳转页码", 25);
  await button("返回上一阅读位置").click();
  await location("跳转页码", 17);
  await left.evaluate((el) => {
    el.scrollTop = 0;
  });
  await location("跳转页码", 1);
  await page.waitForFunction(() => (document.querySelector(".dr-split-trans")?.scrollTop ?? 99) < 1);
  await right.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await location("跳转页码", pageCount);
  await page.waitForFunction(() => {
    const el = document.querySelector(".dr-pdf-scroll");
    return el && el.scrollTop + el.clientHeight >= el.scrollHeight - 3;
  });
  await button("返回书库").click();
  console.log(
    pageCount +
      "-page PDF, " +
      longView.paragraphs.length +
      " paragraphs, windowing, annotation round trip, return location and scroll sync passed.",
  );

  const expectedReferences = process.env.WAGENT_AUDIT_PDF_REFS?.split(",").map(Number);
  if (expectedReferences) {
    assert.equal(
      expectedReferences.length,
      optionalPapers.length,
      "Provide one reference count per sample PDF.",
    );
    assert(expectedReferences.every((n) => Number.isSafeInteger(n) && n >= 0));
  }
  const snapshots = process.env.WAGENT_AUDIT_PDF_IMAGES;
  if (snapshots) fs.mkdirSync(snapshots, { recursive: true });
  for (const [index, { title, view }] of optionalPapers.entries()) {
    await open(title);
    await button("1:1 对照").click();
    let total = 0,
      mapped = 0,
      textPages = 0,
      found = 0,
      formulas = 0,
      mappedFormulas = 0,
      figures = 0,
      mappedFigures = 0;
    const checkedRefs = new Set<number>();
    let originalMarkers = 0;
    const bibliographyStart = Math.min(
      ...view.references.filter((ref) => ref.index).map((ref) => ref.physicalPage),
    );
    let sourceOpened = false,
      citationReturned = false,
      captionReturned = false;
    for (let i = 1; i <= view.totalPages; i++) {
      if (i > 1) await jump("跳转页码", i);
      const original = left.locator(`[data-pdf-page="${i}"]`);
      await page.waitForFunction((number) => {
        const sheet = document.querySelector<HTMLElement>(`[data-pdf-page="${number}"]`);
        return (
          !!sheet?.querySelector<HTMLCanvasElement>("canvas")?.width &&
          sheet.getAttribute("aria-busy") === "false"
        );
      }, i);
      const visible = await original.evaluate((sheet) => {
        const viewport = sheet.parentElement!.getBoundingClientRect(),
          rect = sheet.getBoundingClientRect();
        return rect.top < viewport.bottom && rect.bottom > viewport.top;
      });
      assert(visible, `PDF jump ${i} did not reach the original page`);
      const companion = right.locator(`[data-trans-page="${i}"]`);
      await companion.locator(".dr-split-page-divider").waitFor();
      const anchors = new Set(
        await original
          .locator("[data-anchor]")
          .evaluateAll((items) => items.map((node) => node.getAttribute("data-anchor"))),
      );
      const rows = view.paragraphs.filter((p) => p.physicalPage === i);
      if (rows.length) textPages++;
      if (anchors.size) found++;
      for (const row of rows) {
        total++;
        const hit = anchors.has(row.anchor);
        if (hit) mapped++;
        if (row.kind === "formula") {
          formulas++;
          if (hit) mappedFormulas++;
        }
        if (view.figures.some((figure) => figure.paragraphKey === `${i}:${row.index + 1}`)) {
          figures++;
          if (hit) mappedFigures++;
        }
      }
      if (snapshots)
        await page
          .locator(".dr-pdf-stage")
          .screenshot({ path: path.join(snapshots, `paper-${index + 1}-page-${i}.png`) });
      if (!sourceOpened && (await companion.locator("button.dr-source-link").count())) {
        const link = companion.locator("button.dr-source-link").first();
        await link.locator("../..").hover();
        await link.click();
        await page.getByRole("dialog").locator("canvas").first().waitFor();
        if (snapshots)
          await page
            .getByRole("dialog")
            .screenshot({ path: path.join(snapshots, `paper-${index + 1}-source.png`) });
        await page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).click();
        sourceOpened = true;
      }
      // Checking only the active paragraph misses long bibliographies: several
      // numbered entries can share a paragraph taller than the entire viewport.
      if (i < bibliographyStart) {
        const inView = async (selector: string) => {
          await page.waitForFunction((selector) => {
            const button = document.querySelector<HTMLElement>(selector);
            const pane = button?.closest(".dr-split-trans");
            if (!button || !pane) return false;
            const box = button.getBoundingClientRect(),
              viewport = pane.getBoundingClientRect();
            return box.height > 0 && box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1;
          }, selector);
        };
        const numbers = await companion
          .locator("button[data-reference]")
          .evaluateAll((nodes) => [
            ...new Set(nodes.map((node) => Number(node.getAttribute("data-reference")))),
          ]);
        for (const number of numbers) {
          if (checkedRefs.has(number)) continue;
          const ref = view.references.find((item) => item.index === number);
          if (!ref) continue;
          const target = referenceParagraph(
            ref.physicalPage,
            referenceTarget(ref),
            view.references,
            view.paragraphs,
          );
          if (!target || target.kind === "heading") continue;
          const marker = `button[data-reference="${number}"]`;
          const source = companion.locator(marker).first();
          const departure = await source.evaluate((node) =>
            node.closest("[data-anchor]")?.getAttribute("data-anchor"),
          );
          if (!departure) continue;
          await source.click();
          await location("跳转页码", target.physicalPage);
          await left
            .locator(
              `[data-pdf-page="${target.physicalPage}"] .dr-text-active[data-anchor="${target.anchor}"]`,
            )
            .first()
            .waitFor();
          await inView(
            `[data-trans-page="${target.physicalPage}"] .is-active[data-anchor="${target.anchor}"] ${marker}`,
          );
          const printed = left.locator(
            `[data-pdf-page="${target.physicalPage}"] .dr-text-active[data-current-citation="${number}"]`,
          );
          if (await printed.count()) {
            assert(
              await printed.evaluate((node) => {
                const area = node.getBoundingClientRect(),
                  pane = node.closest(".dr-pdf-scroll")!.getBoundingClientRect();
                return area.bottom > pane.top && area.top < pane.bottom;
              }),
              "Matched original reference is outside the viewport",
            );
            originalMarkers++;
          }
          await button("返回上一阅读位置").click();
          await location("跳转页码", i);
          await inView(`[data-trans-page="${i}"] .is-active[data-anchor="${departure}"] ${marker}`);
          checkedRefs.add(number);
          citationReturned = true;
        }
      }
      if (!citationReturned || !captionReturned) {
        const candidates = companion.locator("button.dr-verify-chip");
        const tokens = await candidates.evaluateAll((nodes) =>
          nodes.map((node) => node.textContent?.trim() ?? ""),
        );
        for (const [index, token] of tokens.entries()) {
          const bibliography = /^\d+$/u.test(token);
          if ((bibliography && citationReturned) || (!bibliography && captionReturned)) continue;
          const ref = bibliography ? view.references.find((item) => item.index === Number(token)) : undefined;
          const figure = /^(?:Fig(?:ure)?\.?|Table|Tab\.?|表|图)\s*(\d+[a-z]?)$/iu.exec(token);
          const caption =
            figure &&
            view.figures.find(
              (f) =>
                f.number.toLowerCase() === figure[1]!.toLowerCase() &&
                f.kind === (/^(?:Fig|图)/iu.test(token) ? "figure" : "table"),
            );
          const row = ref
            ? referenceParagraph(ref.physicalPage, referenceTarget(ref), view.references, view.paragraphs)
            : caption
              ? view.paragraphs.find((p) => caption.paragraphKey === p.physicalPage + ":" + (p.index + 1))
              : undefined;
          if (!row || row.physicalPage === i || row.kind === "heading") continue;
          const chip = candidates.nth(index);
          await chip.scrollIntoViewIfNeeded();
          await location("跳转页码", i);
          await chip.click();
          await location("跳转页码", row.physicalPage);
          await left
            .locator(`[data-pdf-page="${row.physicalPage}"] .dr-text-active[data-anchor="${row.anchor}"]`)
            .first()
            .waitFor();
          await right
            .locator(
              `[data-trans-page="${row.physicalPage}"] .is-active:is([data-anchor="${row.anchor}"],[data-rows~="${row.anchor}"])`,
            )
            .waitFor();
          await button("返回上一阅读位置").click();
          await location("跳转页码", i);
          if (bibliography) citationReturned = true;
          else captionReturned = true;
          break;
        }
      }
    }
    console.log("Local sample PDF per-page verification", {
      pages: view.totalPages,
      total,
      mapped,
      textPages,
      found,
      formulas,
      mappedFormulas,
      figures,
      mappedFigures,
      sourceOpened,
      citationReturned,
      checkedNumberedLinks: checkedRefs.size,
      originalMarkers,
      captionReturned,
    });
    if (textPages) assert(found > 0, "No text anchors mapped on a text-bearing PDF");
    if (expectedReferences) {
      assert.equal(
        checkedRefs.size,
        expectedReferences[index],
        "A numbered citation could not be opened and returned from.",
      );
      assert.equal(
        originalMarkers,
        expectedReferences[index],
        "A printed number was not located in the original PDF.",
      );
    }
    await button("返回书库").click();
  }
  await open(bookTitle);
  const options = button("阅读设置与功能");
  const dialog = page.getByRole("dialog");
  await options.click();
  await button("加入学习模块").click();
  await dialog.getByLabel("新科目名称").fill("观测实验");
  await button("创建并加入").click();
  await dialog.waitFor({ state: "hidden" });
  const firstModule = runtime.db.listStudyTree().modules[0]!;
  assert.equal(runtime.db.listStudyTree().items[0]?.entryId, book.id);
  const additional = runtime.db.upsertStudyModule({
    planId: firstModule.planId,
    name: "实验方法",
    goal: "比较各次观测差异",
  });
  await options.click();
  await button("加入学习模块").click();
  await dialog.getByText(/已加入 观测实验/).waitFor();
  await dialog.getByText(/比较各次观测差异/).waitFor();
  assert.equal(await dialog.getByRole("combobox", { name: "学习模块" }).inputValue(), additional.id);
  await button("确认加入").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(runtime.db.listStudyTree().items.filter((i) => i.entryId === book.id).length, 2);
  await jump("跳转章节", 4);
  // Queue both a native scroll and a passive frame immediately before an
  // off-centre click. Neither may replace the requested paragraph.
  for (const n of [11, 7, 11]) {
    const sample = page
      .locator(".torto-unit")
      .filter({ hasText: "单元 4-" + n + "。" })
      .first();
    await sample.evaluate((element) => {
      const viewport = element.closest<HTMLElement>(".torto-scroll")!;
      viewport.scrollTop +=
        element.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top -
        viewport.clientHeight * 0.16;
      viewport.dispatchEvent(new Event("scroll"));
      (element as HTMLElement).click();
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    assert(
      await sample.evaluate((el) => el.classList.contains("is-focused")),
      "Passive scroll overwrote paragraph selection.",
    );
    await jump("跳转章节", 6);
    await jump("跳转章节", 4);
    await page
      .locator(".torto-unit.is-focused")
      .filter({ hasText: "单元 4-" + n + "。" })
      .waitFor();
  }
  await page
    .getByText(/单元 4-9。/)
    .first()
    .click();
  await jump("跳转章节", 6);
  await jump("跳转章节", 4);
  await page.locator(".torto-unit.is-focused").filter({ hasText: "单元 4-9。" }).waitFor();
  await page.keyboard.press("Control+Shift+T");
  await button("插入当前原文片段").click();
  assert.match(await dialog.getByRole("textbox", { name: "任务说明", exact: true }).inputValue(), /单元 4-9。/u);
  assert(await dialog.getByRole("checkbox", { name: "附带当前资料的书库条目 ID" }).isChecked());
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await options.click();
  const progress = page.getByRole("progressbar", { name: "全书翻译进度" });
  assert.equal(await progress.getAttribute("max"), String(totals.translatableCount));
  assert.equal(await progress.getAttribute("value"), "1");
  await page.getByText(/本节已译 1\//).waitFor();
  await button("连续").click();
  await page.getByRole("group", { name: "页边距" }).getByRole("button", { name: "宽", exact: true }).click();
  await options.click();
  await page.locator(".torto-scroll[data-continuous=true]").waitFor();
  await page.locator(".torto-unit.is-focused").filter({ hasText: "单元 4-9。" }).waitFor();
  assert((await page.locator(".torto-unit").count()) <= 160);
  assert((await page.locator(".torto-canvas").boundingBox())!.width <= 557);
  await page
    .getByText(/单元 5-6。/)
    .first()
    .scrollIntoViewIfNeeded();
  await location("跳转章节", 5);
  await button("文内查找").click();
  const search = page.getByRole("searchbox", { name: "查找原文、译文或笔记" });
  await search.fill("单元 20-15。");
  await search.press("Enter");
  await location("跳转章节", 20);
  await page.locator(".torto-unit.is-focused").filter({ hasText: "单元 20-15。" }).waitFor();
  await button("返回上一阅读位置").click();
  await location("跳转章节", 5);
  await button("返回书库").click();
  await open(bookTitle);
  await location("跳转章节", 5);
  const savedBook = runtime.db.getReadingState(book.id, { includePages: false });
  assert.equal(savedBook.physicalPage, 5);
  const place = JSON.parse(savedBook.locationJson!);
  assert.equal(place.cfi, runtime.db.getEntryChapters(book.id).find((c) => c.chapterIndex === 5)!.cfi);
  assert(place.progression >= 0 && place.progression <= 1);
  await jump("跳转章节", 4);
  await page.locator(".torto-unit.is-focused").filter({ hasText: "单元 4-9。" }).waitFor();
  console.log(
    "EPUB continuous reading, chapter memory, margins, cross-book search, return and reopen passed.",
  );
  let summaryRequests = 0;
  runtime.modelRouter.streamChat = async (request) => {
    const excerpts = JSON.parse(request.messages[1]!.content.split("\n").slice(1).join("\n")).excerpts as {
      page: number;
    }[];
    assert(
      excerpts.length > 0 && excerpts.every((row) => row.page === 4),
      "Chapter summary escaped chapter scope",
    );
    summaryRequests++;
    const text = "本章对比观测数据。依据目录第 4 节。";
    request.onDelta?.(text);
    return { text, provider: "agy", model: "fixture", durationMs: 1, attempts: [] };
  };
  await button("工作台").click();
  await button("速读").click();
  await page.locator(".dr-study-goals").filter({ hasText: "比较各次观测差异" }).waitFor();
  assert.equal(summaryRequests, 0);
  await button("生成本章总结").click();
  await button("重新生成本章总结").waitFor();
  assert.equal(summaryRequests, 1);
  const summaryTab = page.getByRole("region", { name: "本章总结" });
  await summaryTab.getByRole("button", { name: /跳到第 4 节/ }).click();
  await location("跳转章节", 4);
  await button("返回书库").click();
  await open(bookTitle);
  await button("工作台").click();
  await button("速读").click();
  await button("重新生成本章总结").waitFor();
  assert.equal(summaryRequests, 1);
  let fullRequests = 0;
  runtime.modelRouter.streamChat = async (request) => {
    const evidence = JSON.parse(request.messages[1]!.content.split("\n").slice(1).join("\n")) as {
      chapterPage?: number;
      excerpts: { page: number; anchor: string }[];
    };
    assert.equal(evidence.chapterPage, undefined);
    assert(
      evidence.excerpts.some((row) => row.page === 2) && evidence.excerpts.some((row) => row.page === 19),
    );
    fullRequests++;
    const text = "依据目录第 2 节和第 19 节进行比较。不存在的第 999 节不应链接。";
    request.onDelta?.(text);
    return { text, provider: "agy", model: "fixture", durationMs: 1, attempts: [] };
  };
  await button("问答").click();
  await button("全书").click();
  const question = page.getByLabel("输入问题");
  await question.fill("比较第 2 节和第 19 节的记录。");
  await question.press("Enter");
  const chat = page.locator(".dr-chat-assistant").last();
  const to19 = chat.getByRole("button", { name: /跳到第 19 节/ });
  await to19.waitFor();
  assert.equal(fullRequests, 1);
  assert.equal(await chat.getByRole("button", { name: /跳到第 999 节/ }).count(), 0);
  assert.equal(await chat.getByRole("button", { name: /跳到第 2 节/ }).count(), 1);
  const savedAnswer = runtime.reading
    .getDocumentView(book.id)!
    .questions?.find((q) => q.question.includes("比较第 2 节"))!;
  const references = JSON.parse(savedAnswer.sourcesJson!) as { physicalPage: number; anchor: string }[];
  const source19 = references.find((item) => item.physicalPage === 19)!;
  await to19.click();
  await location("跳转章节", 19);
  await page.locator(`.torto-unit.is-focused[data-anchor="${source19.anchor}"]`).waitFor();
  await button("返回上一阅读位置").click();
  await location("跳转章节", 4);
  const exportBook = async (format: "obsidian" | "markdown") => {
    const result = await fetch(server.baseUrl + "/api/knowledge/export", {
      method: "POST",
      headers: { origin: server.baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ format, entries: [book.id], attachments: format === "obsidian" }),
    });
    assert.equal(result.status, 200);
    return Buffer.from(await result.arrayBuffer());
  };
  const markdown = (await exportBook("markdown")).toString("utf8");
  for (const text of ["第 4 节", "复查光学距离", "记录观测结果", "本章对比观测数据", "比较第 2 节和第 19 节"])
    assert(markdown.includes(text), "Missing book note, translation, section or answer in Markdown");
  const obsidian = await exportBook("obsidian");
  // Export uses stored ZIP members. Check the actual attachment bytes, too.
  assert.equal(obsidian.readUInt32LE(0), 0x04034b50);
  assert(obsidian.includes(epub) && obsidian.includes(Buffer.from("复查光学距离")));
  await button("返回书库").click();
  await open(richBookTitle);
  await page.locator(".torto-canvas table").waitFor();
  assert.equal(await page.locator("tbody tr td").first().innerText(), "A|B");
  assert.equal(await page.locator(".torto-canvas ol").getAttribute("start"), "3");
  assert.match(await page.locator(".torto-canvas blockquote").innerText(), /第二条记录/);
  assert.match(await page.locator(".torto-canvas pre code").innerText(), /print\(n\)\n\nprint/);
  assert.equal(await page.locator(".torto-canvas .katex").count(), 1);
  assert.equal(await page.locator(".torto-canvas script").count(), 0);
  await button("返回书库").click();
  // The same paragraph occurs twice, with a supplementary Unicode character
  // in the heading. A stale anchor must recover from the correct raw offset.
  await open(article.title);
  const target = articleTarget[1]!;
  const savedArticle = page.waitForResponse(
    (response) => response.url().endsWith("/" + article.id + "/position") && response.ok(),
  );
  await page.locator(`.torto-unit[data-anchor="${target.anchor}"]`).click();
  await button("返回书库").click();
  await savedArticle;
  const rawPosition = JSON.parse(runtime.db.getReadingState(article.id).locationJson!);
  assert.equal(rawPosition.offset, article.body.lastIndexOf(repeated));
  runtime.db.setReadingPosition(
    article.id,
    1,
    JSON.stringify({ ...rawPosition, anchor: "removed-by-reflow" }),
  );
  await open(article.title);
  await page.locator(`.torto-unit.is-focused[data-anchor="${target.anchor}"]`).waitFor();
  await button("返回书库").click();
  runtime.db.setReadingPosition(book.id, 1, JSON.stringify({ ...place, anchor: "removed-by-reflow" }));
  await open(bookTitle);
  await location("跳转章节", 5);
  await page.locator(`.torto-unit.is-focused[data-anchor="${place.anchor}"]`).waitFor();
  await button("返回书库").click();
  console.log(
    "Saved article offset and true EPUB spine CFI plus progression restored both bookmarks after stale anchors.",
  );
  await open(first.title);
  const scroll = page.locator(".md-scroll");
  const follow = async (name: string, title: string) => {
    const link = scroll.getByRole("link", { name, exact: true });
    await link.evaluate((node) => node.scrollIntoView({ block: "center" }));
    const before = await scroll.evaluate((node) => node.scrollTop);
    assert(before > 250);
    await link.click();
    await page.locator(".dr-ztitle").filter({ hasText: title }).waitFor();
    return before;
  };
  const checkReturn = async (title: string, offset: number) => {
    await button("返回上一份资料").click();
    await page.locator(".dr-ztitle").filter({ hasText: title }).waitFor();
    await page.waitForFunction(
      (position) => Math.abs((document.querySelector(".md-scroll")?.scrollTop ?? -100) - position) < 3,
      offset,
    );
  };
  const firstOffset = await follow("继续到手册", second.title);
  await page.waitForFunction(
    () =>
      Math.abs(
        document.querySelector("#md-procedure")!.getBoundingClientRect().top -
          document.querySelector(".md-scroll")!.getBoundingClientRect().top,
      ) < 50,
  );
  const secondOffset = await follow("查看明细", third.title);
  // Simulate another visit superseding the per-document fallback. Navigation
  // history should still return to the exact link in this visit.
  await page.evaluate((id) => localStorage.setItem("zhaoxi.markdown.scroll." + id, "0"), second.id);
  await checkReturn(second.title, secondOffset);
  await checkReturn(first.title, firstOffset);
  await button("返回书库").click();
  console.log(
    "Study assignment, two modules sharing one entry and Markdown A → B#heading → C → B → A restored both departure positions.",
  );
  assert.deepEqual(failures, []);
  console.log(
    "EPUB scoped summary, full-book citations/return, per-chapter translation totals, Markdown and Obsidian export, table, list, quotation, math and literal code passed.",
  );
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

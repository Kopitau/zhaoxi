// pnpm build:web && pnpm exec tsx scripts/pdf-range-smoke.mts
// Temporary library, local PDF with a large unused stream, no external services.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { startWagentHttpServer } from "../apps/server/src/httpServer.ts";

const dist = path.resolve(process.env.WAGENT_AUDIT_DIST || "apps/web/dist");
assert(fs.existsSync(path.join(dist, "index.html")), "Build the web application before running this test.");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zhaoxi-pdf-cycle-"));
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
  const title = "分页与重排实验";
  const data = fixture();
  const doc = await runtime.reading.ingestPdfBuffer({
    buffer: data,
    filename: "test.pdf",
    title,
    autoPretranslate: false,
  });
  await runtime.reading.ensureGeometricPdfPages(doc.id);
  const url = server.baseUrl + "/api/library/entries/" + doc.id + "/pdf";
  const sizes: number[] = [];
  let cancelled = 0;
  type Mode = "first" | "range" | "error";
  let block: { mode: Mode; release: Promise<void> } | undefined;
  page.on("requestfailed", (request) => {
    if (request.url() === url && request.failure()?.errorText.includes("ABORTED")) cancelled++;
  });
  await page.route(url, async (route) => {
    const header = route.request().headers().range;
    const match = /^bytes=(\d+)-(\d+)$/u.exec(header ?? "");
    if (!match) {
      failures.push("A PDF fetch did not specify a range");
      return route.continue();
    }
    const first = Number(match[1]) === 0;
    sizes.push(Number(match[2]) - Number(match[1]) + 1);
    if (block && (block.mode === "first") === first) {
      const gate = block;
      block = undefined;
      if (gate.mode === "error") return route.fulfill({ status: 503, body: "temporarily unavailable" });
      await gate.release;
    }
    return route.continue();
  });
  const shelf = page.locator(".dr-open-entry").first();
  const waitCover = async () => shelf.locator(".document-cover img").waitFor();
  const ready = () => page.locator(".dr-pdf-sheet .dr-pdf-text [data-anchor]").first().waitFor();
  async function interrupt(mode: "first" | "range", cover = false) {
    const gate = Promise.withResolvers<void>();
    block = { mode, release: gate.promise };
    const reached = page.waitForRequest(
      (req) => req.url() === url && (mode === "first") === (req.headers().range ?? "").startsWith("bytes=0-"),
    );
    try {
      if (cover) await button("书库").click();
      else await open(title);
      await reached;
      if (cover) await button("学习").click();
      else await button("返回书库").click();
    } finally {
      gate.resolve();
    }
    assert(!block, "The intended pending request wasn't intercepted");
  }
  await page.goto(server.baseUrl);
  await interrupt("first", true);
  await interrupt("range", true);
  await button("书库").click();
  await waitCover();
  sizes.length = 0;
  await open(title);
  await ready();
  const transferred = sizes.reduce((sum, value) => sum + value, 0);
  assert(sizes.length >= 2 && transferred < data.length / 4, "The PDF unexpectedly loaded in full");
  await button("返回书库").click();
  await waitCover();
  for (let cycle = 0; cycle < 4; cycle++) {
    await interrupt("first");
    await interrupt("range");
    await open(title);
    await button("1:1 对照").click();
    await ready();
    await jump("跳转页码", 9);
    await button("返回书库").click();
    await waitCover();
  }
  block = { mode: "error", release: Promise.resolve() };
  await open(title);
  await page.getByRole("alert").filter({ hasText: "HTTP 503" }).waitFor();
  await button("重试").click();
  await ready();
  await button("1:1 对照").click();
  await jump("跳转页码", 2);
  await page.locator('[data-trans-page="2"] button[data-reference="22"]').first().click();
  await location("跳转页码", 9);
  const checkMarker = () =>
    page.waitForFunction(() => {
      const nodes = [
        document.querySelector('[data-pdf-page="9"] [data-current-citation="22"]'),
        document.querySelector('[data-trans-page="9"] [data-current-citation="22"]'),
      ];
      return nodes.every((node) => {
        const box = node?.getBoundingClientRect(),
          view = node?.closest('[role="region"]')?.getBoundingClientRect();
        return box && view && box.height > 0 && box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
      });
    });
  await checkMarker();
  await button("返回书库").click();
  await open(title);
  await button("1:1 对照").click();
  await checkMarker();
  const before = runtime.db.getReadingPosition(doc.id)!;
  assert.equal(before.physicalPage, 9);
  assert.equal(JSON.parse(before.locationJson!).reference, 22);
  let resizeWrites = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/" + doc.id + "/position") && request.method() === "POST") resizeWrites++;
  });
  for (const [width, height] of [
    [900, 570],
    [1400, 820],
    [970, 550],
    [1240, 820],
  ]) {
    const previous = await page.locator('[data-pdf-page="9"] [data-current-citation="22"]').elementHandle();
    await page.setViewportSize({ width, height });
    await page.waitForFunction((node) => !node.isConnected, previous);
    await previous.dispose();
    // Let the new PDF text layer and both scroll observers settle.
    await page.waitForFunction(
      () => document.querySelector('[data-pdf-page="9"]')?.getAttribute("aria-busy") === "false",
    );
    await checkMarker();
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    assert.equal(await page.getByLabel("跳转页码").inputValue(), "9");
    await checkMarker();
  }
  await button("返回书库").click();
  await waitCover();
  await page.waitForTimeout(320);
  assert.deepEqual(
    runtime.db.getReadingPosition(doc.id),
    before,
    "A resize changed the persisted reading position",
  );
  assert.equal(resizeWrites, 0, "A resize alone must not schedule a progress write");
  assert(cancelled >= 10, "Each stalled cover and document read must actually be cancelled");
  assert.deepEqual(failures, []);
  console.log("PDF cancellation, recovery and resize passed.", {
    bytes: data.length,
    transferred,
    cancelled,
  });
} finally {
  await browser.close();
  await server.close();
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

// Eleven pages and a real cross-reference. The unused object between the
// content and xref makes loading the entire file observable in this test.
function fixture() {
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let cursor = 0;
  function add(value: string) {
    const bytes = Buffer.from(value, "ascii");
    parts.push(bytes);
    cursor += bytes.length;
  }
  function object(body: string) {
    offsets.push(cursor);
    add(offsets.length + " 0 obj\n" + body + "\nendobj\n");
  }
  add("%PDF-1.7\n");
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object(
    "<< /Type /Pages /Count 11 /Kids [" +
      Array.from({ length: 11 }, (_, i) => 4 + i * 2 + " 0 R").join(" ") +
      "] >>",
  );
  object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (let i = 1; i <= 11; i++) {
    object(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents " +
        (3 + i * 2) +
        " 0 R >>",
    );
    let content =
      "BT /F1 17 Tf 52 738 Td (" + (i === 9 ? "References" : "Optical experiment " + i) + ") Tj /F1 10 Tf\n";
    for (let j = 0; j < 14; j++) {
      const line =
        i === 9
          ? `[${j + 14}] Example Author. Experiment on optics and the distance of a moving lens. 2026.`
          : `Measurement ${i}.${j + 1}. Compare both lenses under identical lighting conditions. ${i === 2 && j === 5 ? "See [22]." : ""}`;
      content += "0 -43 Td (" + line + ") Tj\n";
    }
    content += "ET\n";
    object("<< /Length " + content.length + " >>\nstream\n" + content + "endstream");
  }
  const size = 4 * 1024 * 1024;
  object("<< /Length " + size + " >>\nstream\n" + "0".repeat(size) + "\nendstream");
  const xref = cursor;
  add("xref\n0 " + (offsets.length + 1) + "\n0000000000 65535 f \n");
  for (const offset of offsets) add(String(offset).padStart(10, "0") + " 00000 n \n");
  add("trailer\n<< /Root 1 0 R /Size " + (offsets.length + 1) + " >>\nstartxref\n" + xref + "\n%%EOF\n");
  return Buffer.concat(parts);
}

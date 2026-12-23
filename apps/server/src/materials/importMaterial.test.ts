import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { createWagentRuntime, type WagentRuntime } from "../runtime.ts";
import { startWagentHttpServer, type WagentHttpServer } from "../httpServer.ts";
import { extractOffice } from "./office.ts";
import { cueTime, htmlDocument, transcriptText } from "./text.ts";

let root: string;
let runtime: WagentRuntime;
let http: WagentHttpServer;
let base: string;
async function start() {
  runtime = createWagentRuntime({
    libraryDir: root,
    modelRouterOptions: { env: {}, binaryLocator: () => null },
  });
  http = await startWagentHttpServer(runtime, { port: 0, webDistDir: null });
  base = http.baseUrl;
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-files-"));
  await start();
});
afterEach(async () => {
  await http.close();
  runtime.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yMKkAAAAASUVORK5CYII=",
  "base64",
);
function form(name: string, body: string | Uint8Array, extra: Record<string, unknown> = {}) {
  const data = new FormData();
  data.set("meta", JSON.stringify({ name, ...extra }));
  data.set("file", new Blob([typeof body === "string" ? body : new Uint8Array(body)]), name);
  return data;
}
function upload(data: FormData, origin = base) {
  return fetch(base + "/api/library/materials", {
    method: "POST",
    headers: { origin },
    body: data,
    signal: AbortSignal.timeout(5000),
  });
}
async function save(data: FormData) {
  const res = await upload(data);
  const value = (await res.json()) as { entry: { id: string } };
  expect(res.status, JSON.stringify(value)).toBe(201);
  return value.entry.id;
}
async function view(id: string) {
  const result = await fetch(base + "/api/library/entries/" + id + "/view");
  return (await result.json()) as {
    entry: { title: string; body: string; revision: number };
    localFiles: {
      folder: { name: string; files: { id: string; name: string }[] };
      images: { url: string }[];
    };
    media: { url: string; cues: { seconds: number; anchor: string }[] };
    paragraphs: { anchor: string }[];
  };
}

it("persists selected relative images within one folder only, restarts and checks cross-site uploads", async () => {
  const group = crypto.randomUUID();
  const data = form("引言.md", "# Introduction\n\n![图](../图.png)\n\n[后文](../后文.md)", {
    folder: { group, name: "章节/引言.md" },
    images: ["图.png"],
  });
  data.set("image-0", new Blob([png]), "图.png");
  expect((await upload(data, "https://example.test")).status).toBe(403);
  const id = await save(data);
  const second = await save(form("后文.md", "## 另一个章节", { folder: { group, name: "后文.md" } }));
  const outside = await save(
    form("后文.md", "## 另一个版本", { folder: { group: crypto.randomUUID(), name: "后文.md" } }),
  );
  await http.close();
  runtime.close();
  await start();
  const value = await view(id);
  expect(value.localFiles.folder.files.map((f) => f.id).sort()).toEqual([id, second].sort());
  const url = value.localFiles.images[0]!.url;
  expect(Buffer.from(await (await fetch(base + url)).arrayBuffer())).toEqual(png);
  expect((await fetch(base + url.replace(id, outside))).status).toBe(404);
  expect((await fetch(base + "/api/library/entries/" + id + "?revision=1", { method: "DELETE" })).ok).toBe(
    true,
  );
  expect((await fetch(base + url)).status).toBe(404);
  expect((await view(second)).localFiles.folder.files).toHaveLength(1);
});

it("rejects directory escapes, mislabeled images and invalid documents without library entries", async () => {
  const bad = form("x.md", "ok", { images: ["../x.png"] });
  bad.set("image-0", new Blob([png]), "x.png");
  expect((await upload(bad)).status).toBe(400);
  const mismatch = form("x.md", "ok", { images: ["x.png"] });
  mismatch.set("image-0", new Blob(["<script>oops</script>"]), "x.png");
  expect((await upload(mismatch)).status).toBe(400);
  expect((await upload(form("test.vtt", "WEBVTT\n\n00:10.000 --> 00:01.000\nwrong"))).status).toBe(400);
  expect(runtime.db.listEntries().items).toHaveLength(0);
  expect(fs.readdirSync(path.join(root, "resources", "tmp"))).toEqual([]);
});

it("reads only static HTML and retains Word headings, illustrations, paragraphs and data tables", async () => {
  const html = await save(
    form(
      "course.html",
      '<title>课程资料</title><h1>问题</h1><p>安全阅读</p><script>bad()</script><iframe src="https://example.org">remote</iframe>',
    ),
  );
  expect((await view(html)).entry).toMatchObject({ title: "课程资料", body: "# 问题\n\n安全阅读" });
  const docx = zipSync({
    "word/document.xml": strToU8(
      '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>课程目录</w:t></w:r></w:p><w:p><w:r><w:t>入门</w:t><a:blip r:embed="rId1"/></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>章节</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>一</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    ),
    "word/_rels/document.xml.rels": strToU8(
      '<Relationships><Relationship Id="rId1" Target="media/pic.png"/></Relationships>',
    ),
    "word/media/pic.png": png,
  });
  const word = await view(await save(form("教材.docx", docx)));
  expect(word.entry.body).toContain("## 课程目录");
  expect(word.entry.body).toContain("| --- |");
  expect(word.entry.body).toContain("![插图](word/media/pic.png)");
  expect(word.localFiles.images).toHaveLength(1);
  expect(htmlDocument("<p>plain</p>").body).toBe("plain");
  await expect(
    extractOffice(Buffer.from(zipSync({ "word/document.xml": strToU8("<!DOCTYPE a><a/>") })), "docx"),
  ).rejects.toThrow("XML");
});

it("uses the order in the PowerPoint presentation, not ZIP order, with actual slide locations", async () => {
  const slides = zipSync({
    "ppt/presentation.xml": strToU8(
      '<p:presentation><p:sldIdLst><p:sldId r:id="a"/><p:sldId r:id="b"/></p:sldIdLst></p:presentation>',
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      '<Relationships><Relationship Id="b" Target="slides/slide1.xml"/><Relationship Id="a" Target="slides/slide2.xml"/></Relationships>',
    ),
    "ppt/slides/slide1.xml": strToU8("<p:sld><a:p><a:t>Second slide</a:t></a:p></p:sld>"),
    "ppt/slides/slide2.xml": strToU8("<p:sld><a:p><a:t>First slide</a:t></a:p></p:sld>"),
  });
  const id = await save(form("讲座.pptx", slides));
  const pages = runtime.db.getEntryPages(id);
  expect(pages[0]?.text).toContain("First slide");
  expect(pages[1]?.text).toContain("Second slide");
  expect(runtime.db.listEntries({ query: "Second slide" }).items[0]?.matchedPages).toContain(2);
});

it("streams a selected media file with ranges, binds time codes to anchors and protects edited captions", async () => {
  const data = form("Lecture.mp4", "abcdefghijklmnop", { transcript: "srt" });
  data.set(
    "transcript",
    "1\n00:00:01,250 --> 00:00:04,500\nFirst sentence\n\n2\n00:00:05,000 --> 00:00:06,250\nSecond line",
  );
  const id = await save(data);
  const doc = await view(id);
  expect(doc.media.cues.map((c) => c.seconds)).toEqual([1.25, 5]);
  expect(doc.media.cues[1]?.anchor).toBe(doc.paragraphs[1]?.anchor);
  const response = await fetch(base + doc.media.url, { headers: { range: "bytes=2-5" } });
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("cdef");
  expect((await fetch(base + doc.media.url, { headers: { range: "bytes=20-" } })).status).toBe(416);
  const change = (bodyText: string) =>
    fetch(base + "/api/library/entries/" + id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: doc.entry.revision, transcript: "vtt", bodyText }),
    });
  expect((await change("WEBVTT\n\n00:00.400 --> 00:02.200\n改编课程")).status).toBe(200);
  expect((await change("WEBVTT\n\n00:00.400 --> 00:02.200\n不应覆盖")).status).toBe(409);
  expect((await view(id)).entry.body).toContain("改编课程");
  expect(cueTime(transcriptText("03:00:00,001 --> 03:00:01,000\nSome text"))).toBe(10800.001);
});

it("keeps folder links and local images in editable copies after the original note is removed", async () => {
  const group = crypto.randomUUID();
  const body = "![图](../图.png)\n\n[另一篇](../二.md)";
  const source = form("一.md", body, { folder: { group, name: "章节/一.md" }, images: ["图.png"] });
  source.set("image-0", new Blob([png]), "图.png");
  const id = await save(source);
  const other = await save(form("二.md", "第二篇", { folder: { group, name: "二.md" } }));
  const response = await fetch(base + "/api/library/import-markdown", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ copyOf: id, title: "另存", body, tags: ["markdown"] }),
  });
  expect(response.status).toBe(201);
  const copy = ((await response.json()) as { entry: { id: string } }).entry.id;
  expect((await fetch(base + "/api/library/entries/" + id, { method: "DELETE" })).ok).toBe(true);
  const local = (await view(copy)).localFiles;
  expect(local.folder.name).toMatch(/^章节\//u);
  expect(local.folder.files).toContainEqual({ id: other, name: "二.md" });
  expect(Buffer.from(await (await fetch(base + local.images[0]!.url)).arrayBuffer())).toEqual(png);
});

it("attaches long transcripts later, then removes obsolete pages and their FTS records on replacement", async () => {
  const id = await save(form("课程.mp4", Buffer.from("0000ftypisom00000000")));
  const patch = (expectedRevision: number, bodyText: string) =>
    fetch(base + "/api/library/entries/" + id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision, transcript: "txt", bodyText }),
    });
  const transcript = "课程的正文片段。\n\n".repeat(28000) + "EndOfLongTranscript";
  expect((await patch(1, transcript)).status).toBe(200);
  expect(runtime.db.getEntryPages(id).at(-1)?.text).toContain("EndOfLongTranscript");
  expect(runtime.db.listEntries({ query: "EndOfLongTranscript" }).items[0]?.id).toBe(id);
  expect((await patch(1, "不应覆盖")).status).toBe(409);
  expect((await patch(2, "新文稿")).status).toBe(200);
  expect(runtime.db.getEntryPages(id)).toEqual([]);
  expect(runtime.db.listEntries({ query: "EndOfLongTranscript" }).total).toBe(0);
  expect(runtime.db.getEntry(id)?.body).toBe("新文稿");
});

it("preserves comparison operators, HTML examples, slide numbers and Word page breaks", async () => {
  expect(
    transcriptText("WEBVTT\n\n00:00.500 --> 00:03.000\nx < 3 且 y > 2，<b>a &lt; b</b> &#x3c; c"),
  ).toContain("x < 3 且 y > 2，a < b < c");
  const html = htmlDocument("<pre><code>for i in range(20):\n    print(i)\n\n\nprint(i &lt; 4)</code></pre>");
  expect(html.body).toContain("for i in range(20):\n    print(i)\n\n\nprint(i < 4)");
  const docx = zipSync({
    "word/document.xml": strToU8(
      '<w:document><w:body><w:p><w:r><w:t>第一</w:t><w:br w:type="page"/><w:t>第二</w:t></w:r></w:p><w:p><w:r><w:lastRenderedPageBreak/><w:t>第三</w:t></w:r></w:p></w:body></w:document>',
    ),
  });
  const id = await save(form("讲义.docx", docx));
  expect(runtime.db.getEntryPages(id).map((p) => p.text)).toEqual(["第一", "第二", "第三"]);
  const doc = await view(id);
  expect(doc.entry.body).toBe("第一\n\n第二\n\n第三");
  expect(doc.entry.revision).toBe(1);
});

it("preserves the complete Markdown source across long edits, revision conflicts and copies", async () => {
  const original = "    literal\n\n# 课程笔记\n\n" + "abc\n".repeat(62001) + "尾部标识\n";
  const id = await save(form("long.md", original));
  const entry = await view(id);
  expect(entry.entry.body).toBe(original);
  const patch = (body: string, expectedRevision: number) =>
    fetch(base + "/api/library/entries/" + id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision, body }),
    });
  const edited = original.replace("尾部标识", "TailAfterEditing");
  expect((await patch(edited, 1)).ok).toBe(true);
  expect((await patch("过期正文", 1)).status).toBe(409);
  expect((await view(id)).entry.body).toBe(edited);
  const c = await fetch(base + "/api/library/import-markdown", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ copyOf: id, tags: ["markdown"], title: "复制", body: edited }),
  });
  expect(c.status).toBe(201);
  expect((await view(((await c.json()) as { entry: { id: string } }).entry.id)).entry.body).toBe(edited);
  expect((await patch("短稿", 2)).ok).toBe(true);
  expect((await view(id)).entry.body).toBe("短稿");
  expect(runtime.db.getEntryPages(id)).toHaveLength(0);
});

it("imports Markdown as a book with categories, supports role switching and streams large PDFs", async () => {
  const mdId = await save(
    form("强化学习手册.md", "# 强化学习手册\n\n第一章 内容。", {
      role: "book",
      tags: ["强化学习", "教材"],
    }),
  );
  expect(runtime.db.getEntry(mdId)?.tags).toEqual(
    expect.arrayContaining(["md", "markdown", "role:book", "强化学习", "教材"]),
  );

  // Switch role via PATCH without touching user categories or structural tags
  const toPaper = await fetch(base + "/api/library/entries/" + mdId, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: 1, role: "paper" }),
  });
  expect(toPaper.status).toBe(200);
  const paperTags = runtime.db.getEntry(mdId)?.tags ?? [];
  expect(paperTags).toContain("role:paper");
  expect(paperTags).not.toContain("role:book");
  expect(paperTags).toEqual(expect.arrayContaining(["markdown", "强化学习", "教材"]));

  // Build an 18 MB PDF (> 16 MB threshold to exercise disk-backed range extraction) and upload as a book
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let cursor = 0;
  const push = (v: string | Buffer) => {
    const b = typeof v === "string" ? Buffer.from(v, "ascii") : v;
    parts.push(b);
    cursor += b.length;
  };
  const obj = (body: string | Buffer) => {
    offsets.push(cursor);
    push(`${offsets.length} 0 obj\n`);
    push(body);
    push("\nendobj\n");
  };
  push("%PDF-1.7\n");
  obj("<< /Type /Catalog /Pages 2 0 R >>");
  obj("<< /Type /Pages /Count 1 /Kids [4 0 R] >>");
  obj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  obj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>");
  const textStream = "BT /F1 12 Tf 50 750 Td (Large Textbook Chapter 1) Tj ET\n";
  obj(`<< /Length ${textStream.length} >>\nstream\n${textStream}endstream`);
  const padSize = 18 * 1024 * 1024;
  obj(Buffer.concat([Buffer.from(`<< /Length ${padSize} >>\nstream\n`), Buffer.alloc(padSize, 0x20), Buffer.from("\nendstream")]));
  const xref = cursor;
  push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets) push(`${String(offset).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Root 1 0 R /Size ${offsets.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`);
  const largePdf = Buffer.concat(parts);

  const uploadRes = await fetch(
    `${base}/api/library/upload-pdf?filename=${encodeURIComponent("大部头教材.pdf")}&role=book&tag=${encodeURIComponent("教材")}`,
    {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: largePdf,
    },
  );
  expect(uploadRes.status).toBe(201);
  const uploaded = ((await uploadRes.json()) as { entry: { id: string; tags: string[]; pageCount: number } }).entry;
  expect(uploaded.pageCount).toBe(1);
  expect(uploaded.tags).toContain("role:book");
  expect(uploaded.tags).toContain("教材");
  expect(uploaded.tags).not.toContain("paper");

  const headRes = await fetch(`${base}/api/library/entries/${uploaded.id}/pdf`, { method: "HEAD" });
  expect(headRes.status).toBe(200);
  expect(Number(headRes.headers.get("content-length"))).toBe(largePdf.length);

  const rangeRes = await fetch(`${base}/api/library/entries/${uploaded.id}/pdf`, {
    headers: { range: "bytes=0-15" },
  });
  expect(rangeRes.status).toBe(206);
  expect(await rangeRes.text()).toContain("%PDF-1.7");
});

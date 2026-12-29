import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ModelRouter, ModelUnavailableError, type CliSpawner } from "@wagent/model-router";
import { buildMinimalEpubBuffer, openLibraryDatabase } from "@wagent/research-library/server";
import { extractReferences } from "@wagent/research-library/reader";
import { ReadingEngine, resolveReadingBlocks } from "./readingEngine.ts";

function openReading(libraryDir: string, spawner: CliSpawner) {
  const db = openLibraryDatabase({ dbPath: path.join(libraryDir, "library.sqlite") });
  const router = new ModelRouter({
    config: { failoverOrder: ["agy"] },
    env: {},
    binaryLocator: (name) => (name === "agy" ? "/test/agy" : null),
    spawner,
  });
  const reading = new ReadingEngine({ libraryDir, db, modelRouter: router });
  return {
    db,
    reading,
    router,
    close() {
      reading.close();
      db.close();
    },
  };
}

const translate: CliSpawner = async (input) => {
  const rows = JSON.parse(input.stdinText!.split("\n").at(-1)!) as Array<{ idx: number }>;
  return {
    stdout: JSON.stringify({ translations: rows.map(({ idx }) => ({ idx, translation: "译文" + idx })) }),
    stderr: "",
    exitCode: 0,
  };
};

describe("shared reader and relay paragraph matching", () => {
  it("keeps PDF chart labels with trailing text and skips only unannotated numeric rows", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const entry = db.saveEntry({ kind: "pdf", title: "Measurements", pageCount: 1 });
      const axis = "0.125".repeat(20) + " tokens per second";
      const label = "0.1234567890123456 0.123456789012345 seconds";
      const saved = "10.20.30.";
      const kept = [axis, label, "12..34", "12 .34", "2. Methods"];
      const text = ["123", "12.34.56.", "101.\t20.5", "123\n456", saved, ...kept].join("\n\n");
      const pages = [{ physicalPage: 1, text }];
      expect(resolveReadingBlocks(entry, pages, []).blocks.map((b) => b.text)).toEqual(kept);
      const note = db.upsertReadingParagraph({
        entryId: entry.id, physicalPage: 1, anchor: "saved-numeric-row", quote: saved, note: "刻度",
      });
      const { blocks } = resolveReadingBlocks(entry, pages, [note]);
      expect(blocks.map((b) => b.text)).toEqual([saved, ...kept]);
      expect(blocks[0]?.stored?.note).toBe("刻度");
    } finally {
      db.close();
    }
  });

  it("reserves an exact match before consuming a repeated chapter quote, and never reuses one record", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const entry = db.saveEntry({ kind: "epub", title: "Repeated passages", pageCount: 3 });
      const quote = "An identical statement appears in different places.";
      const pages = [
        { physicalPage: 1, text: [quote, quote, quote].join("\n\n") },
        { physicalPage: 2, text: quote },
        { physicalPage: 3, text: quote },
      ];
      const second = resolveReadingBlocks(entry, pages, []).blocks[1]!;
      const exact = db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: second.anchor,
        quote,
        analysisPatch: { translation: "只属于第二段", edited: true },
      });
      const fallback = db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: "old-anchor",
        quote: quote.replace("statement appears", "statement \n  appears"),
        analysisPatch: { translation: "只使用一次" },
      });
      const another = db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 3,
        anchor: "old-anchor",
        quote,
        analysisPatch: { translation: "仅第三章" },
      });
      const only = resolveReadingBlocks(entry, pages, [exact]);
      expect(only.blocks.map((b) => b.stored)).toEqual([undefined, exact, undefined, undefined, undefined]);
      for (const records of [
        [exact, fallback, another],
        [another, fallback, exact],
      ]) {
        const { blocks, used } = resolveReadingBlocks(entry, pages, records);
        expect(blocks.map((b) => b.stored)).toEqual([fallback, exact, undefined, undefined, another]);
        expect(used.size).toBe(3);
        expect(new Set(blocks.map((b) => b.physicalPage + ":" + b.anchor)).size).toBe(5);
      }
    } finally {
      db.close();
    }
  });

  it("does not expose or overwrite hidden or merged records by original anchor or quote", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const entry = db.saveEntry({ kind: "pdf", title: "Merged annotations" });
      const pages = [{ physicalPage: 1, text: "First paragraph.\n\nSecond paragraph." }];
      const original = resolveReadingBlocks(entry, pages, []).blocks;
      const records = original.flatMap((block, index) =>
        [block.anchor, "old-" + index].map((anchor) =>
          db.upsertReadingParagraph({
            entryId: entry.id,
            physicalPage: 1,
            anchor,
            quote: block.text,
            hidden: index === 0,
            mergedInto: index === 1 ? "merge-target" : null,
            analysisPatch: { translation: "不可重用的历史译文", edited: true },
          }),
        ),
      );
      const { blocks, used } = resolveReadingBlocks(entry, pages, records);
      expect(used.size).toBe(0);
      expect(blocks.map((b) => b.stored)).toEqual([undefined, undefined]);
      expect(blocks.every((b) => !records.some((p) => p.anchor === b.anchor))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("leaves a manual whole-page PDF translation intact and finds the first free segment anchor", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const entry = db.saveEntry({ kind: "pdf", title: "Reflowed pages" });
      const first = "Shared first 160 characters. ".repeat(7) + "End of paragraph.";
      const rest = "The remainder of the old page.";
      const pages = [{ physicalPage: 1, text: first + "\n\n" + rest }];
      const base = resolveReadingBlocks(entry, pages, []).blocks[0]!.anchor;
      const save = (anchor: string, quote: string, translation: string) =>
        db.upsertReadingParagraph({
          entryId: entry.id,
          physicalPage: 1,
          anchor,
          quote,
          analysisPatch: { translation, edited: true },
        });
      const whole = save(base, first + " " + rest, "整页人工译文");
      const oldSegment = save(base + "-segment", first.slice(0, 170) + "Other ending.", "旧版段落手改译文");
      const before = resolveReadingBlocks(entry, pages, [whole, oldSegment]);
      expect(before.used.size).toBe(0);
      expect(before.blocks[0]).toMatchObject({ anchor: base + "-segment-2", text: first });
      expect(before.blocks[0]!.stored).toBeUndefined();
      const current = save(before.blocks[0]!.anchor, first, "新段落的人工译文");
      const after = resolveReadingBlocks(entry, pages, [whole, oldSegment, current]);
      expect(after.blocks[0]!.anchor).toBe(current.anchor);
      expect(after.blocks[0]!.stored).toEqual(current);
      expect([...after.used]).toEqual([current]);
      expect(db.getReadingState(entry.id).paragraphs).toEqual([whole, oldSegment, current]);
    } finally {
      db.close();
    }
  });
});

describe("DeepRead document processing", () => {
  it("keeps all EPUB chapters, navigates same-page headings and grounds answers in distant passages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-reading-"));
    let prompt = "";
    const runtime = openReading(dir, async (input) => {
      prompt = input.stdinText!;
      const text = "该段落说明了具体结果 (p.47)。";
      input.onAssistantChunk?.(text);
      return { stdout: text, stderr: "", exitCode: 0 };
    });
    try {
      const buffer = buildMinimalEpubBuffer({
        title: "A book",
        chapters: Array.from({ length: 52 }, (_, index) => ({
          title: "Chapter " + (index + 1),
          html:
            "<p>" +
            (index === 46 ? "SPECIALTOKEN sustained 42 hours. " : "") +
            "Chapter findings and results from our reproducibility experiment. ".repeat(12) +
            "</p>",
        })),
      });
      const item = await runtime.reading.ingestEpubBuffer({ buffer, autoPretranslate: false });
      expect(item.pageCount).toBe(52);
      runtime.db.setReadingPosition(item.id, 47, JSON.stringify({ anchor: "p47" }));
      const view = runtime.reading.getDocumentView(item.id)!;
      expect(view.locationJson).toBe('{"anchor":"p47"}');
      expect(view.paragraphs.at(-1)?.physicalPage).toBe(52);
      expect(view.hasPdf).toBe(false);
      const answer = await runtime.reading.streamPaperQuestion({
        entryId: item.id,
        question: "第47页 SPECIALTOKEN 有什么结果？",
        onDelta: () => {},
      });
      expect(prompt).toContain("SPECIALTOKEN sustained 42 hours");
      expect(answer.sources.some((source) => source.physicalPage === 47)).toBe(true);
      expect(runtime.reading.getDocumentView(item.id)?.questions[0]?.answer).toBe(answer.text);
      const note = runtime.db.saveEntry({
        kind: "note",
        title: "Sections",
        body: "# Heading A\n\nImportant text one.\n\n## Heading B\n\nImportant text two.",
      });
      expect(runtime.reading.getDocumentView(note.id)?.sections.map((s) => s.startParagraph)).toEqual([
        0, 2,
      ]);
    } finally {
      runtime.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes every EPUB retrieval pass to the requested section, with separate quote and history context", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-chapter-scope-"));
    const spawner = vi.fn(translate);
    const { db, reading, router, close } = openReading(dir, spawner);
    let answer = "观测持续了 32 天，见《实验记录》（目录第 2 节）。另见目录第 1 节。";
    const chat = vi.spyOn(router, "streamChat").mockImplementation(async (input) => {
      input.onDelta?.(answer);
      return { text: answer, model: "mock", provider: "agy", durationMs: 0, attempts: [] };
    });
    try {
      const picture = "![图](epub-asset://OPS/private-figure(1).jpg)";
      const titles = ["未选章节", "实验记录", "后续研究"];
      const chapters = [
        "FIRSTPRIVATE 里也提到实验记录。",
        ["观测持续了 32 天。", picture, "## 不作为引文的小标题", "这是本节第二段。", "图 2.1"].join("\n\n"),
        "LASTPRIVATE 给出了后续实验记录。",
      ].map((text, i) => ({
        text,
        title: titles[i]!,
        cfi: "cfi" + i,
        chapterIndex: i + 1,
        href: "ch" + i + ".html",
      }));
      const entry = db.saveEntry({
        kind: "epub",
        title: "研究手册",
        body: "WHOLEBOOKBODY",
        note: "WHOLEBOOKNOTE",
        pageCount: 3,
        chapters,
        pages: chapters.map((ch) => ({
          physicalPage: ch.chapterIndex,
          text: "# " + ch.title + "\n\n" + ch.text,
          extractionStatus: "ok",
        })),
      });
      const question = "原文的观测持续了多久？";
      const result = await reading.streamPaperQuestion({
        entryId: entry.id,
        chapterPage: 2,
        question,
        onDelta: () => {},
        selectedQuote: "我选的文字 " + picture,
        history: [
          { role: "user", content: "先前的提问" },
          {
            role: "assistant",
            content: "先前的回答 /api/library/entries/item/epub-image?path=private-path.jpg",
          },
        ],
      });
      const messages = chat.mock.calls[0]![0].messages;
      const serialized = JSON.stringify(messages);
      expect(serialized).not.toMatch(
        /FIRSTPRIVATE|LASTPRIVATE|WHOLEBOOK|未选章节|后续研究|private-|epub-asset|epub-image/u,
      );
      expect(messages[0]!.content).toContain("目录第 N 节");
      expect(messages[0]!.content).toContain("专业背景知识");
      expect(messages[0]!.content).not.toContain("仅依据所给文献材料作答");
      expect(messages[0]!.content).not.toContain("仅用本节 excerpts 作为证据");
      expect(messages.at(-1)).toEqual({ role: "user", content: question });
      expect(messages.at(-2)?.content).toContain("先前的回答");
      expect(messages.at(-3)?.content).toBe("先前的提问");
      const context = JSON.parse(messages[1]!.content.split("\n").at(-1)!);
      expect(context).toMatchObject({ selected: "我选的文字", chapterPage: 2, chapterTitle: "实验记录" });
      expect(context.excerpts).toHaveLength(2);
      expect(context.excerpts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ page: 2, chapterTitle: "实验记录", original: "观测持续了 32 天。" }),
          expect.objectContaining({ page: 2, original: "这是本节第二段。" }),
        ]),
      );
      expect(result.sources).toMatchObject([
        { physicalPage: 2, chapterTitle: "实验记录", quote: "观测持续了 32 天。" },
      ]);
      expect(db.getReadingState(entry.id).questions[0]).toMatchObject({
        physicalPage: 2,
        question,
        answer,
      });

      answer = "见《后续研究》。";
      const global = await reading.askPaper({ entryId: entry.id, question: "LASTPRIVATE 指什么？" });
      const all = JSON.stringify(chat.mock.calls[1]![0].messages);
      expect(all).toContain("LASTPRIVATE");
      expect(all).toContain("FIRSTPRIVATE");
      expect(all).not.toMatch(/private-figure|epub-asset/u);
      expect(global.sources).toMatchObject([{ physicalPage: 3, chapterTitle: "后续研究" }]);

      answer = "材料不足，无法确定。";
      await reading.streamPaperQuestion({
        entryId: entry.id,
        question: "没有依据的问题",
        chapterPage: 3,
        onDelta: () => {},
      });
      expect(
        db.getReadingState(entry.id).questions.find((q) => q.question === "没有依据的问题")?.physicalPage,
      ).toBe(3);
      expect(spawner).not.toHaveBeenCalled();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing, invalid and illustration-only sections without sending a model request", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-chapter-invalid-"));
    const spawner = vi.fn(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const book = db.saveEntry({
        kind: "epub",
        title: "Test",
        pageCount: 3,
        pages: [
          { physicalPage: 1, text: "# Intro\n\nActual body.", extractionStatus: "ok" },
          {
            physicalPage: 3,
            text: "# Illustration\n\n![](epub-asset://images/image.png)",
            extractionStatus: "ok",
          },
        ],
      });
      for (const chapterPage of [0, -1, 1.5, NaN, 2, 3, 4]) {
        await expect(
          reading.askPaper({ entryId: book.id, chapterPage, question: "What happened?" }),
        ).rejects.toMatchObject({ code: "validation", field: "chapterPage" });
      }
      const note = db.saveEntry({ kind: "note", title: "Test", body: "Not a book" });
      await expect(
        reading.askPaper({ entryId: note.id, question: "Title?", chapterPage: 1 }),
      ).rejects.toMatchObject({ code: "validation", field: "chapterPage" });
      expect(spawner).not.toHaveBeenCalled();
      expect(db.getReadingState(book.id).questions).toHaveLength(0);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers questions on scanned PDFs without extracted text using currentPage context", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-scan-ask-"));
    const spawner = vi.fn(translate);
    const { db, router, reading, close } = openReading(dir, spawner);
    try {
      const scanPdf = db.saveEntry({
        kind: "pdf",
        title: "视觉SLAM十四讲",
        pageCount: 419,
        pages: [
          { physicalPage: 1, text: "", extractionStatus: "empty_scan" },
          { physicalPage: 41, text: "", extractionStatus: "empty_scan" },
        ],
      });
      const prompts: Array<{ system: string; user: string }> = [];
      const chat = vi.spyOn(router, "streamChat").mockImplementation(async (input) => {
        prompts.push({
          system: input.messages.find((m) => m.role === "system")?.content ?? "",
          user: input.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n"),
        });
        const text = "FPGA 是现场可编程门阵列，常用于双目相机等实时视差计算加速。";
        input.onDelta?.(text);
        return { text, provider: "claude", model: "test", durationMs: 5, attempts: [] };
      });
      let streamed = "";
      const answer = await reading.streamPaperQuestion({
        entryId: scanPdf.id,
        currentPage: 41,
        question: "FPGA是什么",
        onDelta: (delta) => {
          streamed += delta;
        },
      });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(streamed).toContain("FPGA");
      expect(answer.text).toContain("FPGA");
      expect(prompts[0]?.system).toContain("第 41 页");
      expect(prompts[0]?.user).toContain("视觉SLAM十四讲");
      expect(db.getReadingState(scanPdf.id).questions[0]?.physicalPage).toBe(41);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes standalone EPUB formulas in Q&A excerpts and keeps follow-up topic context", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-epub-formula-ask-"));
    const spawner = vi.fn(translate);
    const { db, router, reading, close } = openReading(dir, spawner);
    try {
      const book = db.saveEntry({
        kind: "epub",
        title: "数学基础",
        pageCount: 1,
        chapters: [
          {
            chapterIndex: 1,
            cfi: "cfi1",
            href: "ch1.html",
            title: "21.1 向量、夹角与投影",
            text: "本节讨论 Cauchy-Schwarz 不等式。\n\n$$|\\mathbf{u}\\cdot\\mathbf{v}| \\le \\|\\mathbf{u}\\|\\|\\mathbf{v}\\|$$",
          },
        ],
        pages: [
          {
            physicalPage: 1,
            text: "# 21.1 向量、夹角与投影\n\n本节讨论 Cauchy-Schwarz 不等式。\n\n$$|\\mathbf{u}\\cdot\\mathbf{v}| \\le \\|\\mathbf{u}\\|\\|\\mathbf{v}\\|$$",
            extractionStatus: "ok",
          },
        ],
      });
      const chat = vi.spyOn(router, "streamChat").mockResolvedValue({
        text: "柯西-施瓦茨不等式（Cauchy-Schwarz 不等式）。",
        provider: "claude",
        model: "test",
        durationMs: 5,
        attempts: [],
      });
      await reading.askPaper({
        entryId: book.id,
        chapterPage: 1,
        question: "这个中文术语是什么",
        history: [{ role: "user", content: "解释一下 Cauchy-Schwarz 不等式" }],
      });
      const context = JSON.parse(chat.mock.calls[0]![0].messages[1]!.content.split("\n").at(-1)!);
      expect(context.excerpts.some((e: { original: string }) => e.original.includes("\\mathbf{u}"))).toBe(
        true,
      );
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("protects concurrent annotations and manual corrections while a translation is in flight", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-edit-"));
    let accept: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const spawner = vi.fn<CliSpawner>(async (input) => {
      await gate;
      return translate(input);
    });
    const { reading, db, close } = openReading(dir, spawner);
    try {
      const entry = db.saveEntry({
        kind: "note",
        title: "Test",
        body: "A sentence for the reader to improve.",
      });
      const paragraph = reading.getDocumentView(entry.id)!.paragraphs[0]!;
      const first = reading.pretranslateEntry(entry.id);
      const second = reading.pretranslateEntry(entry.id);
      await vi.waitFor(() => expect(spawner).toHaveBeenCalledTimes(1));
      reading.saveManualTranslation({
        entryId: entry.id,
        anchor: paragraph.anchor,
        physicalPage: 1,
        quote: paragraph.original,
        marked: true,
        highlighted: true,
        note: "原始笔记",
        translation: "我的人工译文",
      });
      accept();
      await Promise.all([first, second]);
      const checked = reading.getDocumentView(entry.id)!.paragraphs[0]!;
      expect(checked).toMatchObject({
        edited: true,
        translation: "我的人工译文",
        marked: true,
        highlighted: true,
        note: "原始笔记",
      });
    } finally {
      accept();
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes pending work after restart, claims it once and reuses hashes within and across entries", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-resume-"));
    const spawner = vi.fn<CliSpawner>(translate);
    const first = openReading(dir, spawner);
    const other = openReading(dir, spawner);
    let resumed: ReturnType<typeof openReading> | undefined;
    try {
      first.reading.setBackgroundPaused(true);
      const buffer = buildMinimalEpubBuffer({
        title: "Reprinted essay",
        chapters: [
          { title: "Study", html: "<p>A repeated observation.</p><p>A repeated observation.</p>" },
        ],
      });
      const entry = await first.reading.ingestEpubBuffer({ buffer });
      expect(first.reading.getBackgroundStatus().queued).toBe(1);
      other.reading.restoreBackgroundJobs();
      expect(other.reading.getBackgroundStatus()).toMatchObject({ queued: 0, running: false });
      expect(spawner).not.toHaveBeenCalled();
      first.close();
      resumed = openReading(dir, spawner);
      resumed.reading.restoreBackgroundJobs();
      await vi.waitFor(() => expect(resumed!.reading.getBackgroundStatus().completed).toBe(1));
      const firstView = resumed.reading.getDocumentView(entry.id)!;
      expect(firstView.translatedCount).toBeGreaterThan(0);
      expect(firstView.translatedCount).toBe(firstView.translatableCount);
      const second = await resumed.reading.ingestEpubBuffer({ buffer, autoPretranslate: false });
      await resumed.reading.pretranslateEntry(second.id);
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(resumed.reading.getDocumentView(second.id)?.translatedCount).toBe(firstView.translatedCount);
      resumed.db.setReadingPreference("jobs:paused", "true");
      resumed.db.setReadingPreference("intel:cache", "true");
      resumed.db.setReadingPreference("sync:fingerprint", "true");
      resumed.db.setReadingPreference("theme", '"light"');
      expect(resumed.db.getReadingState(entry.id).preferences).toEqual({ theme: '"light"' });
    } finally {
      other.close();
      resumed?.close();
      first.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles fragmented PDF references, numbers in one line and stops at the appendix", () => {
    const refs = extractReferences([
      {
        physicalPage: 3,
        text: "## References\n[1] A. Author. An original title. 2024. [2] Other Researcher. Another article.",
      },
      {
        physicalPage: 4,
        text: "Proceedings 2025.\n\n[3] Final Author. A third study. 2026.\n# Appendix\nNot a citation.",
      },
    ]);
    expect(refs.map((ref) => ref.index)).toEqual([1, 2, 3]);
    expect(refs[1]).toMatchObject({ physicalPage: 3, year: "2025" });
    expect(refs[2]!.rawText).not.toContain("Appendix");
  });

  it("splits malformed batches, retries missing rows and continues past one untranslatable paragraph", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-batch-"));
    let repaired = false;
    let calls = 0;
    const { db, reading, close } = openReading(dir, async (input) => {
      calls++;
      const prompt = input.stdinText!;
      const output = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
      if (!prompt.includes('"translations"')) {
        return output(prompt.includes("unsupported") && !repaired ? "no valid translation" : "单段译文");
      }
      const rows = JSON.parse(prompt.split("\n").at(-1)!) as Array<{ idx: number; text: string }>;
      if (calls === 1) return output('{"translations":');
      if (calls === 2) return output('{"translations":[]}');
      return output(
        JSON.stringify({
          translations: rows
            .filter((row) => repaired || !row.text.includes("unsupported"))
            .map((row) => ({
              idx: String(row.idx),
              translation: "有效译文：" + row.text.split(" ").at(-1),
            })),
        }),
      );
    });
    try {
      const body = Array.from(
        { length: 23 },
        (_, i) => "This is " + (i === 9 ? "unsupported" : "valid") + " paragraph " + i,
      ).join("\n\n");
      const item = db.saveEntry({
        kind: "web",
        title: "Demo",
        body,
        url: "https://example.org/articles/demo",
      });
      await expect(reading.pretranslateEntry(item.id)).rejects.toThrow("1 段需重试");
      const partial = reading.getDocumentView(item.id)!;
      expect(partial.translatedCount).toBe(22);
      expect(reading.intelTranslation(item.id)).toEqual({ translated: 22, total: 23, complete: false });
      expect(partial.paragraphs.at(-1)?.translation).toContain("22");
      repaired = true;
      const before = calls;
      expect((await reading.pretranslateEntry(item.id)).translatedCount).toBe(23);
      expect(reading.intelTranslation(item.id)).toEqual({ translated: 23, total: 23, complete: true });
      expect(calls).toBe(before + 1);
      expect(reading.getDocumentView(item.id)?.translationError).toBeNull();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops on provider outages and keeps formulas and numeric rows out of the translation queue", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-errors-"));
    const spawner = vi.fn<CliSpawner>(async () => ({ stdout: "", stderr: "quota exceeded", exitCode: 1 }));
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const prose = Array.from({ length: 32 }, (_, index) => "A valid prose passage " + index).join("\n\n");
      const body = [
        "\\setthemecolor 19365b",
        "## Study",
        "† 10.3 6.0 10.7 9.0 + ADM-4B 20.3",
        "L DPO = − log σ ( β [ log πθ( ˆa t | s t) πref ( ˆa t | s t)",
        "$$" + "\\nu ".repeat(12) + "$$",
        prose,
      ].join("\n\n");
      const item = db.saveEntry({
        kind: "web",
        title: "Study",
        body,
        url: "https://arxiv.org/abs/2501.12345",
      });
      const view = reading.getDocumentView(item.id)!;
      expect(view.translationError).toBeNull();
      expect(view.translatableCount).toBe(32);
      expect(view.paragraphs[0]!.original).toBe("Study");
      expect(view.paragraphs.some((p) => p.original.includes("\\nu"))).toBe(true);
      await expect(reading.pretranslateEntry(item.id)).rejects.toThrow("额度");
      expect(spawner).toHaveBeenCalledTimes(1);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers malformed margin cards, keeps manual translations, and checks source quotations", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-cards-"));
    let cardCalls = 0;
    const { db, reading, close } = openReading(dir, async (input) => {
      const prompt = input.stdinText!;
      const output = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: "", exitCode: 0 });
      if (prompt.includes("skim5"))
        return output({
          skim5: { problem: "论文主旨" },
          quiz5: [
            { question: "来源", answer: "第一段", physicalPage: 1, quote: "A sample observation" },
            { question: "错误页码", answer: "无", physicalPage: 9000, quote: "Invented quote" },
          ],
        });
      if (++cardCalls === 1) return output({ cards: [] });
      const rows = JSON.parse(prompt.split("\n").at(-1)!) as Array<{ idx: number }>;
      return output({
        cards: rows.map(({ idx }) => ({
          idx: String(idx),
          summary: "学术摘要",
          explanation: "简明讲解",
          translation: "模型翻译",
        })),
      });
    });
    try {
      const item = db.saveEntry({
        kind: "note",
        title: "Data",
        body: Array.from({ length: 7 }, (_, i) => "A sample observation " + i + ".").join("\n\n"),
      });
      const para = reading.getDocumentView(item.id)!.paragraphs[0]!;
      reading.saveManualTranslation({
        entryId: item.id,
        anchor: para.anchor,
        quote: para.original,
        physicalPage: 1,
        translation: "人工翻译",
        note: "术语勘误",
        highlighted: true,
      });
      const result = await reading.analyzeDeepRead(item.id);
      expect(result.quizCount).toBe(1);
      expect(result.analyzedParagraphs).toBe(7);
      expect(reading.getDocumentView(item.id)!.paragraphs[0]).toMatchObject({
        edited: true,
        translation: "人工翻译",
        summary: "学术摘要",
        note: "术语勘误",
        highlighted: true,
      });
      expect(db.listEntries({ query: "术语勘误" }).items[0]?.matchedPages).toEqual([1]);
      expect(db.listEntries({ query: "人工翻译" }).items[0]?.id).toBe(item.id);
      expect(db.getReadingNotesForMcp({ id: item.id, includeCards: false }).totalItems).toBe(1);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents a page-level legacy translation attaching to the first reflowed paragraph", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-legacy-"));
    const { db, reading, close } = openReading(dir, translate);
    try {
      const body =
        "Page introduction with a long common opening sentence. ".repeat(4) +
        "\n\nAnother short explanation.";
      const entry = db.saveEntry({
        kind: "pdf",
        title: "Legacy PDF",
        pages: [{ physicalPage: 1, text: body, extractionStatus: "ok" }],
      });
      db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: "old-page",
        quote: body,
        analysisJson: JSON.stringify({ translation: "整页旧译文" }),
      });
      const view = reading.getDocumentView(entry.id)!;
      expect(view.paragraphs[0]?.translation).toBe("");
      expect(view.legacyPageTranslations[0]?.translation).toBe("整页旧译文");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains named headings, isolated equations and structured citations without retrying them as failed prose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-citations-"));
    const spawner = vi.fn(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const chunks = [
        "References",
        "[1] Anna Doe, Li Chen, and Joe Jones.",
        "A study of weighted observations. Proceedings of the Workshop, 2024.",
        "[2] Cedric Jones and Emily Sun. On the limits of representation. Journal of Observation 32, 2023.",
        "# Appendix",
        "B.8 OSWorld-V2",
        "v t = exp (λ sign (A t)u t),",
        "When the value v = exp(u) grows, the weight of an observation rises.",
      ];
      const item = db.saveEntry({
        kind: "pdf",
        title: "Observations",
        pageCount: 1,
        pages: [{ physicalPage: 1, text: chunks.join("\n\n"), extractionStatus: "ok" }],
      });
      const view = reading.getDocumentView(item.id)!;
      expect(view.references).toHaveLength(2);
      expect(view.references[1]).toMatchObject({ title: "On the limits of representation", year: "2023" });
      expect(view.paragraphs[1]).toMatchObject({ original: chunks[1], translatable: false });
      expect(view.paragraphs[3]).toMatchObject({ original: chunks[3], translatable: false });
      expect(view.paragraphs[5]).toMatchObject({ kind: "heading", translatable: false });
      expect(view.paragraphs[6]).toMatchObject({ kind: "formula", translatable: false });
      expect(view.paragraphs.filter((p) => p.translatable).map((p) => p.original)).toEqual([
        chunks[2],
        chunks[7],
      ]);
      await reading.pretranslateEntry(item.id);
      await reading.pretranslateEntry(item.id);
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(reading.getDocumentView(item.id)).toMatchObject({ translatableCount: 2, translatedCount: 2 });
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a complete PDF byline before chart cleanup, preserving caption, table and annotation anchors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-byline-"));
    const spawner = vi.fn(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const raw = [
        "# Learning Across Environments",
        "# Lena Park",
        "1,2,∗ Tomas Ortiz 2,∗ Zoë Varga 2",
        "Lin Zhu 2 Paolo de Luca 1 Marie-Anne Hill 2,4",
        "1 ABC 2 XYZ 3 CS:AI 4 Example University",
        "∗Equal contribution",
        "Axis label",
        "Task A",
        "Task B",
        "12 23 34 45",
        "35.7% ± 0.3",
        "Figure 1. Comparison across tasks.",
        "## Abstract",
        "We examine a new problem.",
        "## 1. Introduction",
        "A new evaluation is presented.",
      ];
      const item = db.saveEntry({
        title: "Research",
        kind: "pdf",
        pageCount: 2,
        pages: [
          { physicalPage: 1, extractionStatus: "ok", text: raw.join("\n\n") },
          {
            physicalPage: 2,
            extractionStatus: "ok",
            text: "## 2. Methods\n\nTable 2. Results.\n\nRow A 2.3 1.1",
          },
        ],
      });
      const view = reading.getDocumentView(item.id)!;
      expect(view.authors).toEqual([
        "Lena Park",
        "Tomas Ortiz",
        "Zoë Varga",
        "Lin Zhu",
        "Paolo de Luca",
        "Marie-Anne Hill",
      ]);
      expect(view.sections.map((s) => s.title)).toEqual([
        "Learning Across Environments",
        "Abstract",
        "1. Introduction",
        "2. Methods",
      ]);
      for (const section of view.sections)
        expect(view.paragraphs[section.startParagraph]?.original).toBe(section.title);
      const { createHash } = await import("node:crypto");
      const hash = (text: string) =>
        createHash("sha256")
          .update("1:" + text)
          .digest("hex")
          .slice(0, 10);
      const name = view.paragraphs[1]!;
      expect(name).toMatchObject({
        original: "Lena Park",
        kind: "paragraph",
        isAuthor: true,
        translatable: false,
        anchor: "p1-1-" + hash("# Lena Park"),
        section: "Learning Across Environments",
      });
      expect(view.paragraphs[2]).toMatchObject({
        original: raw[11],
        anchor: "p1-2-" + hash(raw[11]!),
        section: "Learning Across Environments",
      });
      expect(view.figures.map((f) => f.paragraphKey)).toEqual(["1:3", "2:9"]);
      db.upsertReadingQuestion({
        entryId: item.id,
        physicalPage: 1,
        anchor: name.anchor,
        question: "Affiliation?",
      });
      expect(reading.getDocumentView(item.id)!.paragraphs[1]!.isAuthor).toBe(false);
      db.upsertReadingParagraph({
        entryId: item.id,
        physicalPage: 1,
        anchor: name.anchor,
        quote: name.original,
        note: "My annotation",
        highlighted: true,
        marked: true,
        analysisPatch: { edited: true, translation: "用户的译文" },
      });
      const updated = reading.getDocumentView(item.id)!;
      expect(updated.paragraphs[1]).toMatchObject({
        anchor: name.anchor,
        marked: true,
        highlighted: true,
        edited: true,
        translation: "用户的译文",
        note: "My annotation",
        translatable: false,
        isAuthor: false,
      });
      expect(updated.paragraphs.map((p) => p.anchor)).toEqual(view.paragraphs.map((p) => p.anchor));
      expect(updated.figures).toEqual(view.figures);
      expect(spawner).not.toHaveBeenCalled();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("presents a wrapped paper title, superscripts and affiliations without touching stored blocks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-title-layout-"));
    const spawner = vi.fn(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const rows = [
        "# An Evaluation of Visual Reasoning through Data Selection",
        "# and Memory Allocation",
        "## Maya Torres",
        "1 Sam Chen 2 Karim Lee 3 Robin Hu 4 Helen Gao 1",
        "## 1 Central University 2 North University",
        "3 East University 4 NIT (Boston)",
        "Project Website | Code Repository",
        "## Abstract",
        "We investigate how data selection affects a reasoning model.",
        "## 1. Introduction",
        "Our method addresses the following open questions.",
        "Figure 1. Memory allocation across model variants.",
      ];
      const pages = [
        { physicalPage: 1, extractionStatus: "ok" as const, text: rows.join("\n\n") },
        { physicalPage: 2, extractionStatus: "ok" as const, text: "# and Memory Allocation\n\n## 2 Methods" },
      ];
      const item = db.saveEntry({ title: "视觉推理研究", kind: "pdf", pageCount: 2, pages });
      const raw = resolveReadingBlocks(item, pages, []).blocks;
      expect(raw[3]?.kind).toBe("heading");
      const title = "An Evaluation of Visual Reasoning through Data Selection and Memory Allocation";
      const view = reading.getDocumentView(item.id)!;
      expect(view.authors).toEqual(["Maya Torres", "Sam Chen", "Karim Lee", "Robin Hu", "Helen Gao"]);
      expect(view.sections.map((s) => [s.title, s.startParagraph])).toEqual([
        [title, 0], ["Abstract", 7], ["1. Introduction", 9], ["and Memory Allocation", 12], ["2 Methods", 13],
      ]);
      expect(view.paragraphs.slice(0, 7).map((p) => p.frontMatter)).toEqual([
        "title", "title-part", undefined, undefined, "affiliation", "affiliation", "resources",
      ]);
      expect(view.paragraphs.slice(0, 7).every((p) => p.section === title)).toBe(true);
      expect(view.paragraphs.filter((p) => p.isAuthor).map((p) => p.index)).toEqual([2, 3]);
      expect(view.figures[0]?.paragraphKey).toBe("1:12");
      expect(view.paragraphs.map((p) => [p.index, p.anchor, p.original])).toEqual(
        raw.map((p, index) => [index, p.anchor, p.text]),
      );
      const tail = view.paragraphs[1]!;
      const locationJson = JSON.stringify({ anchor: tail.anchor, progressPct: 2 });
      db.setReadingPosition(item.id, 1, locationJson);
      for (const index of [1, 2, 4, 5]) {
        const paragraph = view.paragraphs[index]!;
        db.upsertReadingParagraph({
          entryId: item.id, physicalPage: 1, anchor: paragraph.anchor, quote: paragraph.original,
          ...(index === 5
            ? { analysisPatch: { translation: "原有的自动译文" } }
            : { note: "我的批注", marked: true, analysisPatch: { translation: "人工改译", manualEdit: true } }),
        });
      }
      db.upsertReadingQuestion({
        entryId: item.id, physicalPage: 1, anchor: raw[3]!.anchor, question: "Which affiliation?",
      });
      const state = db.getReadingState(item.id, { includePages: true });
      const updated = reading.getDocumentView(item.id)!;
      expect(updated.sections).toEqual(view.sections);
      expect(updated.figures).toEqual(view.figures);
      expect(updated.locationJson).toBe(locationJson);
      expect(updated.paragraphs.map((p) => p.anchor)).toEqual(view.paragraphs.map((p) => p.anchor));
      for (const index of [1, 2, 4]) {
        expect(updated.paragraphs[index]).toMatchObject({
          kind: "paragraph", note: "我的批注", marked: true, edited: true,
          translation: "人工改译", isAuthor: false,
        });
        expect(updated.paragraphs[index]?.frontMatter).toBeUndefined();
      }
      expect(updated.paragraphs[3]?.isAuthor).toBe(false);
      expect(updated.paragraphs[5]).toMatchObject({ frontMatter: "affiliation", translation: "原有的自动译文" });
      expect(db.getReadingState(item.id, { includePages: true })).toEqual(state);
      expect(spawner).not.toHaveBeenCalled();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("joins Chinese cover lines and corroborated English titles, never unrelated sections or other formats", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-title-guards-"));
    const { db, reading, close } = openReading(dir, translate);
    try {
      const inspect = (title: string, rows: string[], kind: "note" | "pdf" = "pdf") => {
        const item = db.saveEntry({
          kind, title, pageCount: 1,
          pages: [{ physicalPage: 1, extractionStatus: "ok", text: rows.join("\n\n") }],
        });
        return reading.getDocumentView(item.id)!;
      };
      const chinese = inspect("光源调节与精度：实验记录", [
        "# 光源调节与精度：", "# 实验记录", "李明¹、周南²", "## 1 示例大学 2 工程学院",
        "## 摘要", "这是一份记录。", "## 1 引言",
      ]);
      expect(chinese.authors).toEqual(["李明", "周南"]);
      expect(chinese.sections.map((s) => s.title)).toEqual(["光源调节与精度：实验记录", "摘要", "1 引言"]);
      expect(chinese.paragraphs[1]?.frontMatter).toBe("title-part");
      const end = ["Authors: Mara Mills and Alex Kim", "## Abstract", "Long-form abstract."];
      const title = "Quantifying Drift Across Models";
      const rows = ["# Quantifying Drift", "# Across Models", ...end];
      expect(inspect(title, rows).sections[0]?.title).toBe(title);
      for (const heading of ["# 1 Related Work", "# Methods", "## and Memory Allocation", "# Overview"]) {
        const doc = inspect("Research", ["# A Research Project", heading, ...end]);
        expect(doc.sections[1]?.title).toBe(heading === "# Overview" ? "概览" : heading.replace(/^#+ /u, ""));
        expect(doc.paragraphs[1]?.frontMatter).toBeUndefined();
      }
      expect(inspect(title, rows, "note").sections).toHaveLength(3);
      expect(inspect(title, rows.slice(0, 2)).sections).toHaveLength(2);
      const unclear = inspect(title, [...rows.slice(0, 2), "Jamie Lee 1 et al.", "## Abstract"]);
      expect(unclear.authors).toEqual([]);
      expect(unclear.paragraphs[1]?.frontMatter).toBeUndefined();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a comma-wrapped title and accented author byline before figure cleanup", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-cover-accents-"));
    const spawner = vi.fn(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const title = "Depth Models Can Handle 3D Images, but Fail to Generalize to New Cameras";
      const rows = [
        "# Depth Models Can Handle 3D Images,",
        "# but Fail to Generalize to New Cameras",
        "## Sarah Bell",
        "∗,1,2 Noah Blake∗,1,2 Erin Wu 3 James Wo´zniak 2,4 Maria L´opez 4,5",
        "1 West University, School of Science 2 West University, Center for Imaging, 3 East University 4 City University, Faculty of Engineering, 5 Example SA",
        "## Abstract",
        "We study the effect of sensor design.",
        "## 1. Introduction",
        "The same model can yield different results with each new camera.",
      ];
      const pages = [{ physicalPage: 1, extractionStatus: "ok" as const, text: rows.join("\n\n") }];
      const item = db.saveEntry({ title: "相机与成像", kind: "pdf", pageCount: 1, pages });
      const raw = resolveReadingBlocks(item, pages, []).blocks;
      const doc = reading.getDocumentView(item.id)!;
      // The compact geometry has already dropped the long row of contributors.
      expect(raw.some((block) => block.text.includes("Noah"))).toBe(false);
      expect(doc.authors).toEqual(["Sarah Bell", "Noah Blake", "Erin Wu", "James Woźniak", "Maria López"]);
      expect(doc.sections.map((s) => [s.title, s.startParagraph])).toEqual([
        [title, 0], ["Abstract", 4], ["1. Introduction", 6],
      ]);
      expect(doc.paragraphs[2]).toMatchObject({ isAuthor: true, kind: "paragraph" });
      expect(doc.paragraphs[3]).toMatchObject({ frontMatter: "affiliation", section: title });
      expect(doc.paragraphs.map((p) => [p.original, p.anchor])).toEqual(raw.map((p) => [p.text, p.anchor]));
      expect(db.getEntryPages(item.id)[0]?.text).toEqual(pages[0]!.text);
      expect(spawner).not.toHaveBeenCalled();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recognizes numeric and hyphenated title fragments without absorbing authors or numbered chapters", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-cover-numbers-"));
    const { db, reading, close } = openReading(dir, translate);
    try {
      const inspect = (title: string, rows: string[]) => {
        const text = [...rows, "1 Example University 2 Test College", "## Abstract", "Body."].join("\n\n");
        const item = db.saveEntry({
          kind: "pdf", title, pageCount: 1, pages: [{ physicalPage: 1, extractionStatus: "ok", text }],
        });
        return reading.getDocumentView(item.id)!;
      };
      for (const [head, tail, expected] of [
        ["Training with", "3D-Printed Objects", "Training with 3D-Printed Objects"],
        ["3D Imaging for Cross-", "Sensor Evaluation", "3D Imaging for Cross-Sensor Evaluation"],
        ["A Study of Non‑", "Linear Effects", "A Study of Non‑Linear Effects"],
        ["图像识别，", "也需要理解几何", "图像识别，也需要理解几何"],
      ] as const) {
        const doc = inspect("研究记录", ["# " + head, "# " + tail, "## J. P. Clark", "1 A.-B. Hall 2"]);
        expect(doc.sections[0]?.title).toBe(expected);
        expect(doc.authors).toEqual(["J. P. Clark", "A.-B. Hall"]);
      }
      const exact = "Scaling to 20 Billion Tokens";
      const rows = ["# Scaling to", "# 20 Billion Tokens", "Sarah Stone 1 Alex Chu 2"];
      expect(inspect(exact, rows).sections[0]?.title).toBe(exact);
      const translated = inspect("翻译后标题", rows);
      expect(translated.sections[0]?.title).toBe(exact);
      expect(translated.authors).toEqual(["Sarah Stone", "Alex Chu"]);
      expect(translated.paragraphs[1]).toMatchObject({ kind: "heading", isAuthor: false, translatable: false });
      const chapter = inspect("Research", ["# A Topic,", "# 1. Introduction", "John Howe 1 Alex Chu 2"]);
      expect(chapter.sections[1]?.title).toBe("1. Introduction");
      const authors = inspect("Research", ["# A Question,", "# Maya Hill 1", "# Erik Cruz 2"]);
      expect(authors.authors).toEqual(["Maya Hill", "Erik Cruz"]);
      expect(authors.sections[0]?.title).toBe("A Question,");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves equation numbers in the text and preserves numbered headings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-pdf-equation-"));
    const { db, reading, close } = openReading(dir, translate);
    try {
      const pages = [{
        physicalPage: 1, extractionStatus: "ok" as const,
        text: ["# 2. Methods", "x = a + b", "## (8)", "The next step.", "## (A.2)", "## （9）", "## (10) Summary"].join("\n\n"),
      }];
      const item = db.saveEntry({ kind: "pdf", title: "Geometry", pageCount: 1, pages });
      const doc = reading.getDocumentView(item.id)!;
      expect(doc.sections.map((s) => s.title)).toEqual(["2. Methods", "(10) Summary"]);
      expect(doc.paragraphs.find(p => p.original === "(8)")).toMatchObject({ section: "2. Methods", kind: "paragraph" });
      expect(doc.paragraphs.find(p => p.original === "The next step.")?.section).toBe("2. Methods");
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps PDF comparison marks as anchored content in their surrounding section", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-pdf-checkmarks-"));
    const { db, reading, close } = openReading(dir, translate);
    try {
      const pages = [
        { physicalPage: 1, extractionStatus: "ok" as const, text: "# 1. Introduction\n\nInitial paragraph." },
        {
          physicalPage: 2, extractionStatus: "ok" as const,
          text: ["# ✔", "## ✔✘", "An explanation of this result.", "### ✓ ✗", "## ✔ Checklist", "## 2. Methods"].join("\n\n"),
        },
      ];
      const item = db.saveEntry({ kind: "pdf", title: "Chart", pageCount: 2, pages });
      const raw = resolveReadingBlocks(item, pages, []).blocks;
      db.upsertReadingParagraph({
        entryId: item.id, physicalPage: 2, anchor: raw[3]!.anchor, quote: raw[3]!.text,
        note: "保留符号批注", highlighted: true, analysisPatch: { translation: "支持和不支持", manual: true },
      });
      const doc = reading.getDocumentView(item.id)!;
      expect(doc.sections.map((s) => [s.title, s.startParagraph])).toEqual([
        ["1. Introduction", 0], ["✔ Checklist", 6], ["2. Methods", 7],
      ]);
      expect(doc.paragraphs.slice(2, 6).every((p) => p.section === "1. Introduction")).toBe(true);
      expect(doc.paragraphs[3]).toMatchObject({
        kind: "paragraph", original: "✔✘", translatable: false, translation: "支持和不支持",
        note: "保留符号批注", edited: true, highlighted: true,
      });
      expect(doc.paragraphs.map((p) => [p.original, p.anchor])).toEqual(raw.map((p) => [p.text, p.anchor]));
      const note = db.saveEntry({ kind: "note", title: "Checklist", body: "# ✔\n\n## ✔✘" });
      expect(reading.getDocumentView(note.id)?.sections.map((s) => s.title)).toEqual(["✔", "✔✘"]);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes inline affiliations from authors and omits ambiguous or incomplete lists", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-byline-layouts-"));
    const { db, reading, close } = openReading(dir, translate);
    try {
      const inspect = (rows: string[], kind: "note" | "pdf" = "pdf") => {
        const text = [
          "# Research on Evaluation",
          ...rows,
          "## Abstract",
          "A test of evaluation quality.",
        ].join("\n\n");
        const item = db.saveEntry({
          kind,
          title: "Research",
          pageCount: 1,
          pages: [{ physicalPage: 1, extractionStatus: "ok", text }],
        });
        return reading.getDocumentView(item.id)!;
      };
      const inline = inspect(["Mira Sun 1,†, Sam Jones 2,†, Alex J. Green 2 1 ABC 2 XYZ"]);
      expect(inline.authors).toEqual(["Mira Sun", "Sam Jones", "Alex J. Green"]);
      expect(inline.paragraphs[1]!.original).toBe("Abstract");
      expect(inspect(["Authors: Jane Doe and Iris de Lange"]).authors).toEqual([
        "Jane Doe",
        "Iris de Lange",
      ]);
      expect(inspect(["李华¹、周明²", "1 示例大学 2 工程研究所"]).authors).toEqual(["李华", "周明"]);
      expect(inspect(["Jane Doe", "Department of Engineering"]).authors).toEqual(["Jane Doe"]);
      for (const rows of [
        ["# Related Work"],
        ["# Dataset Summary", "Several datasets have been revised."],
        ["# Iris Brown", "1,2,∗ Anne Lee 2, et al."],
        ["Alice Cross 1 Ben King 2", "and others"],
        ["# Jane Doe", "First University", "Mara Fox", "Second University"],
        ["Table 1. Evaluation results", "Metric A", "Method B"],
        ["Authors: Emma Zhang Finn Cooper"],
      ])
        expect(inspect(rows).authors).toEqual([]);
      expect(inspect(["# Related Work"]).sections.map((s) => s.title)).toContain("Related Work");
      expect(inspect(["Authors: Ada Reed and Ray Mills"], "note").authors).toEqual([]);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps PDF equation tails and page-prefixed author fragments intact without suppressing prose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-math-"));
    const spawner = vi.fn(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const chunks = [
        "p ⋆(y | d) ∝ p ref (y | d) exp (r (y, d)/β), (1)",
        "v d (f) = ∑\uFE02",
        "j αj κ(f, f j),",
        "The estimate uses p ref (y | d) ∝ exp(r) as a reference.",
        "The total is taken over samples using ∑\uFE02",
        "j (v j − ¯v) (y j − ¯y), (6)",
        "s = ∑",
        "j w j δy j, (7)",
        "q = ∑\uFE02",
        "j αj ∇1κ(f i, f j), (8)",
        "r = ∑",
        "We use β to control variation.",
        "References",
        "7 [23] ACME, Annie Yang, Harry Lin, Joe Zhao,",
        "A follow-up report describes real-world applications.",
      ];
      const item = db.saveEntry({
        kind: "pdf",
        title: "Example",
        pageCount: 1,
        pages: [{ physicalPage: 1, text: chunks.join("\n\n"), extractionStatus: "ok" }],
      });
      const { createHash } = await import("node:crypto");
      const anchors = chunks.map(
        (text, i) =>
          "p1-" +
          i +
          "-" +
          createHash("sha256")
            .update("1:" + text)
            .digest("hex")
            .slice(0, 10),
      );
      db.upsertReadingParagraph({
        entryId: item.id,
        physicalPage: 1,
        anchor: anchors[2]!,
        quote: chunks[2]!,
        note: "公式批注",
        analysisPatch: { translation: "保留历史译文", edited: true },
      });
      const view = reading.getDocumentView(item.id)!;
      expect(view.paragraphs.map((p) => p.original)).toEqual(chunks);
      expect(view.paragraphs.map((p) => p.anchor)).toEqual(anchors);
      for (const index of [0, 2, 5, 7, 9]) {
        expect(view.paragraphs[index]).toMatchObject({ kind: "formula", translatable: false });
      }
      expect(view.paragraphs[13]).toMatchObject({ kind: "paragraph", translatable: false });
      expect(view.paragraphs.filter((p) => p.translatable).map((p) => p.index)).toEqual([3, 4, 11, 14]);
      await reading.pretranslateEntry(item.id);
      const result = reading.getDocumentView(item.id)!;
      expect(result.translatedCount).toBe(result.translatableCount);
      expect(result.paragraphs[2]).toMatchObject({
        anchor: anchors[2],
        translation: "保留历史译文",
        note: "公式批注",
      });
      expect(spawner).toHaveBeenCalledTimes(1);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finishes the book after a concurrent preview and clears a failed automatic job after manual recovery", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-full-retry-"));
    const spawner = vi.fn<CliSpawner>(translate);
    const { db, reading, close } = openReading(dir, spawner);
    try {
      const item = db.saveEntry({
        kind: "note",
        title: "Book",
        body: "The first paragraph.\n\nThe second paragraph.",
      });
      expect(db.jobs.claim("entry", item.id)).toBe(true);
      db.jobs.fail("entry", item.id, "Old failure");
      reading.restoreBackgroundJobs();
      expect(reading.getBackgroundStatus().failed).toBe(1);
      const preview = reading.pretranslateEntry(item.id, { maxParagraphs: 1 });
      const full = reading.pretranslateEntry(item.id);
      expect((await preview).translatedCount).toBe(1);
      expect((await full).translatedCount).toBe(2);
      expect(spawner).toHaveBeenCalledTimes(2);
      expect(reading.getBackgroundStatus()).toMatchObject({ failed: 0, lastError: null });
      expect(db.jobs.restore("entry")).toHaveLength(0);
      expect(reading.getDocumentView(item.id)?.translationError).toBeNull();
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("recovers missing rows at the final batch split without translating completed rows again", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-rescue-"));
  const { db, reading, close } = openReading(dir, async (input) => {
    const prompt = input.stdinText!;
    const stdout = prompt.includes('"translations"')
      ? JSON.stringify({ translations: [{ idx: 0, translation: "有效的批量译文" }] })
      : "补齐这一段的译文";
    return { exitCode: 0, stdout, stderr: "" };
  });
  try {
    const item = db.saveEntry({
      kind: "note",
      title: "Partial wave",
      body: Array.from({ length: 8 }, (_, i) => "Research paper paragraph number " + i + ".").join("\n\n"),
    });
    expect((await reading.pretranslateEntry(item.id)).translatedCount).toBe(8);
    expect(reading.getDocumentView(item.id)?.paragraphs.some((p) => p.translation.includes("补齐"))).toBe(
      true,
    );
  } finally {
    close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("translation recovery and note revisions", () => {
  function fixture(spawner: CliSpawner = translate) {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    const router = new ModelRouter({
      config: { failoverOrder: ["agy"] },
      env: {},
      binaryLocator: (name) => (name === "agy" ? "/mock/agy" : null),
      spawner,
    });
    const reading = new ReadingEngine({ db, modelRouter: router });
    const note = (body: string) => db.saveEntry({ kind: "note", title: "Notebook", body });
    const close = () => {
      reading.close();
      db.close();
    };
    return { db, reading, router, note, close };
  }

  it("reports saved translation progress across batches including existing manual edits", async () => {
    const samples: unknown[] = [];
    const f = fixture(async (input) => {
      samples.push(f.reading.getBackgroundStatus().progress);
      return translate(input);
    });
    try {
      const entry = f.note(
        Array.from({ length: 10 }, (_, n) => "Observation number " + n + ".").join("\n\n"),
      );
      const p = f.reading.getDocumentView(entry.id)!.paragraphs[0]!;
      f.reading.saveManualTranslation({
        entryId: entry.id,
        physicalPage: p.physicalPage,
        anchor: p.anchor,
        quote: p.original,
        translation: "已改译",
      });
      f.db.jobs.requestEntry(entry.id, "saved");
      f.reading.restoreBackgroundJobs();
      await vi.waitFor(() => expect(f.reading.getBackgroundStatus().completed).toBe(1));
      expect(samples).toEqual([
        { translated: 1, total: 10 },
        { translated: 9, total: 10 },
      ]);
      expect(f.reading.getBackgroundStatus().progress).toBeNull();
    } finally {
      f.close();
    }
  });

  it("continues with the next document when two waves contain no usable translations", async () => {
    const { db, reading, note, close } = fixture(async (input) => {
      if (input.stdinText!.includes("The next document")) return translate(input);
      return { stdout: '{"translations":[]}', stderr: "", exitCode: 0 };
    });
    try {
      const bad = note(
        Array.from({ length: 16 }, (_, n) => "Unsupported observation " + n + ".").join("\n\n"),
      );
      const good = note("The next document still needs its own translation.");
      db.jobs.requestEntry(bad.id, "first");
      db.jobs.requestEntry(good.id, "second");
      reading.restoreBackgroundJobs();
      await vi.waitFor(() => expect(reading.getBackgroundStatus().completed).toBe(1));
      expect(reading.getBackgroundStatus()).toMatchObject({
        failed: 1,
        queued: 0,
        resumeAt: null,
        failures: [{ key: "entry:" + bad.id, error: expect.stringContaining("16 段") }],
      });
      expect(db.jobs.restore("entry")).toMatchObject([{ target_id: bad.id, state: "failed" }]);
      expect(reading.getDocumentView(good.id)?.translatedCount).toBe(1);
    } finally {
      close();
    }
  });

  it("keeps unattempted work pending during a provider outage and resumes after backoff", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { db, reading, router, note, close } = fixture();
    try {
      const bad = note("The provider is temporarily unavailable.");
      const good = note("The second document has yet to run.");
      const request = vi
        .spyOn(router, "generateJson")
        .mockRejectedValueOnce(new ModelUnavailableError("offline"));
      db.jobs.requestEntry(bad.id, "first");
      db.jobs.requestEntry(good.id, "second");
      const start = Date.now();
      reading.restoreBackgroundJobs();
      await vi.advanceTimersByTimeAsync(0);
      expect(reading.getBackgroundStatus()).toMatchObject({ failed: 1, queued: 1, resumeAt: start + 60_000 });
      expect(db.jobs.restore("entry")).toMatchObject([
        { target_id: bad.id, state: "failed", error: "offline" },
        { target_id: good.id, state: "pending", error: null },
      ]);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      expect(reading.getDocumentView(good.id)?.translatedCount).toBe(1);
      expect(reading.getBackgroundStatus()).toMatchObject({ failed: 1, completed: 1, resumeAt: null });
    } finally {
      close();
      vi.useRealTimers();
    }
  });

  it("recounts only stored translation gaps offline and never clears a concurrently claimed job", () => {
    const calls = vi.fn(translate);
    const { db, reading, note, close } = fixture(calls);
    try {
      const seed = (tail: string, error = "已保留译文，尚有 99 段需重试。") => {
        const entry = note("The source remains intact.\n\n" + tail);
        const p = reading.getDocumentView(entry.id)!.paragraphs[0]!;
        db.upsertReadingParagraph({
          entryId: entry.id,
          physicalPage: p.physicalPage,
          anchor: p.anchor,
          quote: p.original,
          analysisJson: JSON.stringify({ translation: "保留人工修改", edited: true }),
        });
        db.jobs.claim("entry", entry.id, { hash: "saved" });
        db.jobs.fail("entry", entry.id, error);
        return entry.id;
      };
      const complete = seed("uv run exercise.py --quick");
      const partial = seed("The next sentence still requires translation.");
      const broken = seed("brew install example", "无法取得 PDF");
      const busy = seed("context_window\n1M tokens");
      reading.setBackgroundPaused(true);
      reading.restoreBackgroundJobs();
      expect(db.jobs.claim("entry", busy, { hash: "saved", retry: true })).toBe(true);
      const review = reading.reviewTranslationFailures();
      expect(review).toMatchObject({
        reviewed: 2,
        resolved: 1,
        remaining: 1,
        details: [
          {
            key: "entry:" + partial,
            count: 1,
            blocked: false,
            skipReason: null,
            samples: [{ page: 1, text: "The next sentence still requires translation." }],
          },
        ],
      });
      const jobs = db.jobs.restore("entry");
      expect(jobs.find((j) => j.target_id === complete)).toBeUndefined();
      expect(jobs.find((j) => j.target_id === partial)?.error).toContain("1 段需重试");
      expect(jobs.find((j) => j.target_id === broken)?.error).toBe("无法取得 PDF");
      expect(jobs.find((j) => j.target_id === busy)?.state).toBe("pending");
      expect(reading.retryReviewed(["a".repeat(64)])).toBe(0);
      expect(reading.retryReviewed([review.details[0]!.fingerprint])).toBe(1);
      expect(db.jobs.restore("entry").find((j) => j.target_id === partial)?.state).toBe("pending");
      expect(db.jobs.restore("entry").find((j) => j.target_id === broken)?.state).toBe("failed");
      expect(reading.getDocumentView(complete)!.paragraphs[0]?.translation).toBe("保留人工修改");
      expect(calls).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("does not queue a previously reviewed note after its untranslated content changes", () => {
    const calls = vi.fn(translate);
    const { db, reading, note, close } = fixture(calls);
    try {
      const entry = note("An existing translation.\n\nText before the review.");
      const p = reading.getDocumentView(entry.id)!.paragraphs[0]!;
      reading.saveManualTranslation({
        entryId: entry.id,
        physicalPage: p.physicalPage,
        anchor: p.anchor,
        quote: p.original,
        translation: "已有译文",
      });
      db.jobs.claim("entry", entry.id, { hash: "initial" });
      db.jobs.fail("entry", entry.id, "已保留译文，尚有 1 段需重试。");
      reading.setBackgroundPaused(true);
      reading.restoreBackgroundJobs();
      const preview = reading.reviewTranslationFailures().details[0]!;
      db.updateEntry({
        id: entry.id,
        expectedRevision: entry.revision,
        body: entry.body.replace("before", "after"),
      });
      expect(reading.retryReviewed([preview.fingerprint])).toBe(0);
      expect(reading.getBackgroundStatus().queued).toBe(0);
      expect(calls).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("retains an off-topic failure on bulk retry but honors an explicit single-item retry", async () => {
    const calls = vi.fn(translate);
    const { db, reading, router, note, close } = fixture(calls);
    try {
      db.ensureIntelSeeded();
      const portal = db.listIntelPortals()[0]!;
      const saved = note("This paragraph is outside the current focus.");
      const [item] = db.upsertIntelItems([
        {
          dedupeKey: "history",
          portalId: portal.id,
          portalName: portal.name,
          category: portal.category,
          title: "History",
          url: "https://example.test/article",
          author: null,
          publishedAt: null,
          fetchedAt: new Date().toISOString(),
          rawExcerpt: saved.body,
          digestBullets: [],
          whyItMatters: "",
          matchedFocus: [],
          relevanceScore: 1,
          filteredOut: false,
          filterReason: null,
        },
      ]);
      const id = item!.id;
      db.updateIntelItemState({ id, savedEntryId: saved.id });
      db.applyIntelProfilePatch({
        baseRevision: db.getIntelProfile().revision,
        patch: { summary: "Strict", digestFormatPatch: { strictFocus: true } },
      });
      expect(db.jobs.claim("intel", id, { hash: "previous" })).toBe(true);
      db.jobs.fail("intel", id, "Old failure");
      reading.restoreBackgroundJobs();
      reading.retryFailed();
      expect(calls).not.toHaveBeenCalled();
      expect(db.jobs.restore("intel")).toMatchObject([{ target_id: id, state: "failed" }]);
      expect(reading.getBackgroundStatus().failures).toMatchObject([
        { key: "intel:" + id, error: "Old failure" },
      ]);
      reading.setBackgroundPaused(true);
      expect(reading.retryFailed("intel:" + id)).toBe(true);
      expect(db.jobs.restore("intel")).toMatchObject([
        { target_id: id, state: "pending", explicit_retry: 1 },
      ]);
      // Recreate the reading worker before it can run the explicitly requested job.
      reading.close();
      db.jobs.release();
      const resumed = new ReadingEngine({ db, modelRouter: router });
      try {
        resumed.restoreBackgroundJobs();
        await vi.waitFor(() => expect(resumed.getBackgroundStatus().completed).toBe(1));
        expect(resumed.getDocumentView(saved.id)?.translatedCount).toBe(1);
        expect(db.jobs.restore("intel")).toEqual([]);
        expect(resumed.getBackgroundStatus().failed).toBe(0);
        expect(calls).toHaveBeenCalledTimes(1);
      } finally {
        resumed.close();
      }
    } finally {
      close();
    }
  });

  it("keeps technical snippets intact while translating English sentences with API names and measurements", async () => {
    const calls = vi.fn(translate);
    const { reading, note, close } = fixture(calls);
    try {
      const prose = ["Use model.predict() to obtain the first result.", "x = 0.2 is the selected step size."];
      const item = note(
        [
          "DeepSeek-V3.2",
          "import numpy as np",
          "torch.tensor([0,1])",
          "API_KEY",
          "python run.py --model foo",
          '{"model":"English"}',
          "for n in numbers:\n    print(n)",
          '```python\nx = 1\n\nprint("Hello world")\n```',
          ...prose,
        ].join("\n\n"),
      );
      const view = reading.getDocumentView(item.id)!;
      expect(view.paragraphs.filter((p) => p.translatable).map((p) => p.original)).toEqual(prose);
      expect((await reading.pretranslateEntry(item.id)).translatedCount).toBe(2);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0]![0].stdinText).not.toContain("API_KEY");
    } finally {
      close();
    }
  });

  it("invalidates generated overviews only on body changes, preserving user notes and unrelated insights", () => {
    const { db, note, close } = fixture();
    try {
      const entry = note("Initial body.");
      for (const kind of ["skim5", "quiz5", "figure_guides", "legacy_excerpt"]) {
        db.upsertReadingInsight({ entryId: entry.id, kind, payloadJson: "{}" });
      }
      const updated = db.updateEntry({
        id: entry.id,
        expectedRevision: entry.revision,
        note: "Keep this note",
      });
      expect(db.getReadingState(entry.id).insights).toHaveLength(4);
      db.updateEntry({ id: entry.id, expectedRevision: updated.revision, body: "Revised notes." });
      expect(db.getReadingState(entry.id).insights.map((row) => row.kind)).toEqual(["legacy_excerpt"]);
      expect(db.getEntry(entry.id)?.note).toBe("Keep this note");
    } finally {
      close();
    }
  });

  it.each(["translation", "analysis", "question"])(
    "rejects stale %s results if a note changes in flight",
    async (operation) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { db, reading, router, note, close } = fixture(async (input) => {
        started();
        await gate;
        if (operation === "analysis") {
          return { stdout: JSON.stringify({ skim5: { problem: "已过期" } }), stderr: "", exitCode: 0 };
        }
        return translate(input);
      });
      try {
        const entry = note("The original paragraph provides evidence for our claim.");
        if (operation === "question") {
          vi.spyOn(router, "streamChat").mockImplementation(async () => {
            started();
            await gate;
            return {
              text: "Original answer (p.1)",
              provider: "agy",
              model: "example",
              durationMs: 1,
              attempts: [],
            };
          });
        }
        const task =
          operation === "translation"
            ? reading.pretranslateEntry(entry.id)
            : operation === "analysis"
              ? reading.analyzeDeepRead(entry.id)
              : reading.streamPaperQuestion({
                  entryId: entry.id,
                  question: "What evidence?",
                  onDelta: () => {},
                });
        await waiting;
        db.updateEntry({
          id: entry.id,
          expectedRevision: entry.revision,
          body: "This is now a completely different document.",
        });
        release();
        await expect(task).rejects.toThrow("正文已更改");
        const state = db.getReadingState(entry.id);
        expect(state.insights).toHaveLength(0);
        expect(state.questions).toHaveLength(0);
        expect(state.paragraphs).toHaveLength(0);
      } finally {
        release();
        close();
      }
    },
  );
});

import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createWagentRuntime } from "../runtime.ts";
import { scannedPdf } from "./scanFixture.ts";

it("recognizes a scan entirely offline, preserving the PDF, native text, highlights and search index after restart", async () => {
  const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhaoxi scan 识别-"));
  const open = () =>
    createWagentRuntime({ libraryDir, modelRouterOptions: { env: {}, binaryLocator: () => null } });
  let runtime = open();
  try {
    const buffer = scannedPdf();
    const entry = await runtime.reading.ingestPdfBuffer({
      buffer,
      filename: "scan.pdf",
      autoPretranslate: false,
    });
    const initial = runtime.reading.getDocumentView(entry.id)!;
    expect(initial.scanPages).toEqual([1]);
    const original = initial.paragraphs.find((p) => p.physicalPage === 2)!;
    runtime.reading.saveManualTranslation({
      entryId: entry.id,
      physicalPage: 2,
      anchor: original.anchor,
      quote: original.original,
      highlighted: true,
      translation: "人工译文",
    });
    await expect(runtime.reading.ocrPdf(entry.id, 2)).rejects.toThrow("不会被覆盖");
    await expect(runtime.reading.ocrPdf(entry.id, 1, AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
    const view = await runtime.reading.ocrPdf(entry.id, 1);
    expect(view.scanPages).toEqual([]);
    expect(view.ocrPages).toEqual([1]);
    expect(view.paragraphs.find((p) => p.physicalPage === 2)).toMatchObject({
      anchor: original.anchor,
      translation: "人工译文",
      highlighted: true,
    });
    expect(
      view.paragraphs
        .filter((p) => p.physicalPage === 1)
        .map((p) => p.original)
        .join(" "),
    ).toMatch(/research/i);
    expect(fs.readFileSync(runtime.reading.getPdfFilePath(entry.id)!)).toEqual(buffer);
    expect(runtime.db.listEntries({ query: "offline" }).items[0]?.id).toBe(entry.id);
    runtime.close();
    runtime = open();
    await runtime.reading.ensureGeometricPdfPages(entry.id);
    expect(runtime.reading.getDocumentView(entry.id)!.ocrPages).toEqual([1]);
    expect(runtime.db.getEntryPages(entry.id)[0]?.text).toMatch(/2026/);
    expect(runtime.db.getEntry(entry.id)!.revision).toBe(entry.revision + 1);
    expect(runtime.reading.getBackgroundStatus().queued).toBe(0);
  } finally {
    runtime.close();
    fs.rmSync(libraryDir, { recursive: true, force: true });
  }
}, 30000);

it("retains question, position and unmarked paragraph anchors when an earlier scan is recognized", async () => {
  const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhaoxi-ocr-links-"));
  const runtime = createWagentRuntime({
    libraryDir,
    modelRouterOptions: { env: {}, binaryLocator: () => null },
  });
  try {
    const entry = await runtime.reading.ingestPdfBuffer({ buffer: scannedPdf(), autoPretranslate: false });
    const original = runtime.reading.getDocumentView(entry.id)!.paragraphs.at(-1)!;
    runtime.db.setReadingPosition(entry.id, 2, JSON.stringify({ anchor: original.anchor, progressPct: 87 }));
    runtime.db.upsertReadingQuestion({
      entryId: entry.id,
      physicalPage: 2,
      anchor: original.anchor,
      question: "纸上文字？",
      sourcesJson: JSON.stringify([{ anchor: original.anchor }]),
    });
    runtime.db.saveRecognizedPages(entry.id, entry.revision, entry.blobSha256!, [
      { page: 1, text: "Recognized text.\n\nMore text.", confidence: 99 },
    ]);
    const current = runtime.reading.getDocumentView(entry.id)!;
    expect(current.paragraphs.at(-1)!.anchor).toBe(original.anchor);
    expect(current.questions[0]?.anchor).toBe(original.anchor);
    expect(JSON.parse(current.locationJson!).anchor).toBe(original.anchor);
    expect(runtime.db.getReadingState(entry.id).paragraphs).toHaveLength(0);
  } finally {
    runtime.close();
    fs.rmSync(libraryDir, { recursive: true, force: true });
  }
});

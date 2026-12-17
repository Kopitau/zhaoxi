// Isolated process: PDF rendering and recognition can use significant memory.
// Only local PDF.js and bundled language files are allowed, never a remote OCR service.
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas } = require("@napi-rs/canvas");
const packaged = fs.existsSync(path.join(__dirname, "ocr", "engine.cjs"));
const { createWorker, OEM } = packaged ? require("./ocr/engine.cjs") : require("tesseract.js");

function languageFiles(dir) {
  if (packaged) return path.join(__dirname, "ocr");
  if (!dir) throw new Error("Missing local OCR data");
  for (const lang of ["eng", "chi_sim"]) {
    const root = path.dirname(require.resolve("@tesseract.js-data/" + lang));
    const file = lang + ".traineddata.gz";
    fs.copyFileSync(path.join(root, "4.0.0_best_int", file), path.join(dir, file));
  }
  return dir;
}

async function run({ file, pages, assets, languageDir, visual }) {
  const pdf = await import(assets.pdfModuleUrl);
  pdf.GlobalWorkerOptions.workerSrc = assets.workerModuleUrl;
  const task = pdf.getDocument({
    data: new Uint8Array(fs.readFileSync(file)),
    cMapUrl: assets.cMapUrl,
    cMapPacked: true,
    standardFontDataUrl: assets.standardFontDataUrl,
    wasmUrl: assets.wasmUrl,
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    maxImageSize: visual ? -1 : 50_000_000,
    verbosity: 0,
  });
  let worker;
  const langPath = visual ? undefined : languageFiles(languageDir);
  try {
    const doc = await task.promise;
    if (!visual) worker = await createWorker("eng+chi_sim", OEM.LSTM_ONLY, {
      langPath,
      cacheMethod: "none",
      ...(packaged ? { workerPath: path.join(langPath, "worker.cjs") } : {}),
      errorHandler() {
        process.exit(1);
      },
    });
    for (const n of pages) {
      let page;
      try {
        page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        // Reserve memory for the bitmap, PNG encoder and the OCR engine.
        const scale = Math.min(3, (visual ? 1800 : 3100) / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
        if (visual) {
          const bytes = canvas.toBuffer("image/jpeg", 88);
          process.send({ page: n, jpeg: bytes.toString("base64") });
          continue;
        }
        const result = await worker.recognize(canvas.toBuffer("image/png"));
        const text = result.data.text.replace(/\0/g, "").trim();
        process.send({ page: n, text, confidence: result.data.confidence });
      } catch (error) {
        if (!visual) throw error;
        // A broken page must not discard the remaining figures.
        process.send({ page: n, jpeg: "" });
      } finally {
        page?.cleanup();
      }
    }
  } finally {
    if (worker) await worker.terminate();
    await task.destroy();
  }
}
process.on("disconnect", () => process.exit(1));
process.once("message", (input) => {
  run(input)
    .then(() => process.send({ done: true }, () => process.exit(0)))
    .catch(() => process.exit(1));
});

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { runtimeNotices } from "./runtime-notices.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.argv.includes("--windows-x64");
const output = path.join(root, "apps/desktop/build", windows ? "service-win-x64" : "service");
const requireLibrary = createRequire(path.join(root, "packages/research-library/package.json"));
const pdfjs = path.dirname(requireLibrary.resolve("pdfjs-dist/package.json"));
fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(output, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: {
    server: "apps/server/src/main.ts",
    mcp: "apps/server/src/mcp/stdio.ts",
    "office-worker": "apps/server/src/materials/office-worker.ts",
  },
  outdir: output,
  outExtension: { ".js": ".mjs" },
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  splitting: true,
  banner: {
    js: 'import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);',
  },
  legalComments: "eof",
});
const assets = path.join(output, "node_modules/pdfjs-dist");
for (const item of [
  "package.json",
  "LICENSE",
  "cmaps",
  "standard_fonts",
  "wasm",
  "legacy/build/pdf.mjs",
  "legacy/build/pdf.worker.mjs",
]) {
  fs.cpSync(path.join(pdfjs, item), path.join(assets, item), { recursive: true });
}
const canvas = createRequire(path.join(pdfjs, "package.json"));
const nativeName =
  process.platform === "win32"
    ? `@napi-rs/canvas-win32-${process.arch}-msvc`
    : `@napi-rs/canvas-${process.platform}-${process.arch}`;
for (const name of windows ? ["@napi-rs/canvas"] : ["@napi-rs/canvas", nativeName]) {
  const packageRoot = path.dirname(
    canvas.resolve(name + "/package.json", { paths: [path.dirname(canvas.resolve("@napi-rs/canvas"))] }),
  );
  fs.cpSync(packageRoot, path.join(output, "node_modules", name), { recursive: true });
}
if (windows) {
  const canvasPath = process.env.WAGENT_CANVAS_X64;
  if (!canvasPath) throw new Error("Please use pnpm build:windows");
  const pinned = JSON.parse(fs.readFileSync(path.join(canvasPath, "package.json"), "utf-8"));
  if (
    pinned.name !== "@napi-rs/canvas-win32-x64-msvc" ||
    pinned.version !==
      JSON.parse(fs.readFileSync(path.join(output, "node_modules/@napi-rs/canvas/package.json"), "utf-8"))
        .version
  )
    throw new Error("Mismatched canvas runtime");
  fs.cpSync(canvasPath, path.join(output, "node_modules", pinned.name), { recursive: true });
  const runtime = path.join(output, "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  for (const file of ["node.exe", "LICENSE"])
    fs.copyFileSync(path.join(process.env.WAGENT_WIN_NODE, file), path.join(runtime, file));
}
const notices = path.join(output, "licenses");
fs.mkdirSync(notices, { recursive: true });
runtimeNotices(root, notices);
const webRequire = createRequire(path.join(root, "apps/web/package.json"));
const fontDir = path.dirname(webRequire.resolve("@fontsource-variable/noto-serif-sc/package.json"));
fs.copyFileSync(path.join(fontDir, "LICENSE"), path.join(notices, "Noto-Serif-SC-OFL.txt"));
fs.copyFileSync(
  path.resolve(path.dirname(webRequire.resolve("qrcode.react")), "../LICENSE"),
  path.join(notices, "qrcode.react-license.txt"),
);
for (const name of ["react", "react-dom", "lucide-react", "katex"]) {
  const dir = path.dirname(webRequire.resolve(name + "/package.json"));
  const file = fs.readdirSync(dir).find((f) => /^licen[cs]e(?:\.txt|\.md)?$/iu.test(f));
  if (file) fs.copyFileSync(path.join(dir, file), path.join(notices, name + "-license.txt"));
}
fs.cpSync(path.join(root, "apps/web/dist"), path.join(output, "web"), { recursive: true });
for (const file of ["updater.mjs", "update.pub"])
  fs.copyFileSync(path.join(root, "apps/desktop", file), path.join(output, file));

// Ship the OCR worker and compact Chinese/English models with the desktop.
// Keep it separate from the HTTP bundle so an idle reader doesn't load WASM.
const serverRequire = createRequire(path.join(root, "apps/server/package.json"));
const ocrRoot = path.join(output, "ocr");
const tess = path.dirname(serverRequire.resolve("tesseract.js/package.json"));
const tessCore = path.dirname(
  createRequire(path.join(tess, "package.json")).resolve("tesseract.js-core/package.json"),
);
fs.copyFileSync(
  path.join(root, "apps/server/src/reading/ocr-runner.cjs"),
  path.join(output, "ocr-runner.cjs"),
);
await build({
  entryPoints: {
    engine: path.join(tess, "src/index.js"),
    worker: path.join(tess, "src/worker-script/node/index.js"),
  },
  outdir: ocrRoot,
  outExtension: { ".js": ".cjs" },
  platform: "node",
  format: "cjs",
  target: "node22",
  bundle: true,
  external: ["tesseract.js-core/*"],
  legalComments: "eof",
});
const ocrWasm = path.join(ocrRoot, "node_modules/tesseract.js-core");
fs.mkdirSync(ocrWasm, { recursive: true });
for (const name of fs.readdirSync(tessCore)) {
  if (/^tesseract-core[-a-z]*\.(js|wasm)$/u.test(name))
    fs.copyFileSync(path.join(tessCore, name), path.join(ocrWasm, name));
}
for (const lang of ["eng", "chi_sim"]) {
  const modelRoot = path.dirname(serverRequire.resolve("@tesseract.js-data/" + lang));
  const file = lang + ".traineddata.gz";
  fs.copyFileSync(path.join(modelRoot, "4.0.0_best_int", file), path.join(ocrRoot, file));
  fs.copyFileSync(path.join(modelRoot, "package.json"), path.join(notices, "tessdata-" + lang + ".json"));
}
fs.copyFileSync(path.join(tess, "LICENSE.md"), path.join(notices, "tesseract-js.md"));
fs.copyFileSync(path.join(tessCore, "LICENSE"), path.join(notices, "tesseract-core.txt"));

// Windows x64 portable bundle. Build on Windows (MSVC) or cross-compile with
// LLVM-MinGW + rustup target add x86_64-pc-windows-gnu on macOS or Linux.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = path.join(root, "apps/desktop");
const work = path.join(desktop, "target", "windows-portable");
const cache = path.join(work, "cache");
const output = path.join(work, "release");
const bundle = path.join(output, "zhaoxi");
const native = process.platform === "win32";
const target = native ? "x86_64-pc-windows-msvc" : "x86_64-pc-windows-gnu";
const { version } = JSON.parse(fs.readFileSync(path.join(desktop, "tauri.conf.json"), "utf8"));
const archive = path.join(output, `zhaoxi-${version}-windows-x64.zip`);
const env = { ...process.env };
// Strip machine-specific paths from Rust panic locations. Cargo's encoded form
// keeps paths with spaces intact while retaining the caller's compiler flags.
const inherited = env.CARGO_ENCODED_RUSTFLAGS
  ? env.CARGO_ENCODED_RUSTFLAGS.split("\x1f")
  : (env.RUSTFLAGS || "").split(/\s+/u).filter(Boolean);
const prefixes = new Map([
  [homedir(), "/builder"],
  [root, "/workspace/"],
]);
if (env.CARGO_HOME) prefixes.set(path.resolve(env.CARGO_HOME), "/cargo");
env.CARGO_ENCODED_RUSTFLAGS = [
  ...inherited,
  ...Array.from(prefixes, ([from, to]) => "--remap-path-prefix=" + from + "=" + to),
].join("\x1f");
const run = (program, args, cwd = root) =>
  execFileSync(program, args, { cwd, stdio: "inherit", env, windowsHide: true });
fs.mkdirSync(cache, { recursive: true });
const hash = (file, type = "sha256", encoding = "hex") =>
  createHash(type).update(fs.readFileSync(file)).digest(encoding);
function download(url, expected, algo = "sha256", format = "hex") {
  const file = path.join(cache, path.basename(url));
  if (!fs.existsSync(file) || hash(file, algo, format) !== expected) {
    const temp = file + ".part";
    run(native ? "curl.exe" : "curl", [
      "--fail",
      "--retry",
      "3",
      "--proto",
      "=https",
      "-sSL",
      url,
      "--output",
      temp,
    ]);
    assert.equal(hash(temp, algo, format), expected, "Unexpected download checksum: " + url);
    fs.renameSync(temp, file);
  }
  return file;
}
const runtime = "node-v24.24.0-win-x64";
const zip = download(
  "https://nodejs.org/dist/v24.24.0/" + runtime + ".zip",
  "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
);
const dep = "https://registry.npmjs.org/@napi-rs/canvas-win32-x64-msvc/-/canvas-win32-x64-msvc-0.1.100.tgz";
const tarball = download(
  dep,
  "MyT1j3mHC2+Lu4pBi9mKyMJhtP6U7k7EldY7sj/uS5gJA65gTXt8MefJQXLJo5d/vZbuWmfxzkEUNc/urV3pHA==",
  "sha512",
  "base64",
);
const tar = native ? "tar.exe" : "bsdtar";
const staging = fs.mkdtempSync(path.join(work, "assets-"));
try {
  run(tar, ["-xf", zip, "-C", staging, runtime + "/node.exe", runtime + "/LICENSE"]);
  run(tar, ["-xf", tarball, "-C", staging]);
  env.WAGENT_CANVAS_X64 = path.join(staging, "package");
  env.WAGENT_WIN_NODE = path.join(staging, runtime);
  run(process.execPath, ["scripts/bundle-service.mjs", "--windows-x64"]);
} finally {
  fs.rmSync(staging, { force: true, recursive: true });
}
const args = [
  "rustc",
  "--release",
  "--locked",
  "--manifest-path",
  path.join(desktop, "Cargo.toml"),
  "--target",
  target,
  "--features",
  "tauri/custom-protocol",
];
if (!native && env.WAGENT_LLVM_MINGW_DIR) {
  const toolchain = path.resolve(env.WAGENT_LLVM_MINGW_DIR);
  const bin = path.join(toolchain, "bin");
  env.PATH = bin + path.delimiter + env.PATH;
  const prefix = "x86_64-w64-mingw32-";
  env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = prefix + "clang";
  env.CC_x86_64_pc_windows_gnu = prefix + "clang";
  env.CXX_x86_64_pc_windows_gnu = prefix + "clang++";
  env.AR_x86_64_pc_windows_gnu = prefix + "ar";
  env.WINDRES = prefix + "windres";
  const compat = path.join(work, "compiler-rt");
  fs.mkdirSync(compat, { recursive: true });
  const builtins = execFileSync(prefix + "clang", ["--print-libgcc-file-name"], {
    env,
    encoding: "utf8",
  }).trim();
  // Rust's gnu target uses the GCC library names. Supply the actual LLVM
  // unwinder and compiler builtins under those names, entirely in target/.
  fs.copyFileSync(builtins, path.join(compat, "libgcc.a"));
  fs.copyFileSync(
    path.join(toolchain, "x86_64-w64-mingw32/lib/libunwind.a"),
    path.join(compat, "libgcc_eh.a"),
  );
  args.push("--", "-L", "native=" + compat);
}
run("cargo", args);
const release = path.join(desktop, "target", target, "release");
fs.rmSync(bundle, { force: true, recursive: true });
fs.mkdirSync(path.join(bundle, "tools"), { recursive: true });
fs.copyFileSync(path.join(release, "wagent.exe"), path.join(bundle, "zhaoxi.exe"));
const loader = path.join(release, "WebView2Loader.dll");
if (fs.existsSync(loader)) fs.copyFileSync(loader, path.join(bundle, "WebView2Loader.dll"));
fs.cpSync(path.join(desktop, "build/service-win-x64"), path.join(bundle, "service"), { recursive: true });
const toWindows = (s) => s.replace(/\r?\n/g, "\r\n");
fs.writeFileSync(
  path.join(bundle, "tools", "wagent-mcp.cmd"),
  toWindows(fs.readFileSync(path.join(desktop, "wagent-mcp.cmd"), "utf8")),
);
fs.writeFileSync(
  path.join(bundle, "README-zh-CN.txt"),
  "\ufeff" + toWindows(fs.readFileSync(path.join(desktop, "windows-readme.txt"), "utf8")),
);
function verifyPe(rel, subsystem) {
  const bytes = fs.readFileSync(path.join(bundle, rel)),
    offset = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt16LE(0), 0x5a4d, rel);
  assert.equal(bytes.readUInt32LE(offset), 0x4550, rel);
  assert.equal(bytes.readUInt16LE(offset + 4), 0x8664, rel + " must be x64");
  assert.equal(bytes.readUInt16LE(offset + 24), 0x20b, rel + " must be PE32+");
  if (subsystem) assert.equal(bytes.readUInt16LE(offset + 24 + 68), subsystem, rel);
  return bytes;
}
const exe = verifyPe("zhaoxi.exe", 2);
if (exe.toString("latin1").toLowerCase().includes("webview2loader.dll")) verifyPe("WebView2Loader.dll");
verifyPe("service/runtime/node.exe", 3);
verifyPe("service/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node");
const files = fs.readdirSync(bundle, { recursive: true });
for (const file of files) {
  assert(
    !/(?:^|[\\/])(?:\.env|\.wagent|config\.json|vps-sync\.json|.*\.sqlite(?:-.+)?|.*\.pem|\.DS_Store|canvas-darwin[^\\/]*)(?:[\\/]|$)/i.test(
      file,
    ),
    "Unexpected file " + file,
  );
  assert(!fs.lstatSync(path.join(bundle, file)).isSymbolicLink(), "Nonportable symlink: " + file);
}
for (const file of [
  "server.mjs",
  "mcp.mjs",
  "office-worker.mjs",
  "ocr-runner.cjs",
  "ocr/engine.cjs",
  "ocr/worker.cjs",
  "ocr/chi_sim.traineddata.gz",
  "ocr/eng.traineddata.gz",
  "ocr/node_modules/tesseract.js-core/tesseract-core.wasm",
  "ocr/node_modules/tesseract.js-core/tesseract-core-relaxedsimd.wasm",
  "licenses/runtime-dependencies.txt",
  "update.pub",
  "updater.mjs",
  "web/index.html",
  "web/observatory.png",
  "web/folio.png",
  "node_modules/pdfjs-dist/legacy/build/pdf.mjs",
  "runtime/LICENSE",
  "licenses/Noto-Serif-SC-OFL.txt",
  "node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat",
]) {
  assert(fs.statSync(path.join(bundle, "service", file)).size > 0, file);
}
// bsdtar is shipped as tar.exe on modern Windows. Suppress Finder metadata.
env.COPYFILE_DISABLE = "1";
run(tar, ["--format", "zip", "-cf", archive, "zhaoxi"], output);
fs.writeFileSync(archive + ".sha256", hash(archive) + "  " + path.basename(archive) + "\n");
console.log("Portable Windows package:", archive);

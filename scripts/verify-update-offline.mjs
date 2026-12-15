// Offline test for the current installer. Always run in a fresh temporary
// installation. Neither platform starts the application or reads a real library.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { checkWindowsBundle, validate } from "../apps/desktop/updater.mjs";

const desktop = fileURLToPath(new URL("../apps/desktop/", import.meta.url));
const target = path.join(desktop, "target");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bytes = (file) => fs.readFileSync(file);
const args = process.argv.slice(2);
const usage =
  "node scripts/verify-update-offline.mjs [update.json] [--previous older-update.json] [--expect-current]";
let manifest = path.join(target, "update.json");
let previous;
let current = false;
if (args.length && !args[0].startsWith("--")) manifest = path.resolve(args.shift());
while (args.length) {
  const flag = args.shift();
  if (flag === "--expect-current") current = true;
  else if (flag === "--previous" && args.length) previous = path.resolve(args.shift());
  else throw Error(usage);
}
const macHost = process.platform === "darwin";
if (!macHost && process.platform !== "win32") throw Error("请在 macOS 或 Windows 上进行离线更新验收。");

function release(file, platform, from) {
  const details = validate(JSON.parse(bytes(file).toString("utf8")), from, platform);
  assert(details, "待测签名包的版本必须比旧版高。");
  const dir = platform === "macos-arm64" ? "release/bundle/macos" : "windows-portable/release";
  const zip = [path.join(path.dirname(file), details.name), path.join(target, dir, details.name)].find(
    (candidate) => fs.existsSync(candidate),
  );
  assert(zip, "未找到本地签名包 " + details.name);
  assert.equal(hash(bytes(zip)), details.sha, details.name + " SHA-256 校验失败");
  return { ...details, zip };
}

// Stub the only network boundary. Run the update helpers from verified
// archives, never the packaged application, server or MCP process.
// On macOS, the win32 branch uses bsdtar for the same portable ZIP layout.
const mock =
  "data:text/javascript," +
  encodeURIComponent(`
  import fs from "node:fs";
  import path from "node:path";
  if (process.env.TEST_WINDOWS === "yes") Object.defineProperty(process, "platform", {value:"win32"});
  globalThis.fetch = async (url) => {
    const file = url.endsWith("/update.json") ? process.env.TEST_METADATA :
      url.endsWith("/" + path.basename(process.env.TEST_ZIP)) ? process.env.TEST_ZIP : undefined;
    if (!file || !url.startsWith("https://github.com/Kopitau/zhaoxi/releases/"))
      throw Error("非预期的更新请求，离线测试已停止。");
    return Object.defineProperty(new Response(fs.readFileSync(file)), "url", {value:url});
  };
`);

function verify(platform, usePreviousHelper) {
  const mac = platform === "macos-arm64";
  const old = previous ? release(previous, platform, "0.0.0") : null;
  const from = old?.version ?? "0.3.2";
  const next = release(manifest, platform, from);
  if (current) assert.equal(next.version, JSON.parse(bytes(path.join(desktop, "tauri.conf.json"))).version);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "朝夕 升级验收-")));
  try {
    const home = path.join(root, "fixture");
    fs.mkdirSync(home);
    const runtime = macHost ? path.join(root, "System") : process.env.SystemRoot;
    const tar = path.join(runtime, "System32", "tar.exe");
    if (macHost) {
      fs.mkdirSync(path.dirname(tar), { recursive: true });
      fs.symlinkSync("/usr/bin/tar", tar);
    }
    const dbFile = path.join(home, "library.sqlite");
    const settings = path.join(home, "preferences.json");
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE entries (title TEXT); INSERT INTO entries VALUES ('阅读记录')");
    db.close();
    fs.writeFileSync(settings, JSON.stringify({ dark: true, test: true }));
    const env = {
      HOME: home,
      USERPROFILE: home,
      WAGENT_HOME: home,
      TEMP: home,
      TMP: home,
      TMPDIR: home,
      SystemRoot: runtime,
      PATH: macHost ? "/usr/bin:/bin" : path.dirname(tar),
      HTTPS_PROXY: "http://127.0.0.1:1",
      TEST_WINDOWS: mac ? "no" : "yes",
      TEST_METADATA: manifest,
      TEST_ZIP: next.zip,
    };
    const run = (helper, ...args) => {
      const result = spawnSync(process.execPath, ["--import", mock, helper, ...args], {
        env,
        cwd: root,
        encoding: "utf8",
        timeout: 120_000,
        windowsHide: true,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr || "离线安装程序没有退出。");
      return result.stdout.trim().split(/\r?\n/u);
    };
    const app = path.join(root, mac ? "zhaoxi.app" : "zhaoxi");
    const stageRoot = mac ? root : app;
    const service = path.join(app, mac ? "Contents/Resources/service" : "service");
    if (old) {
      if (mac) execFileSync("/usr/bin/ditto", ["-x", "-k", old.zip, root]);
      else execFileSync(tar, ["-xf", old.zip, "-C", root]);
      assert(fs.statSync(path.join(service, "server.mjs")).size > 0);
    } else {
      fs.mkdirSync(service, { recursive: true });
      fs.writeFileSync(path.join(service, "server.mjs"), "old version");
      if (!mac) fs.writeFileSync(path.join(app, "zhaoxi.exe"), "old executable");
    }
    const unrelated = path.join(stageRoot, "用户文件.md");
    fs.writeFileSync(unrelated, "保留自有文档");
    const preserved = [dbFile, settings, unrelated].map((file) => [file, hash(bytes(file))]);
    if (!usePreviousHelper) {
      for (const name of ["updater.mjs", "update.pub"])
        fs.copyFileSync(path.join(desktop, name), path.join(service, name));
    } else {
      assert(old, "旧版助手核验必须使用签名旧包。");
      assert.deepEqual(bytes(path.join(service, "update.pub")), bytes(path.join(desktop, "update.pub")));
      if (mac) execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", app]);
    }
    const helper = path.join(service, "updater.mjs");
    const installedHelper = hash(bytes(helper));
    assert.deepEqual(run(helper, "check", next.version), ["latest"]);
    assert.deepEqual(run(helper, "check", from), ["available:" + next.version]);
    const [ready, stage] = run(helper, "download", from);
    assert.equal(ready, "ready:" + next.version);
    assert.equal(fs.realpathSync.native(path.dirname(stage)), fs.realpathSync.native(stageRoot));
    assert.equal(hash(bytes(path.join(stage, "apply.mjs"))), installedHelper);
    const legacy = usePreviousHelper && !fs.existsSync(path.join(stage, "update.json"));
    if (legacy) {
      assert(
        fs
          .statSync(path.join(stage, "new", mac ? "zhaoxi.app/Contents/MacOS/wagent" : "zhaoxi/zhaoxi.exe"))
          .isFile(),
      );
      assert(!fs.existsSync(path.join(stage, "package.zip")));
    } else {
      assert.equal(hash(bytes(path.join(stage, "package.zip"))), next.sha);
      assert(!fs.existsSync(path.join(stage, "preview")));
    }
    const parent = spawnSync(process.execPath, ["--version"], { env, cwd: root, windowsHide: true });
    assert.equal(parent.status, 0);
    run(
      path.join(stage, "apply.mjs"),
      "apply",
      String(parent.pid),
      app,
      "no",
      ...(legacy ? [] : [from, next.version]),
    );
    for (const [file, digest] of preserved) assert.equal(hash(bytes(file)), digest);
    assert.deepEqual(bytes(path.join(service, "update.pub")), bytes(path.join(desktop, "update.pub")));
    if (current) assert.deepEqual(hash(bytes(helper)), hash(bytes(path.join(desktop, "updater.mjs"))));
    if (mac) {
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", app]);
      const version = execFileSync(
        "/usr/bin/plutil",
        ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(app, "Contents/Info.plist")],
        { encoding: "utf8" },
      );
      assert.equal(version.trim(), next.version);
      assert(!fs.existsSync(stage));
    } else {
      checkWindowsBundle(app);
      for (const file of ["zhaoxi.exe", "service/server.mjs", "service/updater.mjs"]) {
        const expected = execFileSync(tar, ["-xOf", next.zip, "zhaoxi/" + file], {
          maxBuffer: 200 * 1024 * 1024,
        });
        assert.equal(hash(expected), hash(bytes(path.join(app, file))));
      }
      const marker = path.join(stage, "done");
      assert(fs.existsSync(marker));
      if (legacy) assert.equal(fs.statSync(marker).size, 0);
      const extra = path.join(stage, "用户留存.txt");
      fs.writeFileSync(extra, "private");
      assert.deepEqual(run(helper, "check", next.version), ["latest"]);
      assert.equal(fs.readFileSync(extra, "utf8"), "private");
      for (const name of ["done", "node.exe", "apply.mjs", "update.pub"])
        assert(!fs.existsSync(path.join(stage, name)), "旧版升级残留 " + name);
    }
    const kind = mac ? "macOS 文件替换" : macHost ? "Windows 文件替换模拟" : "Windows 文件替换";
    const mode = usePreviousHelper ? "旧包内置助手" : "当前源码助手";
    console.log(
      kind + "通过，" + mode + "，" + (old ? "签名旧包 " : "模拟旧目录 ") + from + " → " + next.version,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const usePreviousHelper of previous ? [true, false] : [false]) {
  if (macHost) verify("macos-arm64", usePreviousHelper);
  verify("windows-x64", usePreviousHelper);
}

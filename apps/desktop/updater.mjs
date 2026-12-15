import fs from "node:fs";
import path from "node:path";
import { createHash, verify } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const self = fileURLToPath(import.meta.url);
const base = "https://github.com/Kopitau/zhaoxi/releases/";
const mac = process.platform === "darwin";
const platform = mac ? "macos-arm64" : "windows-x64";
const key = fs.readFileSync(new URL("./update.pub", import.meta.url));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function newer(version, current) {
  const parts = v => {
    if (typeof v !== "string" || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(v)) throw Error("版本号无效");
    return v.split(".").map(Number);
  };
  const a = parts(version), b = parts(current);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function validate({ payload, signature }, current, target, publicKey = key) {
  if (!verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64")))
    throw Error("更新签名无效");
  const { version, files } = JSON.parse(payload);
  if (!newer(version, current)) return null;
  const name = `zhaoxi-${version}-${target}.zip`;
  const sha = files[name];
  if (!/^[0-9a-f]{64}$/.test(sha)) throw Error("没有适用的更新包");
  return { version, sha, name };
}

async function download(url, limit) {
  const response = await fetch(url, { signal: AbortSignal.timeout(limit > 65536 ? 300000 : 30000) });
  if (!response.ok || !response.url.startsWith("https://")) throw Error("无法连接更新服务");
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error("更新文件过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Windows can keep the executable or a WebView DLL locked briefly after exit.
// Retry the individual rename, including rollback moves, without restarting the swap.
function renameWithRetry(from, to, rename, wait) {
  for (let attempt = 0; ; attempt++) {
    try { return rename(from, to); }
    catch (error) {
      if (attempt >= 6 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
      wait(Math.min(100 * 2 ** attempt, 1500));
    }
  }
}

export function checkWindowsBundle(root) {
  for (const file of ["zhaoxi.exe", "service/runtime/node.exe", "service/server.mjs",
    "service/mcp.mjs", "service/web/index.html", "service/updater.mjs", "service/update.pub",
    "tools/wagent-mcp.cmd"]) {
    const info = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (!info?.isFile() || !info.size) throw Error("Windows 更新包不完整，缺少 " + file);
  }
}

export function swap(source, dest, backup, names, rename = fs.renameSync, wait = ms =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)) {
  const undo = [];
  function move(a, b) {
    renameWithRetry(a, b, rename, wait);
    undo.push(() => renameWithRetry(b, a, rename, wait));
  }
  try {
    for (const name of names) {
      const target = path.join(dest, name);
      if (fs.existsSync(target)) move(target, path.join(backup, name));
      move(path.join(source, name), target);
    }
  } catch (e) {
    const errors = [];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError([e, ...errors], "安装未完成，请保留备份目录 " + backup);
    throw e;
  }
}

async function prepare(current, action) {
  if (!mac) {
    // The helper's executable is locked until it exits. Only clean known helper files.
    const root = path.resolve(path.dirname(self), "..");
    for (const item of fs.readdirSync(root, {withFileTypes:true})) {
      if (!item.isDirectory() || !/^\.zhaoxi-update-[a-zA-Z0-9]{6}$/.test(item.name)) continue;
      const dir = path.join(root,item.name);
      if (!fs.existsSync(path.join(dir,"done"))) continue;
      try {
        for (const name of ["node.exe","install.log","apply.mjs","update.pub","done"])
          fs.rmSync(path.join(dir,name), {force:true});
        fs.rmdirSync(dir);
      } catch { /* Another process may still hold the helper. */ }
    }
  }
  const metadata = JSON.parse((await download(base + "latest/download/update.json", 65536)).toString());
  const release = validate(metadata, current, platform);
  if (!release) return "latest";
  if (action === "check") return "available:" + release.version;
  const { name, version, sha } = release;
  const bytes = await download(base + "download/v" + version + "/" + name, 200 * 1024 * 1024);
  if (digest(bytes) !== sha) throw Error("更新包校验失败");
  const app = path.resolve(path.dirname(self), mac ? "../../.." : "..");
  if (mac && !app.endsWith(".app")) throw Error("请先将应用移至应用程序目录");
  const dir = fs.mkdtempSync(path.join(mac ? path.dirname(app) : app, ".zhaoxi-update-"));
  try {
    const zip = path.join(dir, "package.zip");
    fs.writeFileSync(zip, bytes);
    const out = path.join(dir, "new");
    fs.mkdirSync(out);
    fs.mkdirSync(path.join(dir, "old"));
    if (mac) {
      execFileSync("/usr/bin/ditto", ["-x", "-k", zip, out]);
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", path.join(out, "zhaoxi.app")]);
      if (path.basename(app) !== "zhaoxi.app") fs.renameSync(path.join(out,"zhaoxi.app"),path.join(out,path.basename(app)));
    } else {
      execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", zip, "-C", out], { windowsHide: true });
      checkWindowsBundle(path.join(out, "zhaoxi"));
      fs.copyFileSync(process.execPath, path.join(dir, "node.exe"));
    }
    fs.unlinkSync(zip);
    fs.copyFileSync(self, path.join(dir, "apply.mjs"));
    fs.writeFileSync(path.join(dir, "update.pub"), key);
    const exe = mac ? path.join(path.basename(app),"Contents/MacOS/wagent") : "zhaoxi/zhaoxi.exe";
    if (!fs.statSync(path.join(out,exe)).isFile()) throw Error("更新包不完整");
    return "ready:" + version + "\n" + dir;
  } catch (e) {
    fs.rmSync(dir, {recursive:true, force:true});
    throw e;
  }
}

async function apply(parent, app, restart) {
  const dir = path.dirname(self);
  for (let i = 0; i < 300; i++) {
    try { process.kill(Number(parent), 0); }
    catch (e) { if (e.code === "ESRCH") break; throw e; }
    if (i === 299) throw Error("等待退出超时");
    await delay(100);
  }
  const src = path.join(dir, "new");
  const backup = path.join(dir, "old");
  if (mac) swap(src, path.dirname(app), backup, [path.basename(app)]);
  else {
    checkWindowsBundle(path.join(src, "zhaoxi"));
    const files = ["service", "tools", "README-zh-CN.txt", "WebView2Loader.dll", "zhaoxi.exe"];
    swap(path.join(src, "zhaoxi"), app, backup, files.filter(n => fs.existsSync(path.join(src,"zhaoxi",n))));
  }
  if (restart === "yes") {
    const exe = mac ? "/usr/bin/open" : path.join(app,"zhaoxi.exe");
    spawn(exe, mac ? [app] : [], { detached:true, stdio:"ignore", cwd:path.dirname(app) }).unref();
  }
  fs.rmSync(backup, { recursive:true, force:true });
  // A running Windows helper cannot delete its own node.exe.
  if (mac) fs.rmSync(dir, {recursive:true, force:true});
  else {
    fs.rmSync(src, {recursive:true,force:true});
    fs.writeFileSync(path.join(dir,"done"),"");
  }
}

// Windows may spell the same path differently in argv and the module URL.
// Node's entry-point flag also works after this script is copied to apply.mjs.
if (import.meta.main ?? ["check", "download", "apply"].includes(process.argv[2])) {
  const [, , action, ...args] = process.argv;
  try {
    if (action === "apply") await apply(...args);
    else console.log(await prepare(args[0], action));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}

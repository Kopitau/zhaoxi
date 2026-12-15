import fs from "node:fs";
import http from "node:http";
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

const api = "https://api.github.com/repos/Kopitau/zhaoxi/releases/";
const manifestLimit = 65536;

// The portable Node runtime does not inherit the Windows Internet Options
// proxy used by the webview. Only change this short-lived helper process.
export function windowsProxy(run = execFileSync) {
  try {
    const executable = path.join(process.env.SystemRoot || "C:\\Windows",
      "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const result = run(executable, ["-NoProfile", "-NonInteractive", "-Command",
      "$u=[uri]'https://github.com/'; $p=[Net.WebRequest]::GetSystemWebProxy(); if (!$p.IsBypassed($u)) { $p.GetProxy($u).AbsoluteUri }"],
      { encoding:"utf8", windowsHide:true, timeout:5000, stdio:["ignore","pipe","ignore"] }).trim();
    if (!result) return;
    const url = new URL(result);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
        url.pathname === "/" && !url.search && !url.hash && url.hostname !== "github.com") return url.origin;
  } catch { /* System proxy lookup is optional. */ }
}

function configureNetwork() {
  if (typeof http.setGlobalProxyFromEnv !== "function") return;
  const env = process.env;
  const proxy = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY ||
    (process.platform === "win32" ? windowsProxy() : undefined);
  if (!proxy) return;
  try {
    http.setGlobalProxyFromEnv({ HTTPS_PROXY: proxy, NO_PROXY: env.no_proxy || env.NO_PROXY || "" });
  } catch {
    throw Error("更新代理配置无效，请检查系统代理或 HTTPS_PROXY。");
  }
}

class TransferError extends Error {}

export function networkReason(error) {
  const code = error?.cause?.code || error?.code;
  if (error?.name === "TimeoutError" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code))
    return "连接超时";
  if (["ENOTFOUND","EAI_AGAIN"].includes(code)) return "域名解析失败";
  if (code === "ECONNREFUSED") return "连接被拒绝，请检查代理是否运行";
  if (["ECONNRESET","UND_ERR_SOCKET"].includes(code)) return "连接中断";
  if (/CERT|TLS|SSL/.test(code || "")) return "安全连接验证失败，请检查系统时间和证书";
  return "无法连接更新服务";
}

async function download(url, limit, binary = false) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(limit > 1024 * 1024 ? 300000 : 30000),
      headers: { Accept: binary ? "application/octet-stream" : "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new TransferError("无法连接更新服务（HTTP " + response.status + "）");
    }
    if (!response.url.startsWith("https://")) throw Error("更新服务未使用安全连接");
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw Error("更新文件过大");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof TypeError || error?.name === "TimeoutError" || error?.code === "ECONNRESET")
      throw new TransferError(networkReason(error));
    throw error;
  }
}

export async function releaseFile(name, version, limit) {
  const route = version ? "download/v" + version : "latest/download";
  const stage = version ? "下载更新包" : "读取更新清单";
  try {
    return await download(base + route + "/" + name, limit, true);
  } catch (first) {
    if (!(first instanceof TransferError)) throw first;
    // Use the public GitHub Releases API only for transport failures. Signature
    // and hash checks are mandatory on either path and cannot trigger fallback.
    try {
      const data = await download(api + (version ? "tags/v" + version : "latest"), 1024 * 1024);
      const asset = JSON.parse(data.toString()).assets?.find(item => item.name === name);
      if (!Number.isSafeInteger(asset?.id) || asset.id <= 0) throw Error("发布文件不存在");
      return await download(api + "assets/" + asset.id, limit, true);
    } catch (second) {
      const reason = second instanceof TransferError ? second.message : "无法读取发布文件";
      throw Error(stage + "失败。GitHub 下载地址：" + first.message + "。GitHub API：" + reason + "。");
    }
  }
}

export function updateError(error) {
  if (["EACCES","EPERM","EROFS"].includes(error?.code))
    return "程序目录无法写入，请将完整的朝夕程序移到当前用户可写的文件夹。";
  if (error?.code === "ENOSPC") return "磁盘空间不足，无法解压更新包。";
  if (error?.code === "EBUSY") return "程序文件被占用，请关闭使用朝夕目录的其他进程后重试。";
  if (error instanceof SyntaxError) return "更新清单格式异常，请检查 GitHub 连接。";
  return error.message || "更新程序未能完成操作。";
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
  configureNetwork();
  const metadata = JSON.parse((await releaseFile("update.json", null, manifestLimit)).toString());
  const release = validate(metadata, current, platform);
  if (!release) return "latest";
  if (action === "check") return "available:" + release.version;
  const { name, version, sha } = release;
  const bytes = await releaseFile(name, version, 200 * 1024 * 1024);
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
    console.error(updateError(e));
    process.exitCode = 1;
  }
}

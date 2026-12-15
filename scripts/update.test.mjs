import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync, sign} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {validate, newer, swap, checkWindowsBundle, windowsProxy, releaseFile, networkReason, updateError} from "../apps/desktop/updater.mjs";

test("only a signed, newer release for the current platform is offered", () => {
  const {privateKey, publicKey} = generateKeyPairSync("ed25519");
  const payload = JSON.stringify({version:"0.3.10", files:{"zhaoxi-0.3.10-windows-x64.zip":"a".repeat(64)}});
  const signature = sign(null,Buffer.from(payload),privateKey).toString("base64");
  const message = {payload,signature};
  const check = (data, version="0.3.2") => validate(data,version,"windows-x64",publicKey);
  assert.equal(check(message).version,"0.3.10");
  assert.equal(check(message,"0.3.10"),null);
  assert.equal(check(message,"0.4.0"),null);
  assert.throws(()=>check({...message,payload:payload+" "}));
  assert.throws(()=>validate(message,"0.3.2","macos-arm64",publicKey));
  assert.throws(()=>newer("../1.2.3","0.3.2"));
});
test("partial install rolls back all moved files, unrelated data survives", t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"zx-test-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const [src,dest,backup]=["src","dest","backup"].map(dir=>path.join(root,dir));
  for(const d of [src,dest,backup]) fs.mkdirSync(d);
  for(const file of ["service","app","private"]) fs.writeFileSync(path.join(dest,file),"old");
  fs.writeFileSync(path.join(src,"service"),"new");
  const apply=()=>swap(src,dest,backup,["service","app"]);
  assert.throws(apply);
  for(const file of ["service","app","private"]) assert.equal(fs.readFileSync(path.join(dest,file),"utf8"),"old");
  fs.writeFileSync(path.join(src,"app"),"new");
  apply();
  assert.equal(fs.readFileSync(path.join(dest,"app"),"utf8"),"new");
  assert.equal(fs.readFileSync(path.join(dest,"private"),"utf8"),"old");
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("the updater runs even when Windows path representations differ", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "朝夕 更新-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = path.join(dir, "service");
  fs.mkdirSync(service);
  for (const name of ["updater.mjs", "update.pub"]) {
    fs.copyFileSync(fileURLToPath(new URL("../apps/desktop/" + name, import.meta.url)), path.join(service, name));
  }
  // Keep the loader intact. Simulate a different drive-letter case only after
  // it has loaded the script and read the public key.
  const preload = `
    import fs from "node:fs";
    const read = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      const bytes = read.call(this, file, ...args);
      if (String(file).endsWith("update.pub")) {
        const resolve = fs.realpathSync;
        let n = 0;
        fs.realpathSync = (p, ...args) => String(p).endsWith(".mjs")
          ? (n++ === 0 ? "C:/App/updater.mjs" : "c:/App/updater.mjs")
          : resolve(p, ...args);
      }
      return bytes;
    };
    globalThis.fetch = async () => ({ ok: false, status: 503 });
  `;
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload),
    path.join(service, "updater.mjs"), "check", "0.3.2",
  ], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /无法连接更新服务/);
});

test("Windows staging rejects a missing runtime and an empty web entry before swapping", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-staging-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ["zhaoxi.exe", "service/server.mjs", "service/mcp.mjs", "service/web/index.html",
    "service/updater.mjs", "service/update.pub", "tools/wagent-mcp.cmd"]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "ok");
  }
  assert.throws(() => checkWindowsBundle(root), /node.exe/);
  fs.mkdirSync(path.join(root, "service/runtime"));
  fs.writeFileSync(path.join(root, "service/runtime/node.exe"), "ok");
  checkWindowsBundle(root);
  fs.truncateSync(path.join(root, "service/web/index.html"));
  assert.throws(() => checkWindowsBundle(root), /index.html/);
});

for (const persistent of [false, true]) {
  test("Windows file lock " + (persistent ? "restores the previous version" : "clears during replacement"), t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-lock-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const [src, dest, backup] = ["new", "installed", "backup"].map(name => path.join(root, name));
    for (const dir of [src, dest, backup]) fs.mkdirSync(dir);
    const files = ["service", "zhaoxi.exe"];
    for (const name of files) {
      fs.writeFileSync(path.join(dest, name), "old");
      fs.writeFileSync(path.join(src, name), "new");
    }
    let tries = 0;
    const waits = [];
    const install = () => swap(src, dest, backup, files, (from, to) => {
      if (from === path.join(dest, "zhaoxi.exe") && (++tries <= 2 || persistent))
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      fs.renameSync(from, to);
    }, ms => waits.push(ms));
    if (persistent) assert.throws(install, /locked/);
    else install();
    assert.equal(waits.length, persistent ? 6 : 2);
    for (const name of files) assert.equal(fs.readFileSync(path.join(dest, name), "utf8"), persistent ? "old" : "new");
  });
}

test("Windows Internet Options proxy is optional and never exposes credentials", () => {
  assert.equal(windowsProxy(() => "http://127.0.0.1:7890/\r\n"), "http://127.0.0.1:7890");
  assert.equal(windowsProxy(() => ""), undefined);
  assert.equal(windowsProxy(() => "http://example:secret@localhost:8080"), undefined);
  assert.equal(windowsProxy(() => { throw Error("disabled"); }), undefined);
  assert.match(networkReason({ cause: { code: "ENOTFOUND" } }), /域名/);
  assert.match(networkReason({ cause: { code: "ECONNREFUSED" } }), /代理/);
  assert.match(networkReason({ name: "TimeoutError" }), /超时/);
  assert.match(updateError({code:"ENOSPC"}), /磁盘空间/);
  assert.match(updateError({code:"EACCES"}), /目录无法写入/);
});

test("manifest fallback uses the public API asset ID and still requires a valid signature", async t => {
  const seen = [];
  const response = (url, json) => Object.defineProperty(Response.json(json), "url", {value: url});
  t.mock.method(globalThis,"fetch",async (url, init) => {
    seen.push(url);
    if (seen.length === 1) throw new TypeError("fetch failed");
    if (seen.length === 2) return response(url,{assets:[{id:1337,name:"update.json",url:"https://other.invalid"}]});
    assert.equal(init.headers.Accept,"application/octet-stream");
    return response(url, {payload:"{}",signature:"bad"});
  });
  const data = await releaseFile("update.json",null,65536);
  assert.equal(seen[2],"https://api.github.com/repos/Kopitau/zhaoxi/releases/assets/1337");
  assert.throws(() => validate(JSON.parse(data),"0.4.2","windows-x64"),/签名无效/);
});

test("primary and fallback failures identify the check stage without blaming install permissions", async t => {
  t.mock.method(globalThis,"fetch",async () => Response.json({}, {status:403}));
  await assert.rejects(releaseFile("update.json",null,65536),/读取更新清单失败.*HTTP 403.*GitHub API.*HTTP 403/);
});

test("versioned package fallback requests the exact release and enforces the size bound", async t => {
  const urls = [];
  t.mock.method(globalThis,"fetch",async url => {
    urls.push(url);
    if (urls.length === 1) return Response.json({}, {status:502});
    const data = urls.length===2 ? {assets:[{id:88,name:"test.zip"}]} : "too large";
    return Object.defineProperty(Response.json(data),"url",{value:url});
  });
  await assert.rejects(releaseFile("test.zip","0.4.2",4),/下载更新包失败/);
  assert.equal(urls[1],"https://api.github.com/repos/Kopitau/zhaoxi/releases/tags/v0.4.2");
  assert.equal(urls.length,3);
});

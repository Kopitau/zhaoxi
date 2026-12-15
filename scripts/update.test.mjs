import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync, sign} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {validate, newer, swap, checkWindowsBundle} from "../apps/desktop/updater.mjs";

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

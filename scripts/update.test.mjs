import {test} from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  validate,
  verifyStagedPackage,
  sameInstallRoot,
  newer,
  swap,
  checkWindowsBundle,
  windowsProxy,
  releaseFile,
  networkReason,
  updateError,
} from "../apps/desktop/updater.mjs";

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

function signedStage(t, platform) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "朝夕 待更新-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = platform === "macos-arm64" ? path.join(root, "朝夕.app") : root;
  fs.mkdirSync(app, { recursive: true });
  const stage = fs.mkdtempSync(path.join(root, ".zhaoxi-update-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bytes = Buffer.from("test payload");
  const name = "zhaoxi-0.4.2-" + platform + ".zip";
  const payload = JSON.stringify({
    version: "0.4.2",
    files: { [name]: createHash("sha256").update(bytes).digest("hex") },
  });
  const metadata = { payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") };
  fs.writeFileSync(path.join(stage, "update.json"), JSON.stringify(metadata));
  fs.writeFileSync(path.join(stage, "update.pub"), publicKey.export({ type: "spki", format: "pem" }));
  fs.writeFileSync(path.join(stage, "package.zip"), bytes);
  fs.copyFileSync(
    fileURLToPath(new URL("../apps/desktop/updater.mjs", import.meta.url)),
    path.join(stage, "apply.mjs"),
  );
  return { root, app, stage, bytes, publicKey, metadata };
}

for (const target of ["windows-x64", "macos-arm64"]) {
  test(target + " rechecks the original signature, staged bytes and version at exit", (t) => {
    const { stage, bytes, publicKey, metadata } = signedStage(t, target);
    const read = (current = "0.3.2", expected = "0.4.2") =>
      verifyStagedPackage(stage, current, expected, target, publicKey);
    assert.deepEqual(read(), bytes);
    assert.throws(() => read("0.4.2"), /版本/);
    assert.throws(() => read("0.3.2", "0.4.4"), /版本/);
    fs.writeFileSync(
      path.join(stage, "update.json"),
      JSON.stringify({ ...metadata, payload: metadata.payload + " " }),
    );
    assert.throws(() => read(), /签名/);
    fs.writeFileSync(path.join(stage, "update.json"), JSON.stringify(metadata));
    fs.writeFileSync(path.join(stage, "package.zip"), "modified package");
    assert.throws(() => read(), /校验失败/);
    fs.unlinkSync(path.join(stage, "package.zip"));
    assert.throws(() => read(), /不完整/);
  });

  test(target + " only reopens the retained version after an explicitly requested restart", (t) => {
    for (const restart of ["yes", "no"]) {
      const { root, app, stage } = signedStage(t, target);
      fs.writeFileSync(path.join(stage, "package.zip"), "corrupted");
      const record = path.join(root, "launch.json");
      const preload = `
        import fs from "node:fs";
        import cp from "node:child_process";
        import {syncBuiltinESMExports} from "node:module";
        import {EventEmitter} from "node:events";
        Object.defineProperty(process,"platform",{value:${JSON.stringify(target === "windows-x64" ? "win32" : "darwin")}});
        cp.spawn=(command,args)=>{
          fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({command,args}));
          const process=new EventEmitter();
          process.unref=()=>{};
          queueMicrotask(()=>{process.emit("spawn");process.emit("exit",0)});
          return process;
        };
        syncBuiltinESMExports();
      `;
      const child = spawnSync(process.execPath, ["--version"]);
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "data:text/javascript," + encodeURIComponent(preload),
          path.join(stage, "apply.mjs"),
          "apply",
          String(child.pid),
          app,
          restart,
          "0.3.2",
          "0.4.2",
        ],
        { encoding: "utf8", timeout: 5000 },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /校验失败/);
      assert.equal(fs.existsSync(record), restart === "yes");
      if (restart === "yes")
        assert.deepEqual(
          JSON.parse(fs.readFileSync(record, "utf8")),
          target === "macos-arm64"
            ? { command: "/usr/bin/open", args: [app] }
            : { command: path.join(app, "zhaoxi.exe"), args: [] },
        );
    }
  });

  test(target + " refuses a corrupted download before moving the installed app", (t) => {
    const { app, stage } = signedStage(t, target);
    fs.writeFileSync(path.join(app, "old-version"), "keep");
    // Deliberately leave an obsolete directory that looks like a valid preview.
    fs.mkdirSync(path.join(stage, "new", target === "windows-x64" ? "zhaoxi" : path.basename(app)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(stage, "package.zip"), "corrupted");
    const platform = target === "windows-x64" ? "win32" : "darwin";
    const script = "Object.defineProperty(process,'platform',{value:" + JSON.stringify(platform) + "})";
    const pid = spawnSync(process.execPath, ["--version"]).pid;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(script),
        path.join(stage, "apply.mjs"),
        "apply",
        String(pid),
        app,
        "no",
        "0.3.2",
        "0.4.2",
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /校验失败/);
    assert.equal(fs.readFileSync(path.join(app, "old-version"), "utf8"), "keep");
    assert.equal(fs.existsSync(path.join(stage, "old")), false);
    assert.equal(fs.readFileSync(path.join(stage, "failed"), "utf8"), path.basename(app));

    const service = path.join(app, target === "macos-arm64" ? "Contents/Resources/service" : "service");
    fs.mkdirSync(service, { recursive: true });
    fs.copyFileSync(path.join(stage, "apply.mjs"), path.join(service, "updater.mjs"));
    fs.copyFileSync(path.join(stage, "update.pub"), path.join(service, "update.pub"));
    fs.writeFileSync(path.join(stage, "unrelated"), "private");
    const old = fs.mkdtempSync(path.join(path.dirname(stage), ".zhaoxi-update-"));
    for (const name of ["failed", "update.pub", "apply.mjs"])
      fs.copyFileSync(path.join(stage, name), path.join(old, name));
    fs.mkdirSync(path.join(old, "old"));
    fs.writeFileSync(path.join(old, "old", "user-backup"), "backup");
    const retry = () =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "data:text/javascript," +
            encodeURIComponent(script + ";globalThis.fetch=async()=>Response.json({},{status:503})"),
          path.join(service, "updater.mjs"),
          "check",
          "0.3.2",
        ],
        { encoding: "utf8", timeout: 5000 },
      );
    assert.match(retry().stderr, /上次安装未完成/);
    assert.match(retry().stderr, /读取更新清单失败/);
    assert.equal(fs.existsSync(path.join(stage, "package.zip")), false);
    assert.equal(fs.readFileSync(path.join(stage, "unrelated"), "utf8"), "private");
    assert.equal(fs.readFileSync(path.join(old, "old", "user-backup"), "utf8"), "backup");
  });
}

test("an equivalent directory spelling can never authorize an unrelated target", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-roots-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  assert.equal(sameInstallRoot(root, path.join(sub, "..")), true);
  assert.equal(sameInstallRoot(root, sub), false);
});

test("a failed relaunch can restore the previous application", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-relaunch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [dest, src, backup] = ["installed", "new", "old"].map((name) => path.join(root, name));
  for (const dir of [dest, src, backup]) fs.mkdirSync(dir);
  for (const [dir, text] of [
    [dest, "previous"],
    [src, "updated"],
  ])
    fs.writeFileSync(path.join(dir, "zhaoxi.exe"), text);
  const rollback = swap(src, dest, backup, ["zhaoxi.exe"]);
  assert.equal(fs.readFileSync(path.join(dest, "zhaoxi.exe"), "utf8"), "updated");
  assert.throws(() => rollback(Error("launch failed")), /launch failed/);
  assert.equal(fs.readFileSync(path.join(dest, "zhaoxi.exe"), "utf8"), "previous");
});

test("an empty marker cannot authorize deletion of unrelated Windows files", (t) => {
  const { app, stage } = signedStage(t, "windows-x64");
  const service = path.join(app, "service");
  fs.mkdirSync(service);
  fs.copyFileSync(path.join(stage, "apply.mjs"), path.join(service, "updater.mjs"));
  fs.copyFileSync(path.join(stage, "update.pub"), path.join(service, "update.pub"));
  for (const name of ["package.zip", "update.json"]) fs.unlinkSync(path.join(stage, name));
  fs.writeFileSync(path.join(stage, "apply.mjs"), "unrecognized");
  fs.writeFileSync(path.join(stage, "done"), "");
  fs.writeFileSync(path.join(stage, "node.exe"), "private");
  fs.writeFileSync(path.join(stage, "用户文件"), "user");
  const preload =
    'Object.defineProperty(process,"platform",{ value:"win32" });globalThis.fetch=async()=>Response.json({},{status:503});';
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      path.join(service, "updater.mjs"),
      "check",
      "0.4.2",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.match(result.stderr, /读取更新清单失败/);
  assert.equal(fs.readFileSync(path.join(stage, "node.exe"), "utf8"), "private");
  assert.equal(fs.readFileSync(path.join(stage, "用户文件"), "utf8"), "user");
  assert.equal(fs.statSync(path.join(stage, "done")).size, 0);
});

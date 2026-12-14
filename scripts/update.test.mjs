import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync, sign} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {validate, newer, swap} from "../apps/desktop/updater.mjs";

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

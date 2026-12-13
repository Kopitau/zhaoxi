#!/usr/bin/env node
// Explicit one-time migration. Wagent never needs the old installation at runtime.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

process.umask(0o077);
const legacyHome = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
const newHome = process.env.WAGENT_HOME || path.join(os.homedir(), ".wagent");
const source = path.resolve(
  process.env.T3_LIBRARY_DIR || path.join(legacyHome, "userdata/research-library"),
);
const target = path.resolve(process.env.WAGENT_LIBRARY_DIR || path.join(newHome, "data/research-library"));
const parent = path.dirname(target);
const legacySync = path.join(legacyHome, "zhaoxi-relay.json");
const syncFile = path.join(newHome, "vps-sync.json");
const copySync = process.argv.includes("--with-sync");
if (source === target || target.startsWith(source + path.sep) || source.startsWith(target + path.sep)) {
  throw new Error("源目录和目标目录必须相互独立。");
}
if (!fs.existsSync(path.join(source, "library.sqlite"))) throw new Error("找不到原研究库。");
fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
if (fs.realpathSync(parent) === fs.realpathSync(source)) throw new Error("目标目录不能位于源目录中。");

function migrateLibrary() {
  if (fs.existsSync(target) && !process.argv.includes("--force")) {
    console.log("目标研究库已存在，已保留现有内容。");
    return;
  }
  const temp = fs.mkdtempSync(path.join(parent, ".import-"));
  return snapshot(temp)
    .then(() => {
      const previous = target + ".bak-" + Date.now();
      if (fs.existsSync(target)) fs.renameSync(target, previous);
      try {
        fs.renameSync(temp, target);
      } catch (error) {
        if (fs.existsSync(previous)) fs.renameSync(previous, target);
        throw error;
      }
    })
    .finally(() => fs.rmSync(temp, { recursive: true, force: true }));
}

async function snapshot(temp) {
  const sourceDb = new DatabaseSync(path.join(source, "library.sqlite"), { readOnly: true });
  const destination = path.join(temp, "library.sqlite");
  try {
    await backup(sourceDb, destination);
  } finally {
    sourceDb.close();
  }
  const copy = new DatabaseSync(destination);
  try {
    if (copy.prepare("PRAGMA quick_check").get().quick_check !== "ok") {
      throw new Error("研究库快照未通过 SQLite 完整性检查。");
    }
    const blobs = path.join(source, "blobs");
    if (fs.existsSync(blobs)) {
      fs.mkdirSync(path.join(temp, "blobs"), { mode: 0o700 });
      for (const item of fs.readdirSync(blobs, { withFileTypes: true })) {
        if (!item.isFile()) throw new Error("附件目录含非常规文件，请先检查。");
        const destinationFile = path.join(temp, "blobs", item.name);
        fs.copyFileSync(path.join(blobs, item.name), destinationFile, fs.constants.COPYFILE_FICLONE);
        const hash = item.name.split(".")[0];
        if (/^[0-9a-f]{64}$/i.test(hash)) {
          const digest = createHash("sha256");
          for await (const bytes of fs.createReadStream(destinationFile)) digest.update(bytes);
          if (digest.digest("hex") !== hash) throw new Error("附件校验失败，已中止迁移。");
        }
      }
    }
    for (const table of ["entries", "intel_items", "reading_paragraphs", "study_items"]) {
      if (copy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        console.log(table, copy.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
      }
    }
  } finally {
    copy.close();
  }
}

await migrateLibrary();
if (copySync && fs.existsSync(legacySync) && !fs.existsSync(syncFile)) {
  const body = fs.readFileSync(legacySync, "utf8");
  JSON.parse(body);
  fs.mkdirSync(newHome, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(newHome, ".sync-import-"));
  try {
    const staged = path.join(temp, "vps-sync.json");
    fs.writeFileSync(staged, body, { mode: 0o600 });
    fs.linkSync(staged, syncFile);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  console.log("同步设置已迁入 Wagent。");
}

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as sqlite from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { LibraryValidationError } from "@wagent/research-library";
import { openLibraryDatabase, SCHEMA_VERSION, type LibraryDatabase } from "@wagent/research-library/server";

const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const id = z.string().uuid();
const summary = z
  .object({
    id,
    format: z.literal(1),
    createdAt: z.string().datetime(),
    reason: z.enum(["manual", "rollback"]),
    database: hash,
    entries: z.number().int().nonnegative(),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().positive(),
    missing: z.number().int().nonnegative(),
  })
  .strict();
type BackupInfo = z.infer<typeof summary>;
const plan = z.object({ id, database: hash, operation: id }).strict();
const manifest = (dir: string) => path.join(dir, "manifest.json");
const directory = (root: string) => path.join(root, "backups");
const pending = (root: string) => path.join(directory(root), "restore-pending.json");
const receipt = (root: string) => path.join(directory(root), "last-restore.json");
const invalid = (message: string) => new LibraryValidationError("backup", message);
const active = new Set<string>();
function requireBackupSupport() {
  if (typeof sqlite.backup !== "function")
    throw invalid("当前 Node.js 不支持在线备份。请先升级到 Node.js 24 再创建或恢复备份。");
  return sqlite.backup;
}

function plainDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw invalid("备份目录不能指向其他位置。");
}
function regular(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw invalid("备份中包含无效文件或链接。");
  return stat;
}
function readJson(file: string) {
  const stat = regular(file);
  if (!stat) return null;
  if (stat.size > 16384) throw invalid("备份描述过大。");
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
}
function writeJson(file: string, data: unknown) {
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
async function checksum(file: string) {
  if (!regular(file)) throw invalid("备份所需文件不存在。");
  const sha = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) sha.update(chunk);
  return sha.digest("hex");
}
function inspectDatabase(file: string) {
  if (!regular(file)) throw invalid("找不到备份数据库。");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    if (Number(db.prepare("PRAGMA user_version").get()?.user_version) > SCHEMA_VERSION)
      throw invalid("备份来自更新版本的朝夕，请升级应用后再恢复。");
    if (
      db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()
    )
      throw invalid("书库数据库未通过完整性检查。");
    const entries = Number(db.prepare("SELECT count(*) AS n FROM entries").get()!.n);
    const copies = new Map<string, string>();
    for (const row of db
      .prepare(
        "SELECT DISTINCT blob_sha256 AS digest,kind FROM entries WHERE blob_sha256 IS NOT NULL AND kind IN ('pdf','epub')",
      )
      .all()) {
      const digest = hash.parse(row.digest);
      copies.set("blobs/" + digest + "." + row.kind, digest);
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entry_resources'").get()) {
      for (const row of db.prepare("SELECT DISTINCT digest FROM entry_resources").all()) {
        const digest = hash.parse(row.digest);
        copies.set("resources/" + digest.slice(0, 2) + "/" + digest, digest);
      }
    }
    return { entries, copies };
  } finally {
    db.close();
  }
}

function itemPath(root: string, relative: string, create = false) {
  const parts = relative.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    if (create) plainDir(dir);
    else {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw invalid("原件路径包含链接，已停止操作。");
    }
  }
  return path.join(dir, parts.at(-1)!);
}
async function copyVerified(src: string, dest: string, expected: string) {
  if (regular(dest)) {
    if ((await checksum(dest)) !== expected) throw invalid("本地同名原件校验失败，未覆盖已有文件。");
    return;
  }
  const tmp = dest + "." + randomUUID() + ".part";
  try {
    await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    await fs.promises.chmod(tmp, 0o600);
    if ((await checksum(tmp)) !== expected) throw invalid("复制的原件与书库记录不一致，已停止操作。");
    await fs.promises.rename(tmp, dest);
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

async function create(
  root: string,
  snapshot: (destination: string) => Promise<number>,
  reason: BackupInfo["reason"],
  fallbackRoot?: string,
) {
  plainDir(directory(root));
  const key = randomUUID();
  const stage = path.join(directory(root), "." + key);
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    const database = path.join(stage, "library.sqlite");
    await snapshot(database);
    fs.chmodSync(database, 0o600);
    const { entries, copies } = inspectDatabase(database);
    let bytes = fs.statSync(database).size,
      files = 0,
      missing = 0;
    for (const [relative, sha] of copies) {
      let src = itemPath(root, relative);
      if (!regular(src) && fallbackRoot) src = itemPath(fallbackRoot, relative);
      const stat = regular(src);
      if (!stat) {
        missing++;
        continue;
      }
      await copyVerified(src, itemPath(stage, relative, true), sha);
      files++;
      bytes += stat.size;
    }
    const meta: BackupInfo = {
      format: 1,
      id: key,
      reason,
      createdAt: new Date().toISOString(),
      entries,
      bytes,
      files,
      missing,
      database: await checksum(database),
    };
    writeJson(manifest(stage), meta);
    fs.renameSync(stage, path.join(directory(root), key));
    return meta;
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true });
  }
}

function load(root: string, key: string) {
  const dir = path.join(directory(root), id.parse(key));
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw invalid("备份目录不存在。");
  const meta = summary.parse(readJson(manifest(dir)));
  if (meta.id !== key) throw invalid("备份编号不匹配。");
  return meta;
}

async function verify(root: string, key: string) {
  const meta = load(root, key);
  const dir = path.join(directory(root), key);
  const file = path.join(dir, "library.sqlite");
  if ((await checksum(file)) !== meta.database) throw invalid("数据库校验失败，未更改当前书库。");
  const { entries, copies } = inspectDatabase(file);
  if (entries !== meta.entries || copies.size !== meta.files + meta.missing)
    throw invalid("备份清单与数据库不符。");
  let missing = 0;
  for (const [name, sha] of copies) {
    const src = itemPath(dir, name);
    if (!regular(src)) {
      missing++;
      continue;
    }
    if ((await checksum(src)) !== sha) throw invalid("备份原件损坏，未更改当前书库。");
  }
  if (missing !== meta.missing || missing > 0)
    throw invalid("备份缺少 " + missing + " 个原件，不能进行完整恢复。");
  return { meta, file, copies, dir };
}

function list(root: string) {
  const items: BackupInfo[] = [];
  let invalidItems = 0;
  for (const name of fs.readdirSync(directory(root))) {
    if (!id.safeParse(name).success) continue;
    try {
      items.push(load(root, name));
    } catch {
      invalidItems++;
    }
  }
  const request = plan.safeParse(readJson(pending(root)));
  return {
    path: directory(root),
    items: items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    invalidItems,
    pending: request.success ? request.data.id : null,
    last: readJson(receipt(root)),
  };
}

export async function manageBackups(db: LibraryDatabase, root: string, body?: unknown) {
  plainDir(directory(root));
  if (body === undefined) return list(root);
  const req = z
    .discriminatedUnion("action", [
      z.object({ action: z.literal("create") }).strict(),
      z.object({ action: z.literal("verify"), id }).strict(),
      z.object({ action: z.literal("cancel"), id }).strict(),
      z
        .object({ action: z.literal("restore"), id, database: hash, confirmation: z.literal("恢复") })
        .strict(),
    ])
    .parse(body);
  if (active.has(root)) throw invalid("已有备份操作正在进行。");
  active.add(root);
  try {
    if (req.action === "create" || req.action === "restore") requireBackupSupport();
    if (req.action === "create") await create(root, db.snapshot, "manual");
    if (req.action === "verify") await verify(root, req.id);
    if (req.action === "restore") {
      const { meta } = await verify(root, req.id);
      if (meta.database !== req.database) throw invalid("备份已变化，请重新核对。");
      if (regular(pending(root))) throw invalid("已安排恢复，请先取消原请求。");
      writeJson(pending(root), { id: req.id, database: req.database, operation: randomUUID() });
    }
    if (req.action === "cancel") {
      const request = plan.parse(readJson(pending(root)));
      if (req.id !== request.id) throw invalid("恢复请求已变化。");
      fs.unlinkSync(pending(root));
    }
    return list(root);
  } finally {
    active.delete(root);
  }
}

// Only the desktop/local HTTP server, never an incidental stdio client, can
// consume an explicit restore request. Use SQLite online backup in both
// directions to avoid replacing an open WAL database by filesystem rename.
function acquireRestoreLock(root: string) {
  const file = path.join(directory(root), "restore-active.json");
  if (regular(file)) {
    const previous = z.object({ pid: z.number().int().positive() }).parse(readJson(file));
    let alive = true;
    try {
      process.kill(previous.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
    }
    if (alive) throw invalid("另一个朝夕进程正在恢复书库。");
    fs.unlinkSync(file);
  }
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
  return file;
}

export async function restoreOnStartup(root: string, notify?: () => void) {
  if (!fs.existsSync(pending(root))) return false;
  plainDir(directory(root));
  const locked = acquireRestoreLock(root);
  let rollback: string | undefined;
  let committed = false;
  const staging = path.join(directory(root), ".incoming-" + randomUUID());
  let current: DatabaseSync | undefined;
  let observed: unknown;
  const heartbeat = notify ? setInterval(notify, 5000) : undefined;
  try {
    notify?.();
    const request = plan.parse(readJson(pending(root)));
    const backup = requireBackupSupport();
    const destination = path.join(root, "library.sqlite");
    let access = JSON.stringify({ http: "off", stdio: "off", models: false });
    if (regular(destination)) {
      current = new DatabaseSync(destination, { readOnly: true });
      observed = current.prepare("PRAGMA data_version").get()?.data_version;
      const pref = current.prepare("SELECT value_json FROM reading_preferences WHERE scope_key=?");
      const done = pref.get("local:lastRestore")?.value_json;
      // The process may have stopped between SQLite commit and receipt cleanup.
      // The marker moves atomically with the restored database. Never replay it.
      if (typeof done === "string") {
        const saved = z.object({ operation: id, rollback: id.optional() }).safeParse(JSON.parse(done));
        if (saved.success && saved.data.operation === request.operation) {
          committed = true;
          rollback = saved.data.rollback;
          writeJson(receipt(root), { id: request.id, ok: true, rollback, at: new Date().toISOString() });
          return true;
        }
      }
      const value = pref.get("local:mcpAccess")?.value_json;
      access =
        typeof value === "string" ? value : JSON.stringify({ http: "write", stdio: "write", models: true });
    }
    const { file, dir, copies, meta } = await verify(root, request.id);
    if (request.database !== meta.database) throw invalid("请求的备份内容已变化。");
    if (current) {
      // Previously missing files can be recovered from the verified snapshot if
      // their digest is identical. Never strand edits behind a partial rollback.
      const safety = await create(root, (dest) => backup(current!, dest), "rollback", dir);
      rollback = safety.id;
      if (safety.missing)
        throw invalid(
          "恢复前的书库缺少 " + safety.missing + " 个原件，无法完整回退。已保留当前数据库，请先补齐原件。",
        );
      await verify(root, rollback);
    }
    for (const [name, sha] of copies)
      await copyVerified(itemPath(dir, name), itemPath(root, name, true), sha);
    await copyVerified(file, staging, request.database);
    // Exercise migrations and prepare the real reader queries against the
    // staged copy first. An intact SQLite file is not necessarily a usable library.
    const check = openLibraryDatabase({ dbPath: staging });
    try {
      const one = check.listEntries({ limit: 1 }).items[0];
      if (one) check.getReadingState(one.id, { includePages: true });
      check.listStudyTree();
    } finally {
      check.close();
    }
    const incoming = new DatabaseSync(staging);
    try {
      incoming.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;");
      incoming.exec("UPDATE background_jobs SET owner=NULL,pid=NULL WHERE owner IS NOT NULL");
      const set = incoming.prepare(
        "INSERT OR REPLACE INTO reading_preferences(scope_key,value_json,updated_at) VALUES(?,?,?)",
      );
      const now = new Date().toISOString();
      set.run("jobs:paused", "true", now);
      set.run("local:restoreHold", "true", now);
      set.run("local:mcpAccess", access, now);
      // Keep machine-bound controls local, including their implicit defaults.
      // The unconfirmed translation records belong to the restored content.
      incoming.exec(`DELETE FROM reading_preferences WHERE scope_key IN
        ('jobs:translateFiles','jobs:screenBeforeModel','jobs:automaticAiLimit')
        OR (length(scope_key)=77 AND scope_key GLOB 'coordination:*' AND
          substr(scope_key,14) NOT GLOB '*[^0-9a-f]*')`);
      if (current) {
        for (const row of current
          .prepare(
            "SELECT scope_key,value_json FROM reading_preferences WHERE scope_key GLOB 'coordination:*'",
          )
          .all()) {
          if (typeof row.scope_key === "string" && /^coordination:[a-f0-9]{64}$/u.test(row.scope_key))
            set.run(row.scope_key, row.value_json!, now);
        }
        // Restoring content must not refund model usage or undo local controls.
        for (const { scope_key, value_json } of current
          .prepare(
            `SELECT scope_key,value_json FROM reading_preferences
          WHERE scope_key IN ('jobs:automaticAiLimit','jobs:screenBeforeModel','jobs:translateFiles')`,
          )
          .all())
          set.run(scope_key!, value_json!, now);
        const usage =
          incoming.prepare(`INSERT INTO library_ai_daily_usage(usage_date,count,updated_at) VALUES(?,?,?)
          ON CONFLICT(usage_date) DO UPDATE SET count=max(count,excluded.count),updated_at=max(updated_at,excluded.updated_at)`);
        for (const row of current
          .prepare("SELECT usage_date,count,updated_at FROM library_ai_daily_usage")
          .all())
          usage.run(row.usage_date!, row.count!, row.updated_at!);
      }
      set.run("local:lastRestore", JSON.stringify({ operation: request.operation, rollback }), now);
      if (current && current.prepare("PRAGMA data_version").get()?.data_version !== observed)
        throw invalid("恢复期间书库发生写入。请退出其他使用书库的客户端后重试。");
      if (plan.parse(readJson(pending(root))).operation !== request.operation)
        throw invalid("恢复请求已变化，请重新核对。");
      await backup(incoming, destination);
      committed = true;
    } finally {
      incoming.close();
    }
    writeJson(receipt(root), { id: request.id, ok: true, rollback, at: new Date().toISOString() });
  } catch (error) {
    writeJson(receipt(root), {
      ok: false,
      rollback,
      at: new Date().toISOString(),
      message: committed
        ? "数据库已恢复，写入回执失败。"
        : error instanceof LibraryValidationError
          ? error.message
          : "恢复未完成。请检查数据库、磁盘空间和备份完整性。",
    });
  } finally {
    clearInterval(heartbeat);
    current?.close();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(staging + suffix, { force: true });
    fs.rmSync(pending(root), { force: true });
    fs.rmSync(locked, { force: true });
  }
  return committed;
}

import type { DatabaseSync } from "node:sqlite";
import { LibraryValidationError } from "../errors.ts";

// Files are stored by digest under the private library directory. Names below
// are display/lookup keys only. They are never joined onto a filesystem path.
export interface LibraryResource {
  readonly role: "source" | "media" | "image";
  readonly name: string;
  readonly digest: string;
  readonly mime: string;
  readonly size: number;
}

export interface ResourceSet {
  copyOf?: string;
  folder?: { group: string; name: string };
  references?: readonly {
    key?: string;
    id: string;
    page: number;
    anchor: string | null;
    seconds?: number;
    revision: number;
  }[];
  assets: readonly LibraryResource[];
}

export function migrateResources(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_versions (
      entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
      version INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS entry_resources (
      entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('source','image','media')),
      name TEXT NOT NULL,
      digest TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL CHECK(size>0),
      PRIMARY KEY(entry_id,role,name)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS resource_hash ON entry_resources(digest);
    CREATE TABLE IF NOT EXISTS import_paths (
      entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      UNIQUE(group_id,name)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS knowledge_references (
      note_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, page INTEGER NOT NULL, anchor TEXT, seconds REAL, target_revision INTEGER NOT NULL,
      PRIMARY KEY(note_id, ordinal)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS knowledge_links (
      left_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      right_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK(left_id < right_id),
      PRIMARY KEY(left_id,right_id)
    ) STRICT;
  `);
  if (
    !db
      .prepare("PRAGMA table_info(knowledge_references)")
      .all()
      .some((c) => c.name === "passage_key")
  )
    db.exec("ALTER TABLE knowledge_references ADD COLUMN passage_key TEXT");
  // Changes from desktop, sync and independent stdio connections must all
  // invalidate the same passage cache, even within one timestamp tick.
  for (const table of ["reading_paragraphs", "reading_questions", "entry_pages", "reading_insights"]) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const id = event === "DELETE" ? "old.entry_id" : "new.entry_id";
      db.exec(`CREATE TRIGGER IF NOT EXISTS knowledge_${table}_${event}
        AFTER ${event} ON ${table} WHEN EXISTS(SELECT 1 FROM entries WHERE id=${id})
        BEGIN
          INSERT INTO knowledge_versions(entry_id,version) VALUES(${id},1)
            ON CONFLICT(entry_id) DO UPDATE SET version=version+1;
        END;`);
    }
  }
}

export function createResourceStore(db: DatabaseSync) {
  const insert = db.prepare(
    "INSERT OR REPLACE INTO entry_resources(entry_id,role,name,digest,mime,size) VALUES(?,?,?,?,?,?)",
  );
  const assets = db.prepare(
    "SELECT role,name,digest,mime,size FROM entry_resources WHERE entry_id=? ORDER BY name",
  );
  const folder = db.prepare("SELECT group_id AS folder, name FROM import_paths WHERE entry_id=?");
  const siblings = db.prepare("SELECT name,entry_id AS id FROM import_paths WHERE group_id=?");
  return {
    versions() {
      return db
        .prepare(
          `SELECT e.id,e.title,e.kind,e.revision,coalesce(k.version,0) AS version
        FROM entries e LEFT JOIN knowledge_versions k ON e.id=k.entry_id ORDER BY e.updated_at DESC,e.rowid DESC`,
        )
        .all() as { id: string; title: string; kind: string; revision: number; version: number }[];
    },
    attach(entryId: string, resources: ResourceSet) {
      if (resources.copyOf) {
        const origin = resources.copyOf;
        if (
          !db.prepare("SELECT 1 FROM entries WHERE id=? AND kind='note'").get(origin) &&
          !assets
            .all(origin)
            .some((file) => file.role === "source" && /\.(?:md|markdown)$/iu.test(String(file.name)))
        )
          throw new LibraryValidationError("copyOf", "原笔记已删除，无法复制原件和引用。请保留草稿。");
        // Retain the folder's relative base without shadowing any existing path.
        // Copy the original ordinal even if a previous reference has disappeared.
        const current = folder.get(origin) as { folder: string; name: string } | undefined;
        if (current) {
          const dir = current.name.slice(0, current.name.lastIndexOf("/") + 1);
          db.prepare("INSERT INTO import_paths(entry_id,group_id,name) VALUES (?,?,?)").run(
            entryId,
            current.folder,
            dir + "副本-" + entryId + ".md",
          );
        }
        db.prepare(
          `INSERT INTO entry_resources(entry_id,role,name,digest,mime,size)
          SELECT ?,role,name,digest,mime,size FROM entry_resources WHERE entry_id=? AND role!='media'`,
        ).run(entryId, origin);
        db.prepare(
          `INSERT INTO knowledge_references(note_id,target_id,ordinal,page,anchor,seconds,target_revision,passage_key)
          SELECT ?,target_id,ordinal,page,anchor,seconds,target_revision,passage_key FROM knowledge_references WHERE note_id=?`,
        ).run(entryId, origin);
        db.prepare(
          `INSERT OR IGNORE INTO knowledge_links(left_id,right_id,note,created_at)
          SELECT min(?, target_id), max(?, target_id), '笔记引用', ? FROM knowledge_references WHERE note_id=?`,
        ).run(entryId, entryId, new Date().toISOString(), entryId);
      }
      if (resources.folder) {
        const { group, name } = resources.folder;
        if (!/^[a-f0-9-]{36}$/u.test(group) || !name || name.length > 1024)
          throw new LibraryValidationError("folder", "无效的导入目录。");
        db.prepare("INSERT INTO import_paths(entry_id,group_id,name) VALUES(?,?,?)").run(
          entryId,
          group,
          name,
        );
      }
      for (const [index, ref] of (resources.references ?? []).entries()) {
        const source = db.prepare("SELECT revision FROM entries WHERE id=?").get(ref.id);
        if (!source || source.revision !== ref.revision)
          throw new LibraryValidationError("reference", "引用资料已改变。");
        db.prepare(
          "INSERT INTO knowledge_references(note_id,target_id,ordinal,page,anchor,seconds,target_revision,passage_key) VALUES (?,?,?,?,?,?,?,?)",
        ).run(
          entryId,
          ref.id,
          index + 1,
          ref.page,
          ref.anchor,
          ref.seconds ?? null,
          ref.revision,
          ref.key ?? null,
        );
        const [left, right] = [entryId, ref.id].sort();
        db.prepare(
          "INSERT OR IGNORE INTO knowledge_links(left_id,right_id,note,created_at) VALUES (?,?,?,?)",
        ).run(left!, right!, "笔记引用", new Date().toISOString());
      }
      for (const asset of resources.assets) {
        if (
          !/^[a-f0-9]{64}$/u.test(asset.digest) ||
          !asset.name ||
          asset.name.length > 1024 ||
          !Number.isSafeInteger(asset.size) ||
          asset.size <= 0 ||
          !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(asset.mime)
        )
          throw new LibraryValidationError("resource", "附件信息无效。");
        insert.run(entryId, asset.role, asset.name, asset.digest, asset.mime, asset.size);
      }
    },
    list(entryId: string) {
      return assets.all(entryId) as unknown as LibraryResource[];
    },
    folder(entryId: string) {
      const info = folder.get(entryId) as { folder: string; name: string } | undefined;
      if (!info) return;
      return { name: info.name, files: siblings.all(info.folder) as { name: string; id: string }[] };
    },
    has(digest: string) {
      return !!db.prepare("SELECT 1 FROM entry_resources WHERE digest=? LIMIT 1").get(digest);
    },
    references(id: string) {
      return db
        .prepare(
          `SELECT r.target_id AS id,e.title,r.passage_key AS key,r.ordinal,r.page,r.anchor,r.seconds,r.target_revision AS revision,
        e.revision AS currentRevision FROM knowledge_references r JOIN entries e ON e.id=r.target_id
        WHERE r.note_id=? ORDER BY r.ordinal`,
        )
        .all(id) as {
        key: string | null;
        id: string;
        title: string;
        ordinal: number;
        page: number;
        anchor: string | null;
        seconds: number | null;
        revision: number;
        currentRevision: number;
      }[];
    },
    files() {
      return db.prepare("SELECT DISTINCT digest,size FROM entry_resources").all() as {
        digest: string;
        size: number;
      }[];
    },
    links() {
      return db
        .prepare(
          "SELECT left_id AS leftId,right_id AS rightId,note,created_at AS createdAt FROM knowledge_links ORDER BY created_at DESC",
        )
        .all() as { leftId: string; rightId: string; note: string; createdAt: string }[];
    },
    link(a: string, b: string, note: string | null) {
      const left = a < b ? a : b,
        right = a < b ? b : a;
      if (a === b || (note && note.length > 2000))
        throw new LibraryValidationError("link", "请选择两份不同资料，关联说明限 2000 字。");
      if (note === null)
        db.prepare("DELETE FROM knowledge_links WHERE left_id=? AND right_id=?").run(left, right);
      else {
        if (db.prepare("SELECT id FROM entries WHERE id IN (?,?)").all(a, b).length !== 2)
          throw new LibraryValidationError("link", "资料已删除，请刷新后重试。");
        db.prepare(
          "INSERT INTO knowledge_links(left_id,right_id,note,created_at) VALUES(?,?,?,?) ON CONFLICT(left_id,right_id) DO UPDATE SET note=excluded.note",
        ).run(left, right, note.trim(), new Date().toISOString());
      }
    },
  };
}

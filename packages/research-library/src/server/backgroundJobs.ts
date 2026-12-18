import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

type Lane = "curate" | "intel" | "entry";
type RequestOrigin = "http" | "stdio" | "legacy";
interface JobRow {
  readonly mcp_channel: RequestOrigin | null;
  readonly explicit_retry: number;
  readonly lane: Lane;
  readonly target_id: string;
  readonly state: "pending" | "failed" | "blocked" | "complete";
  readonly source_hash: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly owner: string | null;
  readonly pid: number | null;
  readonly error: string | null;
}

export function migrateBackgroundJobs(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS background_jobs (
      lane TEXT NOT NULL CHECK (lane IN ('curate','intel','entry')),
      target_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','failed','blocked','complete')),
      source_hash TEXT, provider TEXT, model TEXT, owner TEXT, pid INTEGER, error TEXT,
      PRIMARY KEY (lane, target_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS background_entry_delete BEFORE DELETE ON entries BEGIN
      DELETE FROM background_jobs WHERE lane='entry' AND target_id=OLD.id;
      INSERT INTO background_jobs (lane,target_id,state)
        SELECT 'intel', id, 'blocked' FROM intel_items WHERE saved_entry_id=OLD.id
        ON CONFLICT(lane,target_id) DO UPDATE SET state='blocked', owner=NULL, pid=NULL, error=NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS background_intel_delete AFTER DELETE ON intel_items BEGIN
      DELETE FROM background_jobs WHERE target_id=OLD.id AND lane IN ('curate','intel');
    END;
    CREATE INDEX IF NOT EXISTS idx_reading_translation_hash ON reading_paragraphs (
      CASE WHEN json_valid(analysis_json) THEN json_extract(analysis_json, '$.sourceHash') END
    );
  `);
  if (
    !db
      .prepare("PRAGMA table_info(background_jobs)")
      .all()
      .some((column) => column.name === "mcp_channel")
  ) {
    db.exec(`ALTER TABLE background_jobs ADD COLUMN mcp_channel TEXT CHECK(mcp_channel IN ('http','stdio','legacy'));
      UPDATE background_jobs SET mcp_channel='legacy'
      WHERE lane='entry' AND length(source_hash)=64 AND state IN ('failed','pending')`);
  }
  if (
    !db
      .prepare("PRAGMA table_info(background_jobs)")
      .all()
      .some((col) => col.name === "explicit_retry")
  ) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN explicit_retry INTEGER NOT NULL DEFAULT 0");
  }
}

// A desktop service and a stdio MCP client may use the same SQLite database.
// Ownership is per connection, so closing the MCP client cannot unlock the service's work.
export function createJobStore(db: DatabaseSync, transaction: <T>(fn: () => T) => T) {
  const owner = randomUUID();
  const lookup = db.prepare("SELECT * FROM background_jobs WHERE lane=? AND target_id=?");
  const write = db.prepare(
    "INSERT INTO background_jobs (lane,target_id,state,source_hash,provider,model,owner,pid,explicit_retry) " +
      "VALUES (?,?,'pending',?,?,?,?,?,?) ON CONFLICT(lane,target_id) DO UPDATE SET " +
      "state='pending',source_hash=excluded.source_hash,provider=excluded.provider,model=excluded.model, " +
      "owner=excluded.owner,pid=excluded.pid,error=NULL,explicit_retry=excluded.explicit_retry, " +
      "mcp_channel=CASE WHEN source_hash IS excluded.source_hash THEN mcp_channel ELSE NULL END",
  );
  const requestEntry = db.prepare(`
    INSERT INTO background_jobs (lane, target_id, state, source_hash, mcp_channel)
      SELECT 'entry', id, 'pending', ?, ? FROM entries WHERE id=?
    ON CONFLICT(lane, target_id) DO UPDATE SET state='pending', source_hash=excluded.source_hash,
      mcp_channel=excluded.mcp_channel, error=NULL
    WHERE owner IS NULL AND (state='failed' OR (state='complete' AND source_hash IS NOT excluded.source_hash))
  `);
  const pendingImports = db.prepare(`
    SELECT j.target_id, j.source_hash, e.title FROM background_jobs j
    JOIN entries e ON e.id=j.target_id
    WHERE j.lane='entry' AND j.state='pending' AND j.owner IS NULL
    ORDER BY j.rowid LIMIT 64
  `);
  const hasImports = db.prepare(`SELECT 1 FROM background_jobs
    WHERE lane='entry' AND state='pending' AND owner IS NULL LIMIT 1`);
  const release = db.prepare("UPDATE background_jobs SET owner=NULL,pid=NULL WHERE owner=?");
  const remove = db.prepare("DELETE FROM background_jobs WHERE lane=? AND target_id=? AND owner=?");
  const finish = db.prepare(
    "UPDATE background_jobs SET state=?,error=?,owner=NULL,pid=NULL WHERE lane=? AND target_id=? AND owner=?",
  );
  const translation = db.prepare(
    "SELECT analysis_json FROM reading_paragraphs " +
      "WHERE (CASE WHEN json_valid(analysis_json) THEN json_extract(analysis_json, '$.sourceHash') END)=? " +
      "AND hidden=0 AND json_extract(analysis_json, '$.edited')=0 LIMIT 1",
  );

  function claim(
    lane: Lane,
    id: string,
    options: {
      hash?: string;
      provider?: string;
      model?: string;
      retry?: boolean;
      explicit?: boolean;
    } = {},
  ): boolean {
    return transaction(() => {
      const table = lane === "entry" ? "entries" : "intel_items";
      if (!db.prepare("SELECT 1 FROM " + table + " WHERE id = ?").get(id)) return false;
      const other = lookup.get(lane, id) as JobRow | undefined;
      if (other?.state === "blocked") return false;
      if (other?.state === "complete" && options.hash && options.hash === other.source_hash) return false;
      if (other?.state === "failed" && !options.retry && other.source_hash === (options.hash ?? null))
        return false;
      if (other?.owner && other.owner !== owner && other.pid && other.pid > 0) {
        try {
          process.kill(other.pid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
        }
      }
      write.run(
        lane,
        id,
        options.hash ?? null,
        options.provider ?? null,
        options.model ?? null,
        owner,
        process.pid,
        Number(Boolean(options.explicit)),
      );
      return true;
    });
  }

  return {
    // stdio clients never claim work. Their request survives disconnects and
    // can be picked up by any desktop instance sharing this research library.
    requestChannel: (id: string) => {
      const job = lookup.get("entry", id) as JobRow | undefined;
      // An old stdio process can still insert a pre-migration job into a newer
      // shared database. Such jobs must meet both interfaces' permissions.
      return job?.mcp_channel ?? (job?.source_hash?.length === 64 ? ("legacy" as const) : null);
    },
    requestEntry: (id: string, hash: string, channel?: "http" | "stdio") =>
      transaction(() => {
        requestEntry.run(hash, channel ?? null, id);
        const row = lookup.get("entry", id) as JobRow | undefined;
        return row?.state === "complete"
          ? ("complete" as const)
          : row?.state === "pending"
            ? ("queued" as const)
            : null;
      }),
    claimImportedEntries: () => {
      // Stay read-only when idle. Re-check ownership under the same write lock
      // as the claim to avoid two open desktops charging for a single import.
      if (!hasImports.get()) return [];
      return transaction(() => {
        const rows = pendingImports.all() as unknown as {
          target_id: string;
          source_hash: string | null;
          title: string;
        }[];
        for (const row of rows) {
          write.run("entry", row.target_id, row.source_hash, null, null, owner, process.pid, 0);
        }
        return rows;
      });
    },
    claim,
    owns: (lane: Lane, id: string) => lookup.get(lane, id)?.owner === owner,
    restore: (lane: Lane) =>
      db
        .prepare(
          "SELECT * FROM background_jobs WHERE lane=? AND state IN ('pending','failed') ORDER BY rowid",
        )
        .all(lane) as unknown as readonly JobRow[],
    release: () => {
      release.run(owner);
    },
    remove: (lane: Lane, id: string) => {
      remove.run(lane, id, owner);
    },
    // Only the desktop scheduler runs this once, before either queue restores.
    // Old CLI errors did not distinguish effort conflicts from other exit-1 failures.
    recoverHydrogenJobs: () => transaction(() => {
      const inserted = db.prepare(
        "INSERT OR IGNORE INTO reading_preferences(scope_key,value_json,updated_at) VALUES(?, 'true', ?)",
      ).run("jobs:hydrogenEffort061", new Date().toISOString());
      if (!inserted.changes) return 0;
      return db.prepare(`
        UPDATE background_jobs SET state='pending', error=NULL, explicit_retry=0,
          provider=NULL, model=NULL
        WHERE state='failed' AND owner IS NULL AND (
          error LIKE '模型服务暂不可用：agy/gemini-4-hydrogen-high: agy 退出码 1，%'
          OR error LIKE '模型服务暂不可用：agy/gemini-4-hydrogen-xhigh: agy 退出码 1，%'
          OR error LIKE '模型服务暂不可用：agy/gemini-4-hydrogen-medium: agy 退出码 1，%'
        )`).run().changes;
    }),
    retryIntelReading: (id: string) => {
      // Keep this durable across a shutdown between the explicit retry and the
      // reading worker's claim. A blocked or already running item stays untouched.
      db.prepare(
        `UPDATE background_jobs SET state='pending', error=NULL
        WHERE lane='intel' AND target_id=? AND state='failed'`,
      ).run(id);
    },
    // Another process can claim a retry while the desktop is reviewing its saved paragraphs.
    reviewFailure: (
      lane: Lane,
      id: string,
      hash: string | undefined,
      previous: string,
      error: string | null,
    ) =>
      db
        .prepare(
          `UPDATE background_jobs SET state=?, error=?
        WHERE lane=? AND target_id=? AND state='failed' AND owner IS NULL
        AND source_hash IS ? AND error=?`,
        )
        .run(error ? "failed" : "complete", error, lane, id, hash ?? null, previous).changes === 1,
    resolveTranslationFailures: (entryId: string) =>
      transaction(() => {
        db.prepare(`DELETE FROM background_jobs WHERE lane='entry' AND target_id=? AND state='failed'`).run(
          entryId,
        );
        return db
          .prepare(
            `UPDATE background_jobs SET state='complete', error=NULL
        WHERE lane='intel' AND state='failed' AND target_id IN
          (SELECT id FROM intel_items WHERE saved_entry_id=?)
        RETURNING target_id`,
          )
          .all(entryId)
          .map((row) => String(row.target_id));
      }),
    allowReading: (id: string) => {
      db.prepare("DELETE FROM background_jobs WHERE lane='intel' AND target_id=? AND state='blocked'").run(
        id,
      );
    },
    complete: (lane: Lane, id: string) => {
      finish.run("complete", null, lane, id, owner);
    },
    fail: (lane: Lane, id: string, error: string) => {
      finish.run("failed", error.slice(0, 300), lane, id, owner);
    },
    translatedText: (sourceHash: string): string | null => {
      const row = translation.get(sourceHash);
      if (typeof row?.analysis_json !== "string") return null;
      const data = JSON.parse(row.analysis_json);
      return typeof data.translation === "string" &&
        data.translation.trim() &&
        !data.manual &&
        !data.manualEdit
        ? data.translation
        : null;
    },
  };
}

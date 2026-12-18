import { categoryReason, conferences, defaultBlockedSubjects } from "../intake.ts";
import { storyKey } from "../intelDedupe.ts";
import * as NodeCrypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as NodeSqlite from "node:sqlite";

import { LibraryNotFoundError, LibraryValidationError } from "../errors.ts";
import type {
  DeleteStudyNodeKind,
  IntelAdapterKind,
  IntelBriefRecord,
  IntelCategory,
  IntelCategoryRuleRecord,
  IntelDigestFormatRecord,
  IntelDirectorMessageRecord,
  IntelFocusTopicRecord,
  IntelItemRecord,
  IntelPortalAuthMode,
  IntelPortalRecord,
  IntelPortalStatus,
  IntelProfilePatchRecord,
  IntelProfileRecord,
  IntelProfileRevisionSummaryRecord,
  LibraryBookChapter,
  LibraryEntrySummary,
  StudyItem,
  StudyItemAddedFrom,
  StudyItemStatus,
  StudyModule,
  StudyPlan,
  StudyPlanMode,
  StudySubject,
  StudyTree,
  UpdateStudyItemRecordInput,
  UpsertIntelItemRecordInput,
  UpsertIntelPortalRecordInput,
  UpsertStudyItemRecordInput,
  UpsertStudyModuleInput,
  UpsertStudyPlanInput,
  UpsertStudySubjectInput,
} from "../types.ts";

export function migrateWagentWindowTables(db: NodeSqlite.DatabaseSync): void {
  const posCols = db
    .prepare("PRAGMA table_info(reading_positions)")
    .all() as unknown as ReadonlyArray<{ readonly name: string }>;
  if (!posCols.some((col) => col.name === "location_json")) {
    db.exec("ALTER TABLE reading_positions ADD COLUMN location_json TEXT;");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS entry_chapters (
      entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      chapter_index INTEGER NOT NULL CHECK (chapter_index >= 1),
      cfi TEXT NOT NULL,
      title TEXT NOT NULL,
      href TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (entry_id, chapter_index)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS study_subjects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS study_collection_requests (
      request_hash TEXT PRIMARY KEY,
      payload_hash TEXT NOT NULL,
      subject_id TEXT REFERENCES study_subjects(id) ON DELETE SET NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_study_collection_subject ON study_collection_requests(subject_id);

    CREATE TABLE IF NOT EXISTS study_plans (
      id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL REFERENCES study_subjects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'plan',
      target_date TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS study_modules (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES study_plans(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      notes_md TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS study_items (
      id TEXT PRIMARY KEY,
      module_id TEXT NOT NULL REFERENCES study_modules(id) ON DELETE CASCADE,
      entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'todo',
      progress_pct INTEGER NOT NULL DEFAULT 0,
      added_from TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (module_id, entry_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_study_plans_subject ON study_plans(subject_id, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_study_modules_plan ON study_modules(plan_id, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_study_items_module ON study_items(module_id, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_study_items_entry ON study_items(entry_id);

    CREATE TABLE IF NOT EXISTS intel_portals (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      adapter TEXT NOT NULL,
      target TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      auth_mode TEXT NOT NULL DEFAULT 'none',
      interval_minutes INTEGER NOT NULL DEFAULT 180,
      max_items INTEGER NOT NULL DEFAULT 15,
      last_fetched_at TEXT,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT,
      last_fetched_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS intel_profile_revisions (
      revision INTEGER PRIMARY KEY,
      current_focus_json TEXT NOT NULL,
      category_rules_json TEXT NOT NULL,
      digest_format_json TEXT NOT NULL,
      preferred_instance_id TEXT,
      preferred_model TEXT,
      summary_note TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS intel_items (
      id TEXT PRIMARY KEY,
      dedupe_key TEXT UNIQUE NOT NULL,
      portal_id TEXT NOT NULL REFERENCES intel_portals(id) ON DELETE CASCADE,
      portal_name TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT,
      author TEXT,
      published_at TEXT,
      fetched_at TEXT NOT NULL,
      raw_excerpt TEXT NOT NULL DEFAULT '',
      digest_bullets_json TEXT NOT NULL DEFAULT '[]',
      why_it_matters TEXT NOT NULL DEFAULT '',
      relevance_score REAL NOT NULL DEFAULT 0.5,
      matched_focus_json TEXT NOT NULL DEFAULT '[]',
      filtered_out INTEGER NOT NULL DEFAULT 0,
      filter_reason TEXT,
      saved_entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL,
      saved_to_module_id TEXT REFERENCES study_modules(id) ON DELETE SET NULL,
      sent_to_t3_at TEXT,
      opened_at TEXT,
      dismissed INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_intel_items_fetched
      ON intel_items(fetched_at DESC, relevance_score DESC);
    CREATE INDEX IF NOT EXISTS idx_intel_items_category
      ON intel_items(category, fetched_at DESC);

    CREATE TABLE IF NOT EXISTS intel_briefs (
      id TEXT PRIMARY KEY,
      generated_at TEXT NOT NULL,
      profile_revision INTEGER NOT NULL,
      headline TEXT NOT NULL,
      overview_bullets_json TEXT NOT NULL DEFAULT '[]',
      item_ids_json TEXT NOT NULL DEFAULT '[]',
      filtered_count INTEGER NOT NULL DEFAULT 0,
      model_id TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE IF NOT EXISTS intel_director_messages (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      proposed_patch_json TEXT,
      patch_status TEXT NOT NULL DEFAULT 'none',
      resulting_revision INTEGER,
      created_at TEXT NOT NULL
    ) STRICT;
  `);

  const intelItemCols = db
    .prepare("PRAGMA table_info(intel_items)")
    .all() as unknown as ReadonlyArray<{
    readonly name: string;
  }>;
  if (!intelItemCols.some((col) => col.name === "original_title")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN original_title TEXT");
  }
  if (!intelItemCols.some((col) => col.name === "opened_at")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN opened_at TEXT");
  }
}

function parseJsonOr<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function createWagentStorageMethods(deps: {
  readonly db: NodeSqlite.DatabaseSync;
  readonly now: () => Date;
  readonly runInImmediateTransaction: <T>(fn: () => T) => T;
  readonly requireEntryExists: (id: string) => unknown;
  readonly listAllEntrySummaries: (entryId?: string) => ReadonlyArray<LibraryEntrySummary>;
}) {
  const { db, now, runInImmediateTransaction, requireEntryExists, listAllEntrySummaries } = deps;

  const getEntryChapters = (entryId: string): ReadonlyArray<LibraryBookChapter> => {
    const rows = db
      .prepare(
        `SELECT chapter_index, cfi, title, href, text
         FROM entry_chapters
         WHERE entry_id = ?
         ORDER BY chapter_index ASC`,
      )
      .all(entryId) as unknown as ReadonlyArray<{
      readonly chapter_index: number;
      readonly cfi: string;
      readonly title: string;
      readonly href: string;
      readonly text: string;
    }>;
    return rows.map((row) => ({
      chapterIndex: row.chapter_index,
      cfi: row.cfi,
      title: row.title,
      href: row.href,
      text: row.text,
    }));
  };

  const insertEntryChapters = (
    entryId: string,
    chapters: ReadonlyArray<LibraryBookChapter> | undefined,
  ): void => {
    if (!chapters || chapters.length === 0) return;
    const stmt = db.prepare(
      `INSERT INTO entry_chapters (entry_id, chapter_index, cfi, title, href, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const ch of chapters) {
      stmt.run(entryId, ch.chapterIndex, ch.cfi, ch.title, ch.href, ch.text);
    }
  };

  const listStudyTree = (): StudyTree => {
    const allSummaries = listAllEntrySummaries();
    const summaryById = new Map(allSummaries.map((s) => [s.id, s]));

    const subjectRows = db
      .prepare(
        `SELECT id, name, icon, goal, sort_order, created_at, updated_at
         FROM study_subjects
         ORDER BY sort_order ASC, created_at ASC`,
      )
      .all() as unknown as ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly icon: string;
      readonly goal: string;
      readonly sort_order: number;
      readonly created_at: string;
      readonly updated_at: string;
    }>;

    const planRows = db
      .prepare(
        `SELECT id, subject_id, name, mode, target_date, sort_order, created_at, updated_at
         FROM study_plans
         ORDER BY sort_order ASC, created_at ASC`,
      )
      .all() as unknown as ReadonlyArray<{
      readonly id: string;
      readonly subject_id: string;
      readonly name: string;
      readonly mode: string;
      readonly target_date: string | null;
      readonly sort_order: number;
      readonly created_at: string;
      readonly updated_at: string;
    }>;

    const moduleRows = db
      .prepare(
        `SELECT id, plan_id, name, goal, notes_md, sort_order, created_at, updated_at
         FROM study_modules
         ORDER BY sort_order ASC, created_at ASC`,
      )
      .all() as unknown as ReadonlyArray<{
      readonly id: string;
      readonly plan_id: string;
      readonly name: string;
      readonly goal: string;
      readonly notes_md: string;
      readonly sort_order: number;
      readonly created_at: string;
      readonly updated_at: string;
    }>;

    const itemRows = db
      .prepare(
        `SELECT id, module_id, entry_id, sort_order, status, progress_pct, added_from, created_at, updated_at
         FROM study_items
         ORDER BY sort_order ASC, created_at ASC`,
      )
      .all() as unknown as ReadonlyArray<{
      readonly id: string;
      readonly module_id: string;
      readonly entry_id: string;
      readonly sort_order: number;
      readonly status: string;
      readonly progress_pct: number;
      readonly added_from: string;
      readonly created_at: string;
      readonly updated_at: string;
    }>;

    const filedEntryIds = new Set<string>();
    const items: StudyItem[] = itemRows.map((row) => {
      filedEntryIds.add(row.entry_id);
      return {
        id: row.id,
        moduleId: row.module_id,
        entryId: row.entry_id,
        order: row.sort_order,
        status: (row.status === "reading" || row.status === "done"
          ? row.status
          : "todo") as StudyItemStatus,
        progressPct: Math.max(0, Math.min(100, row.progress_pct)),
        addedFrom: (row.added_from === "intel" || row.added_from === "wkb"
          ? row.added_from
          : "manual") as StudyItemAddedFrom,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        entry: summaryById.get(row.entry_id) ?? null,
      };
    });

    const unfiledEntries = allSummaries.filter((summary) => !filedEntryIds.has(summary.id));

    return {
      subjects: subjectRows.map((row) => ({
        id: row.id,
        name: row.name,
        icon: row.icon,
        goal: row.goal,
        order: row.sort_order,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      plans: planRows.map((row) => ({
        id: row.id,
        subjectId: row.subject_id,
        name: row.name,
        mode: (row.mode === "library" ? "library" : "plan") as StudyPlanMode,
        targetDate: row.target_date,
        order: row.sort_order,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      modules: moduleRows.map((row) => ({
        id: row.id,
        planId: row.plan_id,
        name: row.name,
        goal: row.goal,
        notesMd: row.notes_md,
        order: row.sort_order,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      items,
      unfiledEntries,
    };
  };

  const createStudyCollection = (input: {
    readonly name: string;
    readonly mode: StudyPlanMode;
    readonly entryIds: ReadonlyArray<string>;
    readonly addedFrom?: StudyItemAddedFrom;
    readonly status?: "todo" | "reading";
    readonly requestId: string;
  }): StudySubject => {
    const name = input.name.trim();
    const mode = input.mode;
    const requestId = input.requestId.trim();
    if (!name || name.length > 200) throw new LibraryValidationError("name", "科目名称需为 1–200 个字符。");
    if (!requestId || requestId.length > 200) {
      throw new LibraryValidationError("requestId", "创建请求标识需为 1–200 个字符。");
    }
    if (mode !== "plan" && mode !== "library") {
      throw new LibraryValidationError("mode", "请选择学习计划或知识库。");
    }
    const entryIds = [...new Set(input.entryIds.map((id) => id.trim()))];
    if (entryIds.some((id) => !id || id.length > 256)) {
      throw new LibraryValidationError("entryIds", "资料标识无效。");
    }
    const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
    const requestHash = hash(requestId);
    const addedFrom = input.addedFrom ?? "manual";
    const status = input.status ?? "todo";
    // Default values preserve idempotency of creation requests from older clients.
    const payloadHash = hash(
      JSON.stringify({
        name,
        mode,
        entryIds,
        ...(addedFrom === "manual" ? {} : { addedFrom }),
        ...(status === "todo" ? {} : { status }),
      }),
    );
    return runInImmediateTransaction(() => {
      const previous = db.prepare(`
        SELECT r.payload_hash, s.id, s.name, s.icon, s.goal, s.sort_order AS "order",
          s.created_at AS createdAt, s.updated_at AS updatedAt
        FROM study_collection_requests r LEFT JOIN study_subjects s ON s.id = r.subject_id
        WHERE r.request_hash = ?
      `).get(requestHash) as unknown as (StudySubject & { payload_hash: string }) | undefined;
      if (previous) {
        const { payload_hash: previousHash, ...subject } = previous;
        if (payloadHash !== previousHash) {
          throw new LibraryValidationError("requestId", "本次请求与之前提交的资料不同，请重新创建。");
        }
        if (!subject.id) throw new LibraryValidationError("requestId", "原科目已删除，请重新创建。");
        return subject;
      }

      const timestamp = now().toISOString();
      const next = db.prepare("SELECT coalesce(max(sort_order), -1) + 1 AS n FROM study_subjects").get();
      const subject: StudySubject = {
        id: NodeCrypto.randomUUID(), name, icon: "📚", goal: "", order: Number(next?.n ?? 0),
        createdAt: timestamp, updatedAt: timestamp,
      };
      const planId = NodeCrypto.randomUUID();
      const moduleId = NodeCrypto.randomUUID();
      db.prepare(`INSERT INTO study_subjects (id, name, icon, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(subject.id, name, subject.icon, subject.order, timestamp, timestamp);
      db.prepare(`INSERT INTO study_plans (id, subject_id, name, mode, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(
          planId, subject.id, mode === "plan" ? "学习计划" : "知识库", mode, timestamp, timestamp,
        );
      db.prepare(`INSERT INTO study_modules (id, plan_id, name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)`).run(
          moduleId, planId, mode === "plan" ? "待读资料" : "收藏资料", timestamp, timestamp,
        );
      const add = db.prepare(`INSERT INTO study_items
        (id, module_id, entry_id, sort_order, added_from,status,created_at,updated_at)
        SELECT ?, ?, id, ?, ?, ?, ?, ? FROM entries WHERE id = ?`);
      for (const [index, entryId] of entryIds.entries()) {
        const result = add.run(
          NodeCrypto.randomUUID(),
          moduleId,
          index,
          addedFrom,
          status,
          timestamp,
          timestamp,
          entryId,
        );
        if (!result.changes) throw new LibraryNotFoundError(entryId);
      }
      db.prepare(`INSERT INTO study_collection_requests (request_hash, payload_hash, subject_id)
        VALUES (?, ?, ?)`).run(requestHash, payloadHash, subject.id);
      return subject;
    });
  };

  const upsertStudySubject = (input: UpsertStudySubjectInput): StudySubject => {
    const name = input.name.trim();
    if (!name || name.length > 200) {
      throw new LibraryValidationError("name", "Subject name must be 1-200 characters.");
    }
    const timestamp = now().toISOString();
    return runInImmediateTransaction(() => {
      const id = input.id?.trim() || NodeCrypto.randomUUID();
      const existing = db
        .prepare("SELECT icon, goal, sort_order, created_at FROM study_subjects WHERE id = ?")
        .get(id) as
        | {
            readonly icon: string;
            readonly goal: string;
            readonly sort_order: number;
            readonly created_at: string;
          }
        | undefined;
      const nextOrderRow = existing
        ? null
        : (db
            .prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM study_subjects")
            .get() as { readonly next_order: number } | undefined);

      const subject: StudySubject = {
        id,
        name,
        icon: input.icon !== undefined ? input.icon.slice(0, 32) : (existing?.icon ?? "📚"),
        goal: input.goal !== undefined ? input.goal.slice(0, 2_000) : (existing?.goal ?? ""),
        order:
          input.order !== undefined
            ? Math.max(0, Math.floor(input.order))
            : (existing?.sort_order ?? Number(nextOrderRow?.next_order ?? 0)),
        createdAt: existing?.created_at ?? timestamp,
        updatedAt: timestamp,
      };

      db.prepare(
        `INSERT INTO study_subjects (id, name, icon, goal, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           icon = excluded.icon,
           goal = excluded.goal,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`,
      ).run(
        subject.id,
        subject.name,
        subject.icon,
        subject.goal,
        subject.order,
        subject.createdAt,
        subject.updatedAt,
      );
      return subject;
    });
  };

  const upsertStudyPlan = (input: UpsertStudyPlanInput): StudyPlan => {
    const name = input.name.trim();
    if (!name || name.length > 200) {
      throw new LibraryValidationError("name", "Plan name must be 1-200 characters.");
    }
    const mode: StudyPlanMode = input.mode === "library" ? "library" : "plan";
    const timestamp = now().toISOString();
    return runInImmediateTransaction(() => {
      const subjectRow = db
        .prepare("SELECT id FROM study_subjects WHERE id = ?")
        .get(input.subjectId) as { readonly id: string } | undefined;
      if (!subjectRow) {
        throw new LibraryNotFoundError(input.subjectId);
      }

      const id = input.id?.trim() || NodeCrypto.randomUUID();
      const existing = db
        .prepare("SELECT target_date, sort_order, created_at FROM study_plans WHERE id = ?")
        .get(id) as
        | {
            readonly target_date: string | null;
            readonly sort_order: number;
            readonly created_at: string;
          }
        | undefined;
      const nextOrderRow = existing
        ? null
        : (db
            .prepare(
              "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM study_plans WHERE subject_id = ?",
            )
            .get(input.subjectId) as { readonly next_order: number } | undefined);

      const plan: StudyPlan = {
        id,
        subjectId: input.subjectId,
        name,
        mode,
        targetDate:
          input.targetDate !== undefined ? input.targetDate : (existing?.target_date ?? null),
        order:
          input.order !== undefined
            ? Math.max(0, Math.floor(input.order))
            : (existing?.sort_order ?? Number(nextOrderRow?.next_order ?? 0)),
        createdAt: existing?.created_at ?? timestamp,
        updatedAt: timestamp,
      };

      db.prepare(
        `INSERT INTO study_plans (id, subject_id, name, mode, target_date, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           subject_id = excluded.subject_id,
           name = excluded.name,
           mode = excluded.mode,
           target_date = excluded.target_date,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`,
      ).run(
        plan.id,
        plan.subjectId,
        plan.name,
        plan.mode,
        plan.targetDate,
        plan.order,
        plan.createdAt,
        plan.updatedAt,
      );
      return plan;
    });
  };

  const upsertStudyModule = (input: UpsertStudyModuleInput): StudyModule => {
    const name = input.name.trim();
    if (!name || name.length > 200) {
      throw new LibraryValidationError("name", "Module name must be 1-200 characters.");
    }
    const timestamp = now().toISOString();
    return runInImmediateTransaction(() => {
      const planRow = db.prepare("SELECT id FROM study_plans WHERE id = ?").get(input.planId) as
        | { readonly id: string }
        | undefined;
      if (!planRow) {
        throw new LibraryNotFoundError(input.planId);
      }

      const id = input.id?.trim() || NodeCrypto.randomUUID();
      const existing = db
        .prepare("SELECT goal, notes_md, sort_order, created_at FROM study_modules WHERE id = ?")
        .get(id) as
        | {
            readonly goal: string;
            readonly notes_md: string;
            readonly sort_order: number;
            readonly created_at: string;
          }
        | undefined;
      const nextOrderRow = existing
        ? null
        : (db
            .prepare(
              "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM study_modules WHERE plan_id = ?",
            )
            .get(input.planId) as { readonly next_order: number } | undefined);

      const mod: StudyModule = {
        id,
        planId: input.planId,
        name,
        goal: input.goal !== undefined ? input.goal.slice(0, 2_000) : (existing?.goal ?? ""),
        notesMd:
          input.notesMd !== undefined
            ? input.notesMd.slice(0, 120_000)
            : (existing?.notes_md ?? ""),
        order:
          input.order !== undefined
            ? Math.max(0, Math.floor(input.order))
            : (existing?.sort_order ?? Number(nextOrderRow?.next_order ?? 0)),
        createdAt: existing?.created_at ?? timestamp,
        updatedAt: timestamp,
      };

      db.prepare(
        `INSERT INTO study_modules (id, plan_id, name, goal, notes_md, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           plan_id = excluded.plan_id,
           name = excluded.name,
           goal = excluded.goal,
           notes_md = excluded.notes_md,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`,
      ).run(
        mod.id,
        mod.planId,
        mod.name,
        mod.goal,
        mod.notesMd,
        mod.order,
        mod.createdAt,
        mod.updatedAt,
      );
      return mod;
    });
  };

  const deleteStudyNode = (kind: DeleteStudyNodeKind, id: string): boolean => {
    const table =
      kind === "subject"
        ? "study_subjects"
        : kind === "plan"
          ? "study_plans"
          : kind === "module"
            ? "study_modules"
            : "study_items";
    const res = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  };

  const readStudyItemById = (id: string): StudyItem => {
    const row = db
      .prepare(
        `SELECT id, module_id, entry_id, sort_order, status, progress_pct, added_from, created_at, updated_at
         FROM study_items WHERE id = ?`,
      )
      .get(id) as
      | {
          readonly id: string;
          readonly module_id: string;
          readonly entry_id: string;
          readonly sort_order: number;
          readonly status: string;
          readonly progress_pct: number;
          readonly added_from: string;
          readonly created_at: string;
          readonly updated_at: string;
        }
      | undefined;
    if (!row) {
      throw new LibraryNotFoundError(id);
    }
    const summary = listAllEntrySummaries(row.entry_id)[0] ?? null;
    return {
      id: row.id,
      moduleId: row.module_id,
      entryId: row.entry_id,
      order: row.sort_order,
      status: (row.status === "reading" || row.status === "done"
        ? row.status
        : "todo") as StudyItemStatus,
      progressPct: row.progress_pct,
      addedFrom: (row.added_from === "intel" || row.added_from === "wkb"
        ? row.added_from
        : "manual") as StudyItemAddedFrom,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      entry: summary,
    };
  };

  const upsertStudyItemRecord = (input: UpsertStudyItemRecordInput): StudyItem => {
    requireEntryExists(input.entryId);
    const timestamp = now().toISOString();
    const id = runInImmediateTransaction(() => {
      const modRow = db.prepare("SELECT id FROM study_modules WHERE id = ?").get(input.moduleId) as
        | { readonly id: string }
        | undefined;
      if (!modRow) {
        throw new LibraryNotFoundError(input.moduleId);
      }

      const existing = db
        .prepare(
          "SELECT id, sort_order, status, progress_pct, added_from, created_at FROM study_items WHERE module_id = ? AND entry_id = ?",
        )
        .get(input.moduleId, input.entryId) as
        | {
            readonly id: string;
            readonly sort_order: number;
            readonly status: string;
            readonly progress_pct: number;
            readonly added_from: string;
            readonly created_at: string;
          }
        | undefined;

      if (existing) {
        const nextStatus = input.status ?? (existing.status as StudyItemStatus);
        db.prepare("UPDATE study_items SET status = ?, updated_at = ? WHERE id = ?").run(
          nextStatus,
          timestamp,
          existing.id,
        );
        return existing.id;
      }

      const nextOrderRow = db
        .prepare(
          "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM study_items WHERE module_id = ?",
        )
        .get(input.moduleId) as { readonly next_order: number } | undefined;
      const newId = NodeCrypto.randomUUID();
      const status: StudyItemStatus = input.status ?? "todo";
      const addedFrom: StudyItemAddedFrom = input.addedFrom ?? "manual";
      const progressPct = status === "done" ? 100 : 0;

      db.prepare(
        `INSERT INTO study_items (
           id, module_id, entry_id, sort_order, status, progress_pct, added_from, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        input.moduleId,
        input.entryId,
        Number(nextOrderRow?.next_order ?? 0),
        status,
        progressPct,
        addedFrom,
        timestamp,
        timestamp,
      );
      return newId;
    });
    return readStudyItemById(id);
  };

  const updateStudyItemRecord = (input: UpdateStudyItemRecordInput): StudyItem => {
    const timestamp = now().toISOString();
    runInImmediateTransaction(() => {
      const existing = db
        .prepare(
          "SELECT id, module_id, sort_order, status, progress_pct FROM study_items WHERE id = ?",
        )
        .get(input.id) as
        | {
            readonly id: string;
            readonly module_id: string;
            readonly sort_order: number;
            readonly status: string;
            readonly progress_pct: number;
          }
        | undefined;
      if (!existing) {
        throw new LibraryNotFoundError(input.id);
      }
      if (input.moduleId !== undefined) {
        const modRow = db
          .prepare("SELECT id FROM study_modules WHERE id = ?")
          .get(input.moduleId) as { readonly id: string } | undefined;
        if (!modRow) throw new LibraryNotFoundError(input.moduleId);
      }
      const nextStatus = input.status ?? (existing.status as StudyItemStatus);
      const nextProgress =
        input.progressPct !== undefined
          ? Math.max(0, Math.min(100, Math.floor(input.progressPct)))
          : nextStatus === "done"
            ? 100
            : nextStatus === "todo" && existing.status === "done"
              ? 0
              : existing.progress_pct;
      const nextModuleId = input.moduleId ?? existing.module_id;
      const nextOrder =
        input.order !== undefined ? Math.max(0, Math.floor(input.order)) : existing.sort_order;

      db.prepare(
        `UPDATE study_items
         SET module_id = ?, sort_order = ?, status = ?, progress_pct = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextModuleId, nextOrder, nextStatus, nextProgress, timestamp, input.id);
    });
    return readStudyItemById(input.id);
  };

  const reorderStudyItems = (moduleId: string, orderedItemIds: ReadonlyArray<string>): number => {
    const timestamp = now().toISOString();
    return runInImmediateTransaction(() => {
      const stmt = db.prepare(
        "UPDATE study_items SET sort_order = ?, updated_at = ? WHERE id = ? AND module_id = ?",
      );
      let updated = 0;
      orderedItemIds.forEach((itemId, idx) => {
        const res = stmt.run(idx, timestamp, itemId, moduleId);
        updated += Number(res.changes);
      });
      return updated;
    });
  };

  let intelSeeded = false;
  const ensureIntelSeeded = (): void => {
    if (intelSeeded) return;
    const revCheck = db.prepare("SELECT COUNT(*) AS count FROM intel_profile_revisions").get() as
      | { readonly count: number }
      | undefined;
    if (Number(revCheck?.count ?? 0) > 0) {
      // Upgrade only the original presets. Keep IDs, enabled flags, caps and all historical rows.
      for (const conference of conferences) {
        if (!("legacy" in conference)) continue;
        const { venue, target, legacy } = conference;
        db.prepare(
          "UPDATE intel_portals SET target=?,name=CASE WHEN name=? THEN ? ELSE name END WHERE adapter='web_index' AND category='paper' AND target=?",
        ).run(target, venue + " 2026", venue + " · 跨年论文集", legacy);
      }
      intelSeeded = true;
      return;
    }
    const timestamp = now().toISOString();
    runInImmediateTransaction(() => {
      const revRow = db.prepare("SELECT COUNT(*) AS count FROM intel_profile_revisions").get() as
        | { readonly count: number }
        | undefined;
      if (Number(revRow?.count ?? 0) === 0) {
        const defaultFocus: ReadonlyArray<IntelFocusTopicRecord> = [
          {
            id: "focus-agent-eval",
            label: "Agent Eval / Tool-Use",
            weight: 1,
            expiresAt: null,
          },
          {
            id: "focus-post-training",
            label: "RL / Post-Training",
            weight: 1,
            expiresAt: null,
          },
          {
            id: "focus-agent",
            label: "Agent / 智能体",
            weight: 1,
            expiresAt: null,
          },
          {
            id: "focus-long-context",
            label: "Long-Context & Memory",
            weight: 0.85,
            expiresAt: null,
          },
        ];
        const defaultRules: ReadonlyArray<IntelCategoryRuleRecord> = [
          {
            category: "paper",
            mustInclude: [],
            mustExclude: ["pure marketing survey"],
            customInstruction: "优先挑选提供消融实验、开源评测集或可复现代码的一手论文。",
          },
          {
            category: "x",
            mustInclude: [],
            mustExclude: ["giveaway", "crypto", "抽奖"],
            customInstruction: "只保留一手作者、核心维护者讨论或附带 repo / 论文链接的推文。",
          },
          {
            category: "hf",
            mustInclude: [],
            mustExclude: [],
            customInstruction: "重点关注权重开源、评测可验证的模型与高质量数据集。",
          },
          {
            category: "blog",
            mustInclude: [],
            mustExclude: ["sponsored"],
            customInstruction: "提炼工程细节、架构权衡与失败复盘。",
          },
        ];
        db.prepare(
          "INSERT OR IGNORE INTO reading_preferences (scope_key, value_json, updated_at) VALUES (?,?,?)",
        ).run("jobs:screenBeforeModel", "true", timestamp);
        const defaultFormat: IntelDigestFormatRecord = {
          strictFocus: true,
          blockedSubjects: defaultBlockedSubjects,
          blockedSubjectsInExcerpt: true,
          style: "3_sentence_summary",
          language: "zh-CN",
          includeWhyItMatters: true,
          maxItemsPerRun: 18,
        };
        db.prepare(
          `INSERT INTO intel_profile_revisions (
             revision, current_focus_json, category_rules_json, digest_format_json,
             preferred_instance_id, preferred_model, summary_note, updated_at
           ) VALUES (1, ?, ?, ?, NULL, NULL, ?, ?)`,
        ).run(
          JSON.stringify(defaultFocus),
          JSON.stringify(defaultRules),
          JSON.stringify(defaultFormat),
          "默认采编画像初始化",
          timestamp,
        );
      }

      const portalCountRow = db.prepare("SELECT COUNT(*) AS count FROM intel_portals").get() as
        | { readonly count: number }
        | undefined;
      if (Number(portalCountRow?.count ?? 0) === 0) {
        const defaults: ReadonlyArray<{
          readonly id: string;
          readonly name: string;
          readonly category: IntelCategory;
          readonly adapter: IntelAdapterKind;
          readonly target: string;
          readonly authMode: IntelPortalAuthMode;
          readonly maxItems: number;
        }> = [
          {
            id: "portal-arxiv-ai-cl",
            name: "arXiv cs.AI + cs.CL",
            category: "paper",
            adapter: "arxiv",
            target:
              "https://export.arxiv.org/api/query?search_query=cat:cs.AI+OR+cat:cs.CL&sortBy=submittedDate&sortOrder=descending&max_results=15",
            authMode: "none",
            maxItems: 12,
          },
          {
            id: "portal-hf-daily-papers",
            name: "HuggingFace Daily Papers",
            category: "hf",
            adapter: "hf_daily_papers",
            target: "https://huggingface.co/api/daily_papers",
            authMode: "none",
            maxItems: 12,
          },
          {
            id: "portal-hf-trending",
            name: "HuggingFace Trending",
            category: "hf",
            adapter: "hf_trending",
            target: "https://huggingface.co/api/trending?limit=12",
            authMode: "none",
            maxItems: 10,
          },
          {
            id: "portal-simonw-blog",
            name: "Simon Willison Weblog",
            category: "blog",
            adapter: "rss",
            target: "https://simonwillison.net/atom/everything/",
            authMode: "none",
            maxItems: 8,
          },
          {
            id: "portal-x-ai-watchlist",
            name: "X · AI Core Builders",
            category: "x",
            adapter: "x_watchlist",
            target: "@karpathy, @ggerganov, @simonw, @hwchase17",
            authMode: "t3_browser",
            maxItems: 10,
          },
        ];
        const insertStmt = db.prepare(
          `INSERT INTO intel_portals (
             id, name, category, adapter, target, enabled, auth_mode, interval_minutes,
             max_items, last_fetched_at, last_status, last_error, last_fetched_count,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 0, ?, 180, ?, NULL, 'idle', NULL, 0, ?, ?)`,
        );
        for (const portal of defaults) {
          insertStmt.run(
            portal.id,
            portal.name,
            portal.category,
            portal.adapter,
            portal.target,
            portal.authMode,
            portal.maxItems,
            timestamp,
            timestamp,
          );
        }
      }
      intelSeeded = true;
    });
  };

  interface PortalRow {
    readonly archived: number;
    readonly id: string;
    readonly name: string;
    readonly category: string;
    readonly adapter: string;
    readonly target: string;
    readonly enabled: number;
    readonly auth_mode: string;
    readonly interval_minutes: number;
    readonly max_items: number;
    readonly last_fetched_at: string | null;
    readonly last_status: string;
    readonly last_error: string | null;
    readonly last_fetched_count: number;
    readonly created_at: string;
    readonly updated_at: string;
  }

  const rowToPortal = (row: PortalRow): IntelPortalRecord => ({
    ...(row.archived ? { archived: true } : {}),
    id: row.id,
    name: row.name,
    category: row.category as IntelCategory,
    adapter: row.adapter as IntelAdapterKind,
    target: row.target,
    enabled: row.enabled !== 0,
    authMode: row.auth_mode as IntelPortalAuthMode,
    intervalMinutes: row.interval_minutes,
    maxItems: row.max_items,
    lastFetchedAt: row.last_fetched_at,
    lastStatus: row.last_status as IntelPortalStatus,
    lastError: row.last_error,
    lastFetchedCount: row.last_fetched_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const putPortalPreference = db.prepare(
    `INSERT INTO reading_preferences(scope_key, value_json, updated_at) VALUES(?,?,?)
     ON CONFLICT(scope_key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
  );
  // Configuration changes invalidate prior portal proposals, successful
  // background reads do not. Never store an address or secret in the stamp.
  function changedPortals(timestamp: string) {
    putPortalPreference.run("intel:portal-revision", JSON.stringify(NodeCrypto.randomUUID()), timestamp);
  }
  const archivedPortalSql =
    "EXISTS(SELECT 1 FROM reading_preferences WHERE scope_key='intel:archived:' || intel_portals.id)";
  const listIntelPortals = (options?: { includeArchived?: boolean }): ReadonlyArray<IntelPortalRecord> => {
    ensureIntelSeeded();
    const rows = db
      .prepare(
        `SELECT id, name, category, adapter, target, enabled, auth_mode, interval_minutes,
                max_items, last_fetched_at, last_status, last_error, last_fetched_count,
                created_at, updated_at, ${archivedPortalSql} AS archived
         FROM intel_portals
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as ReadonlyArray<PortalRow>;
    return rows.filter((row) => options?.includeArchived || !row.archived).map(rowToPortal);
  };

  const getIntelPortal = (id: string): IntelPortalRecord | null => {
    const row = db
      .prepare(
        `SELECT id, name, category, adapter, target, enabled, auth_mode, interval_minutes,
                max_items, last_fetched_at, last_status, last_error, last_fetched_count,
                created_at, updated_at, ${archivedPortalSql} AS archived
         FROM intel_portals WHERE id = ?`,
      )
      .get(id) as PortalRow | undefined;
    return row ? rowToPortal(row) : null;
  };

  const writePortal = (input: UpsertIntelPortalRecordInput): IntelPortalRecord => {
    const name = input.name.trim();
    const target = input.target.trim();
    if (!name || !target) {
      throw new LibraryValidationError("portal", "Portal name and target are required.");
    }
    const timestamp = now().toISOString();
    const nextId = input.id?.trim() || NodeCrypto.randomUUID();
    const existing = getIntelPortal(nextId);
    if (existing?.archived) throw new LibraryValidationError("id", "此来源已归档，请先恢复。");
    const enabled = input.enabled !== undefined ? input.enabled : (existing?.enabled ?? true);
    const authMode = input.authMode ?? existing?.authMode ?? "none";
    const intervalMinutes = Math.max(
      15,
      Math.min(10_080, Math.floor(input.intervalMinutes ?? existing?.intervalMinutes ?? 180)),
    );
    const maxItems = Math.max(1, Math.min(50, Math.floor(input.maxItems ?? existing?.maxItems ?? 15)));

    db.prepare(
      `INSERT INTO intel_portals (
         id, name, category, adapter, target, enabled, auth_mode, interval_minutes,
         max_items, last_fetched_at, last_status, last_error, last_fetched_count,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         category = excluded.category,
         adapter = excluded.adapter,
         target = excluded.target,
         enabled = excluded.enabled,
         auth_mode = excluded.auth_mode,
         interval_minutes = excluded.interval_minutes,
         max_items = excluded.max_items,
         updated_at = excluded.updated_at`,
    ).run(
      nextId,
      name.slice(0, 200),
      input.category,
      input.adapter,
      target.slice(0, 2048),
      enabled ? 1 : 0,
      authMode,
      intervalMinutes,
      maxItems,
      existing?.lastFetchedAt ?? null,
      existing?.lastStatus ?? "idle",
      existing?.lastError ?? null,
      existing?.lastFetchedCount ?? 0,
      existing?.createdAt ?? timestamp,
      timestamp,
    );
    changedPortals(timestamp);
    const saved = getIntelPortal(nextId);
    if (!saved) throw new LibraryNotFoundError(nextId);
    return saved;
  };

  const upsertIntelPortal = (input: UpsertIntelPortalRecordInput): IntelPortalRecord => {
    ensureIntelSeeded();
    return runInImmediateTransaction(() => writePortal(input));
  };

  const changePortal = (id: string, enabled: boolean): IntelPortalRecord => {
    if (getIntelPortal(id)?.archived) throw new LibraryValidationError("id", "此来源已归档，请先恢复。");
    const timestamp = now().toISOString();
    const res = db
      .prepare("UPDATE intel_portals SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, timestamp, id);
    if (Number(res.changes) === 0) {
      throw new LibraryNotFoundError(id);
    }
    changedPortals(timestamp);
    const updated = getIntelPortal(id);
    if (!updated) throw new LibraryNotFoundError(id);
    return updated;
  };

  const toggleIntelPortal = (id: string, enabled: boolean) =>
    runInImmediateTransaction(() => changePortal(id, enabled));

  function archivePortal(id: string) {
    const portal = getIntelPortal(id);
    if (!portal || portal.archived) return false;
    // Retain the parent row and its foreign-key references. Historical items,
    // reading state, archived briefs and the original source ID remain intact.
    const timestamp = now().toISOString();
    changePortal(id, false);
    putPortalPreference.run("intel:archived:" + id, "true", timestamp);
    return true;
  }
  const deleteIntelPortal = (id: string) => runInImmediateTransaction(() => archivePortal(id));
  const restoreIntelPortal = (id: string) =>
    runInImmediateTransaction(() => {
      if (!getIntelPortal(id)?.archived) throw new LibraryValidationError("id", "此来源未归档。");
      db.prepare("DELETE FROM reading_preferences WHERE scope_key=?").run("intel:archived:" + id);
      return changePortal(id, false);
    });

  const recordIntelPortalRun = (input: {
    readonly id: string;
    readonly status: IntelPortalStatus;
    readonly error: string | null;
    readonly fetchedCount: number;
  }): IntelPortalRecord => {
    const timestamp = now().toISOString();
    db.prepare(
      `UPDATE intel_portals
       SET last_fetched_at = ?, last_status = ?, last_error = ?, last_fetched_count = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      timestamp,
      input.status,
      input.error ? input.error.slice(0, 500) : null,
      Math.max(0, Math.floor(input.fetchedCount)),
      timestamp,
      input.id,
    );
    const updated = getIntelPortal(input.id);
    if (!updated) throw new LibraryNotFoundError(input.id);
    return updated;
  };

  interface ProfileRow {
    readonly revision: number;
    readonly current_focus_json: string;
    readonly category_rules_json: string;
    readonly digest_format_json: string;
    readonly preferred_instance_id: string | null;
    readonly preferred_model: string | null;
    readonly summary_note: string;
    readonly updated_at: string;
  }

  const rowToProfile = (row: ProfileRow): IntelProfileRecord => ({
    revision: row.revision,
    currentFocus: parseJsonOr<ReadonlyArray<IntelFocusTopicRecord>>(row.current_focus_json, []),
    categoryRules: parseJsonOr<ReadonlyArray<IntelCategoryRuleRecord>>(row.category_rules_json, []),
    digestFormat: parseJsonOr<IntelDigestFormatRecord>(row.digest_format_json, {
      style: "3_sentence_summary",
      language: "zh-CN",
      includeWhyItMatters: true,
      maxItemsPerRun: 18,
    }),
    preferredInstanceId: row.preferred_instance_id,
    preferredModel: row.preferred_model,
    summaryNote: row.summary_note,
    updatedAt: row.updated_at,
  });

  const getIntelProfile = (): IntelProfileRecord => {
    ensureIntelSeeded();
    const row = db
      .prepare(
        `SELECT revision, current_focus_json, category_rules_json, digest_format_json,
                preferred_instance_id, preferred_model, summary_note, updated_at
         FROM intel_profile_revisions
         ORDER BY revision DESC
         LIMIT 1`,
      )
      .get() as ProfileRow | undefined;
    if (!row) {
      throw new LibraryValidationError("profile", "Intel profile is not initialized.");
    }
    return rowToProfile(row);
  };

  const listIntelProfileRevisions = (): ReadonlyArray<IntelProfileRevisionSummaryRecord> => {
    ensureIntelSeeded();
    const rows = db
      .prepare(
        `SELECT revision, summary_note, updated_at
         FROM intel_profile_revisions
         ORDER BY revision DESC
         LIMIT 30`,
      )
      .all() as unknown as ReadonlyArray<{
      readonly revision: number;
      readonly summary_note: string;
      readonly updated_at: string;
    }>;
    return rows.map((row) => ({
      revision: row.revision,
      summaryNote: row.summary_note,
      updatedAt: row.updated_at,
    }));
  };

  interface DirectorMessageRow {
    readonly id: string;
    readonly role: string;
    readonly content: string;
    readonly proposed_patch_json: string | null;
    readonly patch_status: string;
    readonly resulting_revision: number | null;
    readonly created_at: string;
  }

  const rowToDirectorMessage = (row: DirectorMessageRow): IntelDirectorMessageRecord => ({
    id: row.id,
    role: row.role === "assistant" ? "assistant" : "user",
    content: row.content,
    proposedPatch: row.proposed_patch_json
      ? parseJsonOr<IntelProfilePatchRecord | null>(row.proposed_patch_json, null)
      : null,
    patchStatus:
      row.patch_status === "pending" ||
      row.patch_status === "applied" ||
      row.patch_status === "ignored"
        ? row.patch_status
        : "none",
    resultingRevision: row.resulting_revision,
    createdAt: row.created_at,
  });

  const getDirectorMessage = (id: string): IntelDirectorMessageRecord | null => {
    const row = db
      .prepare(
        `SELECT id, role, content, proposed_patch_json, patch_status, resulting_revision, created_at
         FROM intel_director_messages WHERE id = ?`,
      )
      .get(id) as DirectorMessageRow | undefined;
    return row ? rowToDirectorMessage(row) : null;
  };

  // Stored matches contain display names. Follow stable topic IDs on edits and rollback.
  const renameMatches = (
    before: readonly IntelFocusTopicRecord[],
    after: readonly IntelFocusTopicRecord[],
  ) => {
    const normalized = (s: string) => s.trim().toLowerCase();
    const labels = new Map<string, string>();
    for (const old of before) {
      const next = after.find((topic) => topic.id === old.id);
      if (!next || old.label === next.label) continue;
      if (before.some((topic) => topic.id !== old.id && normalized(topic.label) === normalized(old.label)))
        continue;
      labels.set(normalized(old.label), next.label);
    }
    if (!labels.size) return;
    const update = db.prepare("UPDATE intel_items SET matched_focus_json=? WHERE id=?");
    for (const row of db
      .prepare("SELECT id, matched_focus_json FROM intel_items WHERE matched_focus_json <> '[]'")
      .all()) {
      const matches = parseJsonOr<unknown>(String(row.matched_focus_json), []);
      if (!Array.isArray(matches) || matches.some((label) => typeof label !== "string")) continue;
      const renamed = matches.map((label) => labels.get(normalized(label)) ?? label);
      if (renamed.some((label, i) => label !== matches[i])) update.run(JSON.stringify(renamed), row.id!);
    }
  };

  // These exact legacy reasons were written by the deterministic category
  // gate. Other reasons are model decisions and survive subsequent edits.
  function reconcileCategories(rules: readonly IntelCategoryRuleRecord[]) {
    type Row = Pick<
      IntelItemRow,
      "id" | "category" | "title" | "original_title" | "raw_excerpt" | "filter_reason" | "filtered_out"
    > & { rowid: number };
    const page = db.prepare(
      `SELECT rowid, id, category, title, original_title, raw_excerpt, filter_reason, filtered_out
       FROM intel_items WHERE rowid > ? AND (filtered_out=0 OR filter_reason IN ('命中排除规则','未匹配必含关键词'))
       ORDER BY rowid LIMIT 128`,
    );
    const update = db.prepare("UPDATE intel_items SET filtered_out=?,filter_reason=? WHERE id=?");
    let cursor = 0;
    // Long feeds can contain thousands of large abstracts. Re-evaluate in
    // bounded pages inside the same transaction as the new rule revision.
    while (true) {
      const rows = page.all(cursor) as unknown as Row[];
      for (const row of rows) {
        cursor = row.rowid;
        const reason = categoryReason(
          {
            category: row.category,
            title: row.title,
            originalTitle: row.original_title,
            rawExcerpt: row.raw_excerpt,
          },
          { categoryRules: rules },
        );
        if (Boolean(row.filtered_out) !== Boolean(reason) || (reason && row.filter_reason !== reason))
          update.run(reason ? 1 : 0, reason, row.id);
      }
      if (rows.length < 128) return;
    }
  }

  const applyIntelProfilePatch = (input: {
    readonly baseRevision: number;
    readonly patch: IntelProfilePatchRecord;
    readonly messageId?: string | undefined;
  }): {
    readonly profile: IntelProfileRecord;
    readonly revisions: ReadonlyArray<IntelProfileRevisionSummaryRecord>;
    readonly portals: ReadonlyArray<IntelPortalRecord>;
    readonly updatedMessage: IntelDirectorMessageRecord | null;
  } => {
    ensureIntelSeeded();
    const timestamp = now().toISOString();
    return runInImmediateTransaction(() => {
      const current = getIntelProfile();
      if (input.baseRevision !== current.revision) {
        throw new LibraryValidationError(
          "baseRevision",
          `Profile revision changed (expected r${input.baseRevision}, current r${current.revision}).`,
        );
      }

      if (input.messageId) {
        const message = getDirectorMessage(input.messageId);
        const saved = db
          .prepare("SELECT value_json FROM reading_preferences WHERE scope_key = ?")
          .get("intel:proposal:" + input.messageId) as { value_json: string } | undefined;
        if (
          !message ||
          message.role !== "assistant" ||
          message.patchStatus !== "pending" ||
          !isDeepStrictEqual(message.proposedPatch, JSON.parse(JSON.stringify(input.patch)))
        ) {
          throw new LibraryValidationError("messageId", "这条采编提案已处理或内容发生变化，请刷新后重试。");
        }
        const stamp = parseJsonOr<number | { revision?: number; portalRevision?: string | null } | null>(
          saved?.value_json ?? "null",
          null,
        );
        if ((typeof stamp === "number" ? stamp : stamp?.revision) !== current.revision)
          throw new LibraryValidationError(
            "baseRevision",
            "生成提案后采编规则已变更，请按当前规则重新生成提案。",
          );
        if (
          input.patch.upsertPortals?.length ||
          input.patch.togglePortalIds?.length ||
          input.patch.deletePortalIds?.length
        ) {
          const latest = db
            .prepare("SELECT value_json FROM reading_preferences WHERE scope_key='intel:portal-revision'")
            .get() as { value_json: string } | undefined;
          if (typeof stamp !== "object" || !stamp || stamp.portalRevision !== (latest?.value_json ?? null))
            throw new LibraryValidationError(
              "messageId",
              "来源设置已经变更或旧提案缺少版本信息，请重新生成提案。",
            );
        }
      }

      let nextFocus = input.patch.replaceFocus
        ? [...input.patch.replaceFocus]
        : [...current.currentFocus];
      if (input.patch.removeFocusIds && input.patch.removeFocusIds.length > 0) {
        const removeSet = new Set(input.patch.removeFocusIds);
        nextFocus = nextFocus.filter((f) => !removeSet.has(f.id) && !removeSet.has(f.label));
      }
      if (input.patch.addFocus && input.patch.addFocus.length > 0) {
        for (const topic of input.patch.addFocus) {
          const existingIdx = nextFocus.findIndex(
            (f) => f.id === topic.id || f.label.toLowerCase() === topic.label.toLowerCase(),
          );
          if (existingIdx >= 0) {
            nextFocus[existingIdx] = topic;
          } else if (nextFocus.length < 24) {
            nextFocus.push(topic);
          }
        }
      }

      const ruleByCat = new Map<IntelCategory, IntelCategoryRuleRecord>(
        current.categoryRules.map((rule) => [rule.category, rule]),
      );
      for (const rule of input.patch.upsertCategoryRules ?? []) {
        ruleByCat.set(rule.category, rule);
      }
      const nextRules = [...ruleByCat.values()];
      if (input.patch.upsertCategoryRules?.length && !isDeepStrictEqual(current.categoryRules, nextRules))
        reconcileCategories(nextRules);

      const nextFormat: IntelDigestFormatRecord = {
        ...current.digestFormat,
        ...(input.patch.digestFormatPatch?.strictFocus !== undefined
          ? { strictFocus: input.patch.digestFormatPatch.strictFocus }
          : {}),
        ...(input.patch.digestFormatPatch?.blockedSubjectsInExcerpt !== undefined
          ? { blockedSubjectsInExcerpt: input.patch.digestFormatPatch.blockedSubjectsInExcerpt }
          : {}),
        ...(input.patch.digestFormatPatch?.blockedSubjects !== undefined
          ? { blockedSubjects: input.patch.digestFormatPatch.blockedSubjects }
          : {}),
        ...(input.patch.digestFormatPatch?.excludedTopics
          ? { excludedTopics: input.patch.digestFormatPatch.excludedTopics }
          : {}),
        style: input.patch.digestFormatPatch?.style ?? current.digestFormat.style,
        language: input.patch.digestFormatPatch?.language ?? current.digestFormat.language,
        includeWhyItMatters:
          input.patch.digestFormatPatch?.includeWhyItMatters ?? current.digestFormat.includeWhyItMatters,
        maxItemsPerRun: input.patch.digestFormatPatch?.maxItemsPerRun ?? current.digestFormat.maxItemsPerRun,
      };

      const nextInstanceId =
        input.patch.preferredInstanceId !== undefined
          ? input.patch.preferredInstanceId
          : current.preferredInstanceId;
      const nextModel =
        input.patch.preferredModel !== undefined
          ? input.patch.preferredModel
          : current.preferredModel;

      for (const spec of input.patch.upsertPortals ?? []) writePortal(spec);
      for (const toggle of input.patch.togglePortalIds ?? []) changePortal(toggle.id, toggle.enabled);
      for (const id of input.patch.deletePortalIds ?? []) archivePortal(id);

      renameMatches(current.currentFocus, nextFocus);
      const nextRevision = current.revision + 1;
      const summaryNote = (input.patch.summary || "更新采编规则").slice(0, 500);
      db.prepare(
        `INSERT INTO intel_profile_revisions (
           revision, current_focus_json, category_rules_json, digest_format_json,
           preferred_instance_id, preferred_model, summary_note, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        nextRevision,
        JSON.stringify(nextFocus),
        JSON.stringify(nextRules),
        JSON.stringify(nextFormat),
        nextInstanceId,
        nextModel,
        summaryNote,
        timestamp,
      );

      let updatedMessage: IntelDirectorMessageRecord | null = null;
      if (input.messageId) {
        db.prepare(
          `UPDATE intel_director_messages
           SET patch_status = 'applied', resulting_revision = ?
           WHERE id = ?`,
        ).run(nextRevision, input.messageId);
        updatedMessage = getDirectorMessage(input.messageId);
      }

      return {
        profile: getIntelProfile(),
        revisions: listIntelProfileRevisions(),
        portals: listIntelPortals(),
        updatedMessage,
      };
    });
  };

  const rollbackIntelProfile = (
    targetRevision: number,
  ): {
    readonly profile: IntelProfileRecord;
    readonly revisions: ReadonlyArray<IntelProfileRevisionSummaryRecord>;
  } => {
    ensureIntelSeeded();
    const timestamp = now().toISOString();
    return runInImmediateTransaction(() => {
      const targetRow = db
        .prepare(
          `SELECT revision, current_focus_json, category_rules_json, digest_format_json,
                  preferred_instance_id, preferred_model, summary_note, updated_at
           FROM intel_profile_revisions WHERE revision = ?`,
        )
        .get(targetRevision) as ProfileRow | undefined;
      if (!targetRow) {
        throw new LibraryNotFoundError(`revision:${targetRevision}`);
      }
      const current = getIntelProfile();
      renameMatches(current.currentFocus, rowToProfile(targetRow).currentFocus);
      reconcileCategories(rowToProfile(targetRow).categoryRules);
      const nextRevision = current.revision + 1;
      db.prepare(
        `INSERT INTO intel_profile_revisions (
           revision, current_focus_json, category_rules_json, digest_format_json,
           preferred_instance_id, preferred_model, summary_note, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        nextRevision,
        targetRow.current_focus_json,
        targetRow.category_rules_json,
        targetRow.digest_format_json,
        targetRow.preferred_instance_id,
        targetRow.preferred_model,
        `回滚至 r${targetRevision}`,
        timestamp,
      );
      return {
        profile: getIntelProfile(),
        revisions: listIntelProfileRevisions(),
      };
    });
  };

  interface IntelItemRow {
    readonly original_title: string | null;
    readonly id: string;
    readonly dedupe_key: string;
    readonly portal_id: string;
    readonly portal_name: string;
    readonly category: string;
    readonly title: string;
    readonly url: string | null;
    readonly author: string | null;
    readonly published_at: string | null;
    readonly fetched_at: string;
    readonly raw_excerpt: string;
    readonly digest_bullets_json: string;
    readonly why_it_matters: string;
    readonly relevance_score: number;
    readonly matched_focus_json: string;
    readonly filtered_out: number;
    readonly filter_reason: string | null;
    readonly saved_entry_id: string | null;
    readonly saved_to_module_id: string | null;
    readonly sent_to_t3_at: string | null;
    readonly opened_at: string | null;
    readonly dismissed: number;
  }

  const rowToIntelItem = (row: IntelItemRow): IntelItemRecord => ({
    id: row.id,
    dedupeKey: row.dedupe_key,
    originalTitle: row.original_title,
    portalId: row.portal_id,
    portalName: row.portal_name,
    category: row.category as IntelCategory,
    title: row.title,
    url: row.url,
    author: row.author,
    publishedAt: row.published_at,
    fetchedAt: row.fetched_at,
    rawExcerpt: row.raw_excerpt,
    digestBullets: parseJsonOr<ReadonlyArray<string>>(row.digest_bullets_json, []),
    whyItMatters: row.why_it_matters,
    relevanceScore: row.relevance_score,
    matchedFocus: parseJsonOr<ReadonlyArray<string>>(row.matched_focus_json, []),
    filteredOut: row.filtered_out !== 0,
    filterReason: row.filter_reason,
    savedEntryId: row.saved_entry_id,
    savedToModuleId: row.saved_to_module_id,
    sentToT3At: row.sent_to_t3_at,
    openedAt: row.opened_at,
    dismissed: row.dismissed !== 0,
  });

  const getIntelItem = (id: string): IntelItemRecord | null => {
    const row = db
      .prepare(
        `SELECT id, dedupe_key, portal_id, portal_name, category, title, original_title, url, author, published_at,
                fetched_at, raw_excerpt, digest_bullets_json, why_it_matters, relevance_score,
                matched_focus_json, filtered_out, filter_reason, saved_entry_id,
                saved_to_module_id, sent_to_t3_at, opened_at, dismissed
         FROM intel_items WHERE id = ?`,
      )
      .get(id) as IntelItemRow | undefined;
    return row ? rowToIntelItem(row) : null;
  };

  const findIntelItemByKey = (key: string): IntelItemRecord | null => {
    const row = db.prepare("SELECT id FROM intel_items WHERE dedupe_key = ?")
      .get(key) as { id: string } | undefined;
    return row ? getIntelItem(row.id) : null;
  };

  // The physical records keep their own reading state and library links.
  // Dismissal, however, belongs to the visible story across sources.
  const otherStories = db.prepare(
    "SELECT id, portal_id AS portalId, url FROM intel_items WHERE dismissed=? AND url IS NOT NULL",
  );
  type StoryIdentity = Pick<IntelItemRecord, "id" | "portalId" | "url">;
  const matchingState = (dismissed: boolean) =>
    otherStories.all(dismissed ? 1 : 0) as unknown as StoryIdentity[];

  const upsertIntelItems = (
    items: ReadonlyArray<UpsertIntelItemRecordInput>,
  ): ReadonlyArray<IntelItemRecord> => {
    if (items.length === 0) return [];
    const savedIds: string[] = [];
    runInImmediateTransaction(() => {
      const findStmt = db.prepare("SELECT id FROM intel_items WHERE dedupe_key = ?");
      let dismissedStories: Set<string> | undefined;
      const insertStmt = db.prepare(
        `INSERT INTO intel_items (
           id, dedupe_key, portal_id, portal_name, category, title, original_title, url, author, published_at,
           fetched_at, raw_excerpt, digest_bullets_json, why_it_matters, relevance_score,
           matched_focus_json, filtered_out, filter_reason, saved_entry_id, saved_to_module_id,
           sent_to_t3_at, dismissed
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
         ON CONFLICT(dedupe_key) DO UPDATE SET
           portal_name = excluded.portal_name,
           title = excluded.title,
           original_title = COALESCE(excluded.original_title, intel_items.original_title),
           url = COALESCE(excluded.url, intel_items.url),
           author = COALESCE(excluded.author, intel_items.author),
           published_at = COALESCE(excluded.published_at, intel_items.published_at),
           fetched_at = excluded.fetched_at,
           raw_excerpt = excluded.raw_excerpt,
           digest_bullets_json = excluded.digest_bullets_json,
           why_it_matters = excluded.why_it_matters,
           relevance_score = excluded.relevance_score,
           matched_focus_json = excluded.matched_focus_json,
           filtered_out = excluded.filtered_out,
           filter_reason = excluded.filter_reason`,
      );

      for (const item of items) {
        const existing = findStmt.get(item.dedupeKey) as { readonly id: string } | undefined;
        const id = existing?.id ?? NodeCrypto.randomUUID();
        const url = item.url?.slice(0, 2048) || null;
        let dismissed = false;
        if (!existing && url) {
          // Read inside the insertion transaction so a dismissal made while
          // this feed was downloading wins, even in another desktop process.
          dismissedStories ??= new Set(matchingState(true).map(storyKey));
          dismissed = dismissedStories.has(storyKey({ id, portalId: item.portalId, url }));
        }
        insertStmt.run(
          id,
          item.dedupeKey,
          item.portalId,
          item.portalName.slice(0, 200),
          item.category,
          item.title.slice(0, 400),
          item.originalTitle?.trim().slice(0, 400) || null,
          url,
          item.author ? item.author.slice(0, 200) : null,
          item.publishedAt ? item.publishedAt.slice(0, 64) : null,
          item.fetchedAt,
          item.rawExcerpt.slice(0, 24_000),
          JSON.stringify(item.digestBullets.slice(0, 12).map((b) => b.slice(0, 1800))),
          item.whyItMatters.slice(0, 1_000),
          item.relevanceScore,
          JSON.stringify(item.matchedFocus.slice(0, 16).map((m) => m.slice(0, 200))),
          item.filteredOut ? 1 : 0,
          item.filterReason ? item.filterReason.slice(0, 300) : null,
          dismissed ? 1 : 0,
        );
        savedIds.push(id);
      }
    });

    return savedIds
      .map((id) => getIntelItem(id))
      .filter((item): item is IntelItemRecord => item !== null);
  };

  const listIntelItems = (options?: {
    readonly category?: IntelCategory | undefined;
    readonly includeDismissed?: boolean | undefined;
    readonly offset?: number;
    readonly limit?: number | undefined;
  }): ReadonlyArray<IntelItemRecord> => {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 120)));
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (options?.category) {
      conditions.push("category = ?");
      args.push(options.category);
    }
    if (!options?.includeDismissed) {
      conditions.push("dismissed = 0");
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    args.push(limit, Math.max(0, Math.floor(options?.offset ?? 0)));

    const rows = db
      .prepare(
        `SELECT id, dedupe_key, portal_id, portal_name, category, title, original_title, url, author, published_at,
                fetched_at, raw_excerpt, digest_bullets_json, why_it_matters, relevance_score,
                matched_focus_json, filtered_out, filter_reason, saved_entry_id,
                saved_to_module_id, sent_to_t3_at, opened_at, dismissed
         FROM intel_items
         ${whereSql}
         ORDER BY filtered_out ASC, CASE WHEN opened_at IS NULL THEN 0 ELSE 1 END ASC, relevance_score DESC, fetched_at DESC, id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...args) as unknown as ReadonlyArray<IntelItemRow>;
    return rows.map(rowToIntelItem);
  };

  const updateIntelItemState = (input: {
    readonly id: string;
    readonly dismissed?: boolean | undefined;
    readonly savedEntryId?: string | null | undefined;
    readonly savedToModuleId?: string | null | undefined;
    readonly markSentToT3?: boolean | undefined;
    readonly markOpened?: boolean | undefined;
    readonly markUnread?: boolean;
  }): IntelItemRecord => {
    return runInImmediateTransaction(() => {
      const existing = getIntelItem(input.id);
      if (!existing) {
        throw new LibraryNotFoundError(input.id);
      }
      const timestamp = now().toISOString();
      const nextDismissed = input.dismissed !== undefined ? input.dismissed : existing.dismissed;
      if (input.dismissed !== undefined && existing.url) {
        const identity = storyKey(existing);
        const apply = db.prepare("UPDATE intel_items SET dismissed=? WHERE id=?");
        for (const candidate of matchingState(!nextDismissed)) {
          if (candidate.id !== existing.id && storyKey(candidate) === identity)
            apply.run(nextDismissed ? 1 : 0, candidate.id);
        }
      }
      const nextSavedEntryId =
        input.savedEntryId !== undefined ? input.savedEntryId : existing.savedEntryId;
      const nextSavedToModuleId =
        input.savedToModuleId !== undefined ? input.savedToModuleId : existing.savedToModuleId;
      const nextSentAt = input.markSentToT3 ? timestamp : existing.sentToT3At;
      const nextOpenedAt = input.markUnread
        ? null
        : existing.openedAt ?? (input.markOpened ? timestamp : null);

      db.prepare(
        `UPDATE intel_items
         SET dismissed = ?, saved_entry_id = ?, saved_to_module_id = ?, sent_to_t3_at = ?, opened_at = ?
         WHERE id = ?`,
      ).run(
        nextDismissed ? 1 : 0,
        nextSavedEntryId,
        nextSavedToModuleId,
        nextSentAt,
        nextOpenedAt,
        input.id,
      );

      const updated = getIntelItem(input.id);
      if (!updated) throw new LibraryNotFoundError(input.id);
      return updated;
    });
  };

  const saveIntelBrief = (input: {
    readonly updateId?: string;
    readonly profileRevision: number;
    readonly headline: string;
    readonly overviewBullets: ReadonlyArray<string>;
    readonly itemIds: ReadonlyArray<string>;
    readonly filteredCount: number;
    readonly modelId: string;
  }): IntelBriefRecord => {
    const id = NodeCrypto.randomUUID();
    const generatedAt = now().toISOString();
    const brief: IntelBriefRecord = {
      id,
      generatedAt,
      profileRevision: input.profileRevision,
      headline: input.headline.slice(0, 400),
      overviewBullets: input.overviewBullets.slice(0, 12).map((b) => b.slice(0, 600)),
      itemIds: input.itemIds.slice(0, 100),
      filteredCount: Math.max(0, Math.floor(input.filteredCount)),
      modelId: input.modelId.slice(0, 240),
    };
    if (input.updateId) {
      return runInImmediateTransaction(() => {
        const latest = getLatestIntelBrief();
        if (!latest) throw new LibraryNotFoundError(input.updateId!);
        // Another window, sync or a new collection can replace the active issue
        // while a model is running. A late completion must not republish it.
        if (latest.id !== input.updateId) return latest;
        db.prepare(`UPDATE intel_briefs SET headline=?, overview_bullets_json=?,
            item_ids_json=?, filtered_count=?, model_id=? WHERE id=?`).run(
          brief.headline, JSON.stringify(brief.overviewBullets), JSON.stringify(brief.itemIds),
          brief.filteredCount, brief.modelId, latest.id,
        );
        return { ...brief, id: latest.id, generatedAt: latest.generatedAt, profileRevision: latest.profileRevision };
      });
    }
    db.prepare(
      `INSERT INTO intel_briefs (
         id, generated_at, profile_revision, headline, overview_bullets_json,
         item_ids_json, filtered_count, model_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      brief.id,
      brief.generatedAt,
      brief.profileRevision,
      brief.headline,
      JSON.stringify(brief.overviewBullets),
      JSON.stringify(brief.itemIds),
      brief.filteredCount,
      brief.modelId,
    );
    return brief;
  };

  const getLatestIntelBrief = (): IntelBriefRecord | null => {
    const row = db
      .prepare(
        `SELECT id, generated_at, profile_revision, headline, overview_bullets_json,
                item_ids_json, filtered_count, model_id
         FROM intel_briefs
         ORDER BY generated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get() as
      | {
          readonly id: string;
          readonly generated_at: string;
          readonly profile_revision: number;
          readonly headline: string;
          readonly overview_bullets_json: string;
          readonly item_ids_json: string;
          readonly filtered_count: number;
          readonly model_id: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      generatedAt: row.generated_at,
      profileRevision: row.profile_revision,
      headline: row.headline,
      overviewBullets: parseJsonOr<ReadonlyArray<string>>(row.overview_bullets_json, []),
      itemIds: parseJsonOr<ReadonlyArray<string>>(row.item_ids_json, []),
      filteredCount: row.filtered_count,
      modelId: row.model_id,
    };
  };

  const appendIntelDirectorMessage = (input: {
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly proposedPatch?: IntelProfilePatchRecord | null | undefined;
    readonly proposalBase?: { revision: number; portalRevision: string | null };
    readonly patchStatus?: "none" | "pending" | "applied" | "ignored" | undefined;
  }): IntelDirectorMessageRecord => {
    const id = NodeCrypto.randomUUID();
    const createdAt = now().toISOString();
    const patch = input.proposedPatch ?? null;
    const patchStatus = input.patchStatus ?? (patch ? "pending" : "none");
    ensureIntelSeeded();
    return runInImmediateTransaction(() => {
      db.prepare(
        `INSERT INTO intel_director_messages (
           id, role, content, proposed_patch_json, patch_status, resulting_revision, created_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      ).run(
        id,
        input.role,
        input.content.slice(0, 8_000),
        patch ? JSON.stringify(patch) : null,
        patchStatus,
        createdAt,
      );
      if (patch && patchStatus === "pending") {
        // Capture both parts of the proposal version atomically with the message,
        // including direct callers that did not need to wait for a model.
        const portal = db
          .prepare("SELECT value_json FROM reading_preferences WHERE scope_key='intel:portal-revision'")
          .get() as { value_json: string } | undefined;
        const base = input.proposalBase ?? {
          revision: getIntelProfile().revision,
          portalRevision: portal?.value_json ?? null,
        };
        putPortalPreference.run("intel:proposal:" + id, JSON.stringify(base), createdAt);
      }
      const saved = getDirectorMessage(id);
      if (!saved) throw new LibraryNotFoundError(id);
      return saved;
    });
  };

  const listIntelDirectorMessages = (limit = 60): ReadonlyArray<IntelDirectorMessageRecord> => {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = db
      .prepare(
        `SELECT id, role, content, proposed_patch_json, patch_status, resulting_revision, created_at
         FROM (
           SELECT id, role, content, proposed_patch_json, patch_status, resulting_revision, created_at
           FROM intel_director_messages
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )
         ORDER BY created_at ASC`,
      )
      .all(clamped) as unknown as ReadonlyArray<DirectorMessageRow>;
    return rows.map(rowToDirectorMessage);
  };

  const ignoreIntelDirectorProposal = (messageId: string): IntelDirectorMessageRecord | null => {
    db.prepare(
      "UPDATE intel_director_messages SET patch_status = 'ignored' WHERE id = ? AND patch_status = 'pending'",
    ).run(messageId);
    return getDirectorMessage(messageId);
  };

  return {
    getEntryChapters,
    insertEntryChapters,
    listStudyTree,
    createStudyCollection,
    upsertStudySubject,
    upsertStudyPlan,
    upsertStudyModule,
    deleteStudyNode,
    upsertStudyItemRecord,
    updateStudyItemRecord,
    reorderStudyItems,
    ensureIntelSeeded,
    listIntelPortals,
    getIntelPortal,
    upsertIntelPortal,
    toggleIntelPortal,
    deleteIntelPortal,
    restoreIntelPortal,
    recordIntelPortalRun,
    getIntelProfile,
    listIntelProfileRevisions,
    applyIntelProfilePatch,
    rollbackIntelProfile,
    upsertIntelItems,
    listIntelItems,
    getIntelItem,
    findIntelItemByKey,
    updateIntelItemState,
    saveIntelBrief,
    getLatestIntelBrief,
    appendIntelDirectorMessage,
    listIntelDirectorMessages,
    ignoreIntelDirectorProposal,
  };
}

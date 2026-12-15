import type { DatabaseSync } from "node:sqlite";
import { LibraryEditConflictError, LibraryNotFoundError, LibraryValidationError } from "../errors.ts";
import {
  nextReview,
  type CourseInfo,
  type StageInfo,
  type StudyOverview,
  type StudyPrompt,
  type PracticeCard,
  type PracticeAttempt,
  type PracticeHistory,
  type StudyRole,
  type StudyTarget,
} from "../studyPractice.ts";

/** All personal study data is stored locally. A prompt links to an existing
 * study item; it never creates a copy of an entry, nor changes subscriptions. */
export function migrateStudyPractice(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS study_courses (
      plan_id TEXT PRIMARY KEY REFERENCES study_plans(id) ON DELETE CASCADE,
      instructor TEXT NOT NULL, provider TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS study_stages (
      module_id TEXT PRIMARY KEY REFERENCES study_modules(id) ON DELETE CASCADE,
      summary TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS study_material_roles (
      item_id TEXT PRIMARY KEY REFERENCES study_items(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('course','textbook','paper','notes','practice','other'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS study_prompts (
      id TEXT PRIMARY KEY,
      module_id TEXT NOT NULL REFERENCES study_modules(id) ON DELETE CASCADE,
      item_id TEXT REFERENCES study_items(id) ON DELETE SET NULL,
      page INTEGER, anchor TEXT, question TEXT NOT NULL, answer TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0,1)),
      practice INTEGER NOT NULL DEFAULT 0 CHECK(practice IN (0,1)),
      revision INTEGER NOT NULL, due_at TEXT, grade TEXT,
      streak INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      reviewed_at TEXT, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_study_prompts_module ON study_prompts(module_id,updated_at);
    CREATE INDEX IF NOT EXISTS idx_study_prompts_item ON study_prompts(item_id);
    CREATE TABLE IF NOT EXISTS study_attempts (
      id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES study_prompts(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL,
      grade TEXT NOT NULL CHECK(grade IN ('again','partial','familiar','mastered')),
      reviewed_at TEXT NOT NULL, due_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_study_attempts_card ON study_attempts(card_id,reviewed_at);
    CREATE TRIGGER IF NOT EXISTS detach_study_prompt_before_move BEFORE UPDATE OF module_id,entry_id ON study_items
      WHEN NEW.module_id <> OLD.module_id OR NEW.entry_id <> OLD.entry_id
    BEGIN
      UPDATE study_prompts SET item_id=NULL, page=NULL, anchor=NULL, revision=revision+1 WHERE item_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS detach_study_prompt_before_delete BEFORE DELETE ON study_items
    BEGIN
      UPDATE study_prompts SET item_id=NULL, page=NULL, anchor=NULL, revision=revision+1 WHERE item_id=OLD.id;
    END;
  `);
}

type Transaction = <T>(run: () => T) => T;

export function createStudyPractice(db: DatabaseSync, transaction: Transaction, now: () => Date) {
  function requireNode(kind: "plan" | "module" | "item", id: string) {
    const table = { plan: "study_plans", module: "study_modules", item: "study_items" }[kind];
    if (!db.prepare("SELECT id FROM " + table + " WHERE id=?").get(id)) throw new LibraryNotFoundError(id);
  }
  function enabled(moduleId: string) {
    return db.prepare("SELECT enabled FROM study_stages WHERE module_id=?").get(moduleId)?.enabled === 1;
  }

  const course = ({ planId, instructor, provider, active }: CourseInfo & { active: boolean }) =>
    transaction(() => {
      requireNode("plan", planId);
      if (active)
        db.prepare(
          `INSERT INTO study_courses(plan_id,instructor,provider) VALUES(?,?,?)
      ON CONFLICT(plan_id) DO UPDATE SET instructor=excluded.instructor,provider=excluded.provider`,
        ).run(planId, instructor, provider);
      else db.prepare("DELETE FROM study_courses WHERE plan_id=?").run(planId);
      return { id: planId };
    });
  const stage = ({ moduleId, summary, enabled }: StageInfo) =>
    transaction(() => {
      requireNode("module", moduleId);
      db.prepare(
        `INSERT INTO study_stages(module_id,summary,enabled) VALUES(?,?,?)
      ON CONFLICT(module_id) DO UPDATE SET summary=excluded.summary,enabled=excluded.enabled`,
      ).run(moduleId, summary, Number(enabled));
      return { id: moduleId };
    });
  const role = (id: string, role: StudyRole | null) =>
    transaction(() => {
      requireNode("item", id);
      if (role)
        db.prepare(
          `INSERT INTO study_material_roles(item_id,role) VALUES(?,?)
      ON CONFLICT(item_id) DO UPDATE SET role=excluded.role`,
        ).run(id, role);
      else db.prepare("DELETE FROM study_material_roles WHERE item_id=?").run(id);
      return { id };
    });
  const move = (id: string, fromModuleId: string, moduleId: string) =>
    transaction(() => {
      const item = db.prepare("SELECT module_id,entry_id FROM study_items WHERE id=?").get(id);
      if (!item) throw new LibraryNotFoundError(id);
      // A repeated confirmation must not reshuffle the destination or break a later move.
      if (item.module_id === moduleId) return { id };
      if (item.module_id !== fromModuleId)
        throw new LibraryValidationError("fromModuleId", "资料所属模块已变化，请刷新后重试。");
      requireNode("module", moduleId);
      if (
        db.prepare("SELECT 1 FROM study_items WHERE module_id=? AND entry_id=?").get(moduleId, item.entry_id!)
      )
        throw new LibraryValidationError("moduleId", "这个模块已包含该资料。");
      db.prepare(
        `UPDATE study_items SET module_id=?,updated_at=?,sort_order=
      (SELECT COALESCE(MAX(sort_order),-1)+1 FROM study_items WHERE module_id=?) WHERE id=?`,
      ).run(moduleId, now().toISOString(), moduleId, id);
      return { id };
    });
  const opened = (id: string) => {
    db.prepare("UPDATE study_items SET status='reading',updated_at=? WHERE id=? AND status='todo'").run(
      now().toISOString(),
      id,
    );
    return { id };
  };
  function overview(): StudyOverview {
    const cards = db
      .prepare(
        `SELECT id,module_id moduleId,item_id itemId,page,anchor,question,answer,
      resolved,practice,revision,due_at dueAt,grade,reviewed_at reviewedAt,attempts
      FROM study_prompts ORDER BY updated_at DESC, rowid DESC`,
      )
      .all() as unknown as PracticeCard[];
    const stages = db
      .prepare("SELECT module_id moduleId,summary,enabled FROM study_stages")
      .all() as unknown as StageInfo[];
    const sources = db
      .prepare(
        `SELECT i.id itemId,p.physical_page page,p.anchor,substr(p.quote,1,320) quote,
      substr(p.note,1,500) note,p.marked FROM study_items i
      JOIN reading_paragraphs p ON p.entry_id=i.entry_id
      WHERE p.hidden=0 AND p.merged_into IS NULL AND (p.marked=1 OR p.note<>'')
      ORDER BY p.marked DESC,p.updated_at DESC`,
      )
      .all() as unknown as StudyOverview["sources"];
    return {
      courses: db
        .prepare("SELECT plan_id planId,instructor,provider FROM study_courses")
        .all() as unknown as CourseInfo[],
      roles: db
        .prepare("SELECT item_id itemId,role FROM study_material_roles")
        .all() as unknown as StudyOverview["roles"],
      stages: stages.map((row) => ({ ...row, enabled: Boolean(row.enabled) })),
      cards: cards.map((row) => ({
        ...row,
        practice: Boolean(row.practice),
        resolved: Boolean(row.resolved),
      })),
      sources: sources.map((row) => ({ ...row, marked: Boolean(row.marked) })),
    };
  }
  function prior(id: string, revision: number) {
    const row = db.prepare("SELECT * FROM study_prompts WHERE id=?").get(id);
    if (!row) throw new LibraryNotFoundError(id);
    if (revision !== row.revision) throw new LibraryEditConflictError(id, revision, Number(row.revision));
    return row;
  }
  const prompt = (input: StudyPrompt) =>
    transaction(() => {
      const { id, moduleId, itemId, page, anchor, question, answer, resolved, practice, revision } = input;
      requireNode("module", moduleId);
      if (itemId) {
        const item = db
          .prepare(`SELECT entry_id FROM study_items WHERE id=? AND module_id=?`)
          .get(itemId, moduleId);
        if (!item) throw new LibraryValidationError("itemId", "只能关联本阶段已经添加的资料。");
        if (
          anchor &&
          !db
            .prepare(
              `SELECT 1 FROM reading_paragraphs WHERE entry_id=? AND physical_page=? AND anchor=?
        AND hidden=0 AND merged_into IS NULL`,
            )
            .get(item.entry_id!, page, anchor)
        )
          throw new LibraryValidationError("anchor", "关联的批注已变更，请重新选择。");
      }
      if ((page !== null || anchor !== null) && (!itemId || page === null || anchor === null))
        throw new LibraryValidationError("anchor", "请同时指定资料和原文位置。");
      const stamp = now().toISOString();
      // A retry after a lost response must neither duplicate a question nor reset a schedule.
      const same = db
        .prepare(
          `SELECT 1 FROM study_prompts WHERE id=? AND revision=? AND module_id=? AND
      item_id IS ? AND page IS ? AND anchor IS ? AND question=? AND answer=? AND resolved=? AND practice=?`,
        )
        .get(
          id,
          revision + 1,
          moduleId,
          itemId,
          page,
          anchor,
          question,
          answer,
          Number(resolved),
          Number(practice),
        );
      if (same) return { id };
      const old = revision ? prior(id, revision) : null;
      if (old && old.module_id !== moduleId)
        throw new LibraryValidationError("moduleId", "不能将问题移至其他阶段。");
      if (practice && !old?.practice && !enabled(moduleId))
        throw new LibraryValidationError("practice", "请先为本阶段开启练习与复习。");
      if (!old) {
        const created = db
          .prepare(
            `INSERT OR IGNORE INTO study_prompts
        (id,module_id,item_id,page,anchor,question,answer,resolved,practice,revision,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,1,?)`,
          )
          .run(
            id,
            moduleId,
            itemId,
            page,
            anchor,
            question,
            answer,
            Number(resolved),
            Number(practice),
            stamp,
          );
        if (!created.changes) throw new LibraryValidationError("id", "问题已保存，请刷新后查看。");
      } else {
        const reset = old.question !== question || old.answer !== answer;
        db.prepare(
          `UPDATE study_prompts SET item_id=?,page=?,anchor=?,question=?,answer=?,resolved=?,practice=?,
        revision=revision+1,updated_at=? WHERE id=?`,
        ).run(itemId, page, anchor, question, answer, Number(resolved), Number(practice), stamp, id);
        if (reset)
          db.prepare(
            `UPDATE study_prompts SET due_at=NULL,grade=NULL,streak=0,
        attempts=0,reviewed_at=NULL WHERE id=?`,
          ).run(id);
      }
      return { id };
    });
  const remove = (id: string, revision: number) =>
    transaction(() => {
      prior(id, revision);
      db.prepare("DELETE FROM study_prompts WHERE id=?").run(id);
      return { id };
    });
  const record = ({ id, cardId, revision, grade, answer }: PracticeAttempt) =>
    transaction(() => {
      const attempt = db.prepare("SELECT * FROM study_attempts WHERE id=?").get(id);
      if (attempt) {
        if (
          attempt.card_id !== cardId ||
          attempt.revision !== revision ||
          attempt.grade !== grade ||
          attempt.answer !== answer
        )
          throw new LibraryValidationError("id", "练习记录已存在，请勿重复使用同一编号。");
        return { id };
      }
      const card = prior(cardId, revision);
      if (!card.practice || !enabled(String(card.module_id)))
        throw new LibraryValidationError("practice", "本阶段或当前问题尚未开启练习。");
      const at = now();
      const next = nextReview(grade, Number(card.streak), at);
      db.prepare(
        `INSERT INTO study_attempts(id,card_id,revision,question,answer,grade,reviewed_at,due_at)
      VALUES(?,?,?,?,?,?,?,?)`,
      ).run(id, cardId, revision, String(card.question), answer, grade, at.toISOString(), next.dueAt);
      db.prepare(
        `UPDATE study_prompts SET grade=?,reviewed_at=?,due_at=?,streak=?,attempts=attempts+1,
      updated_at=?,revision=revision+1 WHERE id=?`,
      ).run(grade, at.toISOString(), next.dueAt, next.streak, at.toISOString(), cardId);
      return { id };
    });
  const history = (id: string) =>
    db
      .prepare(
        `SELECT id,card_id cardId,revision,question,answer,grade,reviewed_at reviewedAt,due_at dueAt
    FROM study_attempts WHERE card_id=? ORDER BY reviewed_at DESC, rowid DESC LIMIT 50`,
      )
      .all(id) as unknown as PracticeHistory[];
  const targets = (entryId: string) =>
    db
      .prepare(
        `SELECT s.id subjectId,s.name subject,p.id planId,p.name plan,
    m.id moduleId,m.name module,m.goal,i.id itemId
    FROM study_modules m JOIN study_plans p ON p.id=m.plan_id
    JOIN study_subjects s ON s.id=p.subject_id
    LEFT JOIN study_items i ON i.module_id=m.id AND i.entry_id=?
    ORDER BY s.sort_order,s.created_at,p.sort_order,p.created_at,m.sort_order,m.created_at`,
      )
      .all(entryId) as unknown as StudyTarget[];
  return { overview, course, stage, role, opened, prompt, remove, record, history, targets, move };
}

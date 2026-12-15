import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { openLibraryDatabase } from "@wagent/research-library/server";
import { nextReview } from "../../../packages/research-library/src/studyPractice.ts";
import { updateStudy } from "./study.ts";

function setup(file = ":memory:") {
  const db = openLibraryDatabase({ dbPath: file, now: () => new Date("2026-12-15T12:00:00Z") });
  const entry = db.saveEntry({ kind: "note", title: "One source", body: "The original observation." });
  db.createStudyCollection({ name: "Optics", mode: "plan", entryIds: [entry.id], requestId: randomUUID() });
  const tree = db.listStudyTree();
  const itemId = tree.items[0]!.id;
  const moduleId = tree.modules[0]!.id;
  const planId = tree.plans[0]!.id;
  const request = {
    action: "prompt",
    id: randomUUID(),
    moduleId,
    itemId,
    page: null,
    anchor: null,
    revision: 0,
    question: "Where is the image formed?",
    answer: "At the focal plane.",
    resolved: false,
    practice: false,
  };
  const change = (input: unknown) => updateStudy(db, input);
  return { db, itemId, moduleId, planId, entry, request, change };
}

it("links courses, materials, stage summaries and open questions to one library entry", () => {
  const { db, itemId, moduleId, planId, entry, request, change } = setup();
  try {
    const profile = db.getIntelProfile();
    change({ action: "course", planId, active: true, provider: "Classroom", instructor: "Lecturer" });
    change({ action: "material-role", id: itemId, role: "textbook" });
    change({ action: "stage", moduleId, summary: "Collect more observations.", enabled: false });
    change({ action: "opened", id: itemId });
    expect(db.listStudyTree().items[0]?.status).toBe("reading");
    change({ action: "progress", id: itemId, status: "done", progressPct: 100 });
    change({ action: "opened", id: itemId });
    expect(db.listStudyTree().items[0]).toMatchObject({ status: "done", progressPct: 100 });
    db.upsertReadingParagraph({
      entryId: entry.id,
      physicalPage: 1,
      anchor: "source",
      quote: "The original observation.",
      marked: true,
      note: "Explain the result.",
    });
    const input = { ...request, page: 1, anchor: "source" };
    change(input);
    expect(change(input)).toEqual({ id: input.id });
    expect(change({ action: "targets", entryId: entry.id })).toMatchObject([{ moduleId, planId, itemId }]);
    expect(change({ action: "targets", entryId: randomUUID() })).toMatchObject([
      { moduleId, planId, itemId: null },
    ]);
    const overview = db.studyPractice.overview();
    expect(overview).toMatchObject({
      courses: [{ planId, provider: "Classroom", instructor: "Lecturer" }],
      stages: [{ moduleId, enabled: false, summary: "Collect more observations." }],
      roles: [{ itemId, role: "textbook" }],
      sources: [{ itemId, page: 1, anchor: "source", marked: true }],
      cards: [{ id: request.id, revision: 1, itemId, practice: false, resolved: false }],
    });
    expect(() => change({ ...input, revision: 1, practice: true })).toThrow("开启练习");
    expect(() => change({ ...input, revision: 1, page: 2 })).toThrow("批注");
    expect(() => change({ ...input, revision: 1, itemId: null })).toThrow("资料");
    change({ ...input, revision: 1, resolved: true });
    expect(change({ ...input, revision: 1, resolved: true })).toEqual({ id: input.id });
    expect(() => change({ ...input, revision: 1, answer: "stale" })).toThrow(/concurrently/);
    expect(db.studyPractice.overview().cards[0]?.resolved).toBe(true);
    expect(db.listEntries({}).total).toBe(1);
    expect(db.getIntelProfile()).toEqual(profile);
    change({ action: "remove", kind: "item", id: itemId });
    expect(db.studyPractice.overview()).toMatchObject({
      roles: [],
      sources: [],
      cards: [{ itemId: null, page: null, anchor: null, revision: 3 }],
    });
    expect(db.getEntry(entry.id)).toBeTruthy();
    change({ action: "remove", kind: "plan", id: planId });
    expect(db.studyPractice.overview()).toEqual({
      roles: [],
      sources: [],
      stages: [],
      courses: [],
      cards: [],
    });
    expect(db.getReadingState(entry.id).paragraphs).toHaveLength(1);
  } finally {
    db.close();
  }
});

it("keeps practice opt-in, tracks dated attempts once, and preserves history when disabled or edited", () => {
  const { db, moduleId, request, change } = setup();
  try {
    const stage = { action: "stage", moduleId, summary: "Keep this.", enabled: true };
    change(stage);
    change({ ...request, practice: true });
    const attempt = {
      action: "record",
      id: randomUUID(),
      cardId: request.id,
      revision: 1,
      grade: "mastered",
      answer: "My solution",
    };
    change(attempt);
    change(attempt);
    expect(db.studyPractice.overview().cards[0]).toMatchObject({
      grade: "mastered",
      attempts: 1,
      dueAt: "2026-12-22T12:00:00.000Z",
      revision: 2,
    });
    expect(change({ action: "history", id: request.id })).toMatchObject([
      { answer: "My solution", grade: "mastered" },
    ]);
    expect(() => change({ ...attempt, grade: "again" })).toThrow("已存在");
    expect(() => change({ ...attempt, id: randomUUID() })).toThrow(/concurrently/);
    change({ ...stage, enabled: false });
    expect(() => change({ ...attempt, id: randomUUID(), revision: 2 })).toThrow("尚未开启");
    expect(db.studyPractice.overview().cards[0]?.grade).toBe("mastered");
    change({ ...request, practice: true, revision: 2, question: "A different question" });
    expect(db.studyPractice.overview().cards[0]).toMatchObject({ grade: null, attempts: 0, dueAt: null });
    expect(db.studyPractice.history(request.id)).toHaveLength(1);
    change({ action: "remove-prompt", id: request.id, revision: 3 });
    expect(db.studyPractice.history(request.id)).toEqual([]);
  } finally {
    db.close();
  }
});

it("rejects links across unrelated modules and detaches moved materials without deleting study notes", () => {
  const { db, planId, itemId, request, change, entry } = setup();
  try {
    const another = db.upsertStudyModule({ name: "Another", planId });
    expect(() => change({ ...request, moduleId: another.id })).toThrow("本阶段");
    change(request);
    change({ action: "progress", id: itemId, moduleId: another.id });
    expect(db.studyPractice.overview().cards).toMatchObject([
      { id: request.id, itemId: null, answer: request.answer },
    ]);
    change({ ...request, id: randomUUID(), moduleId: another.id });
    db.deleteEntry({ id: entry.id, expectedRevision: entry.revision });
    expect(db.studyPractice.overview().cards.every((c) => c.itemId === null)).toBe(true);
    expect(db.studyPractice.overview().cards).toHaveLength(2);
  } finally {
    db.close();
  }
});

it("moves a shared source without losing its role or progress and blocks duplicates and stale destinations", () => {
  const { db, itemId, moduleId, entry, planId, request, change } = setup();
  try {
    const second = db.upsertStudyModule({ planId, name: "Second" });
    const third = db.upsertStudyModule({ planId, name: "Third" });
    db.upsertStudyItemRecord({ moduleId: third.id, entryId: entry.id });
    change(request);
    change({ action: "progress", id: itemId, status: "reading", progressPct: 65 });
    change({ action: "material-role", id: itemId, role: "textbook" });
    const move = { action: "move", id: itemId, fromModuleId: moduleId, moduleId: second.id };
    expect(() => change({ ...move, moduleId: third.id })).toThrow("已包含");
    expect(db.studyPractice.overview().cards[0]!.itemId).toBe(itemId);
    change(move);
    expect(change(move)).toEqual({ id: itemId });
    expect(db.listStudyTree().items.find((i) => i.id === itemId)).toMatchObject({
      entryId: entry.id,
      moduleId: second.id,
      status: "reading",
      progressPct: 65,
    });
    expect(db.studyPractice.overview()).toMatchObject({
      roles: [{ itemId, role: "textbook" }],
      cards: [{ itemId: null, moduleId }],
    });
    expect(() => change({ ...move, moduleId: moduleId })).toThrow("已变化");
    expect(db.listEntries({}).total).toBe(1);
  } finally {
    db.close();
  }
});

it("migrates a v10 library without losing the study tree or opt-in defaults", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-study-migration-"));
  const file = path.join(dir, "library.sqlite");
  try {
    const { db, itemId, entry } = setup(file);
    db.close();
    const prior = new DatabaseSync(file);
    prior.exec(`DROP TRIGGER detach_study_prompt_before_delete;
      DROP TRIGGER detach_study_prompt_before_move;
      DROP TABLE study_attempts; DROP TABLE study_prompts; DROP TABLE study_material_roles;
      DROP TABLE study_courses; DROP TABLE study_stages; PRAGMA user_version=10;`);
    prior.close();
    const reopened = openLibraryDatabase({ dbPath: file });
    try {
      expect(reopened.listStudyTree().items[0]).toMatchObject({
        id: itemId,
        entryId: entry.id,
        status: "todo",
      });
      expect(reopened.studyPractice.overview().stages).toEqual([]);
      reopened.studyPractice.role(itemId, "course");
    } finally {
      reopened.close();
    }
    const again = openLibraryDatabase({ dbPath: file });
    try {
      expect(again.studyPractice.overview().roles).toEqual([{ itemId, role: "course" }]);
    } finally {
      again.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("bounds review intervals and resets a streak after a learner's lower self-assessment", () => {
  const at = new Date("2026-12-15T12:00:00Z");
  const practiced = nextReview("mastered", 1, at);
  expect(practiced.dueAt).toBe("2026-12-29T12:00:00.000Z");
  expect(nextReview("again", practiced.streak, at)).toEqual({ streak: 0, dueAt: "2026-12-16T12:00:00.000Z" });
  expect(Date.parse(nextReview("mastered", 99, at).dueAt) - at.getTime()).toBe(90 * 86400000);
});

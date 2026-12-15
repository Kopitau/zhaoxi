import { reviewGrades, studyRoles } from "../../../packages/research-library/src/studyPractice.ts";
import { z } from "zod";
import type { LibraryDatabase } from "@wagent/research-library/server";

const id = z.string().trim().min(1).max(256);
const node = z.object({ id: id.optional(), name: z.string().trim().min(1).max(200) });
const goal = z.string().trim().max(4000).optional();
const change = z.discriminatedUnion("action", [
  z.object({ action: z.literal("overview") }),
  z.object({ action: z.literal("targets"), entryId: id }),
  z.object({
    action: z.literal("course"),
    planId: id,
    active: z.boolean(),
    instructor: z.string().trim().max(200),
    provider: z.string().trim().max(300),
  }),
  z.object({
    action: z.literal("stage"),
    moduleId: id,
    enabled: z.boolean(),
    summary: z.string().trim().max(12000),
  }),
  z.object({ action: z.literal("material-role"), id, role: z.enum(studyRoles).nullable() }),
  z.object({ action: z.literal("opened"), id }),
  z.object({ action: z.literal("move"), id, fromModuleId: id, moduleId: id }),
  z.object({
    action: z.literal("prompt"),
    id: z.string().uuid(),
    moduleId: id,
    itemId: id.nullable(),
    page: z.number().int().positive().max(1000000).nullable(),
    anchor: z.string().min(1).max(1024).nullable(),
    question: z.string().trim().min(1).max(4000),
    answer: z.string().trim().max(12000),
    resolved: z.boolean(),
    practice: z.boolean(),
    revision: z.number().int().nonnegative(),
  }),
  z.object({ action: z.literal("remove-prompt"), id, revision: z.number().int().positive() }),
  z.object({
    action: z.literal("record"),
    id: z.string().uuid(),
    cardId: id,
    revision: z.number().int().positive(),
    grade: z.enum(reviewGrades),
    answer: z.string().trim().max(12000),
  }),
  z.object({ action: z.literal("history"), id }),
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(200),
    mode: z.enum(["plan", "library"]),
    entryIds: z.array(id).max(1000),
    addedFrom: z.enum(["intel", "manual", "wkb"]).optional(),
    status: z.enum(["todo", "reading"]).optional(),
    requestId: z.string().uuid(),
  }),
  node.extend({ action: z.literal("subject"), goal, icon: z.string().max(16).optional() }),
  node.extend({
    action: z.literal("plan"),
    subjectId: id,
    mode: z.enum(["plan", "library"]),
    targetDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
  }),
  node.extend({
    action: z.literal("module"),
    planId: id,
    goal,
    notesMd: z.string().max(100000).optional(),
  }),
  z.object({
    action: z.literal("add"),
    moduleId: id,
    entryId: id,
    addedFrom: z.enum(["intel", "manual", "wkb"]).optional(),
    status: z.enum(["todo", "reading"]).optional(),
  }),
  z.object({
    action: z.literal("progress"),
    id,
    moduleId: id.optional(),
    status: z.enum(["todo", "reading", "done"]).optional(),
    progressPct: z.number().min(0).max(100).optional(),
  }),
  z.object({ action: z.literal("order"), moduleId: id, orderedItemIds: z.array(id) }),
  z.object({ action: z.literal("remove"), kind: z.enum(["subject", "plan", "module", "item"]), id }),
]);

export function updateStudy(db: LibraryDatabase, body: unknown) {
  const input = change.parse(body);
  switch (input.action) {
    case "overview":
      return db.studyPractice.overview();
    case "targets":
      return db.studyPractice.targets(input.entryId);
    case "course":
      return db.studyPractice.course(input);
    case "stage":
      return db.studyPractice.stage(input);
    case "material-role":
      return db.studyPractice.role(input.id, input.role);
    case "opened":
      return db.studyPractice.opened(input.id);
    case "move":
      return db.studyPractice.move(input.id, input.fromModuleId, input.moduleId);
    case "prompt":
      return db.studyPractice.prompt(input);
    case "remove-prompt":
      return db.studyPractice.remove(input.id, input.revision);
    case "record":
      return db.studyPractice.record(input);
    case "history":
      return db.studyPractice.history(input.id);
    case "create":
      return db.createStudyCollection(input);
    case "subject":
      return db.upsertStudySubject(input);
    case "plan":
      return db.upsertStudyPlan(input);
    case "module":
      return db.upsertStudyModule(input);
    case "add":
      return db.upsertStudyItemRecord(input);
    case "progress":
      return db.updateStudyItemRecord(input);
    case "order":
      return db.reorderStudyItems(input.moduleId, input.orderedItemIds);
    case "remove":
      return db.deleteStudyNode(input.kind, input.id);
  }
}

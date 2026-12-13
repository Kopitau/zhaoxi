import { z } from "zod";
import type { LibraryDatabase } from "@wagent/research-library/server";

const id = z.string().trim().min(1).max(256);
const node = z.object({ id: id.optional(), name: z.string().trim().min(1).max(200) });
const goal = z.string().trim().max(4000).optional();
const change = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(200),
    mode: z.enum(["plan", "library"]),
    entryIds: z.array(id).max(1000),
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

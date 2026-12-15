import { createHash } from "node:crypto";
import { z } from "zod";
import type { IntelPortalRecord } from "@wagent/research-library";
import type { LibraryDatabase } from "@wagent/research-library/server";

const pendingSchema = z
  .array(
    z.object({
      year: z.number().int().min(1000).max(9999),
      cursor: z.number().int().nonnegative().safe(),
      issue: z
        .string()
        .regex(/^\d{1,16}$/u)
        .optional(),
    }),
  )
  .max(256);
export interface ArchiveAttempt {
  readonly preferredYear?: number;
  readonly preferredIssue?: string;
  readonly record: (year: number, loaded: boolean, issue?: string) => void;
}

// A manual retry revisits the failed edition without consuming the next
// ordinary archive slot. Track the year too, since a new volume can appear
// between attempts and shift all positions in the published index.
export function archiveRun(
  db: Pick<LibraryDatabase, "getReadingPreference" | "setReadingPreference">,
  portal: Pick<IntelPortalRecord, "id" | "target">,
  retry: boolean,
) {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const cursorKey = "intel:archive:" + (portal.id.length <= 100 ? portal.id : hash(portal.id));
  const pendingKey = "intel:archive-retry:" + hash(JSON.stringify([portal.id, portal.target]));
  const raw = Number(db.getReadingPreference(cursorKey));
  const next = Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
  type Failure = z.infer<typeof pendingSchema>[number];
  const key = (year: number, issue?: string) => year + "/" + (issue ?? "");
  const pending = new Map<string, Failure>();
  try {
    const parsed = pendingSchema.safeParse(JSON.parse(db.getReadingPreference(pendingKey) ?? "[]"));
    if (parsed.success) for (const row of parsed.data) pending.set(key(row.year, row.issue), row);
  } catch {
    /* An invalid cursor must not stop ordinary collection. */
  }
  const preferred = retry ? pending.values().next().value : undefined;
  const cursor = preferred?.cursor ?? next;
  if (!preferred) db.setReadingPreference(cursorKey, String(next + 1));
  const failed = new Map<string, Failure>();
  const successful = new Set<string>();
  const attempt: ArchiveAttempt = {
    ...(preferred ? { preferredYear: preferred.year } : {}),
    ...(preferred?.issue ? { preferredIssue: preferred.issue } : {}),
    record(year, loaded, issue) {
      if (loaded) {
        successful.add(key(year, issue));
        // Older records tracked only the year. This cannot clear a failure
        // in a different volume of the same proceedings.
        if (issue) successful.add(key(year));
      } else failed.set(key(year, issue), { year, cursor, ...(issue ? { issue } : {}) });
    },
  };
  return {
    cursor,
    attempt,
    finish(warnings: string[]) {
      for (const id of successful) pending.delete(id);
      for (const [id, row] of failed) pending.set(id, row);
      const untested = [...pending]
        .filter(([id]) => !failed.has(id))
        .map(([, row]) => (row.issue ? row.year + " 年第 " + row.issue + " 号目录" : row.year + " 届"));
      if (untested.length) warnings.push(untested.join("、") + "仍待重试。");
      db.setReadingPreference(pendingKey, JSON.stringify([...pending.values()].slice(-256)));
    },
  };
}

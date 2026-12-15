import type { LibraryDatabase } from "@wagent/research-library/server";
import { z } from "zod";
import { digest, key, type Lease } from "./protocol.ts";

const setting = "coordination:unconfirmed";
const hold = z.object({
  id: key,
  proof: key,
  itemId: z.string().min(1),
  entryId: z.string().min(1).nullable(),
});
export type Hold = z.infer<typeof hold>;
function records(db: LibraryDatabase) {
  return z.array(hold).parse(JSON.parse(db.getReadingPreference(setting) ?? "[]"));
}

// A machine translation can finish just as a laptop wakes up with an expired
// lease. Fence *ordinary* periodic sync as well as the immediate acknowledgement.
// The flag outlives restarts; no access token, original text or translation is stored.
export function holdResult(db: LibraryDatabase, lease: Lease, itemId: string, entryId: string | null) {
  const record = { id: lease.id, proof: digest(lease.token), itemId, entryId };
  const next = records(db).filter((r) => r.id !== lease.id);
  next.push(record);
  db.setReadingPreference(setting, JSON.stringify(next));
  return record;
}

export function confirmResult(db: LibraryDatabase, previous: Hold) {
  const existing = records(db);
  const next = existing.filter((r) => r.id !== previous.id || r.proof !== previous.proof);
  if (existing.length !== next.length) db.setReadingPreference(setting, JSON.stringify(next));
}

export function unconfirmed(db: LibraryDatabase, permit?: Hold) {
  const entries = new Map<string, Hold>();
  const items = new Map<string, Hold>();
  for (const row of records(db)) {
    if (permit && permit.id === row.id && permit.proof === row.proof) continue;
    items.set(row.itemId, row);
    const id = row.entryId ?? db.getIntelItem(row.itemId)?.savedEntryId;
    if (id) entries.set(id, row);
  }
  return { entries, items };
}

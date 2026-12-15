import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { LibraryValidationError, type IntelItemRecord } from "@wagent/research-library";
import type { LibraryDatabase } from "@wagent/research-library/server";
import { storyKey } from "../../../../packages/research-library/src/intelDedupe.ts";
import type { ReadingEngine } from "../reading/readingEngine.ts";

type Storage = Pick<
  LibraryDatabase,
  "getReadingPreference" | "setReadingPreference" | "getEntry" | "getIntelItem"
>;
type Files = Pick<ReadingEngine, "getPdfFilePath">;
const linkSchema = z.object({
  id: z.string().min(1),
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
  title: z.string().min(1),
  version: z.string().uuid(),
});
const requestSchema = z
  .object({
    url: z.string().nullable(),
    previous: z.string().uuid().nullable(),
    selection: z
      .object({ id: z.string().min(1).max(256), revision: z.number().int().positive() })
      .strict()
      .nullable(),
  })
  .strict();

// A local choice is an override for the interactive reader only. Never change
// the original URL, savedEntryId, reading state, automatic jobs or relay payload.
function key(item: IntelItemRecord) {
  return "intel:pdf:" + createHash("sha256").update(storyKey(item)).digest("hex");
}
function readLink(raw: string | null) {
  if (!raw || raw === "null") return null;
  try {
    return linkSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}
export function localPdfForView(db: Storage, item: IntelItemRecord) {
  const link = readLink(db.getReadingPreference(key(item)));
  return link ? { ...item, localPdf: { id: link.id, title: link.title, version: link.version } } : item;
}

function requireFile(db: Storage, files: Files, id: string) {
  const filename = files.getPdfFilePath(id);
  const stat = filename && fs.lstatSync(filename, { throwIfNoEntry: false });
  const entry = db.getEntry(id);
  if (!stat || !stat.isFile() || !stat.size || entry?.kind !== "pdf" || !entry.blobSha256)
    throw new LibraryValidationError("selection", "本机找不到此 PDF 原件，请重新导入或更换关联。");
  return entry;
}

export function openLocalPdf(db: Storage, files: Files, item: IntelItemRecord) {
  const link = readLink(db.getReadingPreference(key(item)));
  if (!link) return null;
  const entry = requireFile(db, files, link.id);
  if (entry.blobSha256 !== link.digest)
    throw new LibraryValidationError("selection", "关联文件已变化，请重新确认 PDF。");
  return entry;
}

export function setLocalPdf(db: Storage, files: Files, itemId: string, body: unknown) {
  const { previous, selection, url } = requestSchema.parse(body);
  const item = db.getIntelItem(itemId);
  if (!item || item.url !== url) throw new LibraryValidationError("item", "资讯已变化，请刷新后重试。");
  const pref = key(item);
  const current = db.getReadingPreference(pref);
  if ((readLink(current)?.version ?? null) !== previous)
    throw new LibraryValidationError("previous", "关联已被修改，请刷新后重试。");
  let link = null;
  if (selection) {
    const entry = requireFile(db, files, selection.id);
    if (entry.revision !== selection.revision)
      throw new LibraryValidationError("revision", "资料已修改，请重新选择 PDF。");
    link = linkSchema.parse({
      id: entry.id,
      title: entry.title,
      digest: entry.blobSha256,
      version: randomUUID(),
    });
  }
  db.setReadingPreference(pref, JSON.stringify(link), current);
  return localPdfForView(db, item);
}

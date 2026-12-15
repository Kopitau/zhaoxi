import type { LibraryDatabase } from "@wagent/research-library/server";
import { cueTime } from "./text.ts";

export function materialBody(
  db: LibraryDatabase,
  entry: { id: string; body: string; tags: readonly string[] },
) {
  const pages = db.getEntryPages(entry.id);
  if (!pages.length) return entry.body;
  const exact =
    entry.tags.includes("markdown") && !entry.tags.some((t) => /^(?:docx?|pptx?|html?)$/iu.test(t));
  return pages.map((page) => page.text).join(exact ? "" : "\n\n");
}

export function localPresentation(
  db: LibraryDatabase,
  view: {
    entry: { id: string; kind: string; tags: readonly string[]; body: string };
    paragraphs: readonly { original: string; anchor: string; physicalPage: number }[];
  },
) {
  const { entry } = view;
  const assets = db.resources.list(entry.id);
  const folder = db.resources.folder(entry.id);
  const references = db.resources.references(entry.id);
  if (!assets.length && !folder && !references.length && !entry.tags.includes("markdown"))
    return { entry: undefined };
  const url = (digest: string) =>
    "/api/library/entries/" + encodeURIComponent(entry.id) + "/resources/" + digest;
  const media = assets.find((a) => a.role === "media");
  const source = assets.find((a) => a.role === "source");
  const images = assets.filter((a) => a.role === "image").map((a) => ({ path: a.name, url: url(a.digest) }));
  return {
    ...((entry.kind === "file" || entry.kind === "note") &&
    entry.tags.includes("markdown") &&
    !entry.tags.includes("vps-sync")
      ? { entry: { ...entry, body: materialBody(db, entry) } }
      : {}),
    localFiles: {
      folder,
      images,
      references,
      source: source ? { name: source.name, url: url(source.digest) } : undefined,
    },
    media: media
      ? {
          kind: media.mime.startsWith("audio/") ? "audio" : "video",
          url: url(media.digest),
          cues: view.paragraphs.flatMap((p) => {
            const seconds = cueTime(p.original);
            return seconds === undefined
              ? []
              : [{ seconds, text: p.original.slice(0, 150), page: p.physicalPage, anchor: p.anchor }];
          }),
        }
      : undefined,
  };
}

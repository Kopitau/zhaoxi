import { expect, it } from "vitest";
import { openLibraryDatabase } from "@wagent/research-library/server";
import { resolveReadingBlocks } from "./readingEngine.ts";

it("retains older EPUB length boundaries for existing translations only in their own chapter", () => {
  const db = openLibraryDatabase({ dbPath: ":memory:" });
  try {
    const entry = db.saveEntry({ kind: "epub", title: "Long listings", pageCount: 2 });
    const first = ["~~~text", "a".repeat(1800)].join("\n");
    const text = [first, "b".repeat(1200), "~~~"].join("\n");
    const pages = [
      { physicalPage: 1, text },
      { physicalPage: 2, text },
    ];
    expect(resolveReadingBlocks(entry, pages, []).blocks.map((block) => block.text)).toEqual([text, text]);
    const saved = db.upsertReadingParagraph({
      entryId: entry.id,
      physicalPage: 1,
      anchor: "legacy",
      quote: first,
      analysisPatch: { translation: "旧版译文" },
    });
    const result = resolveReadingBlocks(entry, pages, [saved]).blocks;
    expect(result.map((block) => block.text)).toEqual([first, "b".repeat(1200) + "\n~~~", text]);
    expect(result[0]!.stored).toEqual(saved);
    expect(result[2]!.stored).toBeUndefined();
  } finally {
    db.close();
  }
});

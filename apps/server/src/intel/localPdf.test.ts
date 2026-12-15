import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scannedPdf } from "../reading/scanFixture.ts";
import { createWagentRuntime } from "../runtime.ts";
import { startWagentHttpServer } from "../httpServer.ts";
import { localPdfForView } from "./localPdf.ts";

describe("local PDF choices", () => {
  it("opens a confirmed PDF offline, protects linked and original documents, supports correction and rejects stale selections", async () => {
    const libraryDir = mkdtempSync(path.join(os.tmpdir(), "zx-localpaper-"));
    const runtime = createWagentRuntime({
      libraryDir,
      modelRouterOptions: { env: {}, binaryLocator: () => null },
    });
    const { db, reading } = runtime;
    runtime.updateJobs({ paused: true });
    const server = await startWagentHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: null });
    try {
      db.ensureIntelSeeded();
      const portal = db.listIntelPortals()[0]!;
      const url = "https://openreview.net/forum?id=accepted";
      const old = db.saveEntry({
        kind: "web",
        url,
        title: "Old snapshot",
        body: "## 原文摘录\n\nAbstract",
        note: "original note",
      });
      const [paper] = db.upsertIntelItems([
        {
          title: "A study",
          url,
          portalId: portal.id,
          portalName: portal.name,
          category: "paper",
          dedupeKey: "study",
          author: null,
          rawExcerpt: "Public abstract",
          publishedAt: null,
          fetchedAt: new Date().toISOString(),
          digestBullets: [],
          whyItMatters: "",
          relevanceScore: 0,
          matchedFocus: [],
          filteredOut: false,
          filterReason: null,
        },
      ]);
      const initial = db.updateIntelItemState({ id: paper!.id, savedEntryId: old.id });
      const a = await reading.ingestPdfBuffer({
        title: "A",
        buffer: scannedPdf(),
        note: "handwritten",
        autoPretranslate: false,
      });
      const b = await reading.ingestPdfBuffer({
        title: "B",
        buffer: Buffer.concat([scannedPdf(), Buffer.from("\n%2")]),
        autoPretranslate: false,
      });
      const attach = (selection: { id: string; revision: number } | null, previous: string | null = null) =>
        fetch(server.baseUrl + "/api/intel/items/" + initial.id + "/local-pdf", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url,
            previous,
            selection: selection && { id: selection.id, revision: selection.revision },
          }),
        });
      expect((await attach(old)).status).toBe(400);
      expect((await attach({ ...a, revision: a.revision + 1 })).status).toBe(400);
      const linked = await attach(a);
      expect(linked.ok).toBe(true);
      const first = ((await linked.json()) as { item: { localPdf: { version: string } } }).item.localPdf;
      expect((await attach(null)).status).toBe(400);
      expect(db.getIntelItem(initial.id)).toEqual(initial);
      expect((await attach(b, first.version)).ok).toBe(true);
      expect((await attach(null, first.version)).status).toBe(400);
      expect(db.getIntelItem(initial.id)).toEqual(initial);
      const opened = await reading.openIntelInDeepRead(initial.id);
      expect(opened.entry.id).toBe(b.id);
      expect(opened.item.savedEntryId).toBe(old.id);
      expect(opened.item.openedAt).toBeTruthy();
      expect(db.jobs.restore("intel")).toHaveLength(0);
      expect(runtime.intel.getBudgetStatus().used).toBe(0);
      const choice = localPdfForView(db, initial);
      if (!("localPdf" in choice)) throw Error("Missing confirmed PDF link");
      expect(choice.localPdf.id).toBe(b.id);
      rmSync(reading.getPdfFilePath(b.id)!);
      await expect(reading.openIntelInDeepRead(initial.id)).rejects.toThrow(/找不到此 PDF/);
      expect((await attach(null, choice.localPdf.version)).ok).toBe(true);
      expect(localPdfForView(db, initial)).toEqual(initial);
      expect(db.getIntelItem(initial.id)).toEqual(opened.item);
      expect(db.getEntry(old.id)).toEqual(old);
      expect(db.getEntry(a.id)).toEqual(a);
      expect(db.getEntry(b.id)).toEqual(b);
      db.setReadingPreference("test:concurrent", "v2");
      expect(() => db.setReadingPreference("test:concurrent", "new", "v1")).toThrow(/重新确认/);
      expect(db.getReadingPreference("test:concurrent")).toBe("v2");
    } finally {
      await server.close();
      runtime.close();
      rmSync(libraryDir, { recursive: true, force: true });
    }
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { conferences, sources } from "../packages/research-library/src/intake.ts";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-intake-"));
const runtime = createWagentRuntime({
  libraryDir: dir,
  modelRouterOptions: { env: {}, binaryLocator: () => null },
});
try {
  runtime.updateJobs({ paused: true });
  const { db, intel } = runtime;
  db.ensureIntelSeeded();
  for (const p of db.listIntelPortals()) db.toggleIntelPortal(p.id, false);
  const requested = process.argv.find((arg) => arg.startsWith("--source="))?.slice("--source=".length);
  const fullText = process.argv.includes("--full-text");
  const onlyProceedings = process.argv.includes("--conferences") || fullText;
  for (const s of sources) {
    if (requested && !s.name.includes(requested)) continue;
    if (onlyProceedings && !conferences.some((c) => c.target === s.target)) continue;
    intel.upsertPortal({ ...s, enabled: true });
  }
  if (!db.listIntelPortals().some((p) => p.enabled)) throw Error("没有匹配的来源。");
  await intel.refresh();
  for (const p of db.listIntelPortals().filter((p) => p.enabled)) {
    console.log(p.name, p.lastStatus, p.lastFetchedCount, p.lastError);
    if (p.lastStatus !== "ok") process.exitCode = 1;
    if (conferences.some((c) => c.target === p.target)) {
      const papers = db.listIntelItems({ category: "paper", limit: 200 }).filter((i) => i.portalId === p.id);
      const years = new Set(papers.map((i) => i.portalName));
      console.log([...years]);
      if (years.size < 2) process.exitCode = 1;
      if (fullText) {
        // Only one public paper per venue. This opt-in step can download
        // large files. Never run a provider, start jobs or retain material.
        const sample = papers
          .filter((i) => i.url)
          .sort((a, b) => b.portalName.localeCompare(a.portalName))[0];
        if (!sample?.url) {
          process.exitCode = 1;
          continue;
        }
        try {
          const { entry } = await runtime.reading.saveUrl({
            url: sample.url,
            title: sample.title,
            autoPretranslate: false,
          });
          if (entry.kind !== "pdf" || !entry.pageCount || !runtime.reading.getPdfFilePath(entry.id))
            throw Error("未保存可打开的 PDF 原件。");
          console.log(sample.portalName, entry.kind, entry.pageCount + " 页", sample.url);
        } catch (error) {
          console.error(sample.portalName, error instanceof Error ? error.message : "未取得全文", sample.url);
          process.exitCode = 1;
        }
      }
    }
  }
} finally {
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

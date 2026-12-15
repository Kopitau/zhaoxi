import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWagentRuntime } from "../apps/server/src/runtime.ts";
import { sources } from "../packages/research-library/src/intake.ts";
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
  for (const s of sources) intel.upsertPortal({ ...s, enabled: true });
  await intel.refresh();
  for (const p of db.listIntelPortals().filter((p) => p.enabled)) {
    console.log(p.name, p.lastStatus, p.lastFetchedCount, p.lastError);
    if (p.lastStatus !== "ok") process.exitCode = 1;
  }
} finally {
  runtime.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

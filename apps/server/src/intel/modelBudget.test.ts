import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ModelRouter, type CliSpawner } from "@wagent/model-router";
import { openLibraryDatabase } from "@wagent/research-library/server";
import { createWagentRuntime } from "../runtime.ts";
import { AutomaticBudgetError, budgetKey, budgetStatus, reserveAutomaticAttempt } from "./modelBudget.ts";

const close: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of close.splice(0).reverse()) cleanup();
});
function runtime() {
  const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-budget-"));
  close.push(() => fs.rmSync(libraryDir, { recursive: true, force: true }));
  const calls = vi.fn<CliSpawner>(async (input) => {
    const sentences = JSON.parse(input.stdinText!.split("\n").at(-1)!) as { idx: number }[];
    const translations = sentences.map(({ idx }) => ({ idx, translation: "保存译文 " + idx }));
    return { exitCode: 0, stdout: JSON.stringify({ translations }), stderr: "" };
  });
  const r = createWagentRuntime({
    libraryDir,
    modelRouterOptions: {
      env: {},
      config: { failoverOrder: ["agy"] },
      binaryLocator: (name) => (name === "agy" ? "/mock/agy" : null),
      spawner: calls,
    },
  });
  close.push(() => r.close());
  return { r, calls };
}
it("reserves against a shared SQLite day across workers and respects a damaged limit", () => {
  const { r } = runtime();
  const other = openLibraryDatabase({ dbPath: r.dbPath });
  close.push(() => other.close());
  r.updateJobs({ automaticAiLimit: 1 });
  reserveAutomaticAttempt(other);
  expect(() => reserveAutomaticAttempt(r.db)).toThrow(AutomaticBudgetError);
  expect(r.intel.getBudgetStatus()).toMatchObject({ limit: 1, used: 1, exhausted: true, invalid: false });
  other.setReadingPreference(budgetKey, "{bad");
  expect(budgetStatus(r.db)).toMatchObject({ limit: 0, exhausted: true, invalid: true });
  expect(() => r.updateJobs({ automaticAiLimit: -1 })).toThrow();
  expect(() => r.updateJobs({ automaticAiLimit: 0.5 })).toThrow();
  expect(() => r.updateJobs({ automaticAiLimit: Infinity })).toThrow();
  r.updateJobs({ automaticAiLimit: null });
  expect(r.intel.getBudgetStatus()).toMatchObject({ limit: null, used: 1, exhausted: false });
});
it.each(["generateText", "generateJson"] as const)(
  "reserves before a second provider attempt for %s",
  async (method) => {
    const { r } = runtime();
    const spawner = vi.fn<CliSpawner>(async () => ({ stdout: "", stderr: "offline", exitCode: 1 }));
    const router = new ModelRouter({
      env: {},
      config: { failoverOrder: ["codex", "agy"] },
      binaryLocator: (name) => (["codex", "agy"].includes(name) ? "/mock/" + name : null),
      spawner,
    });
    r.updateJobs({ automaticAiLimit: 1 });
    await expect(
      router[method]({ prompt: "test", beforeAttempt: () => reserveAutomaticAttempt(r.db) }),
    ).rejects.toThrow(AutomaticBudgetError);
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(r.intel.getBudgetStatus().used).toBe(1);
  },
);

it("preserves a partially translated document at the daily cap and resumes only missing rows", async () => {
  const { r, calls } = runtime();
  r.updateJobs({ automaticAiLimit: 1 });
  const entry = r.db.saveEntry({
    kind: "note",
    title: "Long document",
    body: Array.from({ length: 10 }, (_, i) => "Observation " + i + " needs translation.").join("\n\n"),
  });
  r.db.jobs.requestEntry(entry.id, "test");
  r.startBackgroundWork();
  await vi.waitFor(() => expect(r.reading.getDocumentView(entry.id)?.translatedCount).toBe(8));
  expect(r.getJobs().reading).toMatchObject({ queued: 1, failed: 0, completed: 0, running: false });
  expect(r.db.jobs.restore("entry")).toMatchObject([{ state: "pending", target_id: entry.id }]);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(r.reading.getDocumentView(entry.id)?.translationError).toBeNull();
  r.updateJobs({ paused: true, automaticAiLimit: 2 });
  expect(r.reading.reviewTranslationFailures().reviewed).toBe(0);
  expect(calls).toHaveBeenCalledTimes(1);
  r.updateJobs({ paused: false });
  await vi.waitFor(() => expect(r.getJobs().reading.completed).toBe(1));
  expect(calls).toHaveBeenCalledTimes(2);
  expect(JSON.parse(calls.mock.calls[1]![0].stdinText!.split("\n").at(-1)!)).toHaveLength(2);
  expect(r.reading.getDocumentView(entry.id)?.translatedCount).toBe(10);
  expect(r.intel.getBudgetStatus().used).toBe(2);
});

it("continues after local midnight while foreground translation remains independent", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 58));
  const { r, calls } = runtime();
  r.updateJobs({ automaticAiLimit: 1 });
  reserveAutomaticAttempt(r.db);
  const queued = r.db.saveEntry({ kind: "note", title: "Queued", body: "Queued until the next day." });
  const manual = r.db.saveEntry({ kind: "note", title: "Manual", body: "Manually requested sentence." });
  r.db.jobs.requestEntry(queued.id, "test");
  r.startBackgroundWork();
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).not.toHaveBeenCalled();
  await r.reading.pretranslateEntry(manual.id);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(r.getJobs().reading.queued).toBe(1);
  await vi.advanceTimersByTimeAsync(2100);
  expect(calls).toHaveBeenCalledTimes(2);
  expect(r.getJobs().reading.completed).toBe(1);
  expect(r.intel.getBudgetStatus().used).toBe(1);
});

it("lets an explicit translation finish a concurrent automatic job stopped by its budget", async () => {
  const { r, calls } = runtime();
  const entry = r.db.saveEntry({
    kind: "note",
    title: "Manual after automatic",
    body: "This paragraph needs translation.",
  });
  r.updateJobs({ automaticAiLimit: 0 });
  const first = r.reading.pretranslateEntry(entry.id, { automatic: true });
  const next = r.reading.pretranslateEntry(entry.id);
  await expect(first).rejects.toThrow(AutomaticBudgetError);
  await next;
  expect(r.reading.getDocumentView(entry.id)?.translatedCount).toBe(1);
  expect(r.intel.getBudgetStatus().used).toBe(0);
  expect(calls).toHaveBeenCalledTimes(1);
});

it("reads the new spending limit before resuming a suspended queue", async () => {
  const { r, calls } = runtime();
  r.updateJobs({ paused: true, backfill: true });
  expect(r.getJobs().lastError).toContain("没有重试或补译");
  const entry = r.db.saveEntry({ kind: "note", title: "Queued", body: "Queued until tomorrow." });
  r.db.jobs.requestEntry(entry.id, "test");
  r.startBackgroundWork();
  r.updateJobs({ paused: false, automaticAiLimit: 0 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).not.toHaveBeenCalled();
  expect(r.getJobs().reading.queued).toBe(1);
});

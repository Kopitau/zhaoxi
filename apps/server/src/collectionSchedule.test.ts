import { afterEach, beforeEach, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWagentRuntime, type WagentRuntime } from "./runtime.ts";
import { recordHealth } from "./intel/portalHealth.ts";

let root: string;
let app: WagentRuntime;
const open = () =>
  createWagentRuntime({
    libraryDir: root,
    enableScheduler: true,
    modelRouterOptions: {
      env: {},
      binaryLocator: () => null,
      fetchFn: async () => {
        throw Error("Test prevents network access");
      },
    },
  });
const now = (day: number, h: number, m: number) => vi.setSystemTime(new Date(2026, 11, day, h, m));
const tick = async (day: number, h: number, m: number) => {
  now(day, h, m);
  await vi.advanceTimersByTimeAsync(30000);
};
const ok = {
  ok: true,
  fetchedCount: 0,
  keptCount: 0,
  filteredCount: 0,
  brief: null,
  items: [],
  warnings: [],
  modelUsed: "none",
};
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zx-collect-"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  now(15, 7, 10);
  app = open();
  app.db.ensureIntelSeeded();
});
afterEach(() => {
  app.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it("migrates the old daily time and guards against invalid, duplicate and conflicting requests", () => {
  app.db.setReadingPreference("jobs:dailyTime", JSON.stringify("18:05"));
  app.close();
  app = open();
  expect(app.getJobs().dailyTimes).toEqual(["18:05"]);
  for (const bad of [["17:00", "17:00"], ["24:00"], ["18:03:30"], [""], ["11:00", true]]) {
    expect(() => app.updateJobs({ dailyTimes: bad as string[] })).toThrow();
  }
  expect(() => app.updateJobs({ dailyTimes: [], dailyTime: "12:00" })).toThrow();
  expect(app.getJobs().dailyTimes).toEqual(["18:05"]);
  app.updateJobs({ dailyTimes: ["18:00", "08:00"] });
  app.close();
  app = open();
  expect(app.getJobs()).toMatchObject({ dailyTimes: ["08:00", "18:00"], dailyTime: "08:00" });
  app.updateJobs({ dailyTime: "" });
  expect(app.getJobs().dailyTimes).toEqual([]);
});

it("runs once per scheduled time, including after restart, and collects only once after sleeping", async () => {
  app.updateJobs({ dailyTimes: ["08:00", "13:00", "18:00"] });
  const first = vi.spyOn(app.intel, "refresh").mockResolvedValue(ok);
  app.startBackgroundWork();
  await tick(15, 7, 59);
  expect(first).not.toHaveBeenCalled();
  await tick(15, 8, 0);
  await tick(15, 8, 2);
  expect(first).toHaveBeenCalledTimes(1);
  app.close();
  app = open();
  const later = vi.spyOn(app.intel, "refresh").mockResolvedValue(ok);
  app.startBackgroundWork();
  await tick(15, 9, 30);
  expect(later).not.toHaveBeenCalled();
  await tick(15, 13, 0);
  expect(later).toHaveBeenCalledTimes(1);
  app.updateJobs({ paused: true });
  await tick(15, 21, 0);
  expect(later).toHaveBeenCalledTimes(1);
  app.updateJobs({ paused: false });
  await tick(16, 19, 0);
  await tick(16, 23, 5);
  expect(later).toHaveBeenCalledTimes(2);
  expect(app.getJobs().lastSlot).toBe("2026-12-16T18:00");
  app.updateJobs({ dailyTimes: [] });
  await tick(17, 20, 0);
  expect(later).toHaveBeenCalledTimes(2);
});

it("retries failed sources independently without consuming successful sources' intervals", async () => {
  const [a, b] = app.db.listIntelPortals();
  for (const portal of [a!, b!]) app.db.toggleIntelPortal(portal.id, true);
  const refresh = vi
    .spyOn(app.intel, "refresh")
    .mockImplementationOnce(async () => {
      recordHealth(app.db, a!, "ok", 9);
      recordHealth(app.db, b!, "limited", 0);
      return { ...ok, warnings: ["来源限流"] };
    })
    .mockImplementation(async () => {
      recordHealth(app.db, b!, "ok", 1);
      return ok;
    });
  app.updateJobs({ dailyTimes: ["08:00"] });
  app.startBackgroundWork();
  await tick(15, 8, 0);
  await tick(15, 8, 28);
  expect(refresh).toHaveBeenCalledTimes(1);
  await tick(15, 8, 31);
  expect(refresh.mock.calls[1]?.[0]?.skipPortalIds?.has(a!.id)).toBe(true);
  expect(refresh.mock.calls[1]?.[0]?.skipPortalIds?.has(b!.id)).toBe(false);
  await tick(15, 18, 0);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(app.getJobs().lastError).toBeNull();
});

it("retries a throttled source past midnight without waiting for or consuming the next slot", async () => {
  const [a, b] = app.db.listIntelPortals();
  for (const p of [a!, b!]) app.db.toggleIntelPortal(p.id, true);
  const refresh = vi
    .spyOn(app.intel, "refresh")
    .mockImplementationOnce(async () => {
      recordHealth(app.db, a!, "ok", 1);
      recordHealth(app.db, b!, "limited", 0);
      return { ...ok, warnings: ["限流"] };
    })
    .mockImplementation(async () => {
      recordHealth(app.db, b!, "ok", 2);
      return ok;
    });
  app.updateJobs({ dailyTimes: ["08:00", "23:55"] });
  app.startBackgroundWork();
  await tick(15, 23, 55);
  await tick(16, 0, 20);
  expect(refresh).toHaveBeenCalledTimes(1);
  await tick(16, 0, 31);
  expect(refresh.mock.calls[1]?.[0]?.skipPortalIds?.has(a!.id)).toBe(true);
  expect(app.getJobs().lastSlot).toBe("2026-12-15T23:55");
  await tick(16, 8, 0);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(app.getJobs().lastSlot).toBe("2026-12-16T08:00");
});

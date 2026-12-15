import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ModelRouter, loadUserModelRouterConfig, type ModelRouterOptions } from "@wagent/model-router";
import { LibraryValidationError } from "@wagent/research-library";
import { openLibraryDatabase, type LibraryDatabase } from "@wagent/research-library/server";
import { IntelEngine } from "./intel/intelEngine.ts";
import { ReadingEngine } from "./reading/readingEngine.ts";
import { createRelayTransport } from "./sync/relayTransport.ts";
import { VpsSyncEngine } from "./sync/vpsSyncEngine.ts";

export interface WagentRuntimeOptions {
  readonly libraryDir?: string;
  readonly vpsConfigPath?: string;
  readonly modelRouter?: ModelRouter;
  readonly modelRouterOptions?: ModelRouterOptions;
  readonly enableBackgroundSync?: boolean;
  readonly enableScheduler?: boolean;
}

export interface WagentRuntime {
  readonly libraryDir: string;
  readonly dbPath: string;
  readonly configPath: string;
  readonly db: LibraryDatabase;
  readonly modelRouter: ModelRouter;
  readonly intel: IntelEngine;
  readonly reading: ReadingEngine;
  readonly vpsSync: VpsSyncEngine;
  readonly usesSsh: (url: string) => boolean;
  readonly getJobs: () => {
    readonly dailyTime: string;
    readonly translateFiles: boolean;
    readonly lastRun: string | null;
    readonly lastError: string | null;
    readonly intel: ReturnType<IntelEngine["getBackgroundStatus"]>;
    readonly reading: ReturnType<ReadingEngine["getBackgroundStatus"]>;
  };
  readonly updateJobs: (input: {
    paused?: boolean;
    dailyTime?: string;
    translateFiles?: boolean;
    retry?: boolean;
    reviewReading?: boolean;
    retryReading?: string;
    retryReviewed?: string[];
    backfill?: boolean;
  }) => ReturnType<ReadingEngine["reviewTranslationFailures"]> | number | void;
  readonly startBackgroundWork: () => void;
  readonly close: () => void;
}

const appHome = () => path.resolve(process.env.WAGENT_HOME?.trim() || path.join(os.homedir(), ".wagent"));

export function resolveLibraryDir(explicitDir?: string): string {
  return path.resolve(
    explicitDir?.trim() ||
      process.env.WAGENT_LIBRARY_DIR?.trim() ||
      path.join(appHome(), "data", "research-library"),
  );
}

export function createWagentRuntime(options: WagentRuntimeOptions = {}): WagentRuntime {
  const libraryDir = resolveLibraryDir(options.libraryDir);
  const configRoot =
    options.libraryDir || (process.env.WAGENT_LIBRARY_DIR && !process.env.WAGENT_HOME)
      ? libraryDir
      : appHome();
  const configPath = path.join(configRoot, "config.json");
  fs.mkdirSync(libraryDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(libraryDir, "library.sqlite");
  const db = openLibraryDatabase({ dbPath });
  const modelRouter =
    options.modelRouter ??
    new ModelRouter({
      config: loadUserModelRouterConfig(configPath),
      ...options.modelRouterOptions,
    });
  const transport = createRelayTransport(path.join(configRoot, "vps-transport.json"));
  const vpsSync = new VpsSyncEngine({
    fetchFn: transport.fetch,
    db,
    pdfPages: (id) => reading.pdfPagesForSync(id),
    configPath: options.vpsConfigPath ?? path.join(configRoot, "vps-sync.json"),
  });
  let closed = false;
  let started = false;
  let pushTimer: ReturnType<typeof setTimeout> | undefined;
  const reading = new ReadingEngine({
    db,
    modelRouter,
    libraryDir,
    onTranslationsUpdated: () => {
      if (closed || !started || !options.enableBackgroundSync || pushTimer) return;
      pushTimer = setTimeout(() => {
        pushTimer = undefined;
        const { config } = vpsSync.getStatus();
        if (config.enabled && config.syncLibrary && config.syncMode !== "pull_only") {
          void vpsSync.pushBilingualBundles().catch(() => {});
        }
      }, 15_000);
      pushTimer.unref();
    },
  });
  const intel = new IntelEngine({
    db,
    modelRouter,
    onItemsRefreshed: (items) => {
      if (!closed) void reading.warmupIntelItems(items).catch(report);
    },
  });

  const timeFormat = /^([01]\d|2[0-3]):[0-5]\d$/;
  let preferencesDamaged = false;
  function readSetting<T>(key: string, check: (value: unknown) => value is T): T | undefined {
    const raw = db.getReadingPreference("jobs:" + key);
    if (raw === null) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (check(parsed)) return parsed;
    } catch {
      // The library is still usable if one stored setting is malformed.
    }
    preferencesDamaged = true;
    return;
  }
  const saveSetting = (key: string, value: string | boolean) =>
    db.setReadingPreference("jobs:" + key, JSON.stringify(value));
  let translateFiles = readSetting("translateFiles", (v): v is boolean => typeof v === "boolean") ?? false;
  const savedPause = readSetting("paused", (v): v is boolean => typeof v === "boolean");
  const savedTime = readSetting(
    "dailyTime",
    (v): v is string => typeof v === "string" && (!v || timeFormat.test(v)),
  );
  const savedRun = readSetting(
    "lastRun",
    (v): v is string => typeof v === "string" && (!v || /^\d{4}-\d{2}-\d{2}$/.test(v)),
  );
  let paused = preferencesDamaged || savedPause === true;
  let dailyTime = preferencesDamaged ? "" : (savedTime ?? "");
  let lastRun = savedRun || null;
  let lastError: string | null = preferencesDamaged
    ? "部分任务设置无法读取，已暂停翻译和每日收集。请重新选择收集时间并恢复翻译。"
    : null;
  function report(error: unknown) {
    lastError = error instanceof Error ? error.message : String(error);
  }
  function applyPause() {
    intel.setBackgroundPaused(paused);
    reading.setBackgroundPaused(paused);
  }
  applyPause();
  const updateJobs: WagentRuntime["updateJobs"] = (input) => {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      [input.paused, input.retry, input.backfill, input.translateFiles, input.reviewReading].some(
        (value) => value !== undefined && typeof value !== "boolean",
      ) ||
      (input.retryReviewed !== undefined &&
        (!Array.isArray(input.retryReviewed) ||
          !input.retryReviewed.length ||
          input.retryReviewed.some((key) => typeof key !== "string" || !/^[0-9a-f]{64}$/u.test(key)))) ||
      (input.retryReading !== undefined &&
        (typeof input.retryReading !== "string" || !/^(entry|intel):.+$/u.test(input.retryReading))) ||
      (input.dailyTime !== undefined && typeof input.dailyTime !== "string")
    ) {
      throw new LibraryValidationError("jobs", "任务设置格式有误。");
    }
    if (input.reviewReading) {
      return reading.reviewTranslationFailures();
    }
    if (input.retryReviewed) {
      if (paused) throw new LibraryValidationError("retryReviewed", "请先恢复队列。");
      return reading.retryReviewed(input.retryReviewed);
    }
    if (input.retryReading) {
      if (paused || !reading.retryFailed(input.retryReading))
        throw new LibraryValidationError("retryReading", "无法重试，请检查暂停状态或资料是否仍可用。");
      return;
    }
    if (typeof input.dailyTime === "string") {
      if (input.dailyTime && !timeFormat.test(input.dailyTime)) {
        throw new LibraryValidationError("dailyTime", "请按本机时间选择收集时刻。");
      }
      saveSetting("dailyTime", input.dailyTime);
      dailyTime = input.dailyTime;
      retryAt = 0;
      failures = 0;
    }
    if (typeof input.translateFiles === "boolean") {
      saveSetting("translateFiles", input.translateFiles);
      translateFiles = input.translateFiles;
    }
    if (typeof input.paused === "boolean") {
      if (preferencesDamaged) {
        saveSetting("dailyTime", dailyTime);
        saveSetting("lastRun", lastRun ?? "");
        saveSetting("translateFiles", translateFiles);
        preferencesDamaged = false;
        lastError = null;
      }
      saveSetting("paused", input.paused);
      paused = input.paused;
      applyPause();
    }
    if (!paused && (input.retry === true || input.backfill === true)) {
      lastError = null;
      reading.retryFailed();
      if (input.retry) intel.retryFailed();
      if (input.backfill) void intel.backfillUntranslatedItems({}).catch(report);
    }
  };
  let scheduled = false;
  let failures = 0;
  let retryAt = 0;
  async function checkSchedule() {
    if (closed || paused || scheduled || !dailyTime || Date.now() < retryAt) return;
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    const day = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())].join("-");
    if (day === lastRun || two(now.getHours()) + ":" + two(now.getMinutes()) < dailyTime) return;
    if (intel.getBootstrap({ limit: 1 }).syncing) return;
    scheduled = true;
    try {
      const result = await intel.refresh({});
      if (closed) return;
      if (!result.ok) throw new Error(result.warnings.join("；") || "本次收集未完成，将稍后重试。");
      saveSetting("lastRun", day);
      lastRun = day;
      lastError = result.warnings.join("；") || null;
      failures = 0;
      retryAt = 0;
    } catch (err) {
      if (!closed) {
        report(err);
        retryAt = Date.now() + Math.min(60, 2 ** failures) * 60_000;
        failures++;
      }
    } finally {
      scheduled = false;
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  function startBackgroundWork() {
    if (closed || started) return;
    started = true;
    reading.restoreBackgroundJobs();
    intel.restoreBackgroundJobs();
    if (options.enableBackgroundSync) vpsSync.startBackgroundPolling();
    if (options.enableScheduler) {
      timer = setInterval(() => void checkSchedule(), 30_000);
      timer.unref();
      void checkSchedule();
    }
  }
  return {
    libraryDir,
    dbPath,
    configPath,
    db,
    modelRouter,
    intel,
    reading,
    vpsSync,
    updateJobs,
    startBackgroundWork,
    usesSsh: transport.matches,
    getJobs: () => ({
      dailyTime,
      translateFiles,
      lastRun,
      lastError,
      intel: intel.getBackgroundStatus(),
      reading: reading.getBackgroundStatus(),
    }),
    close: () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearTimeout(pushTimer);
      intel.close();
      reading.close();
      vpsSync.stopBackgroundPolling();
      transport.close();
      db.close();
    },
  };
}

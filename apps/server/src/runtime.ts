import fs from "node:fs";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { ModelRouter, loadUserModelRouterConfig, type ModelRouterOptions } from "@wagent/model-router";
import { LibraryValidationError } from "@wagent/research-library";
import { openLibraryDatabase, type LibraryDatabase } from "@wagent/research-library/server";
import { budgetKey, screeningKey } from "./intel/modelBudget.ts";
import { portalHealth } from "./intel/portalHealth.ts";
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
  readonly prepareExternalModel: () => () => void;
  readonly intel: IntelEngine;
  readonly reading: ReadingEngine;
  readonly vpsSync: VpsSyncEngine;
  readonly usesSsh: (url: string) => boolean;
  readonly getJobs: () => {
    readonly dailyTime: string;
    readonly dailyTimes: readonly string[];
    readonly lastSlot: string | null;
    readonly translateFiles: boolean;
    readonly lastRun: string | null;
    readonly lastError: string | null;
    readonly intel: ReturnType<IntelEngine["getBackgroundStatus"]>;
    readonly reading: ReturnType<ReadingEngine["getBackgroundStatus"]>;
  };
  readonly updateJobs: (input: {
    paused?: boolean;
    dailyTime?: string;
    dailyTimes?: string[];
    translateFiles?: boolean;
    retry?: boolean;
    reviewReading?: boolean;
    automaticAiLimit?: number | null;
    screenBeforeModel?: boolean;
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
  const db = openLibraryDatabase({ dbPath, isWindows: process.platform === "win32" });
  const modelRouter =
    options.modelRouter ??
    new ModelRouter({
      config: loadUserModelRouterConfig(configPath),
      ...options.modelRouterOptions,
    });
  // A desktop and a long-lived stdio assistant share the settings file but
  // not a JS process. Never continue a fallback chain against an old endpoint.
  // A fully injected router owns its own configuration. Normal app and
  // stdio runtimes always load the desktop's current allow-list.
  const externalConfig = () =>
    options.modelRouter || (!fs.existsSync(configPath) && options.modelRouterOptions?.config)
      ? null
      : loadUserModelRouterConfig(configPath);
  const prepareExternalModel = () => {
    const snapshot = externalConfig();
    if (snapshot) modelRouter.setConfig(snapshot);
    return () => {
      if (!isDeepStrictEqual(snapshot, externalConfig())) throw Error("模型服务配置已更改，请核对后重试。");
    };
  };
  const transport = createRelayTransport(path.join(configRoot, "vps-transport.json"));
  const vpsSync = new VpsSyncEngine({
    fetchFn: transport.fetch,
    db,
    pdfPages: (id) => reading.pdfPagesForSync(id),
    onPreferencesChanged: () => {
      intel.dropIneligible();
      intel.backfillPapers();
    },
    onIntelImported: () => intel.backfillPapers(),
    configPath: options.vpsConfigPath ?? path.join(configRoot, "vps-sync.json"),
  });
  // Keep the recovered library local until the reader has checked it.
  if (db.getReadingPreference("local:restoreHold") === "true" && options.enableBackgroundSync) {
    if (vpsSync.getStatus().config.enabled) vpsSync.updateConfig({ enabled: false });
    db.setReadingPreference("local:restoreHold", "false");
  }
  let closed = false;
  let started = false;
  let pushTimer: ReturnType<typeof setTimeout> | undefined;
  const reading = new ReadingEngine({
    db,
    modelRouter,
    libraryDir,
    prepareExternalModel,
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
    onItemsRefreshed: (items, explicit) => {
      if (!closed) void reading.warmupIntelItems(items, items.length, explicit).catch(report);
    },
  });

  const timeFormat = /^([01]\d|2[0-3]):[0-5]\d$/;
  const validTimes = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length <= 24 &&
    value.every((time) => typeof time === "string" && timeFormat.test(time)) &&
    new Set(value).size === value.length;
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
  const saveSetting = (key: string, value: string | boolean | readonly string[]) =>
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
  const savedTimes = readSetting("dailyTimes", validTimes);
  const savedSlot = readSetting(
    "lastSlot",
    (v): v is string =>
      typeof v === "string" && (!v || (/^\d{4}-\d{2}-\d{2}T/u.test(v) && timeFormat.test(v.slice(11)))),
  );
  let paused = preferencesDamaged || savedPause === true;
  let dailyTimes = preferencesDamaged ? [] : (savedTimes?.toSorted() ?? (savedTime ? [savedTime] : []));
  let lastRun = savedRun || null;
  let lastSlot = savedSlot || (lastRun && savedTime ? lastRun + "T" + savedTime : null);
  const saveSchedule = (times: string[]) => {
    saveSetting("dailyTimes", times);
    saveSetting("dailyTime", times[0] ?? ""); // Older desktops understand one time.
    dailyTimes = times;
  };
  let lastError: string | null = preferencesDamaged
    ? "部分任务设置无法读取，已暂停翻译和每日收集。请重新选择收集时间并恢复翻译。"
    : null;
  function report(error: unknown) {
    lastError = error instanceof Error ? error.message : String(error);
  }
  if (options.enableBackgroundSync) vpsSync.enableCoordinationSupport({ intel, reading });
  function applyPause() {
    vpsSync.pauseCoordination(paused);
    intel.setBackgroundPaused(paused);
    reading.setBackgroundPaused(paused);
  }
  applyPause();
  const updateJobs: WagentRuntime["updateJobs"] = (input) => {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      (input.automaticAiLimit !== undefined &&
        input.automaticAiLimit !== null &&
        (!Number.isSafeInteger(input.automaticAiLimit) ||
          input.automaticAiLimit < 0 ||
          input.automaticAiLimit > 999999)) ||
      [
        input.paused,
        input.retry,
        input.backfill,
        input.translateFiles,
        input.reviewReading,
        input.screenBeforeModel,
      ].some((value) => value !== undefined && typeof value !== "boolean") ||
      (input.retryReviewed !== undefined &&
        (!Array.isArray(input.retryReviewed) ||
          !input.retryReviewed.length ||
          input.retryReviewed.some((key) => typeof key !== "string" || !/^[0-9a-f]{64}$/u.test(key)))) ||
      (input.retryReading !== undefined &&
        (typeof input.retryReading !== "string" || !/^(entry|intel):.+$/u.test(input.retryReading))) ||
      (input.dailyTimes !== undefined && (!validTimes(input.dailyTimes) || input.dailyTime !== undefined)) ||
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
    if (input.dailyTimes !== undefined || typeof input.dailyTime === "string") {
      if (input.dailyTime && !timeFormat.test(input.dailyTime)) {
        throw new LibraryValidationError("dailyTime", "请按本机时间选择收集时刻。");
      }
      saveSchedule(input.dailyTimes?.toSorted() ?? (input.dailyTime ? [input.dailyTime] : []));
      retryAt = 0;
      failures = 0;
    }
    if (typeof input.translateFiles === "boolean") {
      saveSetting("translateFiles", input.translateFiles);
      translateFiles = input.translateFiles;
    }
    // Apply spending controls before resume can synchronously run a queue.
    if (input.screenBeforeModel !== undefined)
      db.setReadingPreference(screeningKey, JSON.stringify(input.screenBeforeModel));
    if (input.automaticAiLimit !== undefined)
      db.setReadingPreference(budgetKey, JSON.stringify(input.automaticAiLimit));
    if (typeof input.paused === "boolean") {
      if (preferencesDamaged) {
        saveSchedule(dailyTimes);
        saveSetting("lastSlot", lastSlot ?? "");
        saveSetting("lastRun", lastRun ?? "");
        saveSetting("translateFiles", translateFiles);
        preferencesDamaged = false;
        lastError = null;
      }
      saveSetting("paused", input.paused);
      paused = input.paused;
      applyPause();
    }
    if (input.automaticAiLimit !== undefined) {
      intel.budgetChanged();
      reading.budgetChanged();
    }
    if (paused && (input.retry || input.backfill)) {
      lastError = "队列已暂停，本次没有重试或补译。请在恢复后重新发起。";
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
    if (closed || paused || scheduled || !dailyTimes.length || Date.now() < retryAt) return;
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    const day = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())].join("-");
    const time = two(now.getHours()) + ":" + two(now.getMinutes());
    const due = dailyTimes.findLast((slot) => slot <= time);
    // Retry deadlines belong to sources and may fall after midnight. A
    // retry must neither rerun successful feeds nor consume the morning slot.
    const slot = due ? day + "T" + due : "";
    const retryOnly = !due || (lastSlot?.slice(0, 10) === day && lastSlot >= slot);
    const skip = new Set(vpsSync.delegatedPortals());
    if (retryOnly) {
      let retry = false;
      for (const portal of db.listIntelPortals()) {
        if (!portal.enabled || skip.has(portal.id)) continue;
        const health = portalHealth(db, portal);
        const state = health.history.at(-1)?.state;
        if (
          health.retryAt &&
          Date.parse(health.retryAt) <= now.getTime() &&
          (state === "limited" || state === "error" || state === "partial")
        )
          retry = true;
        else skip.add(portal.id);
      }
      if (!retry) return;
    }
    if (intel.getBootstrap({ limit: 1 }).syncing) return;
    scheduled = true;
    try {
      const result = await intel.refresh({ scheduled: true, skipPortalIds: skip });
      if (closed) return;
      if (!result.ok) throw new Error(result.warnings.join("；") || "本次收集未完成，将稍后重试。");
      if (!retryOnly) {
        saveSetting("lastSlot", slot);
        saveSetting("lastRun", day);
        lastSlot = slot;
        lastRun = day;
      }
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
    if (options.enableScheduler) db.jobs.recoverHydrogenJobs();
    reading.restoreBackgroundJobs();
    intel.restoreBackgroundJobs(Boolean(options.enableScheduler));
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
    prepareExternalModel,
    intel,
    reading,
    vpsSync,
    updateJobs,
    startBackgroundWork,
    usesSsh: transport.matches,
    getJobs: () => ({
      dailyTime: dailyTimes[0] ?? "",
      dailyTimes: [...dailyTimes],
      lastSlot,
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

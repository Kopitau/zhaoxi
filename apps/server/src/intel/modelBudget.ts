import type { LibraryDatabase } from "@wagent/research-library/server";

export const budgetKey = "jobs:automaticAiLimit";
export const screeningKey = "jobs:screenBeforeModel";

export class AutomaticBudgetError extends Error {
  readonly name = "AutomaticBudgetError";
  constructor() {
    super("本机今日后台模型调用已达上限，未完成的任务会保留至次日。");
  }
}

function localDay(now: Date) {
  const two = (n: number) => String(n).padStart(2, "0");
  return now.getFullYear() + "-" + two(now.getMonth() + 1) + "-" + two(now.getDate());
}

function readLimit(db: LibraryDatabase) {
  const raw = db.getReadingPreference(budgetKey);
  if (raw === null || raw === "null") return { limit: null, invalid: false };
  const valid = /^(?:0|[1-9]\d{0,5})$/u.test(raw);
  return { limit: valid ? Number(raw) : 0, invalid: !valid };
}

export function budgetStatus(db: LibraryDatabase) {
  const now = new Date();
  const { limit, invalid } = readLimit(db);
  const used = db.getDailyAiUsageCount(localDay(now));
  const resetAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return { limit, used, invalid, resetAt, exhausted: limit !== null && used >= limit };
}

// Reserve once for each real dispatch, including model fallback. The counter
// is atomic across desktop and stdio connections sharing the same library.
export function reserveAutomaticAttempt(db: LibraryDatabase) {
  const { limit } = readLimit(db);
  const result = db.consumeDailyAiBudget(limit ?? Number.MAX_SAFE_INTEGER, localDay(new Date()));
  if (!result.allowed) throw new AutomaticBudgetError();
}

// There is one wakeup per worker, even on very large backlogs. A manual
// single-document request is still eligible while automatic work waits.
export class BudgetWait {
  private timer?: ReturnType<typeof setTimeout>;

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  blocked<T extends { explicit?: boolean }>(queue: ReadonlyMap<string, T>) {
    if (!this.timer) return false;
    for (const request of queue.values()) if (request.explicit) return false;
    return true;
  }

  next<T extends { explicit?: boolean }>(
    db: LibraryDatabase,
    queue: ReadonlyMap<string, T>,
    resume: () => void,
  ) {
    const status = budgetStatus(db);
    if (!status.exhausted) {
      this.clear();
      return queue.entries().next().value;
    }
    if (!this.timer) {
      this.timer = setTimeout(
        () => {
          this.clear();
          resume();
        },
        Math.max(1, status.resetAt - Date.now()),
      );
      this.timer.unref();
    }
    for (const entry of queue) if (entry[1].explicit) return entry;
    return undefined;
  }
}

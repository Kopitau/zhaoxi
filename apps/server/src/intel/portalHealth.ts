import { createHash } from "node:crypto";
import { z } from "zod";
import type { IntelPortalRecord } from "@wagent/research-library";
import type { LibraryDatabase } from "@wagent/research-library/server";

const sample = z.object({
  at: z.string().datetime(),
  state: z.enum(["ok", "empty", "partial", "limited", "error"]),
  count: z.number().int().nonnegative(),
});
const historySchema = z.array(sample).max(90);
type Sample = z.infer<typeof sample>;
export type PortalHealth = {
  history: readonly Sample[];
  retryAt: string | null;
};
type Store = Pick<LibraryDatabase, "getReadingPreference" | "setReadingPreference">;

function key(portal: IntelPortalRecord) {
  // A changed address gets an independent history. Never put feed credentials in the key.
  const source = createHash("sha256")
    .update(JSON.stringify([portal.id, portal.adapter, portal.target]))
    .digest("hex");
  return "intel:health:" + source;
}

export function portalHealth(db: Store, portal: IntelPortalRecord): PortalHealth {
  let history: Sample[] = [];
  try {
    const parsed = historySchema.safeParse(JSON.parse(db.getReadingPreference(key(portal)) ?? "[]"));
    if (parsed.success) history = parsed.data;
  } catch {
    /* A damaged statistic must not stop collection. */
  }
  const latest = history.at(-1);
  if (!latest) return { history, retryAt: null };
  const failure = (s: Sample) => s.state === "limited" || s.state === "error";
  const failures = history.toReversed().findIndex((s) => !failure(s));
  const count = failures === -1 ? history.length : failures;
  const minutes = failure(latest)
    ? Math.min(24 * 60, (latest.state === "limited" ? 30 : 5) * 2 ** Math.min(9, count - 1))
    : portal.intervalMinutes;
  return { history, retryAt: new Date(Date.parse(latest.at) + minutes * 60_000).toISOString() };
}

export function recordHealth(db: Store, portal: IntelPortalRecord, state: Sample["state"], count: number) {
  const history = portalHealth(db, portal).history.slice(-89);
  history.push({ at: new Date().toISOString(), state, count });
  db.setReadingPreference(key(portal), JSON.stringify(history));
}

export function sourceFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "来源读取失败";
  const http = /\bHTTP\s+(\d{3})\b/u.exec(message)?.[1];
  if (http === "429")
    return { state: "limited" as const, message: "HTTP 429，来源已限流，定时收集将退避重试。" };
  if (http === "401" || http === "403")
    return { state: "error" as const, message: "HTTP " + http + "，来源需要验证或拒绝访问。" };
  if (http === "404" || http === "410")
    return { state: "error" as const, message: "HTTP " + http + "，请核对来源地址。" };
  if (error instanceof Error && error.name === "TimeoutError")
    return { state: "error" as const, message: "读取超时，稍后可手动重试。" };
  return {
    state: "error" as const,
    message: message.replace(/https?:\/\/[^\s]+/giu, "[来源地址]").slice(0, 300),
  };
}

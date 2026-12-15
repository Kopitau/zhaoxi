import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { normalizeLibraryUrl, type IntelPortalRecord } from "@wagent/research-library";
import { z } from "zod";
import { storyKey } from "../../../../../packages/research-library/src/intelDedupe.ts";
import { containsCredentialLink } from "../publicLinks.ts";

// Distinct from hub/mac/claim. That route also owns phone requests and cannot
// reject a completion submitted by a former leaseholder.
export const queuePath = "hub/coordination";
export const maxTries = 5;
export const leaseDuration = 180_000;
export const pageSize = 40;
export const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const key = z.string().regex(/^[0-9a-f]{64}$/u);

export function publicUrl(raw: string): boolean {
  try {
    const u = new URL(normalizeLibraryUrl(raw)!);
    return (
      u.protocol === "https:" &&
      !containsCredentialLink(raw) &&
      !u.hash &&
      !isIP(u.hostname.replace(/^\[|\]$/gu, "")) &&
      u.hostname.includes(".") &&
      !/\.(?:local|localhost|internal|lan)\.?$/iu.test(u.hostname)
    );
  } catch {
    return false;
  }
}

export function sourceKey(portal: Pick<IntelPortalRecord, "category" | "adapter" | "target">) {
  const target = URL.parse(portal.target);
  if (target) {
    target.hash = "";
    target.searchParams.sort();
  }
  return digest(JSON.stringify([portal.category, portal.adapter, target?.href ?? portal.target.trim()]));
}
export function taskKey(url: string) {
  return digest(storyKey({ id: "", portalId: "", url }));
}

const nonNegative = z.number().int().nonnegative().safe();
const offer = z
  .object({
    id: key,
    source: key,
    title: z.string().trim().min(1).max(600),
    url: z.string().max(2048).refine(publicUrl),
    author: z.string().max(1024).nullable(),
    publishedAt: z.string().max(128).nullable(),
    rawExcerpt: z.string().max(8000),
  })
  .strict()
  .refine((row) => row.id === taskKey(row.url) && !containsCredentialLink(JSON.stringify(row)));
export type Offer = z.infer<typeof offer>;
export const validateOffer = (value: unknown) => offer.safeParse(value);
const sourceHealth = z
  .object({
    source: key,
    name: z.string().max(200),
    lastAt: nonNegative.nullable(),
    nextAt: nonNegative,
    received: nonNegative,
    status: z.enum(["idle", "ok", "empty", "partial", "limited", "error"]),
  })
  .strict();
export type SourceHealth = z.infer<typeof sourceHealth>;
export const queuePage = z
  .object({
    version: z.literal(1),
    pending: nonNegative,
    working: nonNegative,
    complete: nonNegative,
    failed: nonNegative,
    sources: z.array(sourceHealth).max(80),
    rows: z.array(offer).max(pageSize),
    next: nonNegative,
  })
  .strict();
export type QueuePage = z.infer<typeof queuePage>;
export const claimRequest = z.object({ id: key, source: key }).strict();
export const lease = z
  .object({
    id: key,
    token: z.string().uuid(),
    ttlMs: z.number().int().min(30_000).max(600_000),
  })
  .strict();
export type Lease = z.infer<typeof lease>;
export const leaseRequest = lease.pick({ id: true, token: true });
export const claimReply = z.object({ lease: lease.nullable() }).strict();
export const leaseReply = z.object({ ok: z.boolean() }).strict();

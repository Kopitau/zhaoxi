interface IntelIdentity {
  readonly portalId: string;
  readonly id: string;
  readonly url: string | null;
}

interface IntelCandidate {
  readonly id: string;
  readonly title: string;
  readonly digestBullets: readonly string[];
  readonly savedEntryId: string | null;
  readonly fetchedAt: string;
}

export function canonicalIntelKey(item: IntelIdentity): string {
  const fallback = JSON.stringify([item.portalId, "id", item.id]);
  if (!item.url?.trim()) return fallback;
  let url: URL;
  try {
    url = new URL(item.url);
  } catch {
    return fallback;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return fallback;
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
  for (const name of Array.from(url.searchParams.keys())) {
    if (/^(?:utm_.+|gclid|fbclid|msclkid|mc_cid|mc_eid)$/iu.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  const paper = /^\/(?:abs|pdf|html|papers)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/iu.exec(url.pathname);
  if (paper && /^(?:(?:www\.|export\.)?arxiv\.org|huggingface\.co)$/iu.test(url.hostname)) {
    return JSON.stringify([item.portalId, "arxiv", paper[1]]);
  }
  return JSON.stringify([item.portalId, "url", url.toString()]);
}

function itemQuality(item: IntelCandidate): number {
  const title = /\p{Script=Han}/u.test(item.title);
  const digest = item.digestBullets.length > 0 && item.digestBullets.every((b) => /\p{Script=Han}/u.test(b));
  return (title && digest ? 8 : 0) + (item.savedEntryId ? 4 : 0) + (title ? 2 : 0) + (digest ? 1 : 0);
}

/** Reading, starring and dismissing must never make the UI change the selected record. */
export function preferredIntelItem<T extends IntelCandidate>(a: T, b: T): T {
  const diff = itemQuality(a) - itemQuality(b);
  if (diff) return diff > 0 ? a : b;
  if (a.fetchedAt !== b.fetchedAt) return a.fetchedAt > b.fetchedAt ? a : b;
  return a.id <= b.id ? a : b;
}

// Display identity is independent of the per-feed ingestion key and its history.
export function storyKey(item: IntelIdentity): string {
  if (!item.url) return canonicalIntelKey(item);
  const key = canonicalIntelKey({ ...item, portalId: "" });
  const [, kind, value] = JSON.parse(key);
  if (kind === "arxiv") return "arxiv:" + value.replace(/v\d+$/i, "");
  if (kind === "url") {
    const u = new URL(value);
    if (/^(?:dx\.)?doi\.org$/i.test(u.hostname)) return "doi:" + u.pathname.toLowerCase();
    if (u.hostname === "openreview.net" && u.searchParams.get("id"))
      return "openreview:" + u.searchParams.get("id");
  }
  return key;
}

// Select content only from eligible records. Saved files and read/dismiss state
// belong to the whole story even when a feed alias has been filtered.
export function mergeStory<
  T extends IntelCandidate & {
    filteredOut: boolean;
    dismissed: boolean;
    openedAt?: string | null;
    matchedFocus: readonly string[];
    originalTitle?: string | null;
  },
>(group: readonly T[]): T {
  const eligible = group.filter((it) => !it.filteredOut);
  const shown = eligible.length ? eligible : group;
  const best = shown.reduce(preferredIntelItem);
  return {
    ...best,
    openedAt: best.openedAt ?? group.find((it) => it.openedAt)?.openedAt ?? null,
    savedEntryId: best.savedEntryId ?? group.find((it) => it.savedEntryId)?.savedEntryId ?? null,
    dismissed: group.some((it) => it.dismissed),
    filteredOut: !eligible.length,
    matchedFocus: [...new Set(shown.flatMap((it) => it.matchedFocus))],
    originalTitle:
      best.originalTitle ??
      shown.find((it) => it.originalTitle)?.originalTitle ??
      shown.find((it) => !/[\u3400-\u9fff]/.test(it.title))?.title ??
      null,
  };
}

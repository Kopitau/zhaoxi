import type { IntelItem } from "../api.ts";

// Sparse feed entries can consist solely of a link and voting statistics.
// Keep their topics navigable, but avoid presenting a speculative interpretation
// of unseen material as the reason to read it.
export function hasOnlyListing(item: Pick<IntelItem, "digestBullets" | "rawExcerpt">) {
  const digest = item.digestBullets.join(" ");
  if (
    /(?:仅|只)(?:包含|提供|有|可见|显示|获得|收录|能看到|拿到|含).{0,16}(?:链接|标题|热度|评论数)|(?:无法|未能|未|尚未)(?:获得|取得|获取|提供|披露|给出).{0,10}(?:正文|摘要|文章内容)/u.test(
      digest,
    )
  ) {
    return true;
  }
  // Ignore URL strings and common feed counters before checking for actual prose.
  const excerpt = item.rawExcerpt.trim();
  if (!excerpt) return false;
  return !excerpt
    .replace(/https?:\/\/\S+|(?:Article URL|Comments URL|Points|Comments|Likes|Downloads)\s*:\s*\d*/giu, "")
    .replace(/[\s:.,|/()·—-]/gu, "");
}

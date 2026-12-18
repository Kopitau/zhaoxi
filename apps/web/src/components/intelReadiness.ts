import { isPaperItem, paperSource } from "../../../../packages/research-library/src/paperDigest.ts";
import type { IntelItem } from "../api.ts";

export const readingFilters = { all: "全部", summary: "已总结", translated: "已翻译" } as const;
export type ReadingFilter = keyof typeof readingFilters;

export function readingState(item: Pick<IntelItem, "category" | "url" | "digestBullets" | "translationProgress">) {
  const paper = isPaperItem(item);
  const scope = paperSource(item.digestBullets);
  const summary = paper ? scope === "paper" || scope === "sample" : item.digestBullets.some((b) => b.trim());
  const progress = item.translationProgress;
  const translated = !!progress?.complete && progress.translated > 0;
  const label = summary ? (scope === "sample" ? "已总结 · 选段" : "已总结")
    : item.digestBullets.length ? "仅提要" : "待总结";
  const translation = translated ? "已翻译" : progress?.translated
    ? progress.translated === progress.total ? "部分已译" : `已译 ${progress.translated}/${progress.total} 段`
    : "";
  return { all: true, summary, translated, label, translation };
}

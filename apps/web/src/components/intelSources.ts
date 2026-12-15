import type { IntelBootstrap, IntelPortal } from "../api.ts";
import { sources, conferences } from "../../../../packages/research-library/src/intake.ts";

export const presetGroups = [
  { name: "跨年会议", items: sources.filter((s) => conferences.some((c) => c.target === s.target)) },
  {
    name: "企业技术文章与报告",
    items: sources.filter((s) => s.category === "blog" && !s.target.startsWith("https://api.github.com/")),
  },
  { name: "arXiv", items: sources.filter((s) => s.target.startsWith("https://rss.arxiv.org/")) },
  { name: "开源仓库", items: sources.filter((s) => s.target.startsWith("https://api.github.com/")) },
];

type Scope = Pick<IntelBootstrap, "portals" | "archivedPortals">;
export function presetPortal(portals: readonly IntelPortal[] | undefined, target: string) {
  const candidates = portals?.filter(
    (p) =>
      p.target === target ||
      (target === "https://api-docs.deepseek.com/" &&
        p.target === "https://api-docs.deepseek.com/news/news261214/"),
  );
  return candidates?.find((p) => p.enabled) ?? candidates?.[0];
}

// Plans are monotonic. An enabled source is left alone and an archived one
// can only be restored separately. Existing intervals, names and caps survive.
export function planPresetGroup(scope: Scope, group: (typeof presetGroups)[number]) {
  const add = group.items.filter(
    (s) => !presetPortal(scope.portals, s.target) && !presetPortal(scope.archivedPortals, s.target),
  );
  const resume = group.items.flatMap((s) => {
    const match = presetPortal(scope.portals, s.target);
    if (
      !match ||
      match.enabled ||
      match.adapter !== s.adapter ||
      match.category !== s.category ||
      match.authMode !== "none" ||
      presetPortal(scope.archivedPortals, s.target)
    )
      return [];
    return [{ id: match.id, name: match.name, target: match.target }];
  });
  return { group: group.name, add, resume };
}

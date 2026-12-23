import {
  applyEntryRole,
  displayCategoryTags,
  retainStructuralTags,
  structuralTags,
  systemCatalogTags,
  type LibraryContentRole,
} from "../../../../../packages/research-library/src/entryTags.ts";
/** Keep the catalog title searchable, but omit store advertising on small spines. */
export function shortBookTitle(title: string) {
  if (title.length < 24 || !/[（(](?:套装|全套|全\d+册|合集)[^）)]*[）)]/u.test(title)) return title;
  const core = title
    .replace(/^[^：:]{1,8}版[：:]\s*/u, "")
    .replace(/[（(](?:套装|全套|全\d+册|合集)[^）)]*[）)]/gu, "");
  return core.split(/[：:]\s*/u)[0]?.trim() || title;
}

// FNV-1a, folded so consecutive volumes get more variation than their last digit.
export function binding(title: string) {
  let hash = 2166136261;
  for (const point of title) hash = Math.imul(hash ^ point.codePointAt(0)!, 16777619);
  return ((hash ^ (hash >>> 16)) >>> 0) % 9;
}

export function editableBookTags(tags: readonly string[]) {
  const reserved = new Set(structuralTags(tags));
  return tags.filter((tag) => !reserved.has(tag)).join("，");
}

export function editableCategoryTags(tags: readonly string[]) {
  return displayCategoryTags(tags).join("，");
}

export function parseTagDraft(draft: string) {
  return draft
    .split(/[,，、\n]/u)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export function mergeBookTags(tags: readonly string[], draft: string) {
  if (draft === editableBookTags(tags)) return [...tags];
  const additions = parseTagDraft(draft);
  return retainStructuralTags(tags, additions);
}

export function mergeCategoryTags(
  tags: readonly string[],
  draft: string,
  role?: LibraryContentRole | "auto",
) {
  const base = draft === editableCategoryTags(tags)
    ? [...tags]
    : [...new Set([...systemCatalogTags(tags), ...parseTagDraft(draft)])];
  return role === undefined ? base : applyEntryRole(base, role);
}

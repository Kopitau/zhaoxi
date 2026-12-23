// These existing markers describe how to open, export and share a document.
// Free-form catalog edits must not silently change that behavior.
export const LIBRARY_CONTENT_ROLES = ["book", "paper", "article", "note", "media"] as const;
export type LibraryContentRole = (typeof LIBRARY_CONTENT_ROLES)[number];

export const CONTENT_ROLE_LABELS: Record<LibraryContentRole, string> = {
  book: "书籍",
  paper: "论文",
  article: "资讯与网页",
  note: "笔记",
  media: "音视频",
};

const ROLE_PREFIX = "role:";
const roleSet = new Set<string>(LIBRARY_CONTENT_ROLES);
const roleTags = new Set<string>(LIBRARY_CONTENT_ROLES.map((role) => ROLE_PREFIX + role));

const relay = new Set([
  "vps-sync",
  "vps-book",
  "vps-bilingual",
  "vps-layout-2",
  "vps-page-translations",
  "vps-paper",
]);
const formats = new Set([
  "知识笔记",
  "markdown",
  "md",
  "harness-note",
  "txt",
  "音频",
  "视频",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "htm",
  "html",
  "srt",
  "vtt",
]);
const autoCatalogTags = new Set([
  "pdf",
  "epub",
  "web",
  "wechat",
  "file",
  "video",
  "note",
  "paper",
  "book",
  "intel",
  "blog",
  "hf",
  "x",
  "custom",
  "摘录",
  "mcp-saved",
]);

export function isContentRole(value: unknown): value is LibraryContentRole {
  return typeof value === "string" && roleSet.has(value);
}

export function isRoleTag(tag: string): boolean {
  return roleTags.has(tag.toLowerCase());
}

export function explicitEntryRole(tags: readonly string[] | undefined): LibraryContentRole | null {
  if (!tags?.length) return null;
  for (let i = tags.length - 1; i >= 0; i -= 1) {
    const tag = tags[i]!.toLowerCase();
    if (roleTags.has(tag)) return tag.slice(ROLE_PREFIX.length) as LibraryContentRole;
  }
  return null;
}

export function defaultEntryRole(entry: {
  readonly kind: string;
  readonly tags?: readonly string[] | undefined;
}): LibraryContentRole {
  const lower = new Set((entry.tags ?? []).map((t) => t.toLowerCase()));
  const hasBookHint = lower.has("书籍") || lower.has("教材") || lower.has("book");
  const hasPaperHint = lower.has("论文") || lower.has("paper");
  switch (entry.kind) {
    case "epub":
      return hasPaperHint && !hasBookHint ? "paper" : "book";
    case "pdf":
      return hasBookHint && !hasPaperHint ? "book" : "paper";
    case "note":
    case "file":
      if (hasBookHint && !hasPaperHint) return "book";
      if (hasPaperHint && !hasBookHint) return "paper";
      if (lower.has("intel")) return "article";
      return "note";
    case "video":
      return "media";
    default:
      if (hasPaperHint && !hasBookHint) return "paper";
      if (hasBookHint && !hasPaperHint) return "book";
      return "article";
  }
}

export function resolveEntryRole(entry: {
  readonly kind: string;
  readonly tags?: readonly string[] | undefined;
}): LibraryContentRole {
  return explicitEntryRole(entry.tags) ?? defaultEntryRole(entry);
}

export function applyEntryRole(
  tags: readonly string[],
  role: LibraryContentRole | "auto" | null | undefined,
): string[] {
  const cleaned = tags.filter((tag) => {
    const low = tag.toLowerCase();
    if (roleTags.has(low)) return false;
    if (role === "book" && low === "paper") return false;
    if (role === "paper" && low === "book") return false;
    return true;
  });
  if (role && role !== "auto" && isContentRole(role)) {
    cleaned.push(ROLE_PREFIX + role);
  }
  return [...new Set(cleaned)];
}

export function structuralTags(tags: readonly string[]) {
  const remote = tags.includes("vps-sync");
  return tags.filter((t) => formats.has(t) || isRoleTag(t) || (remote && relay.has(t)));
}

export function retainStructuralTags(current: readonly string[], draft: readonly string[]) {
  const draftHasRole = draft.some(isRoleTag);
  const kept = structuralTags(current).filter((t) => !(draftHasRole && isRoleTag(t)));
  return [...new Set([...kept, ...draft])];
}

export function displayCategoryTags(tags: readonly string[] | undefined): string[] {
  if (!tags?.length) return [];
  const reserved = new Set(structuralTags(tags));
  return tags.filter((tag) => !reserved.has(tag) && !autoCatalogTags.has(tag.toLowerCase()));
}

export function systemCatalogTags(tags: readonly string[]): string[] {
  const reserved = new Set(structuralTags(tags));
  return tags.filter((tag) => reserved.has(tag) || autoCatalogTags.has(tag.toLowerCase()));
}

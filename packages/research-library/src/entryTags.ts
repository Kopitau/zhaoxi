// These existing markers describe how to open, export and share a document.
// Free-form catalog edits must not silently change that behavior.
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
export function structuralTags(tags: readonly string[]) {
  const remote = tags.includes("vps-sync");
  return tags.filter((t) => formats.has(t) || (remote && relay.has(t)));
}
export function retainStructuralTags(current: readonly string[], draft: readonly string[]) {
  return [...new Set([...structuralTags(current), ...draft])];
}

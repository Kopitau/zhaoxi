import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { localTarget, safeRelativeName } from "../../../../../packages/research-library/src/localPath.ts";
import type { LibraryContentRole } from "../../../../../packages/research-library/src/entryTags.ts";
import { wagentApi } from "../../api.ts";

const media = /\.(?:wav|flac|mp3|m4a|ogg|opus|aac|mp4|m4v|webm|mov)$/iu;
const captions = /\.(?:srt|vtt)$/iu;
const raster = /\.(?:png|gif|jpe?g|avif|webp)$/iu;
const markdown = /\.(?:md|markdown)$/iu;
export const materialAccept =
  ".pdf,.epub,.md,.markdown,.txt,.doc,.docx,.ppt,.pptx,.html,.htm,.srt,.vtt,.wav,.flac,.mp3,.m4a,.ogg,.opus,.aac,.mp4,.m4v,.webm,.mov,.png,.jpg,.jpeg,.gif,.webp,.avif,application/pdf,application/epub+zip";
export function importName(file: File) {
  return safeRelativeName(file.webkitRelativePath?.split("/").slice(1).join("/") || file.name);
}
export function directoryDocuments(files: File[]) {
  return files.filter((f) => markdown.test(f.name) && importName(f));
}

export function imageReferences(text: string, from: string) {
  const tree = unified().use(remarkParse).use(remarkGfm).use(remarkMath).parse(text);
  const definitions = new Map<string, string>();
  const referenced: string[] = [];
  const wanted = new Set<string>();
  function collect(node: { type: string; url?: string; identifier?: string; children?: readonly unknown[] }) {
    if (node.type === "image" && node.url) wanted.add(node.url);
    if (
      node.type === "definition" &&
      node.identifier &&
      node.url !== undefined &&
      !definitions.has(node.identifier)
    )
      definitions.set(node.identifier, node.url);
    if (node.type === "imageReference" && node.identifier) referenced.push(node.identifier);
    for (const child of node.children ?? []) collect(child as typeof node);
  }
  collect(tree);
  for (const key of referenced) if (definitions.has(key)) wanted.add(definitions.get(key)!);
  const names = new Set<string>();
  for (const raw of wanted) {
    const target = localTarget(from, raw);
    if (target && raster.test(target)) names.add(target);
  }
  return [...names];
}

export interface ImportOptions {
  readonly role?: LibraryContentRole | undefined;
  readonly tags?: readonly string[] | undefined;
}

export function planImport(selected: File[], folder = false, options: ImportOptions = {}) {
  const files = folder ? directoryDocuments(selected) : selected.filter((f) => !raster.test(f.name));
  const captionsByMedia = new Map<File, File>();
  const consumed = new Set<File>();
  const basename = (f: File) =>
    f.name
      .replace(/\.[^.]+$/u, "")
      .normalize("NFC")
      .toLowerCase();
  for (const doc of files.filter((f) => media.test(f.name))) {
    const transcript = files.find((f) => captions.test(f.name) && basename(f) === basename(doc));
    if (transcript) {
      captionsByMedia.set(doc, transcript);
      consumed.add(transcript);
    }
  }
  const group = crypto.randomUUID();
  const images = new Map<string, File>();
  for (const file of selected) {
    const key = importName(file);
    if (key && raster.test(key)) images.set(key, file);
  }
  const notes = files.filter((f) => markdown.test(f.name));
  const extraTags = options.tags?.filter(Boolean);
  return {
    documents: files.filter((f) => !consumed.has(f)),
    async save(file: File) {
      if (/\.pdf$/iu.test(file.name) || file.type === "application/pdf")
        return wagentApi.uploadPdfFile(file, { role: options.role, tags: extraTags });
      if (/\.epub$/iu.test(file.name) || file.type === "application/epub+zip")
        return wagentApi.uploadEpubFile(file, { role: options.role, tags: extraTags });
      const name = importName(file);
      if (!name) throw Error("无法读取此文件的相对路径。");
      const md = markdown.test(file.name);
      const attachments =
        md && images.size ? imageReferences(await file.text(), name).filter((path) => images.has(path)) : [];
      const transcript = captionsByMedia.get(file);
      const form = new FormData();
      form.set(
        "meta",
        JSON.stringify({
          name: file.name.normalize("NFC"),
          folder: md && (folder || notes.length > 1) ? { group, name } : undefined,
          images: attachments,
          transcript: transcript?.name.split(".").at(-1)?.toLowerCase(),
          ...(options.role ? { role: options.role } : {}),
          ...(extraTags?.length ? { tags: extraTags } : {}),
        }),
      );
      if (transcript) {
        if (transcript.size > 8 * 1024 * 1024) throw Error("字幕文件不能超过 8 MB。");
        form.set("transcript", await transcript.text());
      }
      form.set("file", file);
      for (const [index, path] of attachments.entries()) form.set("image-" + index, images.get(path)!);
      return wagentApi.importMaterial(form);
    },
  };
}

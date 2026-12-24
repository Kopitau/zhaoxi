import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import { Busboy } from "@fastify/busboy";
import { z } from "zod";
import {
  applyEntryRole,
  LIBRARY_CONTENT_ROLES,
  LIBRARY_MAX_BODY_CHARS,
  LibraryValidationError,
  LibraryUploadTooLargeError,
} from "@wagent/research-library";
import type { LibraryDatabase, LibraryResource } from "@wagent/research-library/server";
import { safeRelativeName } from "../../../../packages/research-library/src/localPath.ts";
import { cleanText, htmlDocument, transcriptText } from "./text.ts";
import { importOffice } from "./officeImport.ts";
import { mediaTypes, resourcePath, extension, publish, stage, rasterType, type Staged } from "./storage.ts";

const MB = 1024 * 1024;
const MAX_MEDIA = 2048 * MB;
const MAX_OFFICE = 48 * MB;
const MAX_TEXT = 32 * MB;
const MAX_IMAGE = 12 * MB;
const MAX_ATTACHMENTS = 96 * MB;

const metadata = z
  .object({
    name: z.string().min(1).max(256),
    folder: z.object({ group: z.string().uuid(), name: z.string().min(1).max(1024) }).optional(),
    images: z.array(z.string().min(1).max(1024)).max(128).optional(),
    transcript: z.enum(["srt", "vtt", "txt"]).optional(),
    role: z.enum(LIBRARY_CONTENT_ROLES).optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(24).optional(),
  })
  .strict();

const invalid = (message: string) => new LibraryValidationError("file", message);
function chunks(text: string, preserve: boolean) {
  if (text.length > 4_000_000) throw invalid("文稿超过 400 万字，请按章节拆分导入。");
  const pages: string[] = [];
  while (text.length > 60_000) {
    let cut = text.lastIndexOf("\n\n", 60_000);
    if (cut < 1000) cut = text.lastIndexOf("\n", 60_000);
    if (cut < 1000) cut = 60_000;
    if (/^[\uDC00-\uDFFF]$/u.test(text[cut]!)) cut--;
    if (preserve) {
      if (text.slice(cut, cut + 2) === "\n\n") cut += 2;
      else if (text[cut] === "\n") cut++;
    }
    pages.push(text.slice(0, cut));
    text = preserve ? text.slice(cut) : text.slice(cut).trimStart();
  }
  if (text) pages.push(text);
  return pages;
}

export function paginatedText(text: string, preserve = false) {
  if (text.includes("\0") || !text.trim()) throw invalid("请选择非空文本文件。");
  const content = preserve ? text : text.trim();
  const pages = content.length > LIBRARY_MAX_BODY_CHARS ? chunks(content, preserve) : [];
  return {
    body: content.slice(0, LIBRARY_MAX_BODY_CHARS),
    pages: pages.map((text, index) => ({ physicalPage: index + 1, text, extractionStatus: "ok" as const })),
  };
}

function safeName(value: string) {
  const result = safeRelativeName(value);
  if (!result) throw invalid("文件只能使用导入目录内的相对路径。");
  return result;
}

export async function importMaterial(db: LibraryDatabase, root: string, req: IncomingMessage) {
  const staged = new Map<string, Staged>();
  const tasks: Promise<void>[] = [];
  const assets: LibraryResource[] = [];
  const images: { file: Staged; name: string; mime: string }[] = [];
  const fields = new Map<string, string>();
  const names = new Set<string>();
  let problem: unknown;
  let totalFiles = 0;
  const parser = new Busboy({
    headers: { "content-type": req.headers["content-type"] ?? "" },
    limits: {
      fieldSize: MAX_TEXT,
      files: 129,
      fields: 2,
      parts: 132,
      fileSize: MAX_MEDIA,
      headerPairs: 32,
    },
  });
  parser.on("field", (key, value, badName, truncated) => {
    if (badName || truncated || fields.has(key) || !["meta", "transcript"].includes(key))
      problem = invalid("文稿过大或字段无效。");
    else fields.set(key, value);
  });
  for (const limit of ["fieldsLimit", "filesLimit", "partsLimit"] as const)
    parser.on(limit, () => {
      problem = invalid("附件过多，请分批导入。");
    });
  parser.on("file", (key, stream) => {
    if (names.has(key) || !/^(file|image-\d{1,3})$/u.test(key)) {
      problem = invalid("导入附件名称无效。");
      stream.resume();
      return;
    }
    names.add(key);
    const max = key === "file" ? MAX_MEDIA : MAX_IMAGE;
    stream.on("limit", () => {
      problem = new LibraryUploadTooLargeError(max, max + 1);
    });
    tasks.push(
      stage(root, stream, max)
        .then((file) => {
          staged.set(key, file);
          if (key !== "file") totalFiles += file.size;
        })
        .catch((error) => {
          problem = error;
          stream.resume();
        }),
    );
  });
  const fail = (e: Error) => {
    problem = e;
  };
  try {
    if (Number(req.headers["content-length"]) > MAX_MEDIA + MAX_ATTACHMENTS + MAX_TEXT + MB)
      throw new LibraryUploadTooLargeError(MAX_MEDIA, Number(req.headers["content-length"]));
    await pipeline(req, parser).catch(fail);
    await Promise.all(tasks);
    if (problem) throw problem;
    const meta = metadata.parse(JSON.parse(fields.get("meta") ?? "{}"));
    const name = safeName(meta.name);
    if (name.includes("/")) throw invalid("只接受文件名。");
    const suffix = extension(name);
    const title = name.slice(0, -suffix.length - 1).trim() || name;
    const file = staged.get("file");
    if (!file || (meta.images?.length ?? 0) !== staged.size - 1)
      throw invalid("文件或配图缺失，请重新选择。");
    const office = ["docx", "pptx", "doc", "ppt"].includes(suffix);
    const media = Object.hasOwn(mediaTypes, suffix) ? mediaTypes[suffix] : undefined;
    const markdown = ["md", "markdown"].includes(suffix);
    if (!media && !office && !markdown && !["html", "htm", "srt", "vtt", "txt"].includes(suffix))
      throw invalid("不支持的资料格式。");
    if (!markdown && (meta.folder || meta.images?.length)) throw invalid("只有 Markdown 能绑定相对附件。");
    if (meta.folder && path.posix.basename(safeName(meta.folder.name)) !== name)
      throw invalid("目录与文件不匹配。");
    if (totalFiles > MAX_ATTACHMENTS) throw new LibraryUploadTooLargeError(MAX_ATTACHMENTS, totalFiles);
    const max = media ? MAX_MEDIA : office ? MAX_OFFICE : MAX_TEXT;
    if (file.size > max) throw new LibraryUploadTooLargeError(max, file.size);
    const extracted: string[] = [];
    const tags = [suffix];
    let label = title;
    if (media) {
      tags.push(media.startsWith("video/") ? "视频" : "音频");
      const caption = fields.get("transcript")?.trim();
      if (!!caption !== !!meta.transcript) throw invalid("未收到完整的字幕或文稿。");
      extracted.push(
        caption
          ? meta.transcript === "txt"
            ? caption
            : transcriptText(caption)
          : "本地媒体 · 尚未添加文稿。可在播放器旁导入 SRT、VTT 字幕或 TXT 文稿。",
      );
    } else {
      if (office) {
        const doc = await importOffice(file.file, suffix);
        extracted.push(...doc.pages);
        for (const [name, data] of doc.images) {
          const buffer = Buffer.from(data);
          const mime = rasterType(name, buffer);
          const temp = await stage(
            root,
            (async function* () {
              yield buffer;
            })(),
            MAX_IMAGE,
          );
          staged.set("asset:" + name, temp);
          images.push({ file: temp, name, mime });
        }
      } else {
        const text = cleanText(await fs.promises.readFile(file.file), markdown);
        if (suffix === "html" || suffix === "htm") {
          const doc = htmlDocument(text);
          extracted.push(doc.body);
          label = doc.title || title;
        } else if (suffix === "srt" || suffix === "vtt") extracted.push(transcriptText(text));
        else {
          if (markdown) label = /^#\s+([^\n]+)/mu.exec(text)?.[1]?.trim() || title;
          extracted.push(text);
        }
      }
      if (markdown || office || suffix === "html" || suffix === "htm") tags.push("markdown");
    }
    for (const [index, relative] of (meta.images ?? []).entries()) {
      const image = staged.get("image-" + index);
      if (!image) throw invalid("缺少配图。");
      const name = safeName(relative);
      const mime = rasterType(name, await fs.promises.readFile(image.file));
      images.push({ file: image, name, mime });
    }
    const content = markdown ? extracted.join("") : extracted.join("\n\n").trim();
    if (!content) throw invalid("文件中没有提取到可阅读的文字。");
    if (content.length > 4_000_000) throw invalid("文稿超过 400 万字，请按章节拆分。");
    const preservePages = suffix === "pptx" || suffix === "ppt" || (office && extracted.length > 1);
    const { body, pages } = preservePages
      ? {
          body: content.slice(0, LIBRARY_MAX_BODY_CHARS),
          pages: extracted.map((text, index) => ({
            physicalPage: index + 1,
            text,
            extractionStatus: "ok" as const,
          })),
        }
      : paginatedText(content, markdown);
    // Keep publication and registration together. No async work can remove
    // shared files in between a digest check and its database attachment.
    for (const { file, name, mime } of images) assets.push(publish(root, file, "image", name, mime));
    assets.push(publish(root, file, media ? "media" : "source", name, media ?? "application/octet-stream"));
    const finalTags = applyEntryRole([...new Set([...tags, ...(meta.tags ?? [])])], meta.role);
    return db.saveWithResources(
      {
        kind: media ? "video" : pages.length ? "file" : "note",
        title: label.slice(0, 300),
        body,
        tags: finalTags,
        pages,
      },
      { folder: meta.folder, assets },
    );
  } catch (error) {
    for (const { digest } of assets)
      if (!db.resources.has(digest)) {
        // Never unlink files belonging to another copy of the same attachment.
        fs.rmSync(resourcePath(root, digest), { force: true });
      }
    throw error;
  } finally {
    await Promise.allSettled(tasks);
    for (const file of staged.values()) {
      await fs.promises.rm(file.file, { force: true }).catch(() => undefined);
    }
  }
}

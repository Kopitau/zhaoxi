import fs from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";
import type { Writable } from "node:stream";
import { Zip, ZipPassThrough, strToU8 } from "fflate";
import { resolveBlobPath, resolveEpubBlobPath } from "@wagent/research-library/server";
import { LibraryValidationError } from "@wagent/research-library";
import type { WagentRuntime } from "../runtime.ts";
import { resourcePath, extension } from "../materials/storage.ts";
import { materialBody } from "../materials/presentation.ts";
import { portableMarkdown } from "./portableMarkdown.ts";
import { knowledge } from "./knowledge.ts";
import { personal, readPassages } from "./passages.ts";

const safe = (title: string) =>
  title
    .replace(/[\\/:*?"<>|#^\[\]\u0000-\u001f]/gu, "-")
    .replace(/[. ]+$/u, "")
    .slice(0, 84)
    .trim() || "资料";
const quote = (s: string) =>
  s
    .split("\n")
    .map((line) => "> " + line)
    .join("\n");
const safeLine = (s: string) => s.replace(/[\r\n]+/gu, " ").replace(/[<>]/gu, "");
const clock = (n: number) =>
  [Math.floor(n / 3600), Math.floor(n / 60) % 60, Math.floor(n) % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");

interface ExportFile {
  name: string;
  file?: string;
  text?: string;
}
export function exportFiles(
  runtime: WagentRuntime,
  entryIds: string[],
  includeFiles: boolean,
  obsidian: boolean,
) {
  const { db, libraryDir } = runtime;
  const selected = [...new Set(entryIds)].map((id) => {
    const entry = db.getEntry(id);
    if (!entry) throw new LibraryValidationError("entries", "资料已删除，请刷新后再导出。");
    return entry;
  });
  const names = new Map(
    selected.map((e, i) => [e.id, "笔记 " + String(i + 1).padStart(3, "0") + " " + safe(e.title)]),
  );
  const byId = new Map(selected.map((e) => [e.id, e]));
  const copies = new Map(
    selected.flatMap((entry, index) =>
      includeFiles && !entry.blobSha256 && (entry.body || entry.pageCount)
        ? [[entry.id, "attachments/" + (index + 1) + "-text.md"] as const]
        : [],
    ),
  );
  const fileOf = (asset: { name: string; digest: string }) =>
    "attachments/" + asset.digest + "." + extension(asset.name);
  const sources = new Map(
    selected.map((entry) => {
      const source = db.resources.list(entry.id).find((f) => f.role !== "image");
      return [
        entry.id,
        source
          ? fileOf(source)
          : entry.blobSha256
            ? "attachments/" + entry.blobSha256 + "." + entry.kind
            : undefined,
      ] as const;
    }),
  );
  const items: ExportFile[] = [];
  const used = new Set<string>();
  const links = db.resources.links();
  let bytes = 0;
  function addFile(full: string | null, name: string) {
    if (!full || used.has(name)) return;
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile())
      throw new LibraryValidationError("attachments", "有原件或附件缺失，请补齐原件或选择仅导出笔记。");
    bytes += stat.size;
    if (bytes > 3_500_000_000)
      throw new LibraryValidationError("attachments", "原件总量过大，请拆分为多次导出。");
    used.add(name);
    items.push({ name, file: full });
  }
  for (const entry of selected) {
    const name = names.get(entry.id)!;
    const folder = db.resources.folder(entry.id);
    const knowledgeNote = entry.kind === "note" && entry.tags.includes("知识笔记");
    const destinations = new Map<string, string>();
    if (includeFiles) {
      for (const file of folder?.files ?? []) {
        const copy = copies.get(file.id);
        if (copy) destinations.set(file.name, copy);
      }
      for (const asset of db.resources.list(entry.id))
        if (asset.role === "image") destinations.set(asset.name, fileOf(asset));
    }
    const origins = new Map(
      db.resources.references(entry.id).map((ref) => {
        const target = byId.get(ref.id);
        if (!target) return [ref.ordinal, {}] as const;
        const changed =
          ref.revision !== ref.currentRevision ||
          (!!ref.key && !knowledge(runtime).hasPassage(ref.id, ref.key));
        const asset = includeFiles ? sources.get(ref.id) : undefined;
        const file =
          asset && (target.kind === "video" || target.kind === "pdf") ? asset : names.get(ref.id) + ".md";
        const fragment =
          asset && target.kind === "pdf"
            ? "#page=" + ref.page
            : asset && target.kind === "video" && ref.seconds !== null
              ? "#t=" + ref.seconds
              : "";
        return [
          ref.ordinal,
          obsidian ? { file, fragment, changed } : { fragment: "#" + ref.id, changed },
        ] as const;
      }),
    );
    const rewrite = (body: string, from: string) =>
      portableMarkdown(body, {
        from,
        document: folder?.name ?? "document.md",
        sourceLinks: knowledgeNote,
        destinations,
        sources: origins,
      });
    const lines = ["# " + safeLine(entry.title)];
    if (entry.url && /^https?:\/\//u.test(entry.url))
      lines.push("[来源](<" + entry.url.replace(/[<>]/gu, "") + ">)");
    if (entry.tags.length) lines.push("标签 · " + entry.tags.map(safeLine).join("、"));
    let original = "";
    const images: string[] = [];
    if (includeFiles) {
      const blobs = path.join(libraryDir, "blobs");
      if (entry.blobSha256 && (entry.kind === "pdf" || entry.kind === "epub")) {
        original = "attachments/" + entry.blobSha256 + "." + entry.kind;
        addFile(
          (entry.kind === "pdf" ? resolveBlobPath : resolveEpubBlobPath)(blobs, entry.blobSha256),
          original,
        );
      }
      for (const asset of db.resources.list(entry.id)) {
        const ext = extension(asset.name);
        if (!/^[a-z0-9]{1,12}$/u.test(ext)) throw new LibraryValidationError("asset", "无法导出此附件格式。");
        const filename = "attachments/" + asset.digest + "." + ext;
        addFile(resourcePath(libraryDir, asset.digest), filename);
        if (asset.role === "image") images.push("![" + safe(asset.name) + "](" + filename + ")");
        else original = filename;
      }
      // Keep editable notes and the source file separate. The latter may be an earlier revision.
      const docName = copies.get(entry.id);
      if (docName) {
        const text = materialBody(db, entry);
        items.push({ name: docName, text: rewrite(text, docName) });
        lines.push("[" + (entry.kind === "video" ? "字幕与文稿" : "正文副本") + "](" + docName + ")");
      }
      if (original) lines.push("[原件](" + original + ")");
    }
    if (knowledgeNote) lines.push("## 笔记正文", rewrite(materialBody(db, entry), name + ".md"));
    const personalRows = readPassages(db, entry, runtime.reading.effectivePdfPages(entry.id)).filter(
      (p) =>
        personal(p) &&
        (!knowledgeNote || p.note || p.highlighted || p.marked || p.edited || p.type === "question"),
    );
    if (!personalRows.length && !knowledgeNote) lines.push("暂无个人笔记或标记。");
    for (const p of personalRows) {
      const location =
        p.seconds !== undefined
          ? clock(p.seconds)
          : p.type === "document"
            ? "书目笔记"
            : "第 " + p.page + (p.kind === "epub" ? " 节" : " 页");
      const flags = [
        p.highlighted && "高亮",
        p.marked && "疑问",
        p.edited && "人工改译",
        p.type === "question" && "问答",
        p.orphan && "旧版标记",
      ].filter(Boolean);
      const link =
        original && entry.kind === "pdf"
          ? "[" + location + "](" + original + "#page=" + p.page + ")"
          : location;
      lines.push("## " + [link, ...flags].join(" · "));
      if (p.section) lines.push(safeLine(p.section));
      if (p.original) lines.push(quote(p.original));
      if (p.translation) lines.push("译文\n\n" + quote(p.translation));
      if (p.note) lines.push(rewrite(p.note, name + ".md"));
    }
    const other = links.flatMap((link) => {
      const id = link.leftId === entry.id ? link.rightId : link.rightId === entry.id ? link.leftId : null;
      const target = id ? names.get(id) : undefined;
      if (!target) return [];
      return [
        "- " +
          (obsidian ? "[[" + target + "]]" : "[" + target + "](#" + id + ")") +
          (link.note ? " · " + safeLine(link.note) : ""),
      ];
    });
    if (other.length) lines.push("## 关联资料", other.join("\n"));
    if (images.length) lines.push("## 本地配图", ...images);
    const body = lines.join("\n\n") + "\n";
    items.push({ name: name + ".md", text: obsidian ? body : '<a id="' + entry.id + '"></a>\n\n' + body });
  }
  return items;
}

// ZIP entries are streamed with bounded file reads, including local audio and
// video. Do not load a large media file or a whole archive into the server heap.
export async function writeExport(files: ExportFile[], zip: boolean, out: Writable) {
  if (!zip) {
    out.end(files.map((f) => f.text).join("\n---\n\n"));
    await finished(out);
    return;
  }
  let failure: Error | undefined;
  let blocked = false;
  const archive = new Zip((error, bytes, final) => {
    if (error) {
      failure = error;
      return;
    }
    if (!out.write(bytes)) blocked = true;
    if (final) out.end();
  });
  async function flush() {
    if (failure) throw failure;
    if (out.destroyed) throw Error("已取消导出。");
    if (blocked && out.writableNeedDrain) {
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          clear();
          reject(Error("导出中断。"));
        };
        const done = () => {
          clear();
          resolve();
        };
        const clear = () => {
          out.off("close", stop);
          out.off("error", stop);
          out.off("drain", done);
        };
        out.once("close", stop).once("error", stop).once("drain", done);
      });
    }
    blocked = false;
  }
  for (const file of files) {
    const item = new ZipPassThrough(file.name);
    archive.add(item);
    if (file.file) {
      for await (const chunk of fs.createReadStream(file.file)) {
        item.push(chunk);
        await flush();
      }
      item.push(new Uint8Array(), true);
    } else item.push(strToU8(file.text ?? ""), true);
    await flush();
  }
  archive.end();
  if (failure) throw failure;
  await finished(out);
}

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { LibraryUploadTooLargeError, LibraryValidationError } from "@wagent/research-library";
import type { LibraryDatabase, LibraryResource } from "@wagent/research-library/server";
import { safeRelativeName } from "../../../../packages/research-library/src/localPath.ts";

export const mediaTypes: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};
export const imageTypes: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};
export function extension(name: string) {
  return path.posix.extname(name).toLowerCase().slice(1);
}
export function resourcePath(root: string, digest: string) {
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw new LibraryValidationError("asset", "无效的附件标识。");
  return path.join(root, "resources", digest.slice(0, 2), digest);
}
export function rasterType(name: string, bytes: Buffer) {
  const type = imageTypes[extension(name)];
  const ascii = (n: number, len: number) => bytes.toString("latin1", n, n + len);
  if (
    (type === "image/png" && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") ||
    (type === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (type === "image/gif" && /^GIF8[79]a$/u.test(ascii(0, 6))) ||
    (type === "image/webp" && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") ||
    (type === "image/avif" && ascii(4, 4) === "ftyp" && /^avi[fs]$/u.test(ascii(8, 4)))
  )
    return type;
  throw new LibraryValidationError("image", "图片内容与文件格式不一致。");
}
export async function stage(root: string, chunks: AsyncIterable<Uint8Array>, max: number) {
  const tmp = path.join(root, "resources", "tmp");
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const file = path.join(tmp, randomUUID() + ".part");
  const handle = await fs.promises.open(file, "wx", 0o600);
  const digest = createHash("sha256");
  let size = 0;
  try {
    try {
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        if (size > max) throw new LibraryUploadTooLargeError(max, size);
        digest.update(chunk);
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (!size) throw new LibraryValidationError("file", "请选择非空文件。");
    return { file, size, digest: digest.digest("hex") };
  } catch (error) {
    await fs.promises.rm(file, { force: true });
    throw error;
  }
}
export type Staged = Awaited<ReturnType<typeof stage>>;

function renameWithWindowsRetry(from: string, to: string) {
  const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const lockError = code === "EBUSY" || code === "EPERM" || code === "EACCES";
      if (!lockError || attempt >= 4) {
        if (lockError) {
          fs.copyFileSync(from, to);
          try {
            fs.rmSync(from, { force: true });
          } catch {
            /* Best-effort cleanup if AV still holds the temp file briefly. */
          }
          return;
        }
        throw error;
      }
      sleep(Math.min(60 * 2 ** attempt, 400));
    }
  }
}

export function publish(
  root: string,
  staged: Staged,
  role: LibraryResource["role"],
  name: string,
  mime: string,
): LibraryResource {
  const dest = resourcePath(root, staged.digest);
  if (!safeRelativeName(name)) throw new LibraryValidationError("name", "附件文件名无效。");
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(dest)) renameWithWindowsRetry(staged.file, dest);
  else {
    const stat = fs.lstatSync(dest);
    if (!stat.isFile() || stat.size !== staged.size) throw Error("已有同名附件内容不一致，请检查备份。");
    try {
      fs.rmSync(staged.file, { force: true });
    } catch {
      /* Temp file will be cleaned up later if still transiently locked on Windows. */
    }
  }
  return { role, name: name.normalize("NFC"), digest: staged.digest, size: staged.size, mime };
}

export function sendResource(
  db: LibraryDatabase,
  root: string,
  entryId: string,
  digest: string,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const asset = db.resources.list(entryId).find((item) => item.digest === digest);
  if (!asset) {
    res.writeHead(404);
    res.end();
    return;
  }
  const file = resourcePath(root, digest);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== asset.size) {
    res.writeHead(404);
    res.end();
    return;
  }
  const { size } = asset;
  let start = 0,
    end = size - 1;
  const range = req.headers.range;
  if (range) {
    const parts = /^bytes=(\d*)-(\d*)$/u.exec(range);
    start = parts?.[1] ? Number(parts[1]) : Math.max(0, size - Number(parts?.[2] || 0));
    if (parts?.[1] && parts?.[2]) end = Math.min(size - 1, Number(parts[2]));
    if (!parts || !Number.isSafeInteger(start) || start > end || start >= size) {
      res.writeHead(416, { "content-range": "bytes */" + size });
      res.end();
      return;
    }
    res.setHeader("content-range", "bytes " + start + "-" + end + "/" + size);
  }
  if (asset.role === "source")
    res.setHeader("content-disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(asset.name));
  res.writeHead(range ? 206 : 200, {
    "content-type": asset.role === "source" ? "application/octet-stream" : asset.mime,
    "cache-control": "private, no-store",
    "content-length": end - start + 1,
    "accept-ranges": "bytes",
    "content-security-policy": "default-src 'none'; sandbox",
  });
  const stream = fs.createReadStream(file, { start, end });
  stream.on("error", () => res.destroy()).pipe(res);
  res.on("close", () => stream.destroy());
}

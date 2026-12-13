import { createHash } from "node:crypto";

const step = 4 * 1024 * 1024;

export class BookDownloadError extends Error {}

interface DownloadOptions {
  size?: number;
  maxBytes: number;
  request: (range?: string) => Promise<Response>;
  signal: AbortSignal;
  onProgress?: (read: number, size: number) => void;
}

// The relay exposes an immutable SHA-256 ETag. Only continue a partial
// document if the response is the exact next byte range of the same file.
export async function* bookChunks({ request, size, maxBytes, signal, onProgress }: DownloadOptions) {
  const expected = typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : null;
  if (expected && expected > maxBytes) throw new BookDownloadError("文献超过本机原件大小限制。");
  let read = 0;
  let failures = 0;
  let tag: string | null = null;
  const hash = createHash("sha256");
  do {
    signal.throwIfAborted();
    const base = read;
    const end = expected ? Math.min(base + step, expected) - 1 : null;
    const range = end !== null && (base > 0 || (expected ?? 0) > step) ? `bytes=${base}-${end}` : undefined;
    try {
      const res = await request(range);
      const stop = async (message: string): Promise<never> => {
        await res.body?.cancel().catch(() => {});
        throw new BookDownloadError(message);
      };
      if (!res.ok || !res.body) return await stop(`获取书库原件失败（HTTP ${res.status}）。`);
      const current = res.headers.get("etag");
      if (base && (!tag || tag !== current)) return await stop("原件版本已变化，稍后将重新获取。");
      tag = current;
      const partial = res.status === 206;
      if (
        (partial && (!range || res.headers.get("content-range") !== `bytes ${base}-${end}/${expected}`)) ||
        (!partial && (base !== 0 || res.status !== 200))
      )
        return await stop("书库原件的分段范围不正确。");
      const finish = partial ? end! + 1 : expected;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        signal.throwIfAborted();
        read += chunk.byteLength;
        if (read > maxBytes || (finish !== null && read > finish))
          throw new BookDownloadError("原件大小与目录不符。");
        if (expected) onProgress?.(read, expected);
        hash.update(chunk);
        yield chunk;
      }
      if (finish !== null && read !== finish) throw new Error("Short read");
      if (!partial) break;
      failures = 0;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof BookDownloadError) throw error;
      if ((read && (!tag || !expected)) || read === expected || ++failures > 2) throw error;
    }
  } while (!expected || read < expected);
  if (expected && read !== expected) throw new BookDownloadError("未完整收到书库原件。");
  const digest = /^"([0-9a-f]{64})"$/iu.exec(tag ?? "")?.[1];
  if (digest && hash.digest("hex") !== digest.toLowerCase())
    throw new BookDownloadError("书库原件校验失败，已保留原有资料。");
}

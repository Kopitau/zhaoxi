import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { bookChunks, BookDownloadError } from "./bookDownload.ts";

const bytes = 4 * 1024 * 1024;
const sample = Buffer.alloc(bytes + 18, 42);
const etag = '"' + createHash("sha256").update(sample).digest("hex") + '"';
async function collect(request: (range?: string) => Promise<Response>, size = sample.length) {
  const data = [];
  const signal = new AbortController().signal;
  for await (const part of bookChunks({ size, request, maxBytes: 2 * bytes, signal })) data.push(part);
  return Buffer.concat(data);
}
function rangeResponse(start: number, end: number, tag = etag, actualEnd = end) {
  return new Response(new Uint8Array(sample.subarray(start, actualEnd + 1)), {
    status: 206,
    headers: { etag: tag, "content-range": `bytes ${start}-${end}/${sample.length}` },
  });
}

describe("verified book downloads", () => {
  it("resumes at the next byte after a short read and checks the final content", async () => {
    const request = vi.fn(async (range?: string) => {
      if (range === `bytes=0-${bytes - 1}`) return rangeResponse(0, bytes - 1, etag, 16);
      if (range === `bytes=17-${bytes + 16}`) return rangeResponse(17, bytes + 16);
      expect(range).toBe(`bytes=${bytes + 17}-${bytes + 17}`);
      return rangeResponse(bytes + 17, bytes + 17);
    });
    const out = await collect(request);
    expect(out.equals(sample)).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("refuses a file that changed during the download, wrong offsets or a bad SHA-256", async () => {
    const changed = async (range?: string) =>
      range?.startsWith("bytes=0-")
        ? rangeResponse(0, bytes - 1)
        : rangeResponse(bytes, bytes + 17, '"new"');
    await expect(collect(changed)).rejects.toThrow("版本已变化");
    await expect(collect(async () => rangeResponse(1, bytes - 1))).rejects.toThrow("不正确");
    await expect(
      collect(
        async () => new Response(new Uint8Array(sample), { headers: { etag: '"' + "a".repeat(64) + '"' } }),
      ),
    ).rejects.toThrow("校验失败");
  });
  it("checks the declared limit before downloading and bounds retries on network failure", async () => {
    const fail = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(collect(fail, 3 * bytes)).rejects.toThrow(BookDownloadError);
    expect(fail).not.toHaveBeenCalled();
    await expect(collect(fail)).rejects.toThrow("offline");
    expect(fail).toHaveBeenCalledTimes(3);
  });
});

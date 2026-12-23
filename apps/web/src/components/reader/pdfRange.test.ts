import { afterEach, expect, it, vi } from "vitest";
import { fetchPdfRange, PDF_CHUNK_BYTES, pdfChunkSizeForLength } from "./pdfRange.ts";

afterEach(() => vi.unstubAllGlobals());

function response(range: string, status = 206, body = "abcd") {
  return new Response(body, { status, headers: { "content-range": range } });
}

it("reads only the requested PDF bytes and clamps the last block at EOF", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(response("bytes 0-3/6"))
    .mockResolvedValueOnce(response("bytes 4-5/6", 206, "ef"));
  vi.stubGlobal("fetch", fetcher);
  const { signal } = new AbortController();
  const first = await fetchPdfRange("/local", 0, 4, signal);
  const last = await fetchPdfRange("/local", 4, 8, signal);
  expect([first.length, last.length]).toEqual([6, 6]);
  expect(new TextDecoder().decode(last.bytes)).toBe("ef");
  expect(fetcher.mock.calls.map((call) => call[1].headers.Range)).toEqual(["bytes=0-3", "bytes=4-7"]);
  expect(fetcher.mock.calls[0]![1].signal).toBe(signal);
});

it("accepts a server without range support only for the initial read", async () => {
  vi.stubGlobal("fetch", async () => response("", 200));
  const { signal } = new AbortController();
  expect((await fetchPdfRange("/local", 0, 8, signal)).length).toBe(4);
  await expect(fetchPdfRange("/local", 4, 8, signal, 8)).rejects.toThrow("范围不一致");
});

it.each([
  ["bytes 2-5/8", 206, "abcd", "范围不一致"],
  ["bytes 4-7/12", 206, "abcd", "范围不一致"],
  ["bytes 4-7/8", 206, "a", "完整下载"],
  ["", 206, "abcd", "范围不一致"],
  ["", 503, "", "HTTP 503"],
] as const)(
  "rejects a malformed or failed response %s with HTTP %s",
  async (header, status, body, reason) => {
    vi.stubGlobal("fetch", async () => response(header, status, body));
    await expect(fetchPdfRange("/local", 4, 8, new AbortController().signal, 8)).rejects.toThrow(reason);
  },
);

it("cancels before starting, while waiting, or while consuming the response body", async () => {
  const first = new AbortController();
  first.abort();
  const fetcher = vi.fn(
    (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(fetchPdfRange("/local", 0, 4, first.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(fetcher).not.toHaveBeenCalled();
  const second = new AbortController();
  const pending = fetchPdfRange("/local", 0, 4, second.signal);
  second.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const third = new AbortController();
  vi.stubGlobal("fetch", async () => {
    const reply = response("bytes 0-3/4");
    reply.arrayBuffer = async () => {
      third.abort();
      return new ArrayBuffer(4);
    };
    return reply;
  });
  await expect(fetchPdfRange("/local", 0, 4, third.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("scales chunk size for large PDFs and retries transient Failed to fetch network resets", async () => {
  expect(pdfChunkSizeForLength(4 * 1024 * 1024)).toBe(PDF_CHUNK_BYTES);
  expect(pdfChunkSizeForLength(58 * 1024 * 1024)).toBe(262_144);
  expect(pdfChunkSizeForLength(120 * 1024 * 1024)).toBe(524_288);

  const recovering = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(response("bytes 0-3/8"));
  vi.stubGlobal("fetch", recovering);
  const ok = await fetchPdfRange("/local", 0, 4, new AbortController().signal, 8);
  expect(ok.length).toBe(8);
  expect(recovering).toHaveBeenCalledTimes(2);

  const failing = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", failing);
  await expect(fetchPdfRange("/local", 0, 4, new AbortController().signal, 8)).rejects.toThrow("网络连接失败");
  expect(failing).toHaveBeenCalledTimes(3);

  const http503 = vi.fn().mockResolvedValue(response("", 503, ""));
  vi.stubGlobal("fetch", http503);
  await expect(fetchPdfRange("/local", 0, 4, new AbortController().signal, 8)).rejects.toThrow("HTTP 503");
  expect(http503).toHaveBeenCalledTimes(1);
});

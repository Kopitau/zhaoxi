// PDF.js asks for [begin,end). An HTTP byte range includes its last byte.
export const PDF_CHUNK_BYTES = 65536;

export function pdfChunkSizeForLength(length: number) {
  if (length > 64 * 1024 * 1024) return 524_288;
  if (length > 16 * 1024 * 1024) return 262_144;
  return PDF_CHUNK_BYTES;
}

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithNetworkRetry(
  url: string,
  begin: number,
  end: number,
  signal: AbortSignal,
  lowPriority?: boolean,
) {
  const retryDelays = lowPriority ? [120] : [120, 320];
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await fetch(url, {
        headers: { Range: `bytes=${begin}-${end - 1}` },
        signal,
        ...(lowPriority ? ({ priority: "low" } as RequestInit) : {}),
      });
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      // Retry only transient network-level errors (e.g. keep-alive reset / "Failed to fetch").
      if (error instanceof TypeError && attempt < retryDelays.length) {
        await waitForRetry(retryDelays[attempt++]!, signal);
        continue;
      }
      if (error instanceof TypeError) {
        throw new Error("PDF 分段读取中断（网络连接失败），请点击重试。", { cause: error });
      }
      throw error;
    }
  }
}

export async function fetchPdfRange(
  url: string,
  begin: number,
  end: number,
  signal: AbortSignal,
  total?: number,
  options?: { lowPriority?: boolean },
) {
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(begin) ||
    !Number.isSafeInteger(end) ||
    begin < 0 ||
    end <= begin ||
    (total !== undefined && end > total)
  )
    throw Error("PDF 读取范围无效。");
  const response = await fetchWithNetworkRetry(url, begin, end, signal, options?.lowPriority);
  if (!response.ok) throw Error(`PDF 读取失败（HTTP ${response.status}）。`);
  // Some local preview handlers only implement a full response. Accept it
  // at startup only; later ranges may never be spliced into a different file.
  if (response.status === 200 && begin === 0 && total === undefined) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    signal.throwIfAborted();
    if (!bytes.length) throw Error("PDF 文件为空。");
    return { length: bytes.length, bytes };
  }
  const header = response.headers.get("content-range") ?? "";
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/iu.exec(header);
  const length = Number(match?.[3]);
  const limit = Math.min(end, length);
  if (
    response.status !== 206 ||
    !match ||
    !Number.isSafeInteger(length) ||
    length <= begin ||
    (total !== undefined && length !== total) ||
    Number(match[1]) !== begin ||
    Number(match[2]) !== limit - 1
  )
    throw Error("PDF 分段范围不一致，请重新打开。");
  const bytes = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  if (bytes.length !== limit - begin) throw Error("PDF 分段没有完整下载，请重试。");
  return { length, bytes };
}

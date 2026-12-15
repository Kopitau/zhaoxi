import * as pdfjs from "pdfjs-dist";
import { fetchPdfRange, PDF_CHUNK_BYTES } from "./pdfRange.ts";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

// PDF.js's URL reader can abort an outstanding native stream without observing
// its cancellation promise. Own the local GETs through its public range API so
// every request has a rejection handler before a cover or document can close.
export function localPdf(
  url: string,
  options: {
    cover?: boolean;
    onFailure?: (error: unknown) => void;
  } = {},
) {
  const controller = new AbortController();
  const { signal } = controller;
  let task: ReturnType<typeof pdfjs.getDocument> | undefined;
  let closing: Promise<void> | undefined;
  let ready = false;
  const destroy = (cause?: unknown) => {
    if (closing) return closing;
    controller.abort(cause);
    closing = (task?.destroy() ?? Promise.resolve()).catch((error) => {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        console.warn("PDF worker cleanup failed", error);
    });
    return closing;
  };

  class Ranges extends pdfjs.PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number) {
      if (signal.aborted) return;
      void fetchPdfRange(url, begin, end, signal, this.length)
        .then(({ bytes }) => {
          if (!signal.aborted) this.onDataRange(begin, bytes);
        })
        .catch((error) => {
          if (signal.aborted) return;
          // The public transport has no onDataError. Fail the entire load,
          // including a range requested after the first page was displayed.
          void destroy(error);
          if (ready) options.onFailure?.(error);
        });
    }
    override abort() {
      controller.abort();
    }
  }

  const start = async () => {
    const { bytes, length } = await fetchPdfRange(url, 0, PDF_CHUNK_BYTES, signal);
    signal.throwIfAborted();
    task = pdfjs.getDocument({
      ...(length === bytes.length
        ? { data: bytes }
        : {
            range: new Ranges(length, bytes, true),
            rangeChunkSize: PDF_CHUNK_BYTES,
            disableAutoFetch: true,
            disableStream: true,
          }),
      ...(options.cover ? { maxImageSize: 32_000_000, canvasMaxAreaInBytes: 6 * 1024 * 1024 } : {}),
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      wasmUrl: "/pdfjs/wasm/",
    });
    return task.promise;
  };
  // Termination can happen while the worker is waiting for another range.
  // Ensure the caller (especially the bounded shelf cover queue) is released
  // even if PDF.js never resolves its original loading promise after destroy.
  const interrupted = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const promise = Promise.race([start(), interrupted])
    .then((doc) => {
      signal.throwIfAborted();
      ready = true;
      return doc;
    })
    .catch((error) => {
      void destroy(error);
      throw error;
    });
  return { promise, destroy };
}

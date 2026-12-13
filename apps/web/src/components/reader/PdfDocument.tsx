import * as pdfjs from "pdfjs-dist";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

interface PdfState {
  pdf: pdfjs.PDFDocumentProxy | null;
  ratio: number;
  error: string;
  retry: () => void;
}

const PdfContext = createContext<PdfState | null>(null);

export function usePdfDocument() {
  const value = useContext(PdfContext);
  if (!value) throw new Error("PDF view must be inside a reader.");
  return value;
}

/** Share one worker and one document between the full page, reflow excerpts and zoom dialog. */
export function PdfDocument({ url, children }: { url: string | null; children: ReactNode }) {
  const [pdf, setPdf] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [ratio, setRatio] = useState(1.29);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    setError("");
    setPdf(null);
    const task = pdfjs.getDocument({
      url,
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      wasmUrl: "/pdfjs/wasm/",
    });
    void task.promise
      .then(async (result) => {
        if (cancelled) return;
        const first = await result.getPage(1);
        if (cancelled) return;
        const viewport = first.getViewport({ scale: 1 });
        setRatio(viewport.height / viewport.width);
        setPdf(result);
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [url, attempt]);

  const state = useMemo(
    () => ({ pdf, ratio, error, retry: () => setAttempt((n) => n + 1) }),
    [pdf, ratio, error],
  );
  return <PdfContext.Provider value={state}>{children}</PdfContext.Provider>;
}

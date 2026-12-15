import type * as pdfjs from "pdfjs-dist";
import { localPdf } from "./localPdf.ts";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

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
    const report = (cause: unknown) => {
      if (cancelled) return;
      setPdf(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    };
    const task = localPdf(url, { onFailure: report });
    void task.promise
      .then(async (result) => {
        if (cancelled) return;
        const first = await result.getPage(1);
        if (cancelled) return;
        const viewport = first.getViewport({ scale: 1 });
        setRatio(viewport.height / viewport.width);
        setPdf(result);
      })
      .catch(report);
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

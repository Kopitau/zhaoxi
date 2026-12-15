import { sourcePosition, recoverSourcePosition } from "./sourcePosition.ts";
import { useEffect, useRef, useState } from "react";

import { wagentApi, type DocumentParagraph, type DocumentView } from "../../api.ts";

export type ReadingMode = "pdf_original" | "pdf_split" | "torto_focus";
export type ReadingDepth = "full" | "highlights" | "margins";
export type PaperTheme = "dark" | "sepia" | "light";
export type FlowLanguage = "bilingual" | "translation" | "original";

export interface ReadingPoint {
  readonly page: number;
  readonly anchor: string | null;
  // One stored PDF paragraph may contain a dozen separate bibliography entries.
  readonly reference?: number;
}

export interface ReaderSettings {
  readonly theme: PaperTheme;
  readonly language: FlowLanguage;
  readonly zoom: number;
  readonly font: "serif" | "sans";
  readonly lineSpacing: 1.65 | 1.9 | 2.2;
  readonly dim: boolean;
  readonly bookFlow: "chapter" | "continuous";
  readonly margin: "narrow" | "regular" | "wide";
  readonly resumeChapters: boolean;
}

export function isReadingBody(p: DocumentParagraph) {
  return !p.isAuthor && !p.frontMatter && p.kind !== "heading";
}

// Retain a click target for every source line, including continuations. The
// section label contains the original-language spaces chosen by the reader.
export function pdfTitleParts(paragraphs: readonly DocumentParagraph[]) {
  const first = paragraphs[0];
  if (first?.frontMatter !== "title") return [];
  const parts = [{ paragraph: first, text: first.original }];
  let length = first.original.length;
  for (const paragraph of paragraphs.slice(1, 3)) {
    if (paragraph.frontMatter !== "title-part" || paragraph.physicalPage !== 1) break;
    const text = (first.section?.[length] === " " ? " " : "") + paragraph.original;
    parts.push({ paragraph, text });
    length += text.length;
  }
  return parts;
}

export function isKeyParagraph(p: DocumentParagraph) {
  return isReadingBody(p) && (p.importance >= 2 || p.highlighted || p.marked);
}

export function hasMargin(p: DocumentParagraph) {
  return (
    isReadingBody(p) &&
    Boolean(p.summary || p.explanation || p.points.length || p.note || p.marked || p.highlighted)
  );
}

const sectionNames: Readonly<Record<string, string>> = {
  cover: "封面",
  "title page": "扉页",
  copyright: "版权页",
  "table of contents": "目录",
  contents: "目录",
  preface: "前言",
  index: "索引",
  bibliography: "参考书目",
  abstract: "摘要",
  introduction: "引言",
  background: "背景",
  "related work": "相关工作",
  experiment: "实验",
  experiments: "实验",
  methods: "方法",
  results: "结果",
  discussion: "讨论",
  conclusion: "结论",
  conclusions: "结论",
  references: "参考文献",
  appendix: "附录",
  limitations: "局限性",
  acknowledgments: "致谢",
  "discussion and conclusion": "讨论与结论",
  "discussion and conclusions": "讨论与结论",
};

export function headingTranslation(text: string) {
  const match = /^(\d+(?:\.\d+)*\.?\s+)?(.+)$/u.exec(text.trim());
  const translated = sectionNames[match?.[2]?.toLowerCase() ?? ""];
  return translated ? (match?.[1] ?? "") + translated : text;
}

export function firstReadingPoint(
  doc: Pick<DocumentView, "totalPages" | "physicalPage" | "locationJson" | "paragraphs"> &
    Partial<Pick<DocumentView, "entry" | "sections">>,
): ReadingPoint {
  const page = Math.max(1, Math.min(doc.totalPages, doc.physicalPage || 1));
  if (doc.locationJson) {
    try {
      const location = JSON.parse(doc.locationJson);
      const saved = doc.paragraphs.find((p) => p.physicalPage === page && p.anchor === location?.anchor);
      if (saved) {
        const reference = location.reference;
        return Number.isSafeInteger(reference) && reference > 0 && reference <= 9999
          ? { page, anchor: saved.anchor, reference }
          : { page, anchor: saved.anchor };
      }
      if (location && typeof location === "object") {
        const fallback = recoverSourcePosition(doc, location);
        if (fallback) return fallback;
      }
    } catch {
      // A position saved by a different reader can still be restored by page number.
    }
  }
  const paragraphs = doc.paragraphs.filter((p) => p.physicalPage === page);
  const first = paragraphs.find(isReadingBody) ?? paragraphs[0];
  return { page, anchor: first?.anchor ?? null };
}

const settingsKey = "wagent.reading.settings.v1";

function readSettings(): ReaderSettings {
  let saved: Partial<ReaderSettings> | null;
  try {
    saved = JSON.parse(localStorage.getItem(settingsKey) ?? "{}");
  } catch {
    saved = null;
  }
  const defaultTheme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  return {
    theme:
      saved?.theme === "dark" || saved?.theme === "sepia" || saved?.theme === "light"
        ? saved.theme
        : defaultTheme,
    language:
      saved?.language === "bilingual" || saved?.language === "original" ? saved.language : "translation",
    zoom: typeof saved?.zoom === "number" && saved.zoom >= 70 && saved.zoom <= 200 ? saved.zoom : 100,
    font: saved?.font === "sans" ? "sans" : "serif",
    lineSpacing: saved?.lineSpacing === 1.65 || saved?.lineSpacing === 2.2 ? saved.lineSpacing : 1.9,
    dim: saved?.dim !== false,
    bookFlow: saved?.bookFlow === "continuous" ? "continuous" : "chapter",
    margin: saved?.margin === "wide" || saved?.margin === "narrow" ? saved.margin : "regular",
    resumeChapters: saved?.resumeChapters !== false,
  };
}

export function useReaderSettings(original = false) {
  const [override, setOverride] = useState(original);
  const [settings, setSettings] = useState(readSettings);
  useEffect(() => {
    try {
      localStorage.setItem(settingsKey, JSON.stringify(settings));
    } catch {
      // Use the current session's settings in private browsing.
    }
  }, [settings]);
  return [
    override ? { ...settings, language: "original" as const } : settings,
    (patch: Partial<ReaderSettings>) => {
      if (patch.language) setOverride(false);
      setSettings((value) => ({ ...value, ...patch }));
    },
  ] as const;
}

// Serialize the last write for a document, including quick close / reopen cycles.
const writes = new Map<string, Promise<unknown>>();

export function pendingPosition(id: string) {
  return writes.get(id);
}

export function useRememberPosition(
  doc: DocumentView,
  point: ReadingPoint,
  onError: (message: string) => void,
) {
  const id = doc.entry.id;
  const documentRef = useRef(doc);
  documentRef.current = doc;
  const current = useRef(point);
  const submitted = useRef(point);
  current.current = point;

  useEffect(() => {
    const flush = () => {
      const { page, anchor, reference } = current.current;
      if (
        submitted.current.page === page &&
        submitted.current.anchor === anchor &&
        submitted.current.reference === reference
      )
        return;
      const { paragraphs, totalPages } = documentRef.current;
      const index = paragraphs.findIndex((p) => p.anchor === anchor);
      const portion = index >= 0 ? (index + 1) / paragraphs.length : page / Math.max(1, totalPages);
      const progressPct = Math.min(99, Math.max(0, Math.round(portion * 100)));
      const context = sourcePosition(documentRef.current, page, anchor);
      const previous = submitted.current;
      submitted.current = current.current;
      const write = Promise.resolve(writes.get(id))
        .then(() =>
          wagentApi.saveReadingPosition(
            id,
            page,
            JSON.stringify({ anchor, progressPct, reference, ...context }),
          ),
        )
        .catch(() => {
          if (writes.get(id) === write) {
            submitted.current = previous;
            onError("暂时无法保存阅读进度，请检查本地连接。");
          }
        })
        .finally(() => {
          if (writes.get(id) === write) writes.delete(id);
        });
      writes.set(id, write);
    };
    const timer = window.setInterval(flush, 1250);
    window.addEventListener("pagehide", flush);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [id, onError]);
}

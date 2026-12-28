import { StudyAssignment, useStudyTargets } from "./reader/StudyAssignment.tsx";
import { ScanDialog } from "./reader/ScanDialog.tsx";
import { MediaBar } from "./reader/MediaBar.tsx";
import { indexChapters, useChapterPositions } from "./reader/bookReading.ts";
import { hasDocumentPoint, openReadingPoint, type OpenDocumentTarget } from "./reader/documentNavigation.ts";
import { referenceParagraph } from "./reader/citationTarget.ts";
import { shortcut, setPaperFrame } from "../platform.ts";
import { bookHeadingTails } from "./reader/epubContents.ts";
import { epubTextLabel } from "./reader/epubImages.ts";
import { ArrowLeft, LoaderCircle, X } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";

import { wagentApi, type DocumentParagraph, type DocumentView, type OpenLocation } from "../api.ts";
import "../reader.css";
import type { HandoffPayload } from "./HandoffModal.tsx";
import { LibraryShelf } from "./reader/LibraryShelf.tsx";
import { MarginCardRail } from "./reader/MarginCardRail.tsx";
import { ParagraphActions, type ReaderActions } from "./reader/ParagraphActions.tsx";
import { pdfFormulas } from "./reader/pdfFormulas.ts";
import { pdfTables } from "./reader/pdfTables.ts";
import { PdfDocument } from "./reader/PdfDocument.tsx";
import { PdfSource } from "./reader/PdfSource.tsx";
import { PdfSplitStage } from "./reader/PdfSplitStage.tsx";
import { displayError, ReaderDialog } from "./reader/ReaderDialog.tsx";
import { HIGHLIGHT_PALETTE, MathExpression } from "./reader/RichMathText.tsx";
import { StructureBar } from "./reader/StructureBar.tsx";
import { TortoFlowStage } from "./reader/TortoFlowStage.tsx";
import { WorkbenchSidebar, type Quote, type SidebarTab } from "./reader/WorkbenchSidebar.tsx";
import {
  hasMargin,
  isKeyParagraph,
  isReadingBody,
  pendingPosition,
  useReaderSettings,
  useRememberPosition,
  type ReadingDepth,
  type ReadingMode,
  type ReadingPoint,
} from "./reader/reading.ts";

interface ReaderProps {
  readonly initialLocation?: OpenLocation;
  readonly onMarkdown?: ((doc: DocumentView) => void) | undefined;
  readonly original?: boolean;
  readonly returnLabel?: string;
  readonly preferredProvider?: string;
  readonly onRequestHandoff: (payload: HandoffPayload) => void;
}

interface LibraryProps extends ReaderProps {
  readonly initialEntryId: string | null;
  readonly libraryChangedAt: string | null;
  readonly searchQuery: string;
  readonly onReadingChange?: (reading: boolean) => void;
  readonly onReturn?: () => void;
}

export function DeepReadView({
  initialEntryId,
  initialLocation,
  libraryChangedAt,
  searchQuery,
  onReadingChange,
  onReturn,
  ...readerProps
}: LibraryProps) {
  const [stack, setStack] = useState<OpenDocumentTarget[]>(() =>
    initialEntryId ? [{ id: initialEntryId, fromSync: false, location: initialLocation }] : [],
  );
  const root = useRef<HTMLDivElement>(null);
  const markdownPane = useCallback(() => root.current?.querySelector<HTMLElement>(".md-scroll"), []);
  const current = stack.at(-1);
  const selectedId = current?.id;
  const notify = useRef(onReadingChange);
  notify.current = onReadingChange;
  const requested = JSON.stringify([initialEntryId, initialLocation]);
  const lastRequest = useRef(requested);
  useEffect(() => {
    if (requested === lastRequest.current) return;
    lastRequest.current = requested;
    if (initialEntryId) setStack([{ id: initialEntryId, fromSync: false, location: initialLocation }]);
  }, [requested, initialEntryId, initialLocation]);
  const back = () => {
    if (stack.length > 1) setStack((items) => items.slice(0, -1));
    else if (onReturn) onReturn();
    else setStack([]);
  };
  useLayoutEffect(() => {
    notify.current?.(!!selectedId);
  }, [selectedId]);
  useEffect(() => () => notify.current?.(false), []);

  return (
    <div className="dr-root" ref={root}>
      <LibraryShelf
        visible={!selectedId}
        libraryChangedAt={libraryChangedAt}
        initialQuery={searchQuery}
        onOpen={(id, fromSync = false, location) => setStack([{ id, fromSync, location }])}
      />
      {current && (
        <OpenDocument
          key={JSON.stringify([current.id, current.location, stack.length])}
          id={current.id}
          fromSync={current.fromSync}
          onBack={back}
          markdownPane={markdownPane}
          markdownOffset={current.markdownOffset}
          onNavigate={(id, location) => {
            // Each visit has its own scroll position, even for A → B → A.
            // On return the originating link's position wins over its initial heading.
            const markdownOffset = markdownPane()?.scrollTop;
            setStack((items) => [
              ...items.slice(-49, -1),
              { ...current, location: undefined, markdownOffset },
              { id, fromSync: false, location },
            ]);
          }}
          {...readerProps}
          initialLocation={current.location}
          returnLabel={stack.length > 1 ? "上一份资料" : readerProps.returnLabel}
        />
      )}
    </div>
  );
}

const MarkdownReader = lazy(() => import("./reader/MarkdownReader.tsx"));

function OpenDocument({
  id,
  fromSync,
  onBack,
  onNavigate,
  markdownPane,
  markdownOffset,
  ...props
}: ReaderProps & {
  markdownPane: () => HTMLElement | null | undefined;
  markdownOffset?: number;
  id: string;
  fromSync: boolean;
  onBack: () => void;
  onNavigate: (id: string, location?: OpenLocation) => void;
}) {
  const [doc, setDoc] = useState<DocumentView | null>(null);
  const [error, setError] = useState("");
  const [markdown, setMarkdown] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (!doc || !markdown || restored.current || markdownOffset === undefined) return;
    const frame = requestAnimationFrame(() => {
      const pane = markdownPane();
      if (pane) {
        pane.scrollTop = markdownOffset;
        restored.current = true;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [doc, markdown, markdownPane, markdownOffset]);
  useEffect(() => {
    let active = true;
    const load = async () => {
      setError("");
      await pendingPosition(id);
      if (!active) return;
      try {
        const result = await wagentApi.getDocumentView(id, fromSync);
        if (active) {
          setDoc(result);
          const entry = result.entry;
          setMarkdown(
            !hasDocumentPoint(props.initialLocation) &&
              !result.media &&
              (entry.kind === "note" || (entry.kind === "file" && entry.tags.includes("markdown"))) &&
              !!entry.body &&
              !entry.tags.includes("txt") &&
              (markdownOffset !== undefined ||
                props.initialLocation?.heading !== undefined ||
                entry.tags.includes("markdown") ||
                entry.tags.includes("harness-note") ||
                /^(?:```|~~~|\|.+\||#{1,6} .+\n[^\n])/m.test(entry.body)),
          );
        }
      } catch (cause) {
        if (active) setError(displayError(cause));
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [id, attempt, fromSync, props.initialLocation, markdownOffset]);

  useEffect(() => {
    if (doc) return;
    const exit = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        !document.querySelector("dialog[open], .modal-backdrop")
      )
        onBack();
    };
    window.addEventListener("keydown", exit);
    return () => window.removeEventListener("keydown", exit);
  }, [doc, onBack]);

  if (doc && markdown)
    return (
      <Suspense fallback={<div className="dr-empty">正在排版…</div>}>
        <MarkdownReader
          doc={doc}
          initialHeading={props.initialLocation?.heading}
          onNavigate={onNavigate}
          onBack={onBack}
          returnLabel={props.returnLabel}
          onRead={() => setMarkdown(false)}
          onSaved={setDoc}
        />
      </Suspense>
    );
  if (doc)
    return (
      <PdfDocument url={doc.pdfUrl}>
        <Reader
          initial={doc}
          onMarkdown={
            (doc.entry.kind === "note" ||
              (doc.entry.kind === "file" && doc.entry.tags.includes("markdown"))) &&
            !doc.media &&
            doc.entry.body
              ? (current) => {
                  setDoc(current);
                  setMarkdown(true);
                }
              : undefined
          }
          onBack={onBack}
          {...props}
        />
      </PdfDocument>
    );
  return (
    <div className="dr-empty" role={error ? "alert" : "status"}>
      {error ? (
        <>
          <strong>无法打开文档</strong>
          <span>{error}</span>
          <button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>
            重试
          </button>
        </>
      ) : (
        <>
          <LoaderCircle className="dr-spin" size={22} />
          正在载入文档…
        </>
      )}
      <button className="dr-tool" type="button" onClick={onBack}>
        <ArrowLeft size={15} />
        返回{props.returnLabel || "书库"}
      </button>
    </div>
  );
}

type ParagraphPatch = Partial<
  Pick<DocumentParagraph, "translation" | "note" | "highlighted" | "highlightColor" | "marked">
>;

function ParagraphEditor({
  paragraph,
  isBook,
  onSave,
  onCancel,
}: {
  paragraph: DocumentParagraph;
  isBook: boolean;
  onSave: (patch: ParagraphPatch) => Promise<void>;
  onCancel: () => void;
}) {
  const [translation, setTranslation] = useState(paragraph.translation);
  const [note, setNote] = useState(paragraph.note);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState("");
  const modified = note !== paragraph.note || translation !== paragraph.translation;
  const discard = () => {
    if (modified) setConfirmDiscard(true);
    else onCancel();
  };
  const save = async () => {
    if (!modified || saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave({
        ...(translation !== paragraph.translation ? { translation } : {}),
        ...(note !== paragraph.note ? { note } : {}),
      });
    } catch (cause) {
      setError(displayError(cause));
      setSaving(false);
    }
  };

  return (
    <ReaderDialog
      title={`批注与改译 · 第 ${paragraph.physicalPage} ${isBook ? "节" : "页"}`}
      busy={saving}
      onClose={discard}
    >
      <div className="dr-original-quote">{epubTextLabel(paragraph.original)}</div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
        }}
      >
        <label>
          我的批注
          <textarea
            data-initial-focus
            className="textarea"
            rows={4}
            value={note}
            placeholder="记录问题或自己的理解…"
            disabled={saving}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <label>
          中文译文
          <textarea
            className="textarea"
            rows={5}
            value={translation}
            disabled={saving}
            placeholder="可在这里填写或修订译文"
            onChange={(event) => setTranslation(event.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        {confirmDiscard && modified && <p role="alert">仍有未保存的改动。要舍弃这些改动吗？</p>}
        <footer>
          {confirmDiscard && modified ? (
            <>
              <button
                className="btn"
                type="button"
                disabled={saving}
                onClick={() => setConfirmDiscard(false)}
              >
                继续编辑
              </button>
              <button className="btn dr-destructive" type="button" disabled={saving} onClick={onCancel}>
                舍弃改动
              </button>
            </>
          ) : (
            <button className="btn" type="button" disabled={saving} onClick={discard}>
              取消
            </button>
          )}
          <button
            className="btn btn-primary"
            type="submit"
            disabled={!modified || saving}
            title={`${shortcut("Enter")} 保存`}
          >
            {saving ? "正在保存…" : "保存"}
          </button>
        </footer>
      </form>
    </ReaderDialog>
  );
}

interface SelectionPopup {
  readonly quote: string;
  readonly paragraph: DocumentParagraph;
  readonly x: number;
  readonly y: number;
}

function Reader({
  initial,
  initialLocation,
  onMarkdown,
  original,
  onBack,
  preferredProvider,
  onRequestHandoff,
  returnLabel,
}: ReaderProps & { initial: DocumentView; onBack: () => void }) {
  const [doc, setDoc] = useState(initial);
  const id = doc.entry.id;
  const [settings, changeSettings] = useReaderSettings(original);
  useLayoutEffect(() => {
    setPaperFrame(settings.theme === "dark");
    return () => setPaperFrame(undefined);
  }, [settings.theme]);
  const [mode, setMode] = useState<ReadingMode>(
    doc.hasPdf && doc.pdfUrl && !hasDocumentPoint(initialLocation) ? "pdf_original" : "torto_focus",
  );
  const [depth, setDepth] = useState<ReadingDepth>("full");
  const [point, setPoint] = useState(() => openReadingPoint(initial, initialLocation));
  const [target, setTarget] = useState<ReadingPoint>(() =>
    initial.locationJson || !initial.hasPdf || hasDocumentPoint(initialLocation)
      ? point
      : { ...point, anchor: null },
  );
  const [marginOpen, setMarginOpen] = useState(false);
  const [sidebar, setSidebar] = useState<SidebarTab | null>(null);
  const [lastTab, setLastTab] = useState<SidebarTab>(doc.insights.skim5 ? "skim" : "ask");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [toolbarOpen, setToolbarOpen] = useState(false);
  const [editing, setEditing] = useState<DocumentParagraph | null>(null);
  const [formula, setFormula] = useState<string | null>(null);
  const [source, setSource] = useState<DocumentParagraph | null>(null);
  const [assigning, setAssigning] = useState(false);
  const showStudyContext = returnLabel === "学习" || returnLabel === "资讯";
  const studyTargets = useStudyTargets(id, showStudyContext || assigning || sidebar === "skim");
  const assigned = studyTargets.targets?.filter((t) => t.itemId);
  const currentModule = assigned?.find((t) => t.moduleId === initialLocation?.studyModuleId) ?? assigned?.[0];
  const [scanPage, setScanPage] = useState<number | null>(null);
  const [legacyPage, setLegacyPage] = useState<number | null>(null);
  const [selection, setSelection] = useState<SelectionPopup | null>(null);
  const [sentenceSplit, setSentenceSplit] = useState(false);
  const [dragScroll, setDragScroll] = useState(false);
  const [altPeek, setAltPeek] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [message, setMessage] = useState("");
  const [dismissedError, setDismissedError] = useState("");
  const lastRequest = useRef(0);
  const priorMode = useRef<ReadingMode>(mode);
  const queuedEdit = useRef<Promise<unknown>>(Promise.resolve());
  const [history, setHistory] = useState<ReadingPoint[]>([]);
  const position = useRef(point);
  position.current = point;
  const currentAnchor = useRef(point.anchor);
  currentAnchor.current = point.anchor;

  const paragraphs = doc.paragraphs;
  const headingTails = useMemo(
    () =>
      doc.entry.kind === "epub" && depth === "full" ? bookHeadingTails(doc.sections, paragraphs) : undefined,
    [doc.entry.kind, doc.sections, paragraphs, depth],
  );
  const tables = useMemo(
    () => pdfTables(doc.pdfUrl && depth === "full" ? paragraphs : []),
    [paragraphs, doc.pdfUrl, depth],
  );
  const formulas = useMemo(
    () =>
      doc.pdfUrl && depth === "full"
        ? pdfFormulas(paragraphs, new Set(tables.keys()))
        : new Map<string, never>(),
    [paragraphs, doc.pdfUrl, depth, tables],
  );
  const byAnchor = useMemo(
    () => new Map(paragraphs.map((paragraph) => [paragraph.anchor, paragraph])),
    [paragraphs],
  );
  const active = useMemo(() => {
    const selected = point.anchor ? byAnchor.get(point.anchor) : undefined;
    if (
      !selected ||
      (!selected.isAuthor &&
        !headingTails?.has(selected.anchor) &&
        (mode !== "torto_focus" || selected.kind !== "heading"))
    )
      return selected;
    return (
      paragraphs.find((p) => p.index > selected.index && isReadingBody(p) && !headingTails?.has(p.anchor)) ??
      selected
    );
  }, [mode, point.anchor, byAnchor, paragraphs, headingTails]);
  const marked = useMemo(() => paragraphs.filter((p) => p.marked), [paragraphs]);
  const cards = useMemo(() => paragraphs.filter(hasMargin), [paragraphs]);
  const keys = useMemo(() => paragraphs.filter(isKeyParagraph), [paragraphs]);
  const displayed = depth === "margins" ? cards : depth === "highlights" ? keys : paragraphs;
  const isBook = doc.entry.kind === "epub" && depth === "full";
  function handoff() {
    const paragraph = selection?.paragraph ?? active;
    const raw = selection?.quote || paragraph?.original;
    const text = raw && raw.length > 3000 ? raw.slice(0, 3000) + "…" : raw;
    onRequestHandoff({
      title: doc.entry.title,
      entryId: id,
      prompt: "请协助梳理《" + doc.entry.title + "》的核心方法和证据，并制定复现方案。",
      passage:
        paragraph && text
          ? "第 " +
            paragraph.physicalPage +
            (isBook ? " 节" : " 页") +
            "原文摘录\n" +
            text
              .split("\n")
              .map((line) => "> " + line)
              .join("\n")
          : undefined,
    });
  }
  const chapters = useMemo(() => (isBook ? indexChapters(paragraphs) : null), [isBook, paragraphs]);
  const continuous = isBook && settings.bookFlow === "continuous";
  const resumeChapter = useChapterPositions(doc.entry.kind === "epub" ? id : undefined, point, byAnchor);
  const chapterParagraphs = isBook && !continuous ? (chapters?.byPage.get(point.page) ?? []) : displayed;
  const units = useMemo(
    () =>
      displayed.filter((p) => {
        const table = tables.get(p.anchor);
        const formula = formulas.get(p.anchor);
        return (
          isReadingBody(p) &&
          !headingTails?.has(p.anchor) &&
          (!table || table.primary === p) &&
          (!formula || formula.primary === p)
        );
      }),
    [displayed, tables, formulas, headingTails],
  );
  const busyTranslation = translating || doc.pretranslating;
  const busyAnalysis = analyzing || doc.analyzing;
  const translationError =
    !busyTranslation && doc.translationError !== dismissedError ? doc.translationError : "";
  const showRail = marginOpen && !sidebar && cards.length > 0 && mode !== "pdf_split" && depth === "full";

  useRememberPosition(doc, point, setMessage);

  const refresh = useCallback(async () => {
    const sequence = ++lastRequest.current;
    try {
      const result = await wagentApi.getDocumentView(id);
      if (lastRequest.current === sequence) setDoc(result);
    } catch (cause) {
      if (lastRequest.current === sequence) setMessage(`刷新文档失败，${displayError(cause)}`);
    }
  }, [id]);

  useEffect(() => {
    if (!busyTranslation && !busyAnalysis) return;
    let disposed = false;
    let timer: number;
    const update = async () => {
      await refresh();
      if (!disposed) timer = window.setTimeout(update, 3200);
    };
    timer = window.setTimeout(update, 2400);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [busyTranslation, busyAnalysis, refresh]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(""), 6500);
    return () => window.clearTimeout(timer);
  }, [message]);

  const choosePoint = useCallback((next: ReadingPoint) => {
    setPoint((previous) =>
      previous.anchor === next.anchor && previous.page === next.page && previous.reference === next.reference
        ? previous
        : next,
    );
    setToolbarOpen(false);
  }, []);

  const goTo = useCallback(
    (p: DocumentParagraph) => {
      const next = { page: p.physicalPage, anchor: p.anchor };
      choosePoint(next);
      setTarget(next);
    },
    [choosePoint],
  );

  const returnPoint = () => {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory(history.slice(0, -1));
    choosePoint(previous);
    setDepth("full");
    setTarget(previous);
    setSelection(null);
  };

  const jump = useCallback(
    (page: number, anchor?: string, origin?: DocumentParagraph) => {
      if (!Number.isSafeInteger(page) || page < 1 || page > doc.totalPages) {
        setMessage(`本文共 ${doc.totalPages} ${doc.entry.kind === "epub" ? "节" : "页"}，无法跳转到该位置。`);
        return;
      }
      if (!anchor && doc.entry.kind === "epub" && settings.resumeChapters && page !== position.current.page)
        anchor = resumeChapter(page);
      let exact = anchor && byAnchor.get(anchor);
      if (anchor && !exact) exact = referenceParagraph(page, anchor, doc.references, paragraphs);
      if (anchor && !exact) {
        const matching = anchor.replace(/\s+/gu, " ").trim().slice(0, 64);
        exact = paragraphs.find(
          (p) =>
            p.physicalPage === page &&
            (`${page}:${p.index + 1}` === anchor ||
              (matching.length > 10 && p.original.replace(/\s+/gu, " ").includes(matching))),
        );
      }
      const paragraph =
        exact ||
        paragraphs.find((p) => p.physicalPage === page && isReadingBody(p)) ||
        paragraphs.find((p) => p.physicalPage === page);
      const sourceIndex = anchor && exact ? /^reference:(\d+)$/u.exec(anchor)?.[1] : undefined;
      const reference = sourceIndex ? Number(sourceIndex) : undefined;
      const next: ReadingPoint = { page, anchor: paragraph?.anchor ?? null, reference };
      // A click may occur at the bottom of a page while the passive scroll
      // tracker still points at an earlier paragraph. Return to the actual link.
      const previous = origin
        ? { page: origin.physicalPage, anchor: origin.anchor, reference }
        : position.current;
      if (
        previous.page !== next.page ||
        previous.anchor !== next.anchor ||
        previous.reference !== next.reference
      )
        setHistory((old) => [...old.slice(-49), previous]);
      choosePoint(next);
      setDepth("full");
      setTarget(anchor || mode === "torto_focus" ? next : { page, anchor: null });
      if (window.innerWidth <= 860) {
        setSidebar(null);
        setMarginOpen(false);
      }
    },
    [
      byAnchor,
      choosePoint,
      doc.totalPages,
      doc.entry.kind,
      doc.references,
      mode,
      paragraphs,
      settings.resumeChapters,
      resumeChapter,
    ],
  );

  const switchMode = useCallback(
    (next: ReadingMode) => {
      setDepth("full");
      setMode(next);
      setSidebar(null);
      setMarginOpen(false);
      setToolbarOpen(false);
      setSelection(null);
      setTarget({ ...point });
    },
    [point],
  );

  const filterDepth = (next: ReadingDepth) => {
    if (next === depth) return;
    if (next === "full") {
      switchMode(priorMode.current);
      return;
    }
    if (depth === "full") priorMode.current = mode;
    const list = next === "highlights" ? keys : cards;
    const matching = list.find((p) => p.index >= (active?.index ?? 0)) ?? list[0];
    if (!matching) return;
    setMarginOpen(false);
    setSidebar(null);
    setMode("torto_focus");
    setDepth(next);
    goTo(matching);
  };

  useEffect(() => {
    if (depth === "full" || displayed.some((p) => p.anchor === point.anchor)) return;
    const next = displayed.find((p) => p.index > (active?.index ?? 0)) ?? displayed[0];
    if (next) goTo(next);
    else switchMode(priorMode.current);
  }, [depth, displayed, point.anchor, active, goTo, switchMode]);

  const nextKey = () => {
    const next = keys.find((p) => p.index > (active?.index ?? -1)) ?? keys[0];
    if (next) {
      if (depth === "margins" && !hasMargin(next)) setDepth("highlights");
      goTo(next);
    }
  };

  const step = (offset: number) => {
    const index = (active && tables.get(active.anchor)?.primary.index) ?? active?.index ?? -1;
    const next = offset > 0 ? units.find((p) => p.index > index) : units.findLast((p) => p.index < index);
    if (next) goTo(next);
    else if (!units.length) jump(Math.max(1, Math.min(doc.totalPages, point.page + offset)));
  };

  const save = useCallback(
    (p: DocumentParagraph, patch: ParagraphPatch) => {
      const result = queuedEdit.current.then(async () => {
        await wagentApi.saveParagraphEdit(id, {
          expectedRevision: doc.entry.revision,
          physicalPage: p.physicalPage,
          anchor: p.anchor,
          quote: p.original,
          ...patch,
        });
        await refresh();
      });
      queuedEdit.current = result.catch(() => undefined);
      return result;
    },
    [id, refresh, doc.entry.revision],
  );

  const update = useCallback(
    (p: DocumentParagraph, patch: ParagraphPatch) => {
      setSelection(null);
      void save(p, patch).catch((cause) => setMessage(`保存失败，${displayError(cause)}`));
    },
    [save],
  );

  const openSidebar = useCallback((tab: SidebarTab) => {
    setMarginOpen(false);
    setToolbarOpen(false);
    setLastTab(tab);
    setSidebar(tab);
  }, []);

  const actions = useMemo<ReaderActions>(
    () => ({
      edit: (p) => {
        setSelection(null);
        setToolbarOpen(false);
        setEditing(p);
      },
      highlight: (p, color) =>
        update(p, { highlighted: color !== null, highlightColor: color ?? p.highlightColor }),
      mark: (p) => update(p, { marked: !p.marked }),
      ask: (p, text) => {
        setSelection(null);
        setQuote({ text: text || p.original, anchor: p.anchor, page: p.physicalPage });
        choosePoint({ page: p.physicalPage, anchor: p.anchor });
        openSidebar("ask");
      },
      preview: setFormula,
      source: doc.pdfUrl ? setSource : undefined,
      jump,
    }),
    [choosePoint, jump, openSidebar, update, doc.pdfUrl],
  );

  const toggleToolbar = useCallback((p: DocumentParagraph) => {
    setPoint({ page: p.physicalPage, anchor: p.anchor });
    setToolbarOpen((current) => (p.anchor === currentAnchor.current ? !current : true));
  }, []);

  const toggleSentence = useCallback(() => setSentenceSplit((value) => !value), []);

  const translate = useCallback(async () => {
    if (busyTranslation) return;
    setTranslating(true);
    setDismissedError("");
    setMessage("");
    try {
      const result = await wagentApi.pretranslateEntry(id, preferredProvider);
      setMessage(result.translatedCount ? `已有 ${result.translatedCount} 段译文。` : "没有需要翻译的段落。");
    } catch (cause) {
      setMessage(`翻译失败，${displayError(cause)}`);
    } finally {
      await refresh();
      setTranslating(false);
    }
  }, [busyTranslation, id, preferredProvider, refresh]);

  const analyze = async () => {
    if (busyAnalysis) return;
    setAnalyzing(true);
    setMessage("");
    try {
      const result = await wagentApi.analyzeDeepRead(id, preferredProvider);
      setMessage(`已生成 ${result.analyzedParagraphs} 条边注、${result.quizCount} 道自测题。`);
      if (mode === "pdf_original" && window.innerWidth > 950) setMarginOpen(true);
    } catch (cause) {
      setMessage(`精读失败，${displayError(cause)}`);
    } finally {
      await refresh();
      setAnalyzing(false);
    }
  };

  const selectText = (event: MouseEvent) => {
    const selection = window.getSelection();
    const text = selection?.toString().trim();
    if (!selection?.rangeCount || !text) return;
    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    const element = start instanceof Element ? start : start.parentElement;
    const anchor = element?.closest<HTMLElement>("[data-anchor]")?.dataset.anchor;
    const paragraph = anchor && byAnchor.get(anchor);
    if (!paragraph || paragraph.isAuthor || paragraph.kind === "heading") return;
    const rect = range.getBoundingClientRect();
    setSelection({
      paragraph,
      quote: text,
      x: Math.max(12, Math.min(window.innerWidth - 244, event.clientX - 90)),
      y: rect.top > 116 ? rect.top - 45 : Math.min(window.innerHeight - 48, rect.bottom + 5),
    });
  };

  useEffect(() => {
    if (!selection) return;
    const clear = () => setSelection(null);
    const outside = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest(".dr-selection")) clear();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", clear, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", clear, true);
    };
  }, [selection]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector("dialog[open], .modal-backdrop")
      )
        return;
      const node = event.target as HTMLElement;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "t" &&
        !node.closest("textarea,input,select,[contenteditable=true]")
      ) {
        event.preventDefault();
        handoff();
        return;
      }
      if (event.key === "Escape") {
        if (selection) setSelection(null);
        else if (toolbarOpen) setToolbarOpen(false);
        else if (sidebar) setSidebar(null);
        else if (marginOpen) setMarginOpen(false);
        else if (depth !== "full") filterDepth("full");
        else onBack();
        return;
      }
      if (
        node.closest("textarea,input,select,[contenteditable=true],.dr-flyout,.dr-sidebar") ||
        event.metaKey ||
        event.ctrlKey
      )
        return;
      if (event.key === "Alt") {
        setAltPeek(true);
        return;
      }
      if (event.altKey && event.key === "ArrowLeft" && history.length) {
        event.preventDefault();
        returnPoint();
        return;
      }
      if (event.altKey) return;
      const key = event.key.toLowerCase();
      const interactive = node.closest("a,button,summary,[role=button]");
      if ((key === " " || key === "tab") && interactive) return;
      if (key === "arrowdown" || key === "j") step(1);
      else if (key === "arrowup" || key === "k") step(-1);
      else if (key === "n" && keys.length) nextKey();
      else if (key === "f" && doc.hasPdf && doc.pdfUrl)
        switchMode(mode === "torto_focus" ? "pdf_original" : "torto_focus");
      else if (key === "tab" && active && !event.shiftKey)
        actions.ask(selection?.paragraph ?? active, selection?.quote);
      else if (key === " " && active && active.kind !== "heading") toggleToolbar(active);
      else if (key === "1" && active && active.kind !== "heading" && !event.repeat) {
        const index = active.highlighted
          ? HIGHLIGHT_PALETTE.findIndex((color) => color.id === active.highlightColor) + 1
          : 0;
        actions.highlight(active, HIGHLIGHT_PALETTE[index]?.id ?? null);
      } else if (key === "2" && active && active.kind !== "heading") actions.edit(active);
      else if (key === "3" && active) {
        if (mode !== "torto_focus") switchMode("torto_focus");
        toggleSentence();
      } else if (key === "0" && active) {
        const formula = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)/u.exec(
          active.original,
        );
        if (formula) setFormula(formula.slice(1).find(Boolean) ?? null);
      } else return;
      event.preventDefault();
    };
    const keyup = (event: KeyboardEvent) => {
      if (event.key === "Alt") setAltPeek(false);
    };
    const blur = () => setAltPeek(false);
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", blur);
    };
  });

  return (
    <section
      data-margin={mode === "torto_focus" ? settings.margin : undefined}
      className={`dr-reader-full theme-${settings.theme} font-${settings.font} ${settings.dim ? "dim-neighbors" : ""}`}
      style={{ "--dr-zoom": settings.zoom / 100, "--dr-lines": settings.lineSpacing } as CSSProperties}
    >
      <StructureBar
        onMarkdown={onMarkdown ? () => onMarkdown(doc) : undefined}
        returnLabel={returnLabel}
        doc={doc}
        mode={mode}
        onMode={switchMode}
        settings={settings}
        onSettings={(patch) => {
          if (patch.bookFlow && patch.bookFlow !== settings.bookFlow) setTarget({ ...point });
          changeSettings(patch);
        }}
        chapterProgress={point.anchor ? chapters?.progress.get(point.anchor) : undefined}
        depth={depth}
        onDepth={filterDepth}
        sentenceSplit={sentenceSplit}
        onSentenceSplit={toggleSentence}
        dragScroll={dragScroll}
        onToggleDragScroll={() => setDragScroll((v) => !v)}
        marginOpen={showRail}
        hasCards={!!cards.length}
        onToggleMargin={() => {
          setSidebar(null);
          setMarginOpen(!showRail);
          if (depth !== "full") setDepth("full");
        }}
        sidebarOpen={!!sidebar}
        onToggleSidebar={() => (sidebar ? setSidebar(null) : openSidebar(lastTab))}
        point={point}
        activeParagraph={active}
        keyCount={keys.length}
        muddiestCount={marked.length}
        translating={busyTranslation}
        analyzing={busyAnalysis}
        onBack={onBack}
        onTranslate={translate}
        onAnalyze={analyze}
        onReturnPoint={history.length ? returnPoint : undefined}
        onJump={jump}
        onLegacy={setLegacyPage}
        onStudy={() => setAssigning(true)}
        studyContext={
          showStudyContext && studyTargets.targets
            ? currentModule
              ? [currentModule.subject, currentModule.plan, currentModule.module].join(" › ")
              : "加入学习模块"
            : undefined
        }
        onScan={setScanPage}
        onJumpSection={(section) =>
          jump(
            section.startPage,
            isBook && point.page !== section.startPage
              ? undefined
              : paragraphs[section.startParagraph]?.anchor,
          )
        }
        onJumpFigure={(figure) => {
          const paragraph = paragraphs.find(
            (p) => `${p.physicalPage}:${p.index + 1}` === figure.paragraphKey,
          );
          jump(figure.physicalPage, paragraph?.anchor);
        }}
        onNextKey={nextKey}
        onOpenQuestions={() => openSidebar("quiz")}
        onSendHandoff={handoff}
      />

      {doc.media && (
        <MediaBar
          doc={doc}
          initialSeconds={initialLocation?.seconds}
          onJump={jump}
          activeAnchor={point.anchor}
          onChanged={(next: DocumentView) => {
            lastRequest.current++;
            setDoc(next);
            if (!next.paragraphs.some((p) => p.anchor === point.anchor)) {
              const location = openReadingPoint(next, initialLocation);
              choosePoint(location);
              setTarget(location);
            }
          }}
        />
      )}
      <div className="dr-stage-row" onMouseUp={selectText}>
        {mode !== "torto_focus" && doc.pdfUrl ? (
          <PdfSplitStage
            tables={tables}
            doc={doc}
            split={mode === "pdf_split"}
            zoom={settings.zoom}
            point={point}
            target={target}
            altPeek={altPeek}
            dragScroll={dragScroll}
            onPoint={choosePoint}
            onJumpPage={(page) => jump(page)}
            onReturnPoint={history.length ? returnPoint : undefined}
            onAskQuote={(page, text, anchor) => {
              setSelection(null);
              const targetAnchor = anchor ?? paragraphs.find((p) => p.physicalPage === page)?.anchor ?? "";
              setQuote({ text, anchor: targetAnchor, page });
              choosePoint({ page, anchor: targetAnchor || null });
              openSidebar("ask");
            }}
            actions={actions}
            onTranslate={translate}
            onScan={setScanPage}
            translating={busyTranslation}
          />
        ) : (
          <TortoFlowStage
            tables={tables}
            formulas={formulas}
            doc={doc}
            paragraphs={chapterParagraphs}
            headingTails={headingTails}
            bookChapter={
              isBook
                ? {
                    index: point.page,
                    continuous,
                    total: doc.totalPages,
                    title:
                      doc.sections.find((s) => s.startPage === point.page)?.title ?? `第 ${point.page} 章`,
                    previous: point.page > 1 ? () => jump(point.page - 1) : undefined,
                    next: point.page < doc.totalPages ? () => jump(point.page + 1) : undefined,
                  }
                : undefined
            }
            language={settings.language}
            depth={depth}
            sentenceSplit={sentenceSplit}
            altPeek={altPeek}
            toolbarOpen={toolbarOpen}
            activeAnchor={active?.anchor ?? point.anchor}
            currentPage={point.page}
            dragScroll={dragScroll}
            target={target}
            onPoint={choosePoint}
            onJumpPage={(page) => jump(page)}
            onToggleToolbar={toggleToolbar}
            onToggleSentence={toggleSentence}
            actions={actions}
          />
        )}
        {showRail && (
          <MarginCardRail
            isBook={doc.entry.kind === "epub"}
            cards={cards}
            activeAnchor={active?.anchor ?? point.anchor}
            actions={actions}
            onClose={() => setMarginOpen(false)}
          />
        )}
        <WorkbenchSidebar
          doc={doc}
          currentPage={point.page}
          open={!!sidebar}
          activeTab={sidebar ?? lastTab}
          onChangeTab={openSidebar}
          onClose={() => setSidebar(null)}
          questions={marked}
          quote={quote}
          onClearQuote={() => setQuote(null)}
          preferredProvider={preferredProvider}
          actions={actions}
          onSummarySaved={refresh}
          studyGoals={assigned
            ?.filter((t) => t.goal)
            .sort((a, b) => Number(b === currentModule) - Number(a === currentModule))}
          onStudy={() => setAssigning(true)}
          onGlossaryUpdate={(glossary) => setDoc((current) => ({ ...current, glossary }))}
          onAnalyze={analyze}
          analyzing={busyAnalysis}
        />
      </div>
      {toolbarOpen && active && mode !== "torto_focus" && (
        <div className="dr-pdf-toolbar">
          <ParagraphActions paragraph={active} actions={actions} labels />
        </div>
      )}
      {selection && (
        <div
          className="dr-selection"
          style={{ top: selection.y, left: selection.x }}
          onMouseDown={(event) => event.preventDefault()}
        >
          <ParagraphActions paragraph={selection.paragraph} actions={actions} quote={selection.quote} />
        </div>
      )}
      {(message || translationError) && (
        <div className="dr-toast" role="status">
          <span>{message || translationError}</span>
          {!message && translationError && !translationError.includes("摘录") && (
            <button className="dr-tool" type="button" onClick={translate}>
              重试翻译
            </button>
          )}
          <button
            type="button"
            aria-label="关闭提示"
            className="dr-icon"
            onClick={() => {
              setDismissedError(doc.translationError ?? "");
              setMessage("");
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {editing && (
        <ParagraphEditor
          isBook={doc.entry.kind === "epub"}
          paragraph={editing}
          onCancel={() => setEditing(null)}
          onSave={async (patch) => {
            await save(editing, patch);
            setEditing(null);
          }}
        />
      )}
      {assigning && (
        <StudyAssignment
          entryId={id}
          title={doc.entry.title}
          fromIntel={returnLabel === "资讯"}
          information={studyTargets}
          onClose={() => setAssigning(false)}
          onSaved={() => {
            setAssigning(false);
            setMessage("已加入学习模块。");
          }}
        />
      )}
      {scanPage !== null && (
        <ScanDialog
          doc={doc}
          requested={scanPage}
          onClose={() => {
            setScanPage(null);
            void refresh();
          }}
          onUpdate={(next) => {
            lastRequest.current++;
            setDoc(next);
            const previous = position.current;
            if (
              !next.paragraphs.some((p) => p.anchor === previous.anchor && p.physicalPage === previous.page)
            ) {
              const paragraph = next.paragraphs.find((p) => p.physicalPage === previous.page);
              if (paragraph) choosePoint({ page: previous.page, anchor: paragraph.anchor });
            }
          }}
          onRead={(page) => {
            setScanPage(null);
            setMode("pdf_split");
            jump(page, paragraphs.find((p) => p.physicalPage === page)?.anchor);
          }}
        />
      )}
      {legacyPage !== null && (
        <ReaderDialog title="旧版整页译文" onClose={() => setLegacyPage(null)}>
          <div className="dr-legacy-controls">
            <label>
              页码
              <select value={legacyPage} onChange={(event) => setLegacyPage(Number(event.target.value))}>
                {[...new Set(doc.legacyPageTranslations?.map((item) => item.physicalPage))]
                  .sort((a, b) => a - b)
                  .map((page) => (
                    <option key={page} value={page}>
                      第 {page} 页
                    </option>
                  ))}
              </select>
            </label>
            <button
              type="button"
              className="dr-tool"
              onClick={() => {
                jump(legacyPage);
                setLegacyPage(null);
              }}
            >
              定位到正文
            </button>
          </div>
          <div className="dr-legacy-copy" key={legacyPage}>
            {doc.legacyPageTranslations
              ?.filter((item) => item.physicalPage === legacyPage)
              .map((item) => (
                <section key={item.anchor}>
                  <p>{item.translation}</p>
                  {item.note && <p className="dr-user-note">{item.note}</p>}
                </section>
              ))}
          </div>
        </ReaderDialog>
      )}
      {source && doc.pdfUrl && <PdfSource doc={doc} paragraph={source} onClose={() => setSource(null)} />}
      {formula && (
        <ReaderDialog title="公式预览" onClose={() => setFormula(null)}>
          <div className="dr-equation">
            <MathExpression expression={formula} block />
          </div>
        </ReaderDialog>
      )}
    </section>
  );
}

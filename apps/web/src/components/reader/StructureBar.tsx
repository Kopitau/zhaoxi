import { shortcut, optionKey } from "../../platform.ts";
import { bookVolumes, filterBookSections } from "./epubContents.ts";
import { shortBookTitle } from "./bookLabels.ts";
import { epubTextLabel } from "./epubImages.ts";
import { useOptionalPdfDocument } from "./PdfDocument.tsx";
import { filterPdfOutline, resolvePdfDestination, type PdfOutlineItem } from "./pdfOutline.ts";
import {
  ArrowDown,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FileText,
  Focus,
  GraduationCap,
  Hand,
  HelpCircle,
  Languages,
  List,
  LoaderCircle,
  Minus,
  PanelRight,
  Plus,
  Search,
  ScanText,
  Send,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { DocumentFigure, DocumentParagraph, DocumentSection, DocumentView } from "../../api.ts";
import {
  headingTranslation,
  type ReaderSettings,
  type ReadingDepth,
  type ReadingMode,
  type ReadingPoint,
} from "./reading.ts";

const modeOptions = [
  { id: "pdf_original", title: "PDF 原版", short: "原版", icon: FileText },
  { id: "pdf_split", title: "1:1 对照", short: "对照", icon: Columns2 },
  { id: "torto_focus", title: "专注", short: "专注", icon: Focus },
] as const;

const shortcuts = [
  ["↑  ↓", "前后段落"],
  ["N", "下一重点"],
  ["Tab", "引用提问"],
  ["F", "切换专注"],
  ["空格", "段落操作"],
  ["1", "切换高亮"],
  ["2", "批注与改译"],
  ["3", "逐句对照"],
  [optionKey, "暂看对照"],
  [optionKey + " + ←", "返回上一阅读位置"],
  ["0", "放大公式"],
  [shortcut("F"), "查找文内"],
  [shortcut("Shift+T"), "交给助手"],
  ["Esc", "收起或返回"],
];

type Popover = "settings" | "contents" | "search" | null;

function PageField({
  book,
  page,
  total,
  onJump,
}: {
  book: boolean;
  page: number;
  total: number;
  onJump: (page: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelling = useRef(false);
  const go = () => {
    const value = Number(draft);
    setDraft(null);
    if (!cancelling.current && Number.isSafeInteger(value) && value > 0) onJump(Math.min(total, value));
    cancelling.current = false;
  };
  return (
    <div className="dr-pages">
      <button
        type="button"
        className="dr-icon"
        onClick={() => onJump(page - 1)}
        disabled={page <= 1}
        aria-label={book ? "上一章" : "上一页"}
      >
        <ChevronLeft size={14} />
      </button>
      <input
        inputMode="numeric"
        aria-label={book ? "跳转章节" : "跳转页码"}
        title={book ? "按目录中的位置跳转，序号包含前言和附录" : "跳转页码"}
        value={draft ?? page}
        style={{ width: `${Math.max(2, String(total).length) + 0.85}ch` }}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value.replace(/\D/gu, ""))}
        onBlur={go}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            event.stopPropagation();
            cancelling.current = true;
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
      />
      <span>
        / {total}
        {book ? " 节" : ""}
      </span>
      <button
        type="button"
        className="dr-icon"
        onClick={() => onJump(page + 1)}
        disabled={page >= total}
        aria-label={book ? "下一章" : "下一页"}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

function Choice<T extends string | number>({
  label,
  options,
  value,
  onSelect,
}: {
  label: string;
  options: readonly { id: T; title: ReactNode }[];
  value: T;
  onSelect: (value: T) => void;
}) {
  return (
    <div className="dr-setting">
      <span>{label}</span>
      <div className="dr-segments" role="group" aria-label={label}>
        {options.map((item) => (
          <button
            type="button"
            key={item.id}
            aria-pressed={item.id === value}
            onClick={() => onSelect(item.id)}
          >
            {item.title}
          </button>
        ))}
      </div>
    </div>
  );
}

export function StructureBar({
  doc,
  onMarkdown,
  mode,
  onMode,
  settings,
  onSettings,
  depth,
  onDepth,
  sentenceSplit,
  onSentenceSplit,
  dragScroll,
  onToggleDragScroll,
  returnLabel = "书库",
  marginOpen,
  hasCards,
  onToggleMargin,
  sidebarOpen,
  onToggleSidebar,
  point,
  chapterProgress,
  activeParagraph,
  keyCount,
  muddiestCount,
  translating,
  analyzing,
  onBack,
  onTranslate,
  onAnalyze,
  onReturnPoint,
  onJump,
  onJumpSection,
  onJumpFigure,
  onNextKey,
  onOpenQuestions,
  onSendHandoff,
  onLegacy,
  onScan,
  onStudy,
  studyContext,
}: {
  doc: DocumentView;
  onMarkdown?: (() => void) | undefined;
  returnLabel?: string;
  mode: ReadingMode;
  onMode: (mode: ReadingMode) => void;
  settings: ReaderSettings;
  onSettings: (settings: Partial<ReaderSettings>) => void;
  depth: ReadingDepth;
  onDepth: (depth: ReadingDepth) => void;
  sentenceSplit: boolean;
  onSentenceSplit: () => void;
  dragScroll: boolean;
  onToggleDragScroll: () => void;
  marginOpen: boolean;
  hasCards: boolean;
  onToggleMargin: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  point: ReadingPoint;
  chapterProgress?: { index: number; count: number };
  activeParagraph?: DocumentParagraph;
  keyCount: number;
  muddiestCount: number;
  translating: boolean;
  analyzing: boolean;
  onBack: () => void;
  onTranslate: () => void;
  onAnalyze: () => void;
  onReturnPoint?: (() => void) | undefined;
  onJump: (page: number, anchor?: string) => void;
  onJumpSection: (section: DocumentSection) => void;
  onJumpFigure: (figure: DocumentFigure) => void;
  onNextKey: () => void;
  onOpenQuestions: () => void;
  onSendHandoff: () => void;
  onLegacy: (page: number) => void;
  onScan: (page: number) => void;
  onStudy: () => void;
  studyContext?: string;
}) {
  const [popup, setPopup] = useState<Popover>(null);
  const [find, setFind] = useState("");
  const [sectionSearch, setSectionSearch] = useState("");
  const [outlineTab, setOutlineTab] = useState<"bookmarks" | "sections">("bookmarks");
  const chrome = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const [resultIndex, setResultIndex] = useState(0);
  const toggle = (value: Popover) => setPopup(popup === value ? null : value);
  const hasPdf = doc.hasPdf && !!doc.pdfUrl;
  const pdfDoc = useOptionalPdfDocument();
  const pdfOutline = !doc.entry.kind.includes("epub") && hasPdf ? (pdfDoc?.outline ?? []) : [];
  const showingPdfBookmarks = pdfOutline.length > 0 && outlineTab === "bookmarks";
  const filteredPdfOutline = useMemo(
    () => (showingPdfBookmarks ? filterPdfOutline(pdfOutline, sectionSearch) : []),
    [showingPdfBookmarks, pdfOutline, sectionSearch],
  );
  const openPdfBookmark = (item: PdfOutlineItem) => {
    if (item.page !== null) {
      onJump(item.page);
      setPopup(null);
      return;
    }
    if (pdfDoc?.pdf && item.dest) {
      void resolvePdfDestination(pdfDoc.pdf, item.dest).then((resolved) => {
        if (resolved) onJump(resolved.page);
      });
    }
    setPopup(null);
  };
  const translatable = doc.translatableCount ?? doc.totalParagraphs;
  const previousTranslation = doc.legacyPageTranslations?.find((item) => item.physicalPage === point.page);
  const openLegacy = () => {
    const previous = previousTranslation ?? doc.legacyPageTranslations?.[0];
    if (previous) onLegacy(previous.physicalPage);
    setPopup(null);
  };
  const book = doc.entry.kind === "epub";
  const bookTranslations = useMemo(() => {
    const pages = new Map<number, { translated: number; total: number }>();
    if (book)
      for (const row of doc.paragraphs) {
        if (!row.translatable && !row.translation) continue;
        const counts = pages.get(row.physicalPage) ?? { translated: 0, total: 0 };
        counts.total++;
        if (row.translation) counts.translated++;
        pages.set(row.physicalPage, counts);
      }
    return pages;
  }, [book, doc.paragraphs]);
  const translatedHere = bookTranslations.get(point.page);
  const sectionList = useMemo(
    () =>
      doc.sections.filter(
        (section) =>
          book ||
          doc.sections.length === 1 ||
          (section.title.trim().toLowerCase() !== doc.entry.title.trim().toLowerCase() &&
            !(section.startParagraph === 0 && section.title.length > 24 && !/^\d/u.test(section.title))),
      ),
    [doc.sections, doc.entry.title, book],
  );
  const volumes = useMemo(() => bookVolumes(book ? sectionList : []), [sectionList, book]);
  const [outlineFocus, setOutlineFocus] = useState<string | null>(null);
  const sectionQuery = sectionSearch.toLowerCase().trim();
  const filteredSections = sectionQuery
    ? book
      ? filterBookSections(sectionList, sectionQuery, point.page, volumes)
      : sectionList.filter(
          (s) =>
            s.title.toLowerCase().includes(sectionQuery) ||
            headingTranslation(s.title).toLowerCase().includes(sectionQuery) ||
            String(s.startPage) === sectionQuery,
        )
    : sectionList;
  const currentSection =
    sectionList.findLast((section) => {
      if (point.page !== section.startPage) return point.page > section.startPage;
      return !activeParagraph || section.startParagraph <= activeParagraph.index;
    }) ?? sectionList[0];

  useEffect(() => {
    const active = outline.current?.querySelector<HTMLElement>('[aria-current="location"]');
    if (active && outline.current) {
      const container = outline.current;
      const area = container.getBoundingClientRect();
      const item = active.getBoundingClientRect();
      if (item.right > area.right || item.left < area.left) {
        container.scrollLeft += item.left - area.left - (area.width - item.width) / 2;
      }
    }
  }, [currentSection?.id]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open], .modal-backdrop")) return;
      if (event.key === "Escape" && popup) {
        event.stopPropagation();
        event.preventDefault();
        setPopup(null);
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setPopup("search");
        findInput.current?.select();
      }
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!target.closest(".dr-flyout,[data-dr-trigger]")) setPopup(null);
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("pointerdown", outside);
    };
  }, [popup]);

  useEffect(() => {
    if (popup === "search") findInput.current?.select();
    if (popup !== "contents") setSectionSearch("");
    if (popup === "contents")
      chrome.current
        ?.querySelector<HTMLElement>(".dr-contents [aria-current]")
        ?.scrollIntoView({ block: "nearest" });
  }, [popup]);

  const matches = useMemo(() => {
    const text = find.trim().toLowerCase();
    if (!text) return [];
    return doc.paragraphs.flatMap((paragraph) => {
      for (const value of [paragraph.translation, epubTextLabel(paragraph.original), paragraph.note]) {
        const index = value.toLowerCase().indexOf(text);
        if (index >= 0) {
          return [
            {
              paragraph,
              before: value.slice(Math.max(0, index - 18), index),
              match: value.slice(index, index + text.length),
              after: value.slice(index + text.length, index + text.length + 50),
            },
          ];
        }
      }
      return [];
    });
  }, [find, doc.paragraphs]);

  const visit = (index: number, close: boolean) => {
    if (!matches.length) return;
    const next = (index + matches.length) % matches.length;
    const { paragraph } = matches[next]!;
    setResultIndex(next);
    onJump(paragraph.physicalPage, paragraph.anchor);
    if (close) setPopup(null);
  };

  const resultStart = Math.floor(Math.max(0, Math.min(matches.length - 1, resultIndex)) / 100) * 100;
  useEffect(() => {
    if (popup === "search")
      chrome.current
        ?.querySelector<HTMLElement>(`[data-result="${resultIndex}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [popup, resultIndex, find]);
  const openSection = (section: DocumentSection) => {
    onJumpSection(section);
    setPopup(null);
  };
  const progress =
    !book && doc.totalPages > 1
      ? point.page / doc.totalPages
      : ((activeParagraph?.index ?? 0) + 1) / Math.max(1, doc.totalParagraphs);
  return (
    <div className="dr-zchrome" ref={chrome}>
      <div className="dr-zrow1" data-tauri-drag-region="deep">
        <button
          className="dr-tool dr-back"
          type="button"
          title={`返回${returnLabel} (Esc)`}
          aria-label={`返回${returnLabel}`}
          onClick={onBack}
        >
          <ArrowLeft size={16} />
          <span>{returnLabel}</span>
        </button>
        <span className="dr-zdivider" />
        {studyContext && (
          <button className="dr-tool dr-study-path" type="button" title={studyContext} onClick={onStudy}>
            <GraduationCap size={14} />
            <span>{studyContext}</span>
          </button>
        )}
        <strong className="dr-ztitle" title={doc.entry.title}>
          {book ? shortBookTitle(doc.entry.title) : doc.entry.title}
        </strong>
        {onMarkdown && (
          <button className="dr-tool" onClick={onMarkdown}>
            Markdown 原版
          </button>
        )}
        <PageField book={book} page={point.page} total={doc.totalPages} onJump={onJump} />
        {hasPdf && (
          <div className="dr-segments dr-modes" role="group" aria-label="阅读模式">
            {modeOptions.map((option) => (
              <button
                type="button"
                key={option.id}
                title={option.title}
                aria-label={option.title}
                aria-pressed={mode === option.id}
                onClick={(event) => {
                  if (event.detail) event.currentTarget.blur();
                  onMode(option.id);
                }}
              >
                <option.icon size={14} />
                <span>{option.title}</span>
                <span className="dr-short-label">{option.short}</span>
              </button>
            ))}
          </div>
        )}
        <button
          className="dr-tool dr-analyze"
          title="生成全文速读、页边卡片与自测题"
          aria-label="AI 精读"
          type="button"
          disabled={analyzing || !doc.paragraphs.length}
          onClick={onAnalyze}
        >
          {analyzing ? <LoaderCircle size={14} className="dr-spin" /> : <Sparkles size={14} />}
          <span>{analyzing ? "精读中" : "AI 精读"}</span>
        </button>
        <button
          type="button"
          className="dr-icon dr-drag-toggle"
          aria-pressed={dragScroll}
          aria-label="鼠标拖拽滚动"
          title={
            dragScroll
              ? "已锁定全局拖拽（点击恢复水平划词）"
              : "锁定任意方向拖拽（页面默认支持直接上下拖动，水平拖动可划词）"
          }
          onClick={onToggleDragScroll}
        >
          <Hand size={15} />
        </button>
        <button
          type="button"
          className="dr-icon"
          data-dr-trigger
          aria-expanded={popup === "search"}
          aria-label="文内查找"
          title={`查找原文、译文或笔记 (${shortcut("F")})`}
          onClick={() => toggle("search")}
        >
          <Search size={15} />
        </button>
        <button
          type="button"
          className="dr-tool dr-settings-trigger"
          data-dr-trigger
          aria-label="阅读设置与功能"
          title="阅读设置与功能"
          aria-expanded={popup === "settings"}
          onClick={() => toggle("settings")}
        >
          <SlidersHorizontal size={14} />
          <span>功能</span>
          <ChevronDown size={12} />
        </button>
        <button
          type="button"
          className="dr-tool dr-panel-trigger"
          title="速读、问题、图表、问答与术语"
          aria-label="工作台"
          aria-pressed={sidebarOpen}
          onClick={onToggleSidebar}
        >
          <PanelRight size={15} />
          <span>工作台</span>
        </button>
      </div>

      <div className="dr-zrow2">
        {onReturnPoint && (
          <button
            type="button"
            className="dr-tool"
            aria-label="返回上一阅读位置"
            title="返回上一阅读位置 (Alt + ←)"
            onClick={onReturnPoint}
          >
            <ArrowLeft size={15} />
          </button>
        )}
        <button
          type="button"
          className="dr-tool dr-toc-button"
          data-dr-trigger
          aria-label="目录与图表"
          aria-expanded={popup === "contents"}
          onClick={() => toggle("contents")}
          title="目录与图表"
        >
          <List size={15} />
          <span>目录</span>
        </button>
        <div
          ref={outline}
          className="dr-zsections"
          role="toolbar"
          aria-label="章节快捷导航"
          aria-orientation="horizontal"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setOutlineFocus(null);
          }}
          onKeyDown={(event) => {
            if (event.altKey || event.metaKey || event.ctrlKey) return;
            const row = event.currentTarget;
            const buttons = Array.from(row.querySelectorAll("button"));
            const here = buttons.indexOf(event.target as HTMLButtonElement);
            if (here < 0) return;
            let next = here;
            if (event.key === "ArrowLeft" || event.key === "ArrowUp") next--;
            else if (event.key === "ArrowRight" || event.key === "ArrowDown") next++;
            else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = buttons.length - 1;
            else return;
            event.stopPropagation();
            event.preventDefault();
            const target = buttons[Math.max(0, Math.min(next, buttons.length - 1))]!;
            target.focus({ preventScroll: true });
            target.scrollIntoView({ block: "nearest", inline: "nearest" });
          }}
        >
          {sectionList.map((section) => (
            <button
              type="button"
              key={section.id}
              tabIndex={(outlineFocus ?? currentSection?.id) === section.id ? 0 : -1}
              onFocus={() => setOutlineFocus(section.id)}
              aria-current={currentSection?.id === section.id ? "location" : undefined}
              title={`${section.title} · 第 ${section.startPage} ${book ? "节" : "页"}`}
              onClick={() => onJumpSection(section)}
            >
              {headingTranslation(section.title)}
            </button>
          ))}
          {!sectionList.length && <span>约 {doc.estimatedMinutes} 分钟</span>}
        </div>
        {book && chapterProgress && (
          <button
            type="button"
            className="dr-tool dr-chapter-progress"
            aria-label={`${chapterProgress.index}/${chapterProgress.count} 段，返回章首`}
            title="回到本章开头"
            onClick={() =>
              onJump(point.page, doc.paragraphs.find((row) => row.physicalPage === point.page)?.anchor)
            }
          >
            {chapterProgress.index}/{chapterProgress.count} 段
          </button>
        )}
        {previousTranslation && (
          <button type="button" className="dr-tool dr-legacy-button" onClick={openLegacy}>
            旧版整页译文
          </button>
        )}
        {translating && (
          <span className="dr-translation-state" role="status">
            翻译中 {doc.translatedCount}/{translatable}
          </span>
        )}
        <div className="dr-depth" role="group" aria-label="阅读范围">
          <button type="button" aria-pressed={depth === "full"} onClick={() => onDepth("full")}>
            全文
          </button>
          <button
            type="button"
            aria-pressed={depth === "highlights"}
            disabled={!keyCount}
            title={keyCount ? "仅看重点、高亮与待弄懂段落" : "高亮段落或运行 AI 精读后可用"}
            onClick={() => onDepth("highlights")}
          >
            重点
          </button>
          <button
            type="button"
            aria-pressed={depth === "margins"}
            disabled={!hasCards}
            title={hasCards ? "仅看精要与批注" : "添加批注或运行 AI 精读后可用"}
            onClick={() => onDepth("margins")}
          >
            边注
          </button>
        </div>
        <button
          className="dr-tool dr-next-key"
          type="button"
          aria-label="下一个重点"
          disabled={!keyCount}
          title="下一个重点 (N)"
          onClick={onNextKey}
        >
          <span>下一个重点</span>
          <ArrowDown size={13} />
        </button>
        {muddiestCount > 0 && (
          <button className="dr-tool dr-questions" type="button" title="待弄懂清单" onClick={onOpenQuestions}>
            <HelpCircle size={13} />
            {muddiestCount}
          </button>
        )}
        <span className="dr-rule" style={{ width: `${Math.min(100, progress * 100)}%` }} />
      </div>

      {popup === "contents" && (
        <section className="dr-flyout dr-contents" aria-label="内容导航">
          <header>
            目录{" "}
            <span>
              {showingPdfBookmarks
                ? `${pdfOutline.length} 条书签`
                : book
                  ? `共 ${doc.totalPages} 项`
                  : `约 ${doc.estimatedMinutes} 分钟`}
            </span>
          </header>
          {pdfOutline.length > 0 && sectionList.length > 0 && (
            <div className="dr-outline-tabs" role="tablist" aria-label="目录来源">
              <button
                type="button"
                role="tab"
                aria-selected={outlineTab === "bookmarks"}
                onClick={() => setOutlineTab("bookmarks")}
              >
                PDF 书签 ({pdfOutline.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={outlineTab === "sections"}
                onClick={() => setOutlineTab("sections")}
              >
                提取章节 ({sectionList.length})
              </button>
            </div>
          )}
          {(showingPdfBookmarks ? pdfOutline.length >= 10 : sectionList.length >= 10) && (
            <div className="dr-section-search">
              <label className="dr-find-field">
                <Search size={14} />
                <input
                  type="search"
                  aria-label="筛选目录"
                  placeholder={book ? "按章节名或章号查找" : "按标题或页码查找"}
                  value={sectionSearch}
                  onChange={(e) => {
                    setSectionSearch(e.target.value);
                    e.target.closest(".dr-contents")?.scrollTo({ top: 0 });
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing || !sectionQuery) return;
                    if (showingPdfBookmarks) {
                      const first = filteredPdfOutline[0];
                      if (first) {
                        e.preventDefault();
                        openPdfBookmark(first);
                      }
                      return;
                    }
                    const first = book
                      ? filteredSections[0]
                      : (filteredSections.find((s) => String(s.startPage) === sectionQuery) ??
                        filteredSections[0]);
                    if (first) {
                      e.preventDefault();
                      openSection(first);
                    }
                  }}
                />
              </label>
            </div>
          )}
          {showingPdfBookmarks ? (
            <>
              {sectionQuery && !filteredPdfOutline.length && <p role="status">没有匹配的书签。</p>}
              {filteredPdfOutline.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className="dr-outline-item"
                  style={{ paddingLeft: `${12 + Math.min(item.level, 5) * 14}px` }}
                  aria-current={item.page === point.page ? "location" : undefined}
                  onClick={() => openPdfBookmark(item)}
                >
                  <span>{item.title}</span>
                  <span>{item.page ?? ""}</span>
                </button>
              ))}
            </>
          ) : (
            <>
              {sectionQuery && !filteredSections.length && <p role="status">没有匹配的章节。</p>}
              {sectionList.length === 0 && <p>这篇文档没有章节标题，可通过页码或文内查找定位。</p>}
              {filteredSections.map((section) => (
                <button
                  type="button"
                  key={section.id}
                  aria-current={currentSection?.id === section.id ? "location" : undefined}
                  onClick={() => openSection(section)}
                >
                  <span>
                    {sectionQuery && volumes.has(section.startPage) && (
                      <span className="dr-contents-volume">第 {volumes.get(section.startPage)} 卷 · </span>
                    )}
                    {headingTranslation(section.title)}
                    {bookTranslations.has(section.startPage) && (
                      <small className="dr-book-translation">
                        已译 {bookTranslations.get(section.startPage)!.translated}/
                        {bookTranslations.get(section.startPage)!.total} 段
                      </small>
                    )}
                  </span>
                  <span>{section.startPage}</span>
                </button>
              ))}
            </>
          )}
          {!sectionQuery && doc.figures.length > 0 && (
            <header>
              图表 <span>{doc.figures.length}</span>
            </header>
          )}
          {!sectionQuery &&
            doc.figures.map((figure) => (
              <button
                type="button"
                key={figure.id}
                title={figure.caption}
                onClick={() => {
                  onJumpFigure(figure);
                  setPopup(null);
                }}
              >
                <span>{figure.caption || figure.label}</span>
                <span>{figure.physicalPage}</span>
              </button>
            ))}
        </section>
      )}

      {popup === "search" && (
        <section className="dr-flyout dr-find" aria-label="查找结果">
          <div className="dr-find-header">
            <div className="dr-find-top">
              <label className="dr-find-field">
                <Search size={15} />
                <input
                  ref={findInput}
                  type="search"
                  value={find}
                  aria-label="查找原文、译文或笔记"
                  placeholder="查找原文、译文或笔记"
                  onChange={(e) => {
                    setFind(e.target.value);
                    setResultIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      visit(resultIndex, true);
                    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      visit(resultIndex + (e.key === "ArrowDown" ? 1 : -1), false);
                    }
                  }}
                />
              </label>
              <button className="dr-icon" type="button" onClick={() => setPopup(null)} aria-label="关闭查找">
                <X size={16} />
              </button>
            </div>
            {find.trim() && (
              <p role="status">{matches.length ? `找到 ${matches.length} 个匹配段落` : "未找到匹配段落"}</p>
            )}
            {matches.length > 100 && (
              <div className="dr-result-pages">
                <button
                  type="button"
                  className="dr-tool"
                  disabled={!resultStart}
                  onClick={() => visit(resultStart - 100, false)}
                >
                  <ChevronLeft size={14} />
                  上一组
                </button>
                <span>
                  {resultStart + 1}–{Math.min(resultStart + 100, matches.length)}
                </span>
                <button
                  type="button"
                  className="dr-tool"
                  disabled={resultStart + 100 >= matches.length}
                  onClick={() => visit(resultStart + 100, false)}
                >
                  下一组
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
          </div>
          {matches.slice(resultStart, resultStart + 100).map((item, relative) => {
            const index = resultStart + relative;
            return (
              <button
                key={item.paragraph.anchor}
                type="button"
                data-result={index}
                aria-current={index === resultIndex ? "location" : undefined}
                onClick={() => visit(index, true)}
              >
                <span>
                  {item.before}
                  <mark>{item.match}</mark>
                  {item.after}
                </span>
                <span>
                  第 {item.paragraph.physicalPage} {book ? "节" : "页"}
                </span>
              </button>
            );
          })}
        </section>
      )}

      {popup === "settings" && (
        <section className="dr-flyout dr-settings" aria-label="阅读设置">
          <Choice<ReaderSettings["theme"]>
            label="纸张"
            value={settings.theme}
            onSelect={(theme) => onSettings({ theme })}
            options={[
              { id: "light", title: "白纸" },
              { id: "sepia", title: "暖纸" },
              { id: "dark", title: "深墨" },
            ]}
          />
          <div className="dr-setting">
            <span>{mode === "torto_focus" ? "字号" : "缩放"}</span>
            <div className="dr-zoom">
              <button
                className="dr-icon"
                type="button"
                disabled={settings.zoom <= 70}
                aria-label="缩小"
                onClick={() => onSettings({ zoom: settings.zoom - 10 })}
              >
                <Minus size={15} />
              </button>
              <button type="button" title="恢复默认比例" onClick={() => onSettings({ zoom: 100 })}>
                {settings.zoom}%
              </button>
              <button
                className="dr-icon"
                type="button"
                disabled={settings.zoom >= 200}
                aria-label="放大"
                onClick={() => onSettings({ zoom: settings.zoom + 10 })}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>
          {mode === "torto_focus" && (
            <Choice<ReaderSettings["language"]>
              label="语言"
              value={settings.language}
              onSelect={(language) => onSettings({ language })}
              options={[
                { id: "translation", title: "中文" },
                { id: "bilingual", title: "双语" },
                { id: "original", title: "原文" },
              ]}
            />
          )}
          {mode === "torto_focus" && (
            <Choice<ReaderSettings["margin"]>
              label="页边距"
              value={settings.margin}
              onSelect={(margin) => onSettings({ margin })}
              options={[
                { id: "narrow", title: "窄" },
                { id: "regular", title: "适中" },
                { id: "wide", title: "宽" },
              ]}
            />
          )}
          {book && mode === "torto_focus" && (
            <>
              <Choice<ReaderSettings["bookFlow"]>
                label="章节显示"
                value={settings.bookFlow}
                onSelect={(bookFlow) => onSettings({ bookFlow })}
                options={[
                  { id: "chapter", title: "按章" },
                  { id: "continuous", title: "连续" },
                ]}
              />
              <button
                type="button"
                className="dr-command"
                aria-pressed={settings.resumeChapters}
                onClick={() => onSettings({ resumeChapters: !settings.resumeChapters })}
              >
                从各章上次位置续读 {settings.resumeChapters && <Check size={15} />}
              </button>
            </>
          )}
          {mode !== "pdf_original" && (
            <>
              <Choice<ReaderSettings["font"]>
                label="字体"
                value={settings.font}
                onSelect={(font) => onSettings({ font })}
                options={[
                  { id: "serif", title: "衬线" },
                  { id: "sans", title: "无衬线" },
                ]}
              />
              <Choice<ReaderSettings["lineSpacing"]>
                label="行距"
                value={settings.lineSpacing}
                onSelect={(lineSpacing) => onSettings({ lineSpacing })}
                options={[
                  { id: 1.65, title: "紧凑" },
                  { id: 1.9, title: "适中" },
                  { id: 2.2, title: "宽松" },
                ]}
              />
            </>
          )}
          {mode === "torto_focus" && (
            <>
              <button
                className="dr-command"
                type="button"
                aria-pressed={settings.dim}
                onClick={() => onSettings({ dim: !settings.dim })}
              >
                淡化周围段落 {settings.dim && <Check size={15} />}
              </button>
              <button
                className="dr-command"
                type="button"
                aria-pressed={sentenceSplit}
                onClick={onSentenceSplit}
              >
                当前段落逐句对照 {sentenceSplit && <Check size={15} />}
              </button>
            </>
          )}
          <button
            type="button"
            className="dr-command"
            aria-pressed={dragScroll}
            onClick={() => {
              onToggleDragScroll();
              setPopup(null);
            }}
          >
            <Hand size={15} />
            鼠标拖拽滚动 {dragScroll && <Check size={15} />}
          </button>
          {hasCards && mode !== "pdf_split" && (
            <button
              type="button"
              className="dr-command"
              aria-pressed={marginOpen}
              onClick={() => {
                onToggleMargin();
                setPopup(null);
              }}
            >
              页边卡片 {marginOpen && <Check size={15} />}
            </button>
          )}
          <hr />
          <button
            type="button"
            className="dr-command"
            disabled={translating || !doc.paragraphs.length}
            onClick={() => {
              onTranslate();
              setPopup(null);
            }}
          >
            <Languages size={15} />
            {translating ? "翻译中" : "翻译全文"}
            <small>
              {doc.translatedCount} / {translatable} 段
            </small>
          </button>
          {book && translatable > 0 && (
            <div className="dr-book-translation-summary">
              <progress aria-label="全书翻译进度" max={translatable} value={doc.translatedCount} />
              <span>
                全书已译 {doc.translatedCount}/{translatable} 段
              </span>
              {translatedHere && (
                <span>
                  本节已译 {translatedHere.translated}/{translatedHere.total} 段
                </span>
              )}
            </div>
          )}
          {hasPdf && !!doc.scanPages?.length && (
            <button
              type="button"
              className="dr-command"
              onClick={() => {
                onScan(doc.scanPages?.includes(point.page) ? point.page : doc.scanPages![0]!);
                setPopup(null);
              }}
            >
              <ScanText size={15} />
              识别扫描页
              <small>{doc.scanPages.length} 页待识别</small>
            </button>
          )}
          {!!doc.legacyPageTranslations?.length && (
            <button type="button" className="dr-command" onClick={openLegacy}>
              <BookOpen size={14} />
              旧版整页译文
            </button>
          )}
          {!!doc.truncatedPages && (
            <p className="dr-muted">有 {doc.truncatedPages} 页文字未完整提取，请对照源文档阅读。</p>
          )}
          <button
            type="button"
            className="dr-command"
            onClick={() => {
              setPopup(null);
              onStudy();
            }}
          >
            <GraduationCap size={15} />
            加入学习模块
          </button>
          <button
            className="dr-command"
            type="button"
            onClick={() => {
              onSendHandoff();
              setPopup(null);
            }}
          >
            <Send size={14} />
            发送给编程助手
          </button>
          <details>
            <summary>
              <BookOpen size={14} />
              阅读快捷键
              <ChevronDown size={13} />
            </summary>
            <div className="dr-shortcuts">
              {shortcuts.map(([key, title]) => (
                <span key={key}>
                  <kbd>{key}</kbd>
                  {title}
                </span>
              ))}
            </div>
          </details>
        </section>
      )}
    </div>
  );
}

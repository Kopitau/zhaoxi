import { BookProse } from "./BookProse.tsx";
import { bookLabelMatches } from "./bookReading.ts";
import { citedReferences, referenceTarget } from "./citationTarget.ts";
import { useBookLinks } from "./useBookLinks.ts";
import type { ContentsLine } from "./epubContents.ts";
import { followsIllustration } from "./epubImages.ts";
import { AuthorLine } from "./AuthorLine.tsx";
import { epubProse } from "./epubProse.ts";
import { ChevronLeft, ChevronRight, Ellipsis, SplitSquareVertical } from "lucide-react";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";

import type { DocumentParagraph, DocumentView } from "../../api.ts";
import { epubTextLabel } from "./epubImages.ts";
import { illustratedText, IllustrationDialog, type PreviewImage } from "./EpubIllustration.tsx";
import { useReadingWindow } from "./useReadingWindow.ts";
import { usePdfDocument } from "./PdfDocument.tsx";
import type { PdfFormulaGroup } from "./pdfFormulas.ts";
import { detectPageVectorTables } from "./pdfPageRegions.ts";
import type { PdfTable } from "./pdfTables.ts";
import { PageScrubber } from "./PageScrubber.tsx";
import { sourceLabel, SourceText } from "./PdfSource.tsx";
import { ParagraphActions, type ReaderActions } from "./ParagraphActions.tsx";
import { getHighlightSpec, RichMathText, TableCitations, splitIntoSentences } from "./RichMathText.tsx";
import { useDragScroll } from "./useDragScroll.ts";
import {
  headingTranslation,
  pdfTitleParts,
  type FlowLanguage,
  type ReadingDepth,
  type ReadingPoint,
} from "./reading.ts";

const LIST_ITEM_RE = /^(?:[-•·◦▪▸➤*]|\d+[.)、]|[（(]\d+[)）]|[①-⑳])\s*\S/u;

function isCompactListItem(p: DocumentParagraph): boolean {
  const text = p.original.trim();
  return p.kind === "paragraph" && text.length <= 220 && LIST_ITEM_RE.test(text);
}

interface FlowUnitProps {
  epubId?: string;
  nextParagraph?: string;
  contents?: readonly ContentsLine[];
  isCaption?: boolean;
  isListItem?: boolean;
  onImageResize: () => void;
  onPreview: (image: PreviewImage) => void;
  table?: PdfTable;
  formula?: PdfFormulaGroup;
  beforeText?: string;
  afterText?: string;
  showFigureCrop?: boolean;
  paragraph: DocumentParagraph;
  references: DocumentView["references"];
  figures: DocumentView["figures"];
  active: boolean;
  language: FlowLanguage;
  marginsOnly: boolean;
  sentenceSplit: boolean;
  toolbarOpen: boolean;
  actions: ReaderActions;
  onSelect: (paragraph: DocumentParagraph) => void;
  onToggleToolbar: (paragraph: DocumentParagraph) => void;
  onToggleSentence: () => void;
}

const FlowUnit = memo(function FlowUnit({
  paragraph: p,
  nextParagraph,
  contents,
  isCaption,
  isListItem,
  epubId,
  onPreview,
  onImageResize,
  table,
  formula,
  beforeText,
  afterText,
  showFigureCrop,
  references,
  figures,
  active,
  language,
  marginsOnly,
  sentenceSplit,
  toolbarOpen,
  actions,
  onSelect,
  onToggleToolbar,
  onToggleSentence,
}: FlowUnitProps) {
  const [revealed, setRevealed] = useState(false);
  const citations = active && !table ? citedReferences(p.original, references) : [];
  const highlight = getHighlightSpec(p.highlightColor);
  const renderText = (text: string) => (
    <RichMathText
      text={epubId && p.kind === "paragraph" ? epubProse(text) : text}
      references={references}
      tableData={!!table}
      figures={figures}
      onJumpToPage={(page, anchor) => actions.jump(page, anchor, p)}
      onPreviewFormula={actions.preview}
    />
  );
  const hasIllustration = !!epubId && p.original.includes("epub-asset://");
  const rich = (text: string) =>
    epubId && text.includes("epub-asset://")
      ? illustratedText(
          epubId,
          text,
          renderText,
          (image) => {
            onSelect(p);
            onPreview(image);
          },
          onImageResize,
          nextParagraph,
        )
      : renderText(text);
  const select = () => {
    if (window.getSelection()?.isCollapsed !== false) onSelect(p);
  };
  const contentsLink = contents?.map(({ text, printedPage, destination }, index) => {
    if (!destination)
      return (
        <span key={index} className="dr-book-unlinked">
          <RichMathText text={text} />
        </span>
      );
    const label =
      language === "original" ? text : (text === p.original && p.translation) || headingTranslation(text);
    return (
      <button
        key={index}
        type="button"
        className="dr-book-link"
        data-chapter={destination.chapter || undefined}
        title={`前往第 ${destination.page} 节`}
        onClick={(event) => {
          event.stopPropagation();
          if (event.detail !== 0 && window.getSelection()?.isCollapsed === false) return;
          actions.jump(destination.page, destination.anchor);
        }}
      >
        <span>
          <RichMathText text={label} />
        </span>
        {printedPage ? (
          <small aria-hidden="true">纸书 {printedPage}</small>
        ) : (
          (destination.chapter || !destination.anchor) && (
            <small aria-hidden="true">第 {destination.page} 节</small>
          )
        )}
        <ChevronRight size={15} aria-hidden="true" />
      </button>
    );
  });
  if (p.frontMatter === "affiliation" || p.frontMatter === "resources") {
    return (
      <div data-anchor={p.anchor} className="dr-byline" style={{ marginBottom: 6 }} onClick={select}>
        {language === "original" ? p.original : p.translation || p.original}
        {language === "bilingual" && p.translation && <div>{p.original}</div>}
      </div>
    );
  }
  if (p.kind === "heading") {
    const headingText =
      language === "original" ? p.original : p.translation || headingTranslation(p.original);
    return (
      <h2 data-anchor={p.anchor} className={`torto-heading ${active ? "is-focused" : ""}`} onClick={select}>
        {contentsLink ?? (hasIllustration ? rich(p.original) : renderText(headingText))}
      </h2>
    );
  }

  const group = table ?? formula;
  const content = group ?? p;
  const translations = sentenceSplit ? splitIntoSentences(content.translation) : [];
  const originals = sentenceSplit ? splitIntoSentences(content.original) : [];
  const showTranslation = !hasIllustration && !!content.translation && language !== "original";
  const showBoth =
    !hasIllustration &&
    language === "bilingual" &&
    !!p.translation &&
    p.translation.trim() !== p.original.trim();
  const primary = showTranslation ? content.translation : content.original;
  const sideText = table
    ? showTranslation
      ? table.caption
      : table.translatedCaption
    : showTranslation
      ? content.original
      : content.translation;
  const showAside =
    active && !marginsOnly && (p.note || p.summary || citations.length > 0 || (sideText && !showBoth));

  return (
    <article
      data-anchor={p.anchor}
      data-caption={isCaption || undefined}
      data-contents={!!contents || undefined}
      data-list-item={isListItem || undefined}
      data-formula={!!formula || p.kind === "formula" || undefined}
      data-table={!!table || undefined}
      data-rows={group?.rows.map((row) => row.anchor).join(" ")}
      className={`torto-unit ${active ? "is-focused" : ""} ${p.marked ? "is-marked" : ""}`}
      style={
        p.highlighted
          ? { backgroundColor: highlight.bg, boxShadow: `inset 2px 0 ${highlight.border}` }
          : undefined
      }
      onClick={select}
    >
      <button
        className="torto-more"
        type="button"
        aria-label="段落操作"
        title="段落操作（空格）"
        aria-expanded={toolbarOpen}
        onClick={(event) => {
          event.stopPropagation();
          onToggleToolbar(p);
        }}
      >
        <Ellipsis size={17} />
      </button>
      {toolbarOpen && (
        <div className="torto-floatbar" onClick={(event) => event.stopPropagation()}>
          <ParagraphActions
            paragraph={p}
            actions={actions}
            quote={group?.original ?? (hasIllustration ? epubTextLabel(p.original) : undefined)}
            labels
          />
          {!marginsOnly && !hasIllustration && (
            <button
              className="dr-tool"
              type="button"
              aria-pressed={sentenceSplit}
              onClick={onToggleSentence}
              title="逐句对照 (3)"
            >
              <SplitSquareVertical size={14} />
              逐句
            </button>
          )}
        </div>
      )}

      <SourceText
        table={table}
        formula={formula}
        before={beforeText}
        after={afterText}
        showFigureCrop={showFigureCrop}
        onResize={onImageResize}
        renderCaption={rich}
        paragraph={p}
        onOpen={marginsOnly ? undefined : actions.source}
        displayOriginal={!showTranslation && !sentenceSplit}
      >
        {marginsOnly ? (
          <>
            <div className="torto-margin-label">
              第 {p.physicalPage} {epubId ? "节" : "页"}
              {p.marked ? " · 待弄懂" : ""}
            </div>
            <p className="torto-prose">{rich(p.summary || p.keySentence || primary)}</p>
            {p.explanation && <p className="torto-prose-sub">{rich(p.explanation)}</p>}
            {!!p.points.length && (
              <ul>
                {p.points.map((text, index) => (
                  <li key={index}>{rich(text)}</li>
                ))}
              </ul>
            )}
          </>
        ) : (
          (contentsLink ??
          (sentenceSplit && !hasIllustration ? (
            <div className="torto-sentences">
              {Array.from({ length: Math.max(originals.length, translations.length) }, (_, index) => (
                <div key={index} className="torto-sentence-item">
                  <span className="torto-snum">{index + 1}</span>
                  <div>
                    {translations[index] && <p className="torto-prose">{rich(translations[index]!)}</p>}
                    {originals[index] && (
                      <p className={translations[index] ? "torto-prose-sub" : "torto-prose"}>
                        {rich(originals[index]!)}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : epubId ? (
            <>
              <BookProse text={primary} render={rich} translated={showTranslation} />
              {showBoth && <BookProse text={content.original} render={rich} secondary />}
            </>
          ) : formula ? (
            <div className="torto-formula-fallback">
              <p className="torto-prose">{rich(formula.original.replace(/\n+/gu, " "))}</p>
              {showTranslation && formula.translation && (
                <p className="torto-prose-sub">{rich(formula.translation)}</p>
              )}
            </div>
          ) : (
            <>
              <p className="torto-prose" lang={showTranslation ? "zh-CN" : undefined}>
                {rich(primary)}
              </p>
              {showBoth && <p className="torto-prose-sub">{rich(content.original)}</p>}
            </>
          )))
        )}
      </SourceText>
      {table && (
        <TableCitations
          original={table.original}
          references={references}
          onJump={(page, anchor) => actions.jump(page, anchor, p)}
        />
      )}
      {p.note && <div className="dr-user-note">{p.note}</div>}
      {showAside && (
        <aside className="torto-margin-float" onClick={(event) => event.stopPropagation()}>
          {p.note && (
            <section>
              <strong>我的批注</strong>
              {p.note}
            </section>
          )}
          {p.summary && (
            <section>
              <strong>段落精要</strong>
              {rich(p.summary)}
            </section>
          )}
          {citations.length > 0 && (
            <section>
              <strong>参考文献</strong>
              {citations.map((reference) => (
                <button
                  type="button"
                  key={reference.key}
                  onClick={() => actions.jump(reference.physicalPage, referenceTarget(reference))}
                >
                  [{reference.index}] {reference.title || reference.rawText.slice(0, 160)}
                </button>
              ))}
            </section>
          )}
          {sideText && sideText !== primary && !showBoth && (
            <section className={revealed ? "is-revealed" : "is-collapsed"}>
              <strong>{showTranslation ? "原文" : "中文译文"}</strong>
              <div>{rich(sideText)}</div>
              {sideText.length > 200 && (
                <button
                  type="button"
                  className="dr-reveal"
                  aria-expanded={revealed}
                  onClick={() => setRevealed(!revealed)}
                >
                  {revealed ? "收起" : "展开全文"}
                </button>
              )}
            </section>
          )}
        </aside>
      )}
    </article>
  );
});

export function TortoFlowStage({
  headingTails,
  bookChapter,
  tables,
  formulas,
  doc,
  paragraphs,
  language,
  depth,
  sentenceSplit,
  altPeek,
  toolbarOpen,
  activeAnchor,
  currentPage,
  dragScroll,
  target,
  onPoint,
  onJumpPage,
  onToggleToolbar,
  onToggleSentence,
  actions,
}: {
  headingTails?: ReadonlySet<string>;
  bookChapter?: {
    continuous: boolean;
    index: number;
    total: number;
    previous?: () => void;
    next?: () => void;
    title: string;
  };
  tables: ReadonlyMap<string, PdfTable>;
  formulas: ReadonlyMap<string, PdfFormulaGroup>;
  doc: DocumentView;
  paragraphs: readonly DocumentParagraph[];
  language: FlowLanguage;
  depth: ReadingDepth;
  sentenceSplit: boolean;
  altPeek: boolean;
  toolbarOpen: boolean;
  activeAnchor: string | null;
  currentPage: number;
  dragScroll: boolean;
  target: ReadingPoint;
  onPoint: (point: ReadingPoint) => void;
  onJumpPage: (page: number) => void;
  onToggleToolbar: (paragraph: DocumentParagraph) => void;
  onToggleSentence: () => void;
  actions: ReaderActions;
}) {
  const continuous = !!bookChapter?.continuous;
  const { pdf } = usePdfDocument();
  const chapterMap = useMemo(
    () => new Map(doc.sections.map((section) => [section.startPage, section])),
    [doc.sections],
  );
  const { scroll, article, track, select, stabilize, visible, before, after, end } = useReadingWindow(
    paragraphs,
    continuous ? 0 : bookChapter?.index,
    target,
    onPoint,
  );
  useDragScroll(scroll, dragScroll);

  // Lazily detect captionless vector tables (e.g. Chrome HTML tables / LaTeX booktabs) on visible PDF pages.
  const [vectorTables, setVectorTables] = useState<Map<string, PdfTable>>(() => new Map());
  const inspectedPages = useRef<{ pdf: unknown; pages: Set<number> }>({ pdf: null, pages: new Set() });

  const visiblePdfPages = useMemo(() => {
    if (!doc.pdfUrl || depth !== "full" || !pdf) return [];
    const seen = new Set<number>();
    for (const p of visible) seen.add(p.physicalPage);
    return [...seen];
  }, [doc.pdfUrl, depth, pdf, visible]);

  const visiblePdfPagesKey = visiblePdfPages.join(",");

  useEffect(() => {
    if (!pdf || !doc.pdfUrl || depth !== "full" || !visiblePdfPages.length) return;
    if (inspectedPages.current.pdf !== pdf) {
      inspectedPages.current = { pdf, pages: new Set() };
      setVectorTables(new Map());
    }
    const toScan = visiblePdfPages.filter((pageNum) => !inspectedPages.current.pages.has(pageNum));
    if (!toScan.length) return;
    for (const pageNum of toScan) inspectedPages.current.pages.add(pageNum);

    let cancelled = false;
    const claimed = new Set(tables.keys());
    const scan = async () => {
      const additions = new Map<string, PdfTable>();
      for (const pageNum of toScan) {
        if (cancelled) return;
        const pageParagraphs = paragraphs.filter((p) => p.physicalPage === pageNum);
        if (!pageParagraphs.length) continue;
        try {
          const page = await pdf.getPage(pageNum);
          if (cancelled) return;
          const found = await detectPageVectorTables(page, pageParagraphs, claimed);
          for (const [anchor, table] of found) additions.set(anchor, table);
        } catch {
          /* Ignore single-page vector scan errors */
        }
      }
      if (!cancelled && additions.size > 0) {
        setVectorTables((prev) => {
          const next = new Map(prev);
          for (const [anchor, table] of additions) next.set(anchor, table);
          return next;
        });
      }
    };
    void scan();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, doc.pdfUrl, depth, visiblePdfPagesKey, tables]);

  const mergedTables = useMemo(() => {
    if (!vectorTables.size) return tables;
    const next = new Map(tables);
    for (const [anchor, table] of vectorTables) {
      if (!next.has(anchor)) next.set(anchor, table);
    }
    return next;
  }, [tables, vectorTables]);

  const anchorIndex = useMemo(() => new Map(paragraphs.map((p, i) => [p.anchor, i])), [paragraphs]);

  const [preview, setPreview] = useState<PreviewImage | null>(null);
  const entryId = doc.entry.kind === "epub" ? doc.entry.id : undefined;
  const title = bookChapter?.title ?? doc.entry.title;
  const destinations = useBookLinks(doc, bookChapter);
  const first = paragraphs[0];
  const titleParts = !bookChapter && depth === "full" ? pdfTitleParts(paragraphs) : [];
  const normalizeTitle = (s: string) =>
    s
      .trim()
      .replace(/^#+\s*/u, "")
      .replace(/\s+/gu, " ")
      .toLowerCase();
  const titleHeading =
    depth === "full" &&
    !continuous &&
    first &&
    (bookChapter
      ? normalizeTitle(first.original) === normalizeTitle(title)
      : first.kind === "heading" &&
        (titleParts.length > 0 ||
          first.original.trim().toLowerCase() === title.trim().toLowerCase() ||
          (first.original.length > 24 &&
            !/^(?:[0-9]+\.|[0-9]+\s|第.+章|abstract\b)/iu.test(first.original))));
  const heading = epubTextLabel(
    !bookChapter && titleHeading && language === "original"
      ? first.original
      : bookChapter && language !== "original"
        ? headingTranslation(title)
        : title,
  );

  const pagedScrubber = doc.totalPages > 1 && depth === "full" && (!bookChapter || continuous);

  return (
    <div className="torto-stage">
      <div
        className={`${bookChapter ? "torto-scroll has-chapters" : "torto-scroll"} has-scrubber`}
        data-continuous={continuous || undefined}
        ref={scroll}
        aria-label="连续阅读"
        onScroll={track}
      >
        <div className="torto-canvas" ref={article}>
          {!continuous && (
            <h1
              className="torto-doc-title"
              data-anchor={titleHeading ? first.anchor : undefined}
              data-rows={
                titleParts.length > 1 && language !== "original"
                  ? titleParts
                      .slice(1)
                      .map(({ paragraph }) => paragraph.anchor)
                      .join(" ")
                  : undefined
              }
            >
              {language === "original" && titleParts.length > 1
                ? titleParts.map(({ paragraph, text }) => (
                    <span
                      key={paragraph.anchor}
                      data-anchor={paragraph.anchor}
                      onClick={() => {
                        if (window.getSelection()?.isCollapsed !== false) select(paragraph);
                      }}
                    >
                      {text}
                    </span>
                  ))
                : heading}
            </h1>
          )}
          {depth === "full" && !bookChapter && !!doc.authors?.length && (
            <AuthorLine authors={doc.authors} paragraphs={paragraphs} />
          )}
          {!paragraphs.length && (
            <div className="dr-empty">暂无可重排的正文。{doc.hasPdf && "请切换到 PDF 原版查看。"}</div>
          )}
          {before > 0 && <div data-spacer={0} aria-hidden style={{ height: before }} />}
          {visible.map((paragraph, offset) => {
            const position = end - visible.length + offset;
            const next = paragraphs[position + 1];
            const following = bookChapter && next?.physicalPage === paragraph.physicalPage ? next : undefined;
            const opening = continuous && paragraphs[position - 1]?.physicalPage !== paragraph.physicalPage;
            const chapterTitle = opening ? chapterMap.get(paragraph.physicalPage)?.title : undefined;
            const displayTitle =
              chapterTitle && (language === "original" ? chapterTitle : headingTranslation(chapterTitle));
            if (
              displayTitle &&
              chapterTitle &&
              paragraph.kind === "heading" &&
              bookLabelMatches(paragraph.original, chapterTitle)
            ) {
              return (
                <h2
                  key={paragraph.anchor}
                  className="torto-doc-title dr-chapter-title"
                  data-anchor={paragraph.anchor}
                  onClick={() => select(paragraph)}
                >
                  <RichMathText text={displayTitle} onPreviewFormula={actions.preview} />
                </h2>
              );
            }
            if (offset > 0 && headingTails?.has(paragraph.anchor)) return null;
            if (following && headingTails?.has(following.anchor)) {
              const head = paragraph.original.trimEnd();
              const tail = following.original.trim().replace(/\s*\n\s*/gu, " ");
              const space = /[A-Za-z]$/u.test(head) && /^[A-Za-z]/u.test(tail) ? " " : "";
              return (
                <h2
                  key={paragraph.anchor}
                  className="torto-heading"
                  data-anchor={paragraph.anchor}
                  data-rows={following.anchor}
                  onClick={() => select(paragraph)}
                >
                  <RichMathText text={head + space + tail} />
                </h2>
              );
            }
            const nextText = following
              ? language === "original"
                ? following.original
                : following.translation || following.original
              : "";
            if (
              (titleHeading && paragraph === first) ||
              (titleParts.length > 1 && paragraph.frontMatter === "title-part") ||
              (paragraph.isAuthor && doc.authors?.length)
            )
              return null;

            const table = mergedTables.get(paragraph.anchor);
            if (table && table.primary !== paragraph) return null;

            const rawFormula = !table ? formulas.get(paragraph.anchor) : undefined;
            const formula =
              rawFormula && !rawFormula.rows.some((r) => mergedTables.has(r.anchor))
                ? rawFormula
                : undefined;
            if (formula && formula.primary !== paragraph) return null;

            const group = table ?? formula;
            const active =
              paragraph.anchor === activeAnchor ||
              !!group?.rows.some((row) => row.anchor === activeAnchor);
            const peek = active && altPeek;

            // Locate nearest surrounding same-page context paragraphs for laser-accurate PDF excerpt crops.
            let beforeText: string | undefined;
            let afterText: string | undefined;
            let showFigureCrop = false;
            if (doc.pdfUrl && depth === "full") {
              if (!table && !formula && sourceLabel(paragraph) === "图表") {
                const isTableCaption = /^(?:Tab|表)/iu.test(paragraph.original.trim());
                const prevRow = paragraphs[position - 1];
                const nextRow = paragraphs[position + 1];
                const adjacentTable =
                  isTableCaption &&
                  ((prevRow?.physicalPage === paragraph.physicalPage && mergedTables.has(prevRow.anchor)) ||
                    (nextRow?.physicalPage === paragraph.physicalPage && mergedTables.has(nextRow.anchor)));
                showFigureCrop = !adjacentTable;
              }
              const firstIdx = group ? (anchorIndex.get(group.rows[0]!.anchor) ?? position) : position;
              const lastIdx = group ? (anchorIndex.get(group.rows.at(-1)!.anchor) ?? position) : position;
              for (let k = firstIdx - 1; k >= 0; k--) {
                const candidate = paragraphs[k]!;
                if (candidate.physicalPage !== paragraph.physicalPage) break;
                const trimmed = candidate.original.trim();
                // For figures, skip short diagram labels inside the figure to locate the prose line above it.
                if (
                  showFigureCrop &&
                  trimmed.length < 28 &&
                  !/[.。!?！？]$/u.test(trimmed) &&
                  candidate.kind !== "heading"
                ) {
                  continue;
                }
                if (trimmed.length >= 6) {
                  beforeText = candidate.original;
                  break;
                }
              }
              for (let k = lastIdx + 1; k < paragraphs.length; k++) {
                const candidate = paragraphs[k]!;
                if (candidate.physicalPage !== paragraph.physicalPage) break;
                if (candidate.original.trim().length >= 6) {
                  afterText = candidate.original;
                  break;
                }
              }
            }

            return (
              <Fragment key={paragraph.anchor}>
                {displayTitle && (
                  <h2 className="torto-doc-title dr-chapter-title" data-chapter-anchor={paragraph.anchor}>
                    {displayTitle}
                  </h2>
                )}
                <FlowUnit
                  contents={destinations?.get(paragraph.anchor)}
                  epubId={entryId}
                  nextParagraph={paragraph.original.includes("epub-asset://") ? nextText : undefined}
                  isCaption={
                    (!!bookChapter &&
                      followsIllustration(paragraphs[position - 1]?.original ?? "", paragraph.original)) ||
                    showFigureCrop
                  }
                  isListItem={!table && !formula && isCompactListItem(paragraph)}
                  onPreview={setPreview}
                  onImageResize={stabilize}
                  table={table}
                  formula={formula}
                  beforeText={beforeText}
                  afterText={afterText}
                  showFigureCrop={showFigureCrop}
                  paragraph={paragraph}
                  references={doc.references}
                  figures={doc.figures}
                  active={active}
                  language={peek && language !== "bilingual" ? "bilingual" : language}
                  marginsOnly={depth === "margins"}
                  sentenceSplit={sentenceSplit && active}
                  toolbarOpen={toolbarOpen && active}
                  actions={actions}
                  onSelect={select}
                  onToggleToolbar={onToggleToolbar}
                  onToggleSentence={onToggleSentence}
                />
              </Fragment>
            );
          })}
          {after > 0 && <div data-spacer={end} aria-hidden style={{ height: after }} />}
        </div>
        {bookChapter && !continuous && (
          <nav aria-label="章节导航" className="dr-book-navigation">
            <button type="button" disabled={!bookChapter.previous} onClick={bookChapter.previous}>
              <ChevronLeft size={16} />
              上一章
            </button>
            <span>
              目录 {bookChapter.index} / {bookChapter.total}
            </span>
            <button type="button" disabled={!bookChapter.next} onClick={bookChapter.next}>
              下一章
              <ChevronRight size={16} />
            </button>
          </nav>
        )}
      </div>
      {pagedScrubber ? (
        <PageScrubber
          mode="pages"
          current={currentPage}
          total={doc.totalPages}
          unitLabel={bookChapter ? "节" : "页"}
          sections={doc.sections}
          onJump={onJumpPage}
        />
      ) : (
        <PageScrubber mode="scroll" scrollRef={scroll} label="拖动快速滚动" />
      )}
      {preview && <IllustrationDialog image={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

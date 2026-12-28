import { referenceTarget, tableReferences } from "./citationTarget.ts";
import katex from "katex";
import "katex/dist/katex.min.css";
import { createPortal } from "react-dom";
import { memo, useEffect, useMemo, useState } from "react";

import type { AnswerSource, DocumentFigure, DocumentReference, ParagraphRole } from "../../api.ts";

export interface RoleVisualStyle {
  readonly labelZh: string;
  readonly accent: string;
  readonly badgeBg: string;
  readonly badgeText: string;
}

/** Semantic colors shared by the margin and paragraph controls. */
export const DEEPREAD_ROLE_STYLES: Readonly<Record<ParagraphRole, RoleVisualStyle>> = {
  background: {
    labelZh: "背景",
    accent: "#64748b",
    badgeBg: "rgba(100, 116, 139, 0.22)",
    badgeText: "#cbd5e1",
  },
  gap: {
    labelZh: "空白",
    accent: "#ea580c",
    badgeBg: "rgba(234, 88, 12, 0.22)",
    badgeText: "#fdba74",
  },
  prior: {
    labelZh: "已有工作",
    accent: "#ca8a04",
    badgeBg: "rgba(202, 138, 4, 0.22)",
    badgeText: "#fde047",
  },
  contribution: {
    labelZh: "贡献",
    accent: "#9333ea",
    badgeBg: "rgba(147, 51, 234, 0.24)",
    badgeText: "#d8b4fe",
  },
  method: {
    labelZh: "方法",
    accent: "#2563eb",
    badgeBg: "rgba(37, 99, 235, 0.24)",
    badgeText: "#93c5fd",
  },
  result: {
    labelZh: "结果",
    accent: "#059669",
    badgeBg: "rgba(5, 150, 105, 0.24)",
    badgeText: "#6ee7b7",
  },
  limitation: {
    labelZh: "局限",
    accent: "#e11d48",
    badgeBg: "rgba(225, 29, 72, 0.24)",
    badgeText: "#fda4af",
  },
};

export interface HighlightColorSpec {
  readonly id: string;
  readonly label: string;
  readonly bg: string;
  readonly border: string;
  readonly dot: string;
}

export const HIGHLIGHT_PALETTE: readonly HighlightColorSpec[] = [
  { id: "yellow", label: "黄", bg: "rgba(250, 204, 21, 0.14)", border: "#facc15", dot: "#facc15" },
  { id: "blue", label: "蓝", bg: "rgba(59, 130, 246, 0.16)", border: "#60a5fa", dot: "#60a5fa" },
  { id: "green", label: "绿", bg: "rgba(34, 197, 94, 0.15)", border: "#4ade80", dot: "#4ade80" },
  { id: "pink", label: "红", bg: "rgba(244, 63, 94, 0.15)", border: "#fb7185", dot: "#fb7185" },
  { id: "purple", label: "紫", bg: "rgba(168, 85, 247, 0.16)", border: "#c084fc", dot: "#c084fc" },
];

export function getHighlightSpec(color?: string): HighlightColorSpec {
  return HIGHLIGHT_PALETTE.find((c) => c.id === color) ?? HIGHLIGHT_PALETTE[0]!;
}

/** Torto `3` key: clean sentence splitter for English & Chinese academic prose */
export function splitIntoSentences(text: string): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const raw = clean.split(/(?<=[.!?。！？])\s+(?=[A-Z\u4e00-\u9fff"“(\[])|(?<=[。！？])(?=[^\s”’）)】])/u);
  const merged: string[] = [];
  for (const part of raw) {
    const s = part.trim();
    if (!s) continue;
    if (
      merged.length > 0 &&
      /\b(?:et al\.|e\.g\.|i\.e\.|Fig\.|Tab\.|Eq\.|vs\.)$/iu.test(merged[merged.length - 1]!)
    ) {
      merged[merged.length - 1] = `${merged[merged.length - 1]!} ${s}`;
    } else {
      merged.push(s);
    }
  }
  return merged.length > 0 ? merged : [clean];
}

export const MathExpression = memo(function MathExpression({
  expression,
  block,
  preview,
}: {
  expression: string;
  block?: boolean;
  preview?: (expression: string) => void;
}) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(expression.trim(), {
        displayMode: block,
        throwOnError: false,
        strict: false,
        maxSize: 20,
      });
    } catch {
      return null;
    }
  }, [expression, block]);

  if (!html) return <code>{expression}</code>;
  return (
    <span
      role={preview ? "button" : undefined}
      tabIndex={preview ? 0 : undefined}
      className={block ? "dr-math-block" : "dr-math-inline"}
      title={preview ? "放大查看公式" : undefined}
      onClick={(event) => {
        event.stopPropagation();
        preview?.(expression);
      }}
      onKeyDown={(event) => {
        if (preview && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          event.stopPropagation();
          preview(expression);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function Citation({
  chapter,
  reference,
  text,
  page,
  description,
  jump,
}: {
  chapter?: boolean;
  reference?: number;
  text: string;
  page: number;
  description: string;
  jump: (page: number) => void;
}) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!rect) return;
    const close = () => setRect(null);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [rect]);
  return (
    <>
      <button
        type="button"
        className="dr-verify-chip"
        data-reference={reference}
        aria-label={`${text}，跳到第 ${page} ${chapter ? "节" : "页"}`}
        onMouseEnter={(event) => setRect(event.currentTarget.getBoundingClientRect())}
        onMouseLeave={() => setRect(null)}
        onFocus={(event) => setRect(event.currentTarget.getBoundingClientRect())}
        onBlur={() => setRect(null)}
        onClick={(event) => {
          event.stopPropagation();
          setRect(null);
          jump(page);
        }}
      >
        {text}
      </button>
      {rect &&
        createPortal(
          <span
            role="tooltip"
            className="dr-citation-preview"
            style={{
              left: Math.max(10, Math.min(rect.left, window.innerWidth - 330)),
              ...(rect.top > window.innerHeight / 2
                ? { bottom: window.innerHeight - rect.top + 6 }
                : { top: rect.bottom + 6 }),
            }}
          >
            <strong>
              第 {page} {chapter ? "节" : "页"}
            </strong>
            {description}
          </span>,
          document.body,
        )}
    </>
  );
}

// A table initially has its extracted text, then asynchronously acquires a
// raster crop. Keep the same clickable markers and focus through both layouts.
export const TableCitations = memo(function TableCitations({
  original,
  references,
  onJump,
}: {
  original: string;
  references: readonly DocumentReference[];
  onJump: (page: number, target: string) => void;
}) {
  const list = useMemo(() => tableReferences(original, references), [original, references]);
  if (!list.length) return null;
  return (
    <div className="dr-table-citations">
      <span>表中引用</span>
      {list.map((ref) => (
        <Citation
          key={ref.key}
          reference={ref.index ?? undefined}
          text={String(ref.index)}
          page={ref.physicalPage}
          description={ref.title || ref.rawText}
          jump={(page) => onJump(page, referenceTarget(ref))}
        />
      ))}
    </div>
  );
});

const richTokens =
  /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\$(?:[^$\\\n]|\\.){1,2000}?\$|\\\((?:[^\\\n]|\\(?!\))){1,2000}?\\\)|`[^`\n]+?`|\*\*[^*\n]+?\*\*|\[\s*\d{1,4}(?:\s*[,，–—-]\s*\d{1,4})*\s*\]|(?:\b(?:Fig(?:ure)?\.?|Table|Tab\.?)|图|表)\s*\d+[a-z]?|[（([]?p\.\s*\d{1,5}[\])）]?|第\s*\d{1,5}\s*[页节])/giu;

const TRAILING_MATH_PUNCT = /^[）)】》」』’”。，、；：！？.,;:!?]+/u;
const LEADING_MATH_OPEN = /[（(【《「『“‘]+$/u;

export const RichMathText = memo(function RichMathText({
  text,
  references = [],
  figures = [],
  chapterSources,
  tableData,
  nested = false,
  onJumpToPage,
  onPreviewFormula,
}: {
  readonly text: string;
  readonly references?: readonly DocumentReference[];
  readonly chapterSources?: readonly AnswerSource[];
  readonly tableData?: boolean;
  readonly figures?: readonly DocumentFigure[];
  readonly nested?: boolean;
  readonly onJumpToPage?: (page: number, anchor?: string) => void;
  readonly onPreviewFormula?: (latex: string) => void;
}) {
  const prepared = useMemo(() => {
    const raw = text
      .replace(/\s*(?:\(opens in a new window\)|（在新窗口中打开）)/giu, "")
      .replace(/\[\s+(\d+(?:\s*,\s*\d+)*)\s+\]/gu, "[$1]")
      .replace(/(?<=[\u4e00-\u9fff\]）])\s*\n\s*(?=[。，、！？])/gu, "")
      .split(richTokens);
    const plain = raw.slice();
    const leadOpen: string[] = [];
    const trailClose: string[] = [];
    for (let i = 1; i < raw.length; i += 2) {
      const token = raw[i]!;
      if (!token.startsWith("$") && !token.startsWith("\\")) continue;
      const block = token.startsWith("$$") || token.startsWith("\\[");
      if (block) continue;
      const trim = token.startsWith("\\") ? 2 : 1;
      const exprLen = token.length - trim * 2;
      if (exprLen <= 48) {
        const before = plain[i - 1] ?? "";
        const openMatch = LEADING_MATH_OPEN.exec(before);
        if (openMatch) {
          leadOpen[i] = openMatch[0];
          plain[i - 1] = before.slice(0, before.length - openMatch[0].length);
        }
      }
      const after = plain[i + 1] ?? "";
      const closeMatch = TRAILING_MATH_PUNCT.exec(after);
      if (closeMatch) {
        trailClose[i] = closeMatch[0];
        plain[i + 1] = after.slice(closeMatch[0].length);
      }
    }
    return { raw, plain, leadOpen, trailClose };
  }, [text]);

  return (
    <>
      {prepared.raw.map((token, index) => {
        if (index % 2 === 0) return prepared.plain[index];
        if (token.startsWith("$") || token.startsWith("\\")) {
          const block = token.startsWith("$$") || token.startsWith("\\[");
          const trim = block || token.startsWith("\\") ? 2 : 1;
          const expr = (
            <MathExpression
              key={index}
              expression={token.slice(trim, -trim)}
              block={block}
              preview={onPreviewFormula}
            />
          );
          const lead = prepared.leadOpen[index];
          const trail = prepared.trailClose[index];
          if (!block && (lead || trail)) {
            return (
              <span key={index} className="dr-math-tight">
                {lead}
                {expr}
                {trail}
              </span>
            );
          }
          return expr;
        }
        if (token.startsWith("`"))
          return (
            <code key={index} className="dr-inline-code">
              {token.slice(1, -1)}
            </code>
          );
        if (token.startsWith("**")) {
          const inner = token.slice(2, -2);
          if (!nested && (inner.includes("$") || inner.includes("\\("))) {
            return (
              <strong key={index}>
                <RichMathText
                  text={inner}
                  references={references}
                  figures={figures}
                  chapterSources={chapterSources}
                  tableData={tableData}
                  nested
                  onJumpToPage={onJumpToPage}
                  onPreviewFormula={onPreviewFormula}
                />
              </strong>
            );
          }
          return <strong key={index}>{inner}</strong>;
        }
        if (!onJumpToPage) return token;
        if (/p\.|^第/iu.test(token)) {
          const page = Number(token.match(/\d+/u)?.[0]);
          if (chapterSources || token.endsWith("节")) {
            const source = chapterSources?.find((item) => item.physicalPage === page);
            return source ? (
              <Citation
                key={index}
                text={token}
                page={page}
                chapter
                description={source.quote}
                jump={() => onJumpToPage(page, source.anchor)}
              />
            ) : (
              token
            );
          }
          return (
            <Citation key={index} text={token} page={page} description="定位到原文" jump={onJumpToPage} />
          );
        }
        if (token.startsWith("[")) {
          // Table links stay visible alongside the rendered crop.
          if (tableData) return token;
          return (
            <span key={index}>
              {token.split(/(\d+)/gu).map((part, n) => {
                if (n % 2 === 0) return part;
                const ref = references.find((item) => item.index === Number(part));
                return ref ? (
                  <Citation
                    key={n}
                    text={part}
                    reference={Number(part)}
                    page={ref.physicalPage}
                    description={
                      ref.title ? [ref.title, ref.authors, ref.year].filter(Boolean).join(" · ") : ref.rawText
                    }
                    jump={(page) => onJumpToPage(page, referenceTarget(ref))}
                  />
                ) : (
                  part
                );
              })}
            </span>
          );
        }
        const kind = /^(?:Tab|表)/iu.test(token) ? "table" : "figure";
        const number = token.match(/\d+[a-z]?/iu)?.[0]?.toLowerCase();
        const figure = figures.find((item) => item.kind === kind && item.number.toLowerCase() === number);
        return figure ? (
          <Citation
            key={index}
            text={token}
            page={figure.physicalPage}
            description={figure.caption || figure.label}
            jump={(page) => onJumpToPage(page, figure.paragraphKey)}
          />
        ) : (
          token
        );
      })}
    </>
  );
});

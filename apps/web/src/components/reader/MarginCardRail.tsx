import { epubTextLabel } from "./epubImages.ts";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import type { DocumentParagraph } from "../../api.ts";
import { ParagraphActions, type ReaderActions } from "./ParagraphActions.tsx";
import { DEEPREAD_ROLE_STYLES, getHighlightSpec } from "./RichMathText.tsx";

export function MarginCardRail({
  isBook,
  cards,
  activeAnchor,
  actions,
  onClose,
}: {
  isBook?: boolean;
  cards: readonly DocumentParagraph[];
  activeAnchor: string | null;
  actions: ReaderActions;
  onClose: () => void;
}) {
  const [collapsed, setCollapsed] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-current="location"]')?.scrollIntoView({ block: "nearest" });
    setCollapsed(null);
  }, [activeAnchor]);

  if (!cards.length) return null;
  return (
    <aside className="dr-margin-rail" aria-label="页边卡片">
      <header className="dr-rail-header">
        页边卡片 <span>{cards.length}</span>
        <button type="button" className="dr-icon" aria-label="收起页边卡片" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <div className="dr-rail-list" ref={list}>
        {cards.map((p) => {
          const role = DEEPREAD_ROLE_STYLES[p.role] ?? DEEPREAD_ROLE_STYLES.background;
          const active = activeAnchor === p.anchor;
          const expanded = active && collapsed !== p.anchor;
          const color = p.highlighted ? getHighlightSpec(p.highlightColor).border : role.accent;
          return (
            <article
              className="dr-margin-card"
              key={p.anchor}
              aria-current={active ? "location" : undefined}
              style={{ "--role-color": color } as CSSProperties}
            >
              <button
                className="dr-card-toggle"
                type="button"
                aria-expanded={expanded}
                onClick={() => {
                  if (active) setCollapsed(expanded ? p.anchor : null);
                  else actions.jump(p.physicalPage, p.anchor);
                }}
              >
                <span className="dr-margin-label">
                  <strong>
                    {p.summary ? role.labelZh : p.note ? "批注" : p.highlighted ? "高亮" : "待弄懂"}
                  </strong>
                  第 {p.physicalPage} {isBook ? "节" : "页"}
                  {p.marked && <span>待弄懂</span>}
                  {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </span>
                <span className="dr-margin-summary">
                  {p.summary || p.note || p.translation || epubTextLabel(p.original)}
                </span>
              </button>
              {expanded && (
                <div className="dr-margin-body">
                  {p.keySentence && <blockquote>{p.keySentence}</blockquote>}
                  {p.explanation && <p>{p.explanation}</p>}
                  {!!p.points.length && (
                    <ul>
                      {p.points.map((text, index) => (
                        <li key={index}>{text}</li>
                      ))}
                    </ul>
                  )}
                  {p.translation && (
                    <details>
                      <summary>对照译文</summary>
                      {p.translation}
                    </details>
                  )}
                  {p.note && p.summary && <div className="dr-user-note">{p.note}</div>}
                  <ParagraphActions paragraph={p} actions={actions} />
                </div>
              )}
            </article>
          );
        })}
      </div>
    </aside>
  );
}

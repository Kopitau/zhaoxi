import { Check, HelpCircle, Highlighter, MessageCircle, PencilLine, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { DocumentParagraph } from "../../api.ts";
import { getHighlightSpec, HIGHLIGHT_PALETTE } from "./RichMathText.tsx";

export interface ReaderActions {
  readonly edit: (p: DocumentParagraph) => void;
  readonly highlight: (p: DocumentParagraph, color: string | null) => void;
  readonly mark: (p: DocumentParagraph) => void;
  readonly ask: (p: DocumentParagraph, quote?: string) => void;
  readonly preview: (latex: string) => void;
  readonly source?: (p: DocumentParagraph) => void;
  readonly jump: (page: number, anchor?: string, origin?: DocumentParagraph) => void;
}

export function ParagraphActions({
  paragraph: p,
  actions,
  labels = false,
  quote,
}: {
  paragraph: DocumentParagraph;
  actions: ReaderActions;
  labels?: boolean;
  quote?: string;
}) {
  const [choosing, setChoosing] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!choosing) return;
    const outside = (event: MouseEvent) => {
      if (!group.current?.contains(event.target as Node)) setChoosing(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [choosing]);

  const selectColor = (color: string | null) => {
    actions.highlight(p, color);
    setChoosing(false);
  };
  return (
    <div ref={group} className="dr-actions" onClick={(event) => event.stopPropagation()}>
      {choosing ? (
        <>
          {HIGHLIGHT_PALETTE.map((color) => (
            <button
              type="button"
              key={color.id}
              className="dr-swatch"
              title={`标为${color.label}色`}
              aria-label={`${color.label}色高亮`}
              aria-pressed={p.highlighted && p.highlightColor === color.id}
              onClick={() => selectColor(p.highlighted && p.highlightColor === color.id ? null : color.id)}
            >
              <span style={{ backgroundColor: color.dot }}>
                {p.highlighted && p.highlightColor === color.id && <Check size={11} />}
              </span>
            </button>
          ))}
          {p.highlighted && (
            <button type="button" title="清除高亮" onClick={() => selectColor(null)}>
              清除
            </button>
          )}
          <button type="button" aria-label="收起颜色" onClick={() => setChoosing(false)}>
            <X size={14} />
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            title="整段高亮 (1)"
            aria-label="整段高亮"
            aria-pressed={p.highlighted}
            onClick={() => setChoosing(true)}
          >
            <Highlighter
              size={14}
              style={p.highlighted ? { color: getHighlightSpec(p.highlightColor).border } : undefined}
            />
            {labels && "高亮"}
          </button>
          <button
            type="button"
            title="批注与改译 (2)"
            aria-label="批注与改译"
            aria-pressed={!!p.note}
            onClick={() => actions.edit(p)}
          >
            <PencilLine size={14} />
            {labels && "批注"}
          </button>
          <button
            type="button"
            title={p.marked ? "已弄懂，移出清单" : "标为待弄懂"}
            aria-label="待弄懂"
            aria-pressed={p.marked}
            onClick={() => actions.mark(p)}
          >
            <HelpCircle size={14} />
            {labels && "待弄懂"}
          </button>
          <button
            type="button"
            title={quote ? "引用选中文字提问" : "就此段落提问 (Tab)"}
            aria-label="引用提问"
            onClick={() => actions.ask(p, quote)}
          >
            <MessageCircle size={14} />
            {labels && "提问"}
          </button>
        </>
      )}
    </div>
  );
}

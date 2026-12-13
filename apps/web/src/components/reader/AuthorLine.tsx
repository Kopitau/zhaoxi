import { ChevronDown } from "lucide-react";
import { useState } from "react";
import type { DocumentParagraph } from "../../api.ts";

export function AuthorLine({
  authors,
  paragraphs,
}: {
  authors: readonly string[];
  paragraphs: readonly DocumentParagraph[];
}) {
  const [expanded, setExpanded] = useState(false);
  const anchors = paragraphs.filter((p) => p.isAuthor).map((p) => p.anchor);
  const showAll = authors.length <= 4 || expanded;
  return (
    <div
      className="dr-byline"
      data-anchor={anchors[0]}
      data-rows={anchors.length > 1 ? anchors.join(" ") : undefined}
    >
      <span>{(showAll ? authors : authors.slice(0, 3)).join("、")}</span>
      {authors.length > 4 && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? "收起名单" : `等 ${authors.length} 位作者`}
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

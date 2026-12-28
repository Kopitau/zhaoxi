import type { ReactNode } from "react";
import { parseBookBlock } from "../../../../../packages/research-library/src/reader/epubBlocks.ts";

/** Render only structured text recognized by the extractor. Neither original
 * XHTML nor styles or script from the ebook are interpreted by the webview. */
export function BookProse({
  text,
  render,
  secondary,
  translated,
}: {
  text: string;
  render: (value: string) => ReactNode;
  secondary?: boolean;
  translated?: boolean;
}) {
  const block = parseBookBlock(text);
  const cls = secondary ? "torto-prose-sub" : "torto-prose";
  const language = translated ? "zh-CN" : undefined;
  if (!block)
    return (
      <p className={cls} lang={language}>
        {render(text)}
      </p>
    );
  if (block.kind === "code")
    return (
      <pre
        className={`dr-book-code ${cls}`}
        tabIndex={0}
        role="region"
        aria-label={block.language ? block.language + " 代码" : "代码"}
        onKeyDown={(event) => {
          if (event.key.startsWith("Arrow")) event.stopPropagation();
        }}
      >
        <code>{block.body}</code>
      </pre>
    );
  if (block.kind === "quote") {
    const lines = block.text.split("\n");
    const first = lines[0]?.trim() ?? "";
    const hasTitle =
      lines.length > 1 &&
      first.length > 0 &&
      first.length <= 60 &&
      !/[。！？.!?；;：:]$/u.test(first);
    return (
      <blockquote className={`dr-book-quote ${cls}`} lang={language}>
        {lines.map((line, i) => (
          <p key={i} className={i === 0 && hasTitle ? "dr-book-quote-title" : undefined}>
            {render(line)}
          </p>
        ))}
      </blockquote>
    );
  }
  if (block.kind === "list") {
    const items = block.items.map((value, i) => <li key={i}>{render(value)}</li>);
    return block.start === null ? (
      <ul className={`dr-book-list ${cls}`} lang={language}>
        {items}
      </ul>
    ) : (
      <ol className={`dr-book-list ${cls}`} lang={language} start={block.start}>
        {items}
      </ol>
    );
  }
  return (
    <div
      className={`dr-book-table ${cls}`}
      role="region"
      tabIndex={0}
      aria-label="电子书表格"
      lang={language}
      onKeyDown={(event) => {
        if (event.key.startsWith("Arrow")) event.stopPropagation();
      }}
    >
      <table>
        <thead>
          <tr>
            {block.headers.map((heading, i) => (
              <th scope="col" key={i}>
                {render(heading)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, i) => (
                <td key={i}>{render(cell)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Join soft wraps left by inline emphasis or formula runs in a prose paragraph.
 * Keep code, verse, headings, tables, illustrations and explicit blocks intact.
 * The untouched source still supplies the quote, selection anchor and export. */
export function epubProse(value: string) {
  if (
    !value.includes("\n") ||
    !/[。！？；A-Za-z][”’)]?|[.!?]/u.test(value) ||
    /epub-asset:\/\/|\n\s*\n|(^|\n)\s*(?:[-•*#]\s|\d+[.)]\s|\||>|```|~~~|\$\$)|\\begin\{|\\end\{/u.test(
      value,
    )
  )
    return value;
  const lines = value.split(/\r?\n/u);
  if (!lines.some((line) => line.length > 46) && !lines.some((line) => /^\s*[=≠≈≤≥+−×÷∝→]/u.test(line)))
    return value;
  return value
    .replace(/([^\s])[ \t]*\r?\n[ \t]*(?=\S)/gu, (_match, last: string, index: number, source: string) => {
      const next = source[index + _match.length] ?? "";
      if (/[。；，“’（《、【：]/u.test(last) || /[。；，’”）》、】！？：,.!?)]/u.test(next)) return last;
      if (/[\p{Script=Han}\u3000-\u303f]/u.test(last) && /\p{Script=Han}/u.test(next)) return last;
      if (/[a-zA-Z]-$/u.test(source.slice(Math.max(0, index - 1), index + 1)) && /[a-z]/u.test(next))
        return last;
      return last + " ";
    })
    .replace(
      /([\p{Script=Han}])([A-Za-z])\s*=\s*([a-zA-Z]{1,4})(?=[\s\p{Script=Han}，。])/gu,
      "$1 $2 = $3",
    );
}

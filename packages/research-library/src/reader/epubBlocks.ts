/** Safe, inert book structures. They are deliberately plain text in the library
 * and at sync boundaries. The reader never inserts a book's HTML or styles. */
type BookBlock =
  | { kind: "code"; body: string; language: string }
  | { kind: "quote"; text: string }
  | { kind: "list"; start: number | null; items: string[] }
  | { kind: "table"; headers: string[]; rows: string[][] };

const fenceStart = /^(`{3,}|~{3,})[ \t]*([\w#+.-]{0,48})[ \t]*$/u;

function tableRow(line: string) {
  const row = line.trim();
  if (!row.startsWith("|") || !row.endsWith("|")) return;
  const cells: string[] = [];
  let cell = "";
  for (let i = 1; i < row.length; i++) {
    const c = row[i]!;
    if (c === "\\" && row[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (c === "|") {
      if (cells.length >= 64) return;
      cells.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  return cells;
}

export function parseBookBlock(text: string): BookBlock | null {
  if (text.length > 8000) return null;
  const normalized = text.trim().replace(/(^|\n)([-*•])[ \t]*\n+(?=\S)/gu, "$1$2 ");
  const lines = normalized.split(/\r?\n/u);
  const first = lines[0] ?? "";
  const fence = fenceStart.exec(first);
  if (fence && lines.length >= 3 && lines.at(-1)?.trim() === fence[1])
    return { kind: "code", body: lines.slice(1, -1).join("\n"), language: fence[2] ?? "" };
  if (first.startsWith("|") && lines.length >= 2) {
    const headers = tableRow(first);
    const separators = tableRow(lines[1]!);
    if (
      !headers?.length ||
      headers.length !== separators?.length ||
      !separators.every((cell) => /^:?-{3,}:?$/u.test(cell))
    )
      return null;
    const rows: string[][] = [];
    for (const line of lines.slice(2)) {
      const cells = tableRow(line);
      if (!cells || cells.length !== headers.length) return null;
      rows.push(cells);
    }
    return { kind: "table", headers, rows };
  }
  if (first.startsWith("> ") && lines.every((line) => /^>($| )/u.test(line)))
    return { kind: "quote", text: lines.map((line) => line.slice(2)).join("\n") };
  const ordered = /^(\d{1,6})[.)]\s+/u.exec(first);
  if (ordered || /^[-*•]\s+/u.test(first)) {
    const start = ordered ? Number(ordered[1]) : null;
    const items: string[] = [];
    for (const line of lines) {
      const item = /^([-*•]|(\d{1,6})[.)])\s+(.+)$/u.exec(line.trim());
      if (!item || (start === null ? !!item[2] : Number(item[2]) !== start + items.length)) return null;
      items.push(item[3]!);
    }
    if (items.length) return { kind: "list", start, items };
  }
  return null;
}

export function epubPageChunks(
  text: string,
  split: (text: string) => string[],
  image: RegExp,
  saved?: ReadonlySet<string>,
  legacyParts?: (text: string) => string[],
) {
  const ordinary = (s: string) => split(s.replace(image, (match) => "\n\n" + match + "\n\n"));
  if (!/(?:^|\n)(?:`{3}|~{3}|\|)/u.test(text)) return ordinary(text);
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const chunks: string[] = [];
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = fenceStart.exec(line)?.[1];
    let end = i;
    if (marker) {
      while (++end < lines.length && lines[end]!.trim() !== marker) {
        /* Find the matching fence. */
      }
      if (end === lines.length) break;
    } else if (line.startsWith("|") && lines[i + 1]?.startsWith("|")) {
      while (lines[end + 1]?.startsWith("|")) end++;
    } else continue;
    const raw = lines.slice(i, end + 1).join("\n");
    const block = parseBookBlock(raw);
    if (block && (block.kind === "code" || block.kind === "table")) {
      const fragments = ordinary(raw);
      const old = saved?.size && legacyParts ? fragments.flatMap(legacyParts) : fragments;
      // Earlier versions split at blank lines, illustrations and length limits.
      // A saved note or translation pinned to a fragment must remain reachable.
      for (const chunk of ordinary(lines.slice(start, i).join("\n"))) chunks.push(chunk);
      if (old.length > 1 && saved && old.some((piece) => saved.has(piece.trim()))) chunks.push(...old);
      else chunks.push(raw);
      start = end + 1;
    }
    i = end;
  }
  if (!start) return ordinary(text);
  return chunks.concat(ordinary(lines.slice(start).join("\n")));
}

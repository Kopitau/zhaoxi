import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";
import path from "node:path";
import { localTarget } from "../../../../packages/research-library/src/localPath.ts";

interface LinkContext {
  from: string;
  document: string;
  sourceLinks: boolean;
  destinations: Map<string, string>;
  sources: Map<number, { file?: string; changed?: boolean; fragment?: string }>;
}
const escaped = (s: string) => s.replace(/[\\[\]]/gu, "\\$&");
function relative(from: string, to: string, fragment = "") {
  const name = path.posix.relative(path.posix.dirname(from), to);
  const encoded = encodeURI(name)
    .replaceAll("#", "%23")
    .replaceAll("?", "%3F")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  return encoded + fragment;
}

// Change actual Markdown links only. Retain code fences, math, inline code,
// whitespace and all original bytes of the separately exported source.
export function portableMarkdown(text: string, context: LinkContext): string {
  if (!text.includes("[")) return text;
  const tree = fromMarkdown(text, {
    extensions: [gfm(), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });
  const definitions = new Map<string, string>();
  function collect(node: Nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if ("children" in node) for (const child of node.children) collect(child);
  }
  collect(tree);
  const external = (url: string) => /^https?:\/\//iu.test(url);
  const sourceRef = (url: string) => (context.sourceLinks ? /^#source-(\d+)$/u.exec(url) : null);

  // Work from the same syntax tree for both images and their enclosing links.
  // Re-parsing a label in isolation loses reference definitions in the document.
  function range(children: readonly Nodes[], start: number, end: number, inLink: boolean): string {
    let cursor = start;
    const pieces: string[] = [];
    for (const child of children) {
      const left = child.position?.start.offset,
        right = child.position?.end.offset;
      if (left === undefined || right === undefined || left < cursor || right > end) continue;
      pieces.push(text.slice(cursor, left), render(child, left, right, inLink));
      cursor = right;
    }
    pieces.push(text.slice(cursor, end));
    return pieces.join("");
  }
  function render(node: Nodes, start: number, end: number, inLink: boolean): string {
    if (node.type === "definition") {
      // Local references become inline links. Leave reusable web and fragment
      // definitions in place but never retain a dangling local file path.
      if (external(node.url) || (node.url.startsWith("#") && !sourceRef(node.url)))
        return text.slice(start, end);
      return "";
    }
    if (
      node.type !== "image" &&
      node.type !== "imageReference" &&
      node.type !== "link" &&
      node.type !== "linkReference"
    )
      return "children" in node ? range(node.children, start, end, inLink) : text.slice(start, end);
    const url = "url" in node ? node.url : definitions.get(node.identifier);
    if (url === undefined) return text.slice(start, end);
    const isImage = node.type === "image" || node.type === "imageReference";
    const source = sourceRef(url);
    if (!isImage && !source && (external(url) || url.startsWith("#")))
      return range(node.children, start, end, true);
    const label = isImage
      ? escaped(node.alt || "配图")
      : range(
          node.children,
          node.children[0]?.position?.start.offset ?? start + 1,
          node.children.at(-1)?.position?.end.offset ?? start + 1,
          true,
        );
    if (source && !isImage) {
      const target = context.sources.get(Number(source[1]));
      const href = target?.file
        ? relative(context.from, target.file, target.fragment)
        : target?.fragment?.startsWith("#")
          ? target.fragment
          : undefined;
      return target?.changed
        ? label + "（出处已更新）"
        : href
          ? "[" + label + "](" + href + ")"
          : label + "（未包含出处）";
    }
    if (isImage && external(url)) {
      // A clickable image already has a destination. Nested Markdown links
      // would break the outer link and can cause third-party image requests.
      return inLink
        ? label + "（外部图片）"
        : "[" + label + " · 外部图片](<" + url.replace(/[<>]/gu, "") + ">)";
    }
    const local = localTarget(context.document, url);
    const file = local ? context.destinations.get(local) : undefined;
    const hash = url.indexOf("#");
    const suffix =
      hash === -1 ? "" : url.slice(hash).replace(/[()\s<>]/gu, (v) => "%" + v.charCodeAt(0).toString(16));
    return file
      ? (isImage ? "!" : "") + "[" + label + "](" + relative(context.from, file, suffix) + ")"
      : label + (isImage ? "（未包含配图）" : "（未包含链接目标）");
  }
  return range(tree.children, 0, text.length, false);
}

import { parse, type DefaultTreeAdapterMap } from "parse5";
import { LibraryValidationError } from "@wagent/research-library";

function decode(bytes: Uint8Array) {
  const encoding =
    bytes[0] === 255 && bytes[1] === 254
      ? "utf-16le"
      : bytes[0] === 254 && bytes[1] === 255
        ? "utf-16be"
        : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
    } catch {
      throw new LibraryValidationError("file", "无法解码文字，请将文稿另存为 UTF-8。");
    }
  }
}

export function cleanText(bytes: Uint8Array, preserve = false) {
  const text = decode(bytes).replace(/\r\n?/gu, "\n");
  if (!text.trim() || text.includes("\0"))
    throw new LibraryValidationError("file", "文稿为空或不是可读取的文本。");
  return preserve ? text : text.trim();
}

export function htmlDocument(source: string) {
  const tree = parse(source);
  let title = "";
  const codeBlocks: string[] = [];
  function literal(node: DefaultTreeAdapterMap["node"], depth: number): string {
    if (depth > 120) throw new LibraryValidationError("file", "HTML 层级过深。");
    if ("value" in node) return node.value;
    if ("tagName" in node) {
      if (node.tagName === "br") return "\n";
      if (ignore.has(node.tagName)) return "";
    }
    return "childNodes" in node ? node.childNodes.map((c) => literal(c, depth + 1)).join("") : "";
  }
  const blocks = new Set([
    "section",
    "article",
    "div",
    "p",
    "main",
    "blockquote",
    "li",
    "tr",
    "pre",
    "dl",
    "dt",
    "dd",
    "hr",
    "header",
    "footer",
    "aside",
  ]);
  const ignore = new Set([
    "style",
    "link",
    "script",
    "object",
    "embed",
    "noscript",
    "template",
    "svg",
    "iframe",
    "canvas",
    "form",
    "button",
    "nav",
    "audio",
    "video",
  ]);
  function render(node: DefaultTreeAdapterMap["node"], depth = 0): string {
    if (depth > 120) throw new LibraryValidationError("file", "HTML 层级过深。");
    if ("value" in node) return node.value.replace(/\s+/gu, " ");
    if (!("childNodes" in node)) return "";
    const tag = "tagName" in node ? node.tagName : "";
    if (ignore.has(tag)) return "";
    const attr = (key: string) =>
      "attrs" in node ? node.attrs.find((a) => a.name === key)?.value : undefined;
    if (attr("hidden") !== undefined || attr("aria-hidden") === "true") return "";
    if (tag === "pre") {
      const code = literal(node, depth).replace(/\n$/u, "");
      const delimiter = "`".repeat(
        Math.max(3, ...(code.match(/`+/gu) ?? []).slice(0, 10000).map((t) => t.length + 1)),
      );
      const block = delimiter + "\n" + code + "\n" + delimiter;
      const index = codeBlocks.push(block) - 1;
      return "\n\n\0" + index + "\0\n\n";
    }
    if (tag === "img") return attr("alt") ? "［插图 · " + attr("alt") + "］" : "";
    if (tag === "br") return "\n";
    const text = node.childNodes.map((c) => render(c, depth + 1)).join("");
    if (tag === "title") {
      title = text.trim();
      return "";
    }
    if (tag === "head") return "";
    if (tag === "td" || tag === "th") return text.trim() + "  ";
    if (tag === "a") {
      const href = attr("href");
      if (href && /^https?:\/\//iu.test(href) && !/[\s()]/u.test(href))
        return "[" + text.trim() + "](" + href + ")";
    }
    if (/^h[1-6]$/u.test(tag)) return "\n\n" + "#".repeat(Number(tag[1])) + " " + text.trim() + "\n\n";
    if (blocks.has(tag)) return "\n\n" + (tag === "li" ? "- " : "") + text.trim() + "\n\n";
    return text;
  }
  const body = render(tree)
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
    .replace(/\0(\d+)\0/gu, (_, index) => codeBlocks[Number(index)] ?? "");
  if (!body) throw new LibraryValidationError("file", "此网页文件没有可提取的静态正文。");
  return { title, body };
}

function timestamp(value: string) {
  const [sec, min, hr = 0] = value.replace(",", ".").split(":").reverse().map(Number);
  if (!Number.isFinite(sec) || !Number.isFinite(min) || min! > 59 || sec! >= 60) return NaN;
  return hr * 3600 + min! * 60 + sec!;
}

export function transcriptText(raw: string) {
  const cues: { seconds: number; text: string }[] = [];
  for (const block of raw.replace(/\r\n?/gu, "\n").split(/\n[ \t]*\n+/gu)) {
    const lines = block.trim().split("\n");
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/u.test(lines[0] ?? "")) continue;
    const index = lines.findIndex((line) => line.includes("-->"));
    if (index < 0) continue;
    const times =
      /^\s*((?:\d{1,3}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,3}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)(?:\s|$)/u.exec(
        lines[index]!,
      );
    if (!times) continue;
    const seconds = timestamp(times[1]!);
    if (!(timestamp(times[2]!) > seconds)) continue;
    const text = lines
      .slice(index + 1)
      .join(" ")
      .replace(/<br\s*\/?>/giu, " ")
      .replace(
        /<\/?(?:b|i|u|s|ruby|rt|lang|c|v|font)(?:\.[\w-]+)*(?:\s[^<>]*)?>|<(?:\d{1,3}:)?\d{2}:\d{2}\.\d{3}>/giu,
        "",
      )
      .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});/giu, (full, entity: string) => {
        const symbols: Record<string, string> = {
          amp: "&",
          lt: "<",
          gt: ">",
          quot: '"',
          apos: "'",
          nbsp: " ",
        };
        if (entity[0] !== "#") return symbols[entity.toLowerCase()] ?? full;
        const n =
          entity[1]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : full;
      })
      .replace(/\s+/gu, " ")
      .trim();
    if (text) cues.push({ seconds, text });
  }
  if (!cues.length)
    throw new LibraryValidationError(
      "transcript",
      "未能从字幕中解析出有效时间和文字。请选择 SRT 或 WebVTT 字幕。",
    );
  return cues
    .sort((a, b) => a.seconds - b.seconds)
    .map(({ seconds, text }) => {
      const ms = Math.round(seconds * 1000);
      const time = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
        .map((n) => String(n).padStart(2, "0"))
        .join(":");
      return "[" + time + "." + String(ms % 1000).padStart(3, "0") + "] " + text;
    })
    .join("\n\n");
}

export function cueTime(text: string) {
  const token = /^\[((?:\d{1,3}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)\]/u.exec(text);
  if (!token) return undefined;
  const seconds = timestamp(token[1]!);
  return Number.isFinite(seconds) ? seconds : undefined;
}

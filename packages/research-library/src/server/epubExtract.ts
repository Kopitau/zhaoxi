// @effect-diagnostics nodeBuiltinImport:off -- Pure non-Effect EPUB extractor reads ZIP/XML directly.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";
import * as NodeZlib from "node:zlib";

import { LibraryPdfExtractionError, LibraryValidationError } from "../errors.ts";
import { replaceMathMlInHtml } from "./mathmlToLatex.ts";
import {
  LIBRARY_MAX_BODY_CHARS,
  type LibraryBookChapter,
  type LibraryEntryPage,
  type LibraryExtractedEpub,
} from "../types.ts";

const ZIP_LOCAL_FILE_MAGIC = 0x04034b50;
const ZIP_CENTRAL_DIR_MAGIC = 0x02014b50;
const ZIP_EOCD_MAGIC = 0x06054b50;
const MAX_ZIP_COMMENT_BYTES = 65_535;
const MAX_EPUB_ARCHIVE_ENTRIES = 32_768;
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_EPUB_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const inflateRaw = promisify(NodeZlib.inflateRaw);

interface ZipCentralEntry {
  readonly nameBytes: number;
  readonly method: number;
  readonly encrypted: boolean;
  readonly checksum: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly offset: number;
}

interface Archive {
  readonly entries: Map<string, ZipCentralEntry>;
  readonly directoryOffset: number;
  remainingBytes: number;
  remainingCompressedBytes: number;
}

// The public buffer API is synchronous. The file API performs the same checked
// sequence of range reads and inflations asynchronously, including on large books.
type Operation = { offset: number; length: number } | { data: Buffer; limit: number; fileName: string };
type Plan<T> = Generator<Operation, T, Buffer>;

function normalizeArchivePath(rawPath: string): string {
  const forward = rawPath.replace(/\\/gu, "/");
  if (/^(?:\/|[a-z]+:)/iu.test(forward) || forward.includes("\0")) return "";
  const parts: string[] = [];
  for (const segment of forward.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return "";
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

function findEndOfCentralDirectory(tail: Buffer): number {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === ZIP_EOCD_MAGIC && i + 22 + tail.readUInt16LE(i + 20) === tail.length)
      return i;
  }
  throw new LibraryPdfExtractionError("EPUB archive is missing its ZIP central directory.");
}

function* openArchive(size: number): Plan<Archive> {
  if (size < 22 || (yield { offset: 0, length: 4 }).readUInt32LE(0) !== ZIP_LOCAL_FILE_MAGIC) {
    throw new LibraryValidationError("file", "Uploaded file is not a valid EPUB archive.");
  }
  const tailSize = Math.min(size, 22 + MAX_ZIP_COMMENT_BYTES);
  const tail = yield { offset: size - tailSize, length: tailSize };
  const eocd = findEndOfCentralDirectory(tail);
  const count = tail.readUInt16LE(eocd + 10);
  const length = tail.readUInt32LE(eocd + 12);
  const offset = tail.readUInt32LE(eocd + 16);
  if (tail.readUInt32LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 8) !== count) {
    throw new LibraryPdfExtractionError("Multi-volume EPUB archives are unsupported.");
  }
  if (count > MAX_EPUB_ARCHIVE_ENTRIES) {
    throw new LibraryPdfExtractionError(
      `EPUB archive has too many entries (${count} > ${MAX_EPUB_ARCHIVE_ENTRIES}).`,
    );
  }
  if (
    length < count * 46 ||
    length > MAX_CENTRAL_DIRECTORY_BYTES ||
    offset + length > size - tailSize + eocd
  ) {
    throw new LibraryPdfExtractionError("EPUB central directory exceeds safe bounds.");
  }
  const directory = yield { offset, length };
  const entries = new Map<string, ZipCentralEntry>();
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > length || directory.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_MAGIC) {
      throw new LibraryPdfExtractionError("Corrupted EPUB ZIP central directory entry.");
    }
    const nameBytes = directory.readUInt16LE(cursor + 28);
    const nameEnd = cursor + 46 + nameBytes;
    const next = nameEnd + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32);
    if (!nameBytes || nameBytes > 4096 || next > length || directory.readUInt16LE(cursor + 34) !== 0) {
      throw new LibraryPdfExtractionError("Invalid EPUB central directory record.");
    }
    const name = directory.toString("utf8", cursor + 46, nameEnd);
    const entry = {
      nameBytes,
      method: directory.readUInt16LE(cursor + 10),
      encrypted: Boolean(directory.readUInt16LE(cursor + 8) & 1),
      checksum: directory.readUInt32LE(cursor + 16),
      compressedSize: directory.readUInt32LE(cursor + 20),
      uncompressedSize: directory.readUInt32LE(cursor + 24),
      offset: directory.readUInt32LE(cursor + 42),
    };
    cursor = next;
    if (entry.offset + 30 + nameBytes + entry.compressedSize > offset) {
      throw new LibraryPdfExtractionError("EPUB entry lies outside the archive payload.");
    }
    if (name.endsWith("/")) continue;
    const key = normalizeArchivePath(name);
    if (!key || entries.has(key)) {
      throw new LibraryPdfExtractionError("EPUB contains an unsafe or duplicate file path.");
    }
    entries.set(key, entry);
  }
  return {
    entries,
    directoryOffset: offset,
    remainingBytes: MAX_EPUB_UNCOMPRESSED_BYTES,
    // DEFLATE data can be slightly larger than its uncompressed payload.
    remainingCompressedBytes: MAX_EPUB_UNCOMPRESSED_BYTES + 1024 * 1024,
  };
}

function* readMember(archive: Archive, fileName: string): Plan<Buffer | undefined> {
  const entry = archive.entries.get(fileName);
  if (!entry) return;
  const { offset, method, compressedSize, uncompressedSize, nameBytes } = entry;
  if (entry.encrypted || (method !== 0 && method !== 8)) {
    throw new LibraryPdfExtractionError(
      `EPUB entry is encrypted or uses an unsupported compression method: ${fileName}.`,
    );
  }
  if (uncompressedSize > archive.remainingBytes || compressedSize > archive.remainingCompressedBytes) {
    throw new LibraryPdfExtractionError("EPUB text exceeds the safe decompression limit (64 MiB).");
  }
  const local = yield { offset, length: 30 + nameBytes };
  if (
    local.readUInt32LE(0) !== ZIP_LOCAL_FILE_MAGIC ||
    local.readUInt16LE(26) !== nameBytes ||
    local.readUInt16LE(8) !== method ||
    local.readUInt16LE(6) & 1 ||
    normalizeArchivePath(local.toString("utf8", 30)) !== fileName
  ) {
    throw new LibraryPdfExtractionError(`Invalid local header for EPUB entry ${fileName}.`);
  }
  const start = offset + local.length + local.readUInt16LE(28);
  if (
    start + compressedSize > archive.directoryOffset ||
    (method === 0 && compressedSize !== uncompressedSize)
  ) {
    throw new LibraryPdfExtractionError(`Invalid EPUB payload length for ${fileName}.`);
  }
  const data = yield { offset: start, length: compressedSize };
  const content = method === 0 ? data : yield { data, limit: Math.max(1, uncompressedSize), fileName };
  if (content.length !== uncompressedSize || NodeZlib.crc32(content) !== entry.checksum) {
    throw new LibraryPdfExtractionError(`EPUB entry size or checksum mismatch for ${fileName}.`);
  }
  archive.remainingBytes -= content.length;
  archive.remainingCompressedBytes -= compressedSize;
  return content;
}

function* readXml(archive: Archive, fileName: string): Plan<string | undefined> {
  const content = yield* readMember(archive, fileName);
  if (!content) return;
  if (content[0] === 0xff && content[1] === 0xfe) return content.toString("utf16le", 2);
  if (content[0] === 0xfe && content[1] === 0xff) return new TextDecoder("utf-16be").decode(content);
  return content.toString("utf8", content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? 3 : 0);
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#([0-9]+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&nbsp;/giu, " ")
    .replace(/&mdash;/giu, String.fromCodePoint(0x2014))
    .replace(/&ndash;/giu, String.fromCodePoint(0x2013))
    .replace(/&rsquo;/giu, "’")
    .replace(/&lsquo;/giu, "‘")
    .replace(/&rdquo;/giu, "”")
    .replace(/&ldquo;/giu, "“")
    .replace(/&hellip;/giu, "…")
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&amp;/giu, "&");
}

function extractXmlAttr(tagText: string, attrName: string): string | null {
  const pattern = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu");
  const match = pattern.exec(tagText);
  if (!match) return null;
  return decodeXmlEntities((match[1] ?? match[2] ?? "").trim());
}

function resolveRelativeArchiveHref(baseDir: string, rawHref: string): string {
  const withoutFragment = rawHref.split(/[?#]/u, 1)[0] ?? "";
  let decoded = withoutFragment;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    // Keep raw path when percent-encoding is malformed.
  }
  if (!decoded || /^(?:[a-z][a-z0-9+.-]*:|[\\/])/iu.test(decoded)) return "";
  return normalizeArchivePath(baseDir ? baseDir + "/" + decoded : decoded);
}

function parseNcxLabels(ncxXml: string, ncxDir: string): Map<string, string> {
  const labels = new Map<string, string>();
  const navPointRegex =
    /<navPoint\b[\s\S]*?<navLabel[\s\S]*?<text[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*?)\/?>/giu;
  let match: RegExpExecArray | null;
  while ((match = navPointRegex.exec(ncxXml)) !== null) {
    const rawText = decodeXmlEntities((match[1] ?? "").replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    const src = extractXmlAttr(match[2] ?? "", "src");
    if (rawText && src) {
      const key = resolveRelativeArchiveHref(ncxDir, src);
      if (!labels.has(key)) {
        labels.set(key, rawText);
      }
    }
  }
  return labels;
}

function parseNavXhtmlLabels(navXml: string, navDir: string): Map<string, string> {
  const labels = new Map<string, string>();
  // EPUB 3 navigation files may put landmarks and page lists ahead of the TOC.
  const navs = navXml.matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav>/giu);
  for (const section of navs) {
    if (/\b(?:toc|doc-toc)\b/iu.test(section[1] ?? "")) {
      navXml = section[2] ?? "";
      break;
    }
  }
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/giu;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(navXml)) !== null) {
    const href = extractXmlAttr(match[1] ?? "", "href");
    const rawText = decodeXmlEntities((match[2] ?? "").replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    if (rawText && href) {
      const key = resolveRelativeArchiveHref(navDir, href);
      if (!labels.has(key)) {
        labels.set(key, rawText);
      }
    }
  }
  return labels;
}

function cleanInlineCellText(
  rawHtml: string,
  chapterDir: string,
  preservedBlocks?: readonly string[],
): string {
  const withUnwrappedMath = preservedBlocks
    ? rawHtml.replace(/\u0000EPUBMD_BLOCK_(\d+)@@/gu, (_, rawIdx: string) => {
        const block = preservedBlocks[Number(rawIdx)] ?? "";
        if (block.startsWith("$$") && block.endsWith("$$")) {
          const inlineFormula = block.slice(2, -2).replace(/\s+/gu, " ").trim();
          if (!inlineFormula) return "";
          return (
            "$" +
            inlineFormula.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;") +
            "$"
          );
        }
        return "";
      })
    : rawHtml;
  const withInlineImages = withUnwrappedMath.replace(/<img\b([^>]*?)\/?>/giu, (_, attrs: string) => {
    const srcAttr = extractXmlAttr(attrs, "src");
    const mdSrc = srcAttr ? resolveImgMarkdownSrc(chapterDir, srcAttr) : null;
    if (!mdSrc) return "";
    const altAttr = (extractXmlAttr(attrs, "alt") ?? "").replace(/[[\]\r\n|]+/gu, " ").trim();
    return ` ![${altAttr}](${mdSrc}) `;
  });
  const withoutTags = withInlineImages.replace(/<br\s*\/?>/giu, " ").replace(/<[^>]+>/gu, "");
  return decodeXmlEntities(withoutTags).replace(/\s+/gu, " ").trim().replace(/\|/gu, "\\|");
}

function htmlTableToMarkdownBlock(
  tableInnerHtml: string,
  chapterDir: string,
  preservedBlocks?: readonly string[],
): string {
  const rows: string[][] = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/giu;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(tableInnerHtml)) !== null) {
    const rowHtml = trMatch[1] ?? "";
    const cells: string[] = [];
    const cellRegex = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/giu;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      cells.push(cleanInlineCellText(cellMatch[1] ?? "", chapterDir, preservedBlocks));
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return "";
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  // A single irregular wide row must not force quadratic padding of a large table.
  if (colCount * rows.length > tableInnerHtml.length) {
    return rows.map((row) => row.join(" | ")).join("\n");
  }
  if (colCount === 0) return "";
  const padRow = (r: ReadonlyArray<string>) => {
    const padded = [...r];
    while (padded.length < colCount) padded.push("");
    return `| ${padded.join(" | ")} |`;
  };
  const headerLine = padRow(rows[0]!);
  const sepLine = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const bodyLines = rows.slice(1).map(padRow);
  return `\n\n${[headerLine, sepLine, ...bodyLines].join("\n")}\n\n`;
}

function resolveImgMarkdownSrc(chapterDir: string, rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  const resolved = resolveRelativeArchiveHref(chapterDir, trimmed);
  if (!resolved) return null;
  const encoded = resolved
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/\(/gu, "%28").replace(/\)/gu, "%29"))
    .join("/");
  return `epub-asset://${encoded}`;
}

function extractChapterTitleAndText(
  xhtml: string,
  chapterDir = "",
): {
  readonly headingTitle: string | null;
  readonly text: string;
} {
  const stripped = xhtml
    .replace(/\u0000/gu, "")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/giu, "");

  let headingTitle: string | null = null;
  const headingMatch = /<(h1|h2|h3)\b[^>]*>([\s\S]*?)<\/\1>/iu.exec(stripped);
  if (headingMatch?.[2]) {
    const candidate = decodeXmlEntities(headingMatch[2].replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    if (candidate.length > 0) {
      headingTitle = candidate.slice(0, 240);
    }
  }
  if (!headingTitle) {
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(xhtml);
    if (titleMatch?.[1]) {
      const candidate = decodeXmlEntities(titleMatch[1].replace(/<[^>]+>/gu, ""))
        .replace(/\s+/gu, " ")
        .trim();
      if (candidate.length > 0) {
        headingTitle = candidate.slice(0, 240);
      }
    }
  }

  // NUL is removed above, so source text cannot impersonate a placeholder.
  const preservedBlocks: string[] = [];
  let preservedChars = 0;
  const stashBlock = (blockMd: string): string => {
    preservedChars += blockMd.length;
    if (preservedChars > MAX_EPUB_UNCOMPRESSED_BYTES)
      throw new LibraryPdfExtractionError("EPUB extracted text exceeds safe limits.");
    const idx = preservedBlocks.length;
    preservedBlocks.push(blockMd);
    return `\n\n\u0000EPUBMD_BLOCK_${idx}@@\n\n`;
  };

  const withPreservedPre = stripped.replace(
    /<pre\b([^>]*)>([\s\S]*?)<\/pre>/giu,
    (all, attrs: string, inner: string) => {
      if (/<(?:img|svg|table)\b/iu.test(inner)) return all;
      const source = decodeXmlEntities(inner.replace(/<br\s*\/?>/giu, "\n").replace(/<[^>]+>/gu, ""))
        .replace(/\r\n?/gu, "\n")
        .replace(/^\n|\n$/gu, "");
      if (!source.trim()) return "";
      const language =
        /\b(?:language|lang)-([\w#+.-]{1,48})/iu.exec(
          attrs + " " + (/^\s*<code\b[^>]*>/iu.exec(inner)?.[0] ?? ""),
        )?.[1] ?? "";
      let width = 3;
      for (const token of source.matchAll(/^`{3,}[ \t]*$/gmu))
        width = Math.max(width, token[0].trim().length + 1);
      if (width > 64) return stashBlock(source);
      const fence = "`".repeat(width);
      return stashBlock(fence + language + "\n" + source + "\n" + fence);
    },
  );

  const withMath = replaceMathMlInHtml(withPreservedPre, ({ latex, display }) => {
    if (display || latex.includes("\n")) return stashBlock("$$" + latex + "$$");
    return "$" + latex.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;") + "$";
  });

  const withFiguresAndTables = withMath
    // Scanned books commonly wrap an entire page in an SVG image. Preserve the
    // archive reference without materializing any raster data or SVG markup.
    .replace(/<(?:svg:)?svg\b[^>]*>([\s\S]*?)<\/(?:svg:)?svg>/giu, (_, inner: string) => {
      const label = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(inner)?.[1] ?? "";
      const alt = decodeXmlEntities(label.replace(/<[^>]+>/gu, ""))
        .replace(/[[\]\r\n]+/gu, " ")
        .trim();
      const blocks: string[] = [];
      for (const image of inner.matchAll(/<(?:svg:)?image\b([^>]*)>/giu)) {
        const attrs = image[1] ?? "";
        const href = extractXmlAttr(attrs, "xlink:href") || extractXmlAttr(attrs, "href");
        const source = href && resolveImgMarkdownSrc(chapterDir, href);
        if (source) blocks.push(stashBlock(`![${alt}](${source})`));
      }
      return blocks.join("\n");
    })
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/giu, (_, tableInner: string) => {
      // Keep titles as independent, searchable blocks. Captions can have
      // inline markup and must go through the same sanitizing path as prose.
      const captions: string[] = [];
      const body = tableInner.replace(/<caption\b[^>]*>([\s\S]*?)<\/caption>/giu, (_all, inner: string) => {
        captions.push("\n\n" + inner + "\n\n");
        return "";
      });
      const mdTable = htmlTableToMarkdownBlock(body, chapterDir, preservedBlocks).trim();
      return captions.join("") + (mdTable ? stashBlock(mdTable) : "");
    })
    .replace(/<figure\b[^>]*>([\s\S]*?)<\/figure>/giu, (_full, inner: string) => {
      // An image's alt text describes the image. The visible caption, credit
      // and other siblings are separate content and retain their reading order.
      const capMatch = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/iu.exec(inner);
      const capText =
        capMatch?.[1] && !capMatch[1].includes("\u0000")
          ? decodeXmlEntities(capMatch[1].replace(/<[^>]+>/gu, ""))
              .replace(/\s+/gu, " ")
              .trim()
          : "";
      const result = inner.replace(/<img\b([^>]*?)\/?>/giu, (_image, attrs: string) => {
        const srcAttr = extractXmlAttr(attrs, "src");
        const mdSrc = srcAttr ? resolveImgMarkdownSrc(chapterDir, srcAttr) : null;
        if (!mdSrc) return "";
        const altAttr = (extractXmlAttr(attrs, "alt") ?? "").trim();
        // Keep the historical Markdown image label when alt was absent, so
        // saved image quotes/annotations still match the same asset.
        const finalAlt = (altAttr || capText).replace(/[[\]\r\n]+/gu, " ").trim();
        return stashBlock(`![${finalAlt}](${mdSrc})`);
      });
      return "\n\n" + result.replace(/<\/?figcaption\b[^>]*>/giu, "\n\n") + "\n\n";
    })
    .replace(/<img\b([^>]*?)\/?>/giu, (_, attrs: string) => {
      const srcAttr = extractXmlAttr(attrs, "src");
      const mdSrc = srcAttr ? resolveImgMarkdownSrc(chapterDir, srcAttr) : null;
      if (!mdSrc) return "";
      const altAttr = (extractXmlAttr(attrs, "alt") ?? "").replace(/[[\]\r\n]+/gu, " ").trim();
      return stashBlock(`![${altAttr}](${mdSrc})`);
    });

  const withMarkdownBlocks = withFiguresAndTables
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/giu, (full, inner: string) => {
      if (inner.includes("\u0000")) return full;
      const quote = decodeXmlEntities(inner.replace(/<br\s*\/?>|<\/p>/giu, "\n").replace(/<[^>]+>/gu, ""))
        .trim()
        .replace(/\n+/gu, "\n");
      return quote
        ? stashBlock(
            quote
              .split("\n")
              .map((line) => "> " + line)
              .join("\n"),
          )
        : "";
    })
    .replace(/<ol\b([^>]*)>([\s\S]*?)<\/ol>/giu, (full, attrs: string, inner: string) => {
      if (/<(?:ol|ul)\b/iu.test(inner) || inner.includes("\u0000")) return full;
      const first = extractXmlAttr(attrs, "start");
      let number = first && /^\d{1,6}$/u.test(first) ? Number(first) : 1;
      const items: string[] = [];
      for (const row of inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/giu)) {
        const label = decodeXmlEntities(row[1]!.replace(/<[^>]+>/gu, " "))
          .replace(/\s+/gu, " ")
          .trim();
        if (label) items.push(number++ + ") " + label);
      }
      return items.length ? stashBlock(items.join("\n")) : full;
    })
    .replace(
      /<h([456])\b[^>]*>([\s\S]*?)<\/h\1>/giu,
      (_, level: string, inner: string) => "\n\n" + "#".repeat(Number(level)) + " " + inner + "\n\n",
    )
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu, "\n\n# $1\n\n")
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/giu, "\n\n## $1\n\n")
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu, "\n\n### $1\n\n")
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/giu, (_, inner: string) => {
      const cleaned = inner
        .replace(/^\s*<p\b[^>]*>/iu, "")
        .replace(/<\/p>\s*$/iu, "")
        .trim();
      return cleaned ? `\n- ${cleaned}\n` : "";
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/giu, (full, _tag: string, inner: string) => {
      if (
        inner.includes("\u0000") ||
        inner.includes("\n") ||
        inner.includes("*") ||
        /<(?:p|div|li|ul|ol|table|blockquote|pre|h[1-6]|br|img|svg|figure)\b/iu.test(inner)
      ) {
        return full;
      }
      const text = inner.replace(/<[^>]+>/gu, "").trim();
      if (!text || text.length > 160) return full;
      return `**${text}**`;
    })
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|section|article|blockquote|pre|tr|ul|ol)>/giu, "\n\n")
    .replace(/<[^>]+>/gu, "");

  const decoded = decodeXmlEntities(withMarkdownBlocks)
    .replace(/\u0000EPUBMD_BLOCK_(\d+)@@/gu, (_, rawIdx: string) => preservedBlocks[Number(rawIdx)] ?? "")
    .replace(/\u0000/gu, "")
    .replace(/[ \t]+\n?/gu, (spaces) => (spaces.endsWith("\n") ? "\n" : spaces))
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return {
    headingTitle,
    text: decoded,
  };
}

interface ManifestItem {
  href: string;
  resolvedPath: string;
  html: boolean;
  nav: boolean;
  ncx: boolean;
}

function* readPackage(archive: Archive): Plan<{ opf: string; opfDir: string }> {
  const container = yield* readXml(archive, "META-INF/container.xml");
  if (!container) throw new LibraryPdfExtractionError("EPUB archive is missing META-INF/container.xml.");
  const root = /<(?:[\w.-]+:)?rootfile\b([^>]*)>/iu.exec(container);
  const path = root && extractXmlAttr(root[1] ?? "", "full-path");
  if (!path) throw new LibraryPdfExtractionError("EPUB container.xml is missing a rootfile full-path.");
  const opfPath = archive.entries.has(path) ? path : resolveRelativeArchiveHref("", path);
  const opf = yield* readXml(archive, opfPath);
  if (!opf) throw new LibraryPdfExtractionError(`EPUB package document not found at ${opfPath}.`);
  return { opf: opf.replace(/<!--[\s\S]*?-->/gu, ""), opfDir: NodePath.posix.dirname(opfPath) };
}

function parseManifest(opf: string, opfDir: string) {
  const manifest = new Map<string, ManifestItem>();
  for (const match of opf.matchAll(/<(?:[\w.-]+:)?item\b([^>]*)>/giu)) {
    const attrs = match[1] ?? "";
    const id = extractXmlAttr(attrs, "id");
    const href = extractXmlAttr(attrs, "href");
    if (!id || !href) continue;
    const resolvedPath = resolveRelativeArchiveHref(opfDir, href);
    if (!resolvedPath) continue;
    const mediaType = (extractXmlAttr(attrs, "media-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
    // Fixed-layout books sometimes put covers, audio, or images in the spine itself.
    const html =
      mediaType === "application/xhtml+xml" ||
      mediaType === "image/svg+xml" ||
      mediaType === "text/html" ||
      ((!mediaType || mediaType === "application/xml" || mediaType === "text/xml") &&
        /\.(?:x?html?|xht)$/iu.test(resolvedPath));
    const ncx = mediaType === "application/x-dtbncx+xml" || (!mediaType && /\.ncx$/iu.test(resolvedPath));
    if (!html && !ncx) continue;
    const nav = html && (extractXmlAttr(attrs, "properties") ?? "").split(/\s+/u).includes("nav");
    manifest.set(id, { href, resolvedPath, html, nav, ncx });
    if (manifest.size > MAX_EPUB_ARCHIVE_ENTRIES)
      throw new LibraryPdfExtractionError("EPUB manifest exceeds safe limits.");
  }

  return manifest;
}

function spineItems(opf: string, manifest: Map<string, ManifestItem>) {
  // The EPUB CFI uses the original spine slot, including non-linear and navigation items.
  const candidates: Array<{ item: ManifestItem; slot: number }> = [];
  let slot = 0;
  for (const match of opf.matchAll(/<(?:[\w.-]+:)?itemref\b([^>]*)>/giu)) {
    if (++slot > MAX_EPUB_ARCHIVE_ENTRIES)
      throw new LibraryPdfExtractionError("EPUB spine exceeds safe limits.");
    const attrs = match[1] ?? "";
    if (extractXmlAttr(attrs, "linear")?.toLowerCase() === "no") continue;
    const item = manifest.get(extractXmlAttr(attrs, "idref") ?? "");
    if (item?.html) candidates.push({ item, slot });
  }
  if (!slot) {
    for (const item of manifest.values()) if (item.html) candidates.push({ item, slot: ++slot });
  }

  return candidates;
}

function* extractBook(size: number): Plan<LibraryExtractedEpub> {
  const archive = yield* openArchive(size);
  const { opf, opfDir } = yield* readPackage(archive);
  const titleMatch = /<(?:dc:)?title\b[^>]*>([\s\S]*?)<\/(?:dc:)?title>/iu.exec(opf);
  const packageTitle = decodeXmlEntities((titleMatch?.[1] ?? "").replace(/<[^>]+>/gu, ""))
    .replace(/\s+/gu, " ")
    .trim();
  const manifest = parseManifest(opf, opfDir);
  const tocLabels = new Map<string, string>();
  const navigation = new Set<string>();
  for (const item of manifest.values()) {
    if ((!item.nav && !item.ncx) || navigation.has(item.resolvedPath)) continue;
    navigation.add(item.resolvedPath);
    const xml = yield* readXml(archive, item.resolvedPath);
    if (!xml) continue;
    const parse = item.nav ? parseNavXhtmlLabels : parseNcxLabels;
    for (const [key, value] of parse(xml, NodePath.posix.dirname(item.resolvedPath))) {
      if (item.nav || !tocLabels.has(key)) tocLabels.set(key, value);
    }
  }

  const candidates = spineItems(opf, manifest);
  const chapters: LibraryBookChapter[] = [];
  const pages: LibraryEntryPage[] = [];
  const seen = new Set<string>();
  let body = "";
  let totalChars = 0;
  for (const { item, slot } of candidates) {
    if ((item.nav && candidates.length > 1) || seen.has(item.resolvedPath)) continue;
    seen.add(item.resolvedPath);
    const chapter = yield* readXml(archive, item.resolvedPath);
    if (chapter === undefined)
      throw new LibraryPdfExtractionError(`Missing EPUB chapter ${item.resolvedPath}.`);
    const { headingTitle, text } = extractChapterTitleAndText(
      chapter,
      NodePath.posix.dirname(item.resolvedPath),
    );
    if (!text) continue;
    const chapterIndex = chapters.length + 1;
    const title = (tocLabels.get(item.resolvedPath) ?? headingTitle ?? `Chapter ${chapterIndex}`).slice(
      0,
      300,
    );
    const pageText = text.startsWith("#") ? text : `# ${title}\n\n${text}`;
    totalChars += pageText.length;
    if (totalChars > MAX_EPUB_UNCOMPRESSED_BYTES)
      throw new LibraryPdfExtractionError("EPUB extracted text exceeds safe limits.");
    chapters.push({
      chapterIndex,
      cfi: `epubcfi(/6/${slot * 2}!)`,
      title,
      href: item.href.slice(0, 512),
      text,
    });
    pages.push({ physicalPage: chapterIndex, text: pageText, extractionStatus: "ok" });

    // Only the library preview is bounded by the entry body limit. The reading
    // pages and chapter store retain the entire accepted text, through the last page.
    if (body.length < LIBRARY_MAX_BODY_CHARS) {
      body += ((body ? "\n\n" : "") + pageText).slice(0, LIBRARY_MAX_BODY_CHARS - body.length);
    }
  }
  if (!chapters.length)
    throw new LibraryPdfExtractionError("EPUB archive contains no readable text chapters.");
  return {
    pageCount: chapters.length,
    title: packageTitle.slice(0, 300) || null,
    body,
    pages,
    chapters,
  };
}

function decompressionError(fileName: string, cause: unknown) {
  return new LibraryPdfExtractionError(`Failed to decompress EPUB entry ${fileName}.`, { cause });
}

export function extractEpubFromBuffer(bytes: Buffer): LibraryExtractedEpub {
  const plan = extractBook(bytes.length);
  let step = plan.next();
  while (!step.done) {
    const op = step.value;
    let chunk: Buffer;
    if ("offset" in op) chunk = bytes.subarray(op.offset, op.offset + op.length);
    else {
      try {
        chunk = NodeZlib.inflateRawSync(op.data, { maxOutputLength: op.limit });
      } catch (cause) {
        throw decompressionError(op.fileName, cause);
      }
    }
    step = plan.next(chunk);
  }
  return step.value;
}

async function runFilePlan<T>(file: NodeFSP.FileHandle, plan: Plan<T>): Promise<T> {
  let step = plan.next();
  while (!step.done) {
    const op = step.value;
    let chunk: Buffer;
    if ("offset" in op) {
      chunk = Buffer.allocUnsafe(op.length);
      let done = 0;
      while (done < op.length) {
        const { bytesRead } = await file.read(chunk, done, op.length - done, op.offset + done);
        if (!bytesRead) throw new LibraryPdfExtractionError("Unexpected end of EPUB archive.");
        done += bytesRead;
      }
    } else {
      try {
        chunk = await inflateRaw(op.data, { maxOutputLength: op.limit });
      } catch (cause) {
        throw decompressionError(op.fileName, cause);
      }
    }
    step = plan.next(chunk);
  }
  return step.value;
}

export async function extractEpubFromFile(filePath: string): Promise<LibraryExtractedEpub> {
  const file = await NodeFSP.open(filePath, "r");
  try {
    return await runFilePlan(file, extractBook((await file.stat()).size));
  } finally {
    await file.close();
  }
}

const IMAGE_LIMIT = 24 * 1024 * 1024;
const archiveIndexes = new Map<string, Promise<Archive>>();

async function archiveIndex(file: NodeFSP.FileHandle) {
  const { dev, ino, size, mtimeMs, ctimeMs } = await file.stat();
  const key = [dev, ino, size, mtimeMs, ctimeMs].join(":");
  let index = archiveIndexes.get(key);
  if (!index) {
    // One directory scan per immutable blob, shared by concurrent image loads.
    if (archiveIndexes.size >= 2) archiveIndexes.delete(archiveIndexes.keys().next().value!);
    index = runFilePlan(file, openArchive(size));
    archiveIndexes.set(key, index);
    index.catch(() => {
      if (archiveIndexes.get(key) === index) archiveIndexes.delete(key);
    });
  }
  return { ...(await index) };
}

function safeImagePath(path: string) {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    path === normalizeArchivePath(path) &&
    !/[:\\\u0000-\u001f\u007f]|%(?:2e|2f|5c|3a|00|25)/iu.test(path) &&
    /\.(?:png|jpe?g|gif|webp|svg)$/iu.test(path)
  );
}

type AcceptSize = (width: number, height: number) => boolean;
function rasterMime(path: string, bytes: Buffer, acceptSize?: AcceptSize): string | null {
  const sane = (width: number, height: number) =>
    width > 0 &&
    height > 0 &&
    width <= 32768 &&
    height <= 32768 &&
    width * height <= 64_000_000 &&
    (!acceptSize || acceptSize(width, height));
  if (
    /\.png$/iu.test(path) &&
    bytes.length >= 33 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString("latin1", 12, 16) === "IHDR" &&
    sane(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  )
    return "image/png";
  if (
    /\.gif$/iu.test(path) &&
    bytes.length >= 13 &&
    /^GIF8[79]a$/u.test(bytes.toString("latin1", 0, 6)) &&
    sane(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
  )
    return "image/gif";
  if (
    /\.webp$/iu.test(path) &&
    bytes.length >= 30 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) + 8 <= bytes.length &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    const format = bytes.toString("latin1", 12, 16);
    if (format === "VP8X" && sane(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1))
      return "image/webp";
    if (
      format === "VP8L" &&
      bytes[20] === 0x2f &&
      sane((bytes.readUInt16LE(21) & 0x3fff) + 1, ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) + 1)
    )
      return "image/webp";
    if (
      format === "VP8 " &&
      bytes.readUIntBE(23, 3) === 0x9d012a &&
      sane(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
    )
      return "image/webp";
  }
  if (/\.jpe?g$/iu.test(path) && bytes.length >= 12 && bytes.readUInt16BE(0) === 0xffd8) {
    // Skip Exif and other variable-sized markers to locate the frame dimensions.
    let cursor = 2;
    while (cursor + 9 <= bytes.length && bytes[cursor] === 0xff) {
      while (bytes[cursor] === 0xff) cursor++;
      if (cursor + 8 > bytes.length) break;
      const marker = bytes[cursor++]!;
      const length = bytes.readUInt16BE(cursor);
      if (length < 2 || cursor + length > bytes.length || marker === 0xda || marker === 0xd9) break;
      if (
        marker >= 0xc0 &&
        marker <= 0xc3 &&
        length >= 8 &&
        sane(bytes.readUInt16BE(cursor + 5), bytes.readUInt16BE(cursor + 3))
      )
        return "image/jpeg";
      cursor += length;
    }
  }
  return null;
}

function* imageFromArchive(archive: Archive, path: string, acceptSize?: AcceptSize): Plan<EpubImage | null> {
  if (/\.svg$/iu.test(path)) {
    const wrapper = archive.entries.get(path);
    if (!wrapper || Math.max(wrapper.compressedSize, wrapper.uncompressedSize) > 1024 * 1024) return null;
    const xml = yield* readXml(archive, path);
    if (!xml || !/<(?:svg:)?svg\b/iu.test(xml)) return null;
    const attrs = /<(?:svg:)?image\b([^>]*)>/iu.exec(xml)?.[1] ?? "";
    const href = extractXmlAttr(attrs, "xlink:href") || extractXmlAttr(attrs, "href");
    if (!href) return null;
    path = resolveRelativeArchiveHref(NodePath.posix.dirname(path), href);
    if (!safeImagePath(path) || /\.svg$/iu.test(path)) return null;
  }
  const image = archive.entries.get(path);
  if (!image || Math.max(image.compressedSize, image.uncompressedSize) > IMAGE_LIMIT) return null;
  const bytes = yield* readMember(archive, path);
  const mime = bytes && rasterMime(path, bytes, acceptSize);
  return mime && bytes ? { bytes, mime } : null;
}

type EpubImage = { bytes: Buffer; mime: string };

async function readArchiveResource<T>(
  filePath: string,
  plan: (archive: Archive) => Plan<T>,
): Promise<T | null> {
  try {
    const file = await NodeFSP.open(filePath, "r");
    try {
      const archive = await archiveIndex(file);
      return await runFilePlan(file, plan(archive));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (
      error instanceof LibraryPdfExtractionError ||
      error instanceof LibraryValidationError ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return null;
    throw error;
  }
}

/** Read a single decoded, archive-relative path. Never serve SVG/XML or follow a remote URL. */
export async function readEpubImage(filePath: string, archivePath: string): Promise<EpubImage | null> {
  if (!safeImagePath(archivePath)) return null;
  return readArchiveResource(filePath, (archive) => imageFromArchive(archive, archivePath));
}

type ChapterAddress = Pick<LibraryBookChapter, "chapterIndex" | "href">;
interface EpubLink {
  text: string;
  targetPage: number;
}

function* chapterLinks(
  archive: Archive,
  chapters: readonly ChapterAddress[],
  physicalPage: number,
): Plan<EpubLink[]> {
  const { opf, opfDir } = yield* readPackage(archive);
  const spine = spineItems(opf, parseManifest(opf, opfDir));
  const pages = new Set(spine.map((row) => row.item.resolvedPath));
  const addresses = new Map<string, number>();
  const seen = new Set<number>();
  let source = "";
  for (const chapter of chapters) {
    const { chapterIndex: page, href } = chapter;
    if (!Number.isSafeInteger(page) || page < 1 || seen.has(page)) return [];
    seen.add(page);
    const path = resolveRelativeArchiveHref(opfDir, href);
    if (!path || !pages.has(path) || !archive.entries.has(path)) continue;
    // A chapter path appearing twice is not a unique destination.
    addresses.set(path, addresses.has(path) ? 0 : page);
    if (page === physicalPage) source = path;
  }
  const entry = archive.entries.get(source);
  if (
    !entry ||
    addresses.get(source) !== physicalPage ||
    Math.max(entry.compressedSize, entry.uncompressedSize) > 2 * 1024 * 1024
  )
    return [];
  const xml = yield* readXml(archive, source);
  if (!xml || /<base\b|\bxml:base\s*=/iu.test(xml)) return [];
  const content = xml
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(head|script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, "");
  const directory = NodePath.posix.dirname(source);
  const labels = new Map<string, { link: EpubLink; href: string } | null>();
  let anchor: { start: number; href: string } | null = null;
  for (const tag of content.matchAll(/<(\/?)(?:[\w.-]+:)?a\b([^>]*)>/giu)) {
    if (!tag[1]) {
      const href = extractXmlAttr(tag[2] ?? "", "href");
      anchor = href ? { start: tag.index + tag[0].length, href } : null;
      continue;
    }
    if (!anchor) continue;
    const { start, href } = anchor;
    anchor = null;
    const text = decodeXmlEntities(content.slice(start, tag.index).replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim();
    if (!text || text.length > 512) continue;
    const key = text.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
    const target = resolveRelativeArchiveHref(directory, href);
    const targetPage = addresses.get(target);
    // Neither arbitrary file paths nor external URLs are sent to the client.
    if (!targetPage || targetPage === physicalPage || (labels.has(key) && labels.get(key)?.href !== href)) {
      labels.set(key, null);
    } else labels.set(key, { link: { text, targetPage }, href });
    if (labels.size > 4096) return [];
  }
  return Array.from(labels.values()).flatMap((value) => (value ? [value.link] : []));
}

/** Resolve links from one XHTML chapter to unambiguous locations in this book's spine. */
export async function readEpubLinks(
  filePath: string,
  chapters: readonly ChapterAddress[],
  physicalPage: number,
): Promise<EpubLink[]> {
  if (
    !Number.isSafeInteger(physicalPage) ||
    physicalPage < 1 ||
    !chapters.length ||
    chapters.length > MAX_EPUB_ARCHIVE_ENTRIES
  )
    return [];
  return (
    (await readArchiveResource(filePath, (archive) => chapterLinks(archive, chapters, physicalPage))) ?? []
  );
}

const coverLabel = /^(?:(?:front[ _-]?)?cover(?:[ _-]?(?:image|img|page))?|封面(?:页|图片|图)?)$/iu;
const coverDocument = /\.(?:x?html?|xht)$/iu;

function namedCover(path: string) {
  return coverLabel.test(NodePath.posix.parse(path).name);
}

function* coverPage(
  archive: Archive,
  path: string,
  evidence: "explicit" | "toc" | "front",
): Plan<EpubImage | null> {
  const entry = archive.entries.get(path);
  if (
    !entry ||
    !coverDocument.test(path) ||
    Math.max(entry.compressedSize, entry.uncompressedSize) > 1024 * 1024
  )
    return null;
  const xml = yield* readXml(archive, path);
  if (!xml) return null;
  const page = xml.replace(/<!--[\s\S]*?-->/gu, "").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, "");
  const body = page.replace(/<head\b[^>]*>[\s\S]*?<\/head>/giu, "");
  const title = /<title\b[^>]*>([^<]*)<\/title>/iu.exec(page)?.[1]?.trim() ?? "";
  const coverTitle =
    coverLabel.test(decodeXmlEntities(title)) || /\bepub:type\s*=\s*["']cover["']/iu.test(body);
  const firstImage = /<(?:[\w.-]+:)?(?:img|image)\b/iu.exec(body);
  if (!firstImage) return null;
  const prefix = decodeXmlEntities(body.slice(0, firstImage.index).replace(/<[^>]+>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
  // A heading immediately followed by an image is useful even when the rest
  // of the file is copyright or foreword text. Never guess from spine order.
  const startsWithCover = coverLabel.test(prefix) || (!prefix && (coverTitle || evidence === "toc"));
  const images = new Set<string>();
  const identified = new Set<string>();
  let firstEnd = 0;
  let count = 0;
  const hints: { path: string; alt: string }[] = [];
  for (const match of body.matchAll(/<(?:[\w.-]+:)?(img|image)\b([^>]*)>/giu)) {
    count++;
    if (count === 1) firstEnd = match.index + match[0].length;
    else if (count === 2 && startsWithCover && images.size === 1) {
      // A copyright page in the same file can carry a separate publisher logo.
      const followingText = decodeXmlEntities(
        body.slice(firstEnd, match.index).replace(/<[^>]+>/gu, " "),
      ).trim();
      if (/^(?:版权(?:信息|页|声明)?|copyright\b|©)/iu.test(followingText)) break;
    }
    const attrs = match[2] ?? "";
    const href =
      match[1]?.toLowerCase() === "img"
        ? extractXmlAttr(attrs, "src")
        : extractXmlAttr(attrs, "xlink:href") || extractXmlAttr(attrs, "href");
    const target = href ? resolveRelativeArchiveHref(NodePath.posix.dirname(path), href) : "";
    if (!safeImagePath(target)) {
      if (match.index === firstImage.index) return null;
      continue;
    }
    const alt = extractXmlAttr(attrs, "alt") ?? "";
    if (count === 1 && /(?:书背|封底|背面|条形?码|back[ -]?cover|barcode)/iu.test(alt)) return null;
    if (count <= 2) hints.push({ path: target, alt });
    images.add(target);
    if (namedCover(target) || coverLabel.test(extractXmlAttr(attrs, "id") ?? "") || coverLabel.test(alt))
      identified.add(target);
  }
  // Some books group the front and ISBN barcode on a single catalog page.
  // Require independent labels and dimensions for both, never just their order.
  const [front, code] = hints;
  if (
    evidence === "toc" &&
    coverLabel.test(decodeXmlEntities(title)) &&
    count === 2 &&
    front &&
    code &&
    /(?:封面|\bcover)$/iu.test(front.alt) &&
    !/(?:封面设计|设计|内页|插图|poster|design)/iu.test(front.alt) &&
    /\bISBN/iu.test(code.alt) &&
    /条形?码|barcode/iu.test(code.alt) &&
    (archive.entries.get(code.path)?.uncompressedSize ?? Infinity) <= 512 * 1024
  ) {
    const barcode = yield* imageFromArchive(archive, code.path, (w, h) => w > h && w <= 768 && h <= 512);
    return barcode
      ? yield* imageFromArchive(archive, front.path, (w, h) => w >= 180 && h >= 240 && h > w && h <= w * 2)
      : null;
  }
  if (evidence !== "explicit" && !startsWithCover && !identified.size) return null;
  const candidates = identified.size ? identified : images;
  if (candidates.size !== 1) return null;
  return yield* imageFromArchive(archive, candidates.values().next().value!);
}

function* coverFromArchive(archive: Archive): Plan<EpubImage | null> {
  const { opf, opfDir } = yield* readPackage(archive);
  const metadata = new Set<string>();
  const declarations = new Set<string>();
  const legacy = new Set<string>();
  const guide = new Set<string>();
  const namedImages = new Set<string>();
  const namedPages = new Set<string>();
  for (const match of opf.matchAll(/<(?:[\w.-]+:)?meta\b([^>]*)>/giu)) {
    const attrs = match[1] ?? "";
    const id = extractXmlAttr(attrs, "content");
    if (id && extractXmlAttr(attrs, "name")?.toLowerCase() === "cover") metadata.add(id);
  }
  const frontIds = new Map<string, string>();
  const navigation = new Map<string, boolean>();
  for (const match of opf.matchAll(/<(?:[\w.-]+:)?itemref\b([^>]*)>/giu)) {
    const id = extractXmlAttr(match[1] ?? "", "idref");
    if (id) frontIds.set(id, "");
    if (frontIds.size === 3) break;
  }
  for (const match of opf.matchAll(/<(?:[\w.-]+:)?(item|reference)\b([^>]*)>/giu)) {
    const attrs = match[2] ?? "";
    const href = extractXmlAttr(attrs, "href");
    if (!href) continue;
    const path = resolveRelativeArchiveHref(opfDir, href);
    if (!archive.entries.has(path)) continue;
    if (match[1]?.toLowerCase() === "reference") {
      if (extractXmlAttr(attrs, "type")?.toLowerCase() === "cover") guide.add(path);
      continue;
    }
    const id = extractXmlAttr(attrs, "id") ?? "";
    if (frontIds.has(id) && coverDocument.test(path)) frontIds.set(id, path);
    const properties = (extractXmlAttr(attrs, "properties") ?? "").split(/\s+/u);
    if (properties.includes("cover-image")) declarations.add(path);
    if (properties.includes("nav") && coverDocument.test(path)) navigation.set(path, true);
    if (/\.ncx$/iu.test(path)) navigation.set(path, false);
    if (metadata.has(id)) legacy.add(path);
    if (coverLabel.test(id)) {
      if (safeImagePath(path)) namedImages.add(path);
      else if (coverDocument.test(path)) namedPages.add(path);
    }
  }
  for (const path of archive.entries.keys()) {
    if (!namedCover(path)) continue;
    if (safeImagePath(path)) namedImages.add(path);
    else if (coverDocument.test(path)) namedPages.add(path);
  }
  // Prefer EPUB 3 properties, EPUB 2 metadata and the guide in that order.
  // Ambiguous candidates are left to the book's typographic fallback.
  for (const group of [declarations, legacy, guide, namedImages, namedPages]) {
    if (group.size > 1) return null;
    const path = group.values().next().value;
    if (!path) continue;
    return safeImagePath(path)
      ? yield* imageFromArchive(archive, path)
      : yield* coverPage(archive, path, "explicit");
  }
  const toc = new Set<string>();
  for (const [path, nav] of Array.from(navigation).slice(0, 2)) {
    const entry = archive.entries.get(path)!;
    if (Math.max(entry.compressedSize, entry.uncompressedSize) > 2 * 1024 * 1024) continue;
    const xml = yield* readXml(archive, path);
    if (!xml) continue;
    const labels = nav ? parseNavXhtmlLabels : parseNcxLabels;
    for (const [target, label] of labels(xml, NodePath.posix.dirname(path))) {
      if (coverLabel.test(label) && archive.entries.has(target)) toc.add(target);
    }
  }
  // An anthology may list a separate cover for each volume. Prefer the
  // opening cover; inspect a later page only when uniquely identified.
  const frontPages = Array.from(frontIds.values()).filter(Boolean);
  const candidates = new Set([...frontPages, ...(toc.size === 1 ? toc : [])]);
  for (const path of candidates) {
    const image = yield* coverPage(archive, path, toc.has(path) ? "toc" : "front");
    if (image) return image;
  }
  return null;
}

export async function readEpubCover(filePath: string): Promise<EpubImage | null> {
  return readArchiveResource(filePath, coverFromArchive);
}

/**
 * Builds a standards-compliant uncompressed EPUB 3 buffer from chapters (used in tests and fixtures).
 */
export function buildMinimalEpubBuffer(spec: {
  readonly title: string;
  readonly chapters: ReadonlyArray<{ readonly title: string; readonly html: string }>;
}): Buffer {
  const escapeXml = (str: string) =>
    str.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");

  const entries: Array<{ readonly name: string; readonly data: Buffer }> = [
    {
      name: "mimetype",
      data: Buffer.from("application/epub+zip", "utf8"),
    },
    {
      name: "META-INF/container.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
        "utf8",
      ),
    },
  ];

  const manifestLines: string[] = [];
  const spineLines: string[] = [];
  spec.chapters.forEach((chapter, idx) => {
    const id = `ch${idx + 1}`;
    const href = `chapter-${idx + 1}.xhtml`;
    manifestLines.push(`    <item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineLines.push(`    <itemref idref="${id}"/>`);
    entries.push({
      name: `OEBPS/${href}`,
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>${escapeXml(chapter.title)}</title></head>
  <body>
    <h1>${escapeXml(chapter.title)}</h1>
    ${chapter.html}
  </body>
</html>`,
        "utf8",
      ),
    });
  });

  entries.push({
    name: "OEBPS/content.opf",
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:00000000-0000-0000-0000-000000000001</dc:identifier>
    <dc:title>${escapeXml(spec.title)}</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
${manifestLines.join("\n")}
  </manifest>
  <spine>
${spineLines.join("\n")}
  </spine>
</package>`,
      "utf8",
    ),
  });

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const checksum = NodeZlib.crc32(entry.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_MAGIC, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(entry.data.byteLength, 18);
    localHeader.writeUInt32LE(entry.data.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_MAGIC, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(entry.data.byteLength, 20);
    centralHeader.writeUInt32LE(entry.data.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + entry.data.byteLength;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_MAGIC, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

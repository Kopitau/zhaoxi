// @effect-diagnostics nodeBuiltinImport:off -- Pure non-Effect PDF worker resolves pdfjs-dist assets and reads files from disk.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { LibraryPdfExtractionError } from "../errors.ts";
import {
  LIBRARY_MAX_BODY_CHARS,
  LIBRARY_MAX_TITLE_CHARS,
  LIBRARY_PDF_MAX_EXTRACT_CHARS,
  type LibraryEntryPage,
  type LibraryExtractedPdf,
} from "../types.ts";

interface PdfjsTextItem {
  readonly str?: unknown;
  readonly hasEOL?: unknown;
  readonly height?: unknown;
  readonly width?: unknown;
  readonly transform?: ReadonlyArray<number>;
}

interface PdfjsPageProxy {
  readonly getTextContent: () => Promise<{ readonly items: ReadonlyArray<PdfjsTextItem> }>;
  readonly cleanup: () => void;
}

interface PdfjsDocumentProxy {
  readonly numPages: number;
  readonly getPage: (pageNumber: number) => Promise<PdfjsPageProxy>;
  readonly getMetadata: () => Promise<{ readonly info?: { readonly Title?: unknown } | undefined }>;
  readonly cleanup?: () => Promise<void> | void;
}

interface PdfjsLoadingTask {
  readonly promise: Promise<PdfjsDocumentProxy>;
  readonly destroy: () => Promise<void>;
}

interface PdfjsDataRangeTransport {
  onDataRange(begin: number, chunk: Uint8Array): void;
  requestDataRange(begin: number, end: number): void;
  abort(): void;
}

interface PdfjsLegacyModule {
  readonly GlobalWorkerOptions: { workerSrc: string };
  readonly PDFDataRangeTransport?: new (
    length: number,
    initialData: Uint8Array,
    progressiveDone?: boolean,
  ) => PdfjsDataRangeTransport;
  readonly getDocument: (params: Record<string, unknown>) => PdfjsLoadingTask;
}

export interface PdfjsAssetLocations {
  readonly pdfModuleUrl: string;
  readonly workerModuleUrl: string;
  readonly cMapUrl: string;
  readonly standardFontDataUrl: string;
  readonly wasmUrl: string;
}

// PDF.js validates URL-style trailing slashes even in Node, then passes
// the value to fs.readFile. Keep spaces/CJK unescaped and avoid file:// strings.
export function pdfAssetDirectory(dir: string, windows = NodePath.sep === "\\"): string {
  const path = windows
    ? dir.replace(/^\\\\\?\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\(?=[A-Za-z]:\\)/u, "").replaceAll("\\", "/")
    : dir;
  return path.endsWith("/") ? path : `${path}/`;
}

export function resolvePdfjsAssetLocations(options?: {
  readonly assetDirOverride?: string | undefined;
  readonly executablePath?: string | undefined;
}): PdfjsAssetLocations {
  const candidates: string[] = [];

  if (options?.assetDirOverride?.trim()) {
    candidates.push(NodePath.resolve(options.assetDirOverride.trim()));
  }

  const resolvers: Array<() => string | null> = [
    () => {
      try {
        const req = NodeModule.createRequire(import.meta.url);
        return NodePath.dirname(req.resolve("pdfjs-dist/package.json"));
      } catch {
        return null;
      }
    },
    () => {
      if (!options?.executablePath) return null;
      try {
        const req = NodeModule.createRequire(options.executablePath);
        return NodePath.dirname(req.resolve("pdfjs-dist/package.json"));
      } catch {
        return null;
      }
    },
  ];

  for (const resolve of resolvers) {
    const found = resolve();
    if (found) candidates.push(found);
  }

  if (options?.executablePath) {
    const execDir = NodePath.dirname(options.executablePath);
    candidates.push(NodePath.join(execDir, "node_modules", "pdfjs-dist"));
    candidates.push(NodePath.join(execDir, "pdfjs-dist"));
  }

  for (const root of candidates) {
    const pdfMjs = NodePath.join(root, "legacy", "build", "pdf.mjs");
    const workerMjs = NodePath.join(root, "legacy", "build", "pdf.worker.mjs");
    const cmapsDir = NodePath.join(root, "cmaps");
    const fontsDir = NodePath.join(root, "standard_fonts");
    if (
      NodeFS.existsSync(pdfMjs) &&
      NodeFS.existsSync(workerMjs) &&
      NodeFS.existsSync(cmapsDir) &&
      NodeFS.existsSync(fontsDir)
    ) {
      return {
        pdfModuleUrl: NodeURL.pathToFileURL(pdfMjs).href,
        workerModuleUrl: NodeURL.pathToFileURL(workerMjs).href,
        cMapUrl: pdfAssetDirectory(cmapsDir),
        standardFontDataUrl: pdfAssetDirectory(fontsDir),
        wasmUrl: pdfAssetDirectory(NodePath.join(root, "wasm")),
      };
    }
  }

  throw new LibraryPdfExtractionError(
    "pdfjs-dist runtime modules and font/CMap assets could not be located.",
    { retryable: true },
  );
}

type WordRun = { x: number; width: number; text: string };

interface GeometricLine {
  readonly tokens: WordRun[];
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
  readonly text: string;
}

const CANONICAL_HEADING_RE =
  /^(?:Abstract|Introduction|Background|Related Work|Preliminaries|Problem Formulation|Method(?:ology)?|Approach|Architecture|Model|Experiments?|Evaluation|Results?|Ablation(?:\s+Studies?)?|Analysis|Discussion|Limitations?|Conclusion(?:s)?|Acknowledgments?|Acknowledgements?|References|Appendix(?:\s+[A-Z0-9.:-]*)?|(?:[1-9]|1\d)(?:\.\d+){0,2}\.?\s+[A-Z][a-zA-Z0-9\s:-]{3,80}|[A-Z]\.\d*\s+[A-Z][a-zA-Z0-9\s:-]{3,80})$/u;

const AFFILIATION_LINE_RE = /\b1\s+[A-Z]{2,}\s+2\s+[A-Z]{2,}/u;

const FIGURE_CAPTION_RE = /^(?:Fig(?:ure)?\.?|Table|Tab\.?|Algorithm)\s*\d+[a-z]?(?:[.:]|\s)/iu;

function isVerticalMarginStamp(item: PdfjsTextItem): boolean {
  const t = item.transform;
  if (!t || t.length < 6) return false;
  // Rotated ~90deg text (e.g. arXiv:2612.11711v2 [cs.AI] vertical stamp on left margin)
  const a = Math.abs(t[0] ?? 0);
  const b = Math.abs(t[1] ?? 0);
  return b > a * 2 && b > 1;
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)] ?? fallback;
}

function joinLineWords(tokens: ReadonlyArray<{ x: number; width: number; text: string }>): string {
  if (tokens.length === 0) return "";
  let out = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i]!;
    if (i === 0) {
      out = cur.text;
      continue;
    }
    const prev = tokens[i - 1]!;
    const gap = cur.x - (prev.x + prev.width);
    const needSpace =
      !out.endsWith(" ") &&
      !cur.text.startsWith(" ") &&
      !/^[,.;:!?)\]}]$/u.test(cur.text) &&
      (gap > 1.2 || (/[A-Za-z0-9]$/u.test(out) && /^[A-Za-z0-9(]/u.test(cur.text)));
    out += needSpace ? ` ${cur.text}` : cur.text;
  }
  return out.replace(/[ \t]{2,}/gu, " ").trim();
}

// Some generators emit both columns one baseline at a time. Only reorder
// consecutive pairs of prose lines with a stable gutter. Short table cells,
// isolated captions and the usual column-major PDF stream keep their order.
function orderColumns(lines: GeometricLine[]): GeometricLine[] {
  const ordered: GeometricLine[] = [];
  const pairs: { left: GeometricLine; right: GeometricLine; original: GeometricLine[] }[] = [];
  function flush() {
    if (pairs.length >= 4) {
      for (const pair of pairs) ordered.push(pair.left);
      for (const pair of pairs) ordered.push(pair.right);
    } else {
      for (const pair of pairs) ordered.push(...pair.original);
    }
    pairs.length = 0;
  }
  function prose(line: GeometricLine) {
    return !FIGURE_CAPTION_RE.test(line.text) && (line.text.match(/[a-z]{2,}/giu)?.length ?? 0) >= 5;
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = lines[i + 1];
    const size = line.fontSize;
    const separate = next && Math.abs(next.y - line.y) < size * 0.3 && next.x > line.x + 14 * size;
    const runs = separate ? line.tokens.concat(next.tokens) : line.tokens;
    const split = runs.findIndex((r, j) => {
      const prev = runs[j - 1];
      return prev && prev.width > 0 && r.x - prev.x - prev.width >= 1.4 * size && r.x - line.x >= 14 * size;
    });
    if (split > 0 && (!separate || split === line.tokens.length)) {
      const leftRuns = runs.slice(0, split);
      const rightRuns = runs.slice(split);
      const left = { ...line, tokens: leftRuns, text: joinLineWords(leftRuns) };
      const right = { ...line, x: rightRuns[0]!.x, tokens: rightRuns, text: joinLineWords(rightRuns) };
      if (prose(left) && prose(right)) {
        const prior = pairs.at(-1);
        if (
          prior &&
          (Math.abs(prior.left.x - left.x) > size * 1.6 ||
            Math.abs(prior.right.x - right.x) > size * 1.6 ||
            prior.left.y - left.y < size * 0.7 ||
            prior.left.y - left.y > size * 2)
        )
          flush();
        pairs.push({ left, right, original: separate ? [line, next] : [line] });
        if (separate) i++;
        continue;
      }
    }
    flush();
    ordered.push(line);
  }
  flush();
  return ordered;
}

export function normalizePageText(items: ReadonlyArray<PdfjsTextItem>): string {
  const hasGeometry = items.some(
    (it) => Array.isArray(it.transform) && it.transform.length >= 6 && typeof it.str === "string",
  );
  if (!hasGeometry) {
    const parts: string[] = [];
    for (const item of items) {
      if (typeof item.str !== "string") continue;
      const cleaned = item.str.replace(/\u0000/gu, "");
      if (cleaned.length > 0) parts.push(cleaned);
      if (item.hasEOL === true) parts.push("\n");
      else if (cleaned.length > 0 && !cleaned.endsWith(" ")) parts.push(" ");
    }
    return parts
      .join("")
      .replace(/[ \t]+\n/gu, "\n")
      .replace(/\n{3,}/gu, "\n\n")
      .replace(/[ \t]{2,}/gu, " ")
      .trim();
  }

  // Group text runs into visual lines using PDF baseline Y coordinates
  const rawLines: GeometricLine[] = [];
  let curTokens: Array<{ x: number; width: number; text: string }> = [];
  let curY: number | null = null;
  let curX = 0;
  let curFontSizes: number[] = [];

  const flushLine = () => {
    if (curTokens.length === 0 || curY === null) return;
    const text = joinLineWords(curTokens);
    if (text.length > 0) {
      rawLines.push({
        tokens: curTokens,
        x: curX,
        y: curY,
        fontSize: median(curFontSizes, 10),
        text,
      });
    }
    curTokens = [];
    curY = null;
    curFontSizes = [];
  };

  for (const item of items) {
    if (typeof item.str !== "string") continue;
    if (isVerticalMarginStamp(item)) continue;
    const cleaned = item.str.replace(/\u0000/gu, "");
    const t = item.transform;
    const x: number = t && typeof t[4] === "number" ? t[4] : 0;
    const y: number = t && typeof t[5] === "number" ? t[5] : (curY ?? 0);
    const width = typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0;
    const rawH =
      typeof item.height === "number" && item.height > 0
        ? item.height
        : t
          ? Math.hypot(t[0] ?? 0, t[1] ?? 0)
          : 10;
    const fontSize = rawH > 0.5 ? rawH : 10;

    if (cleaned.trim().length === 0) {
      if (item.hasEOL === true) flushLine();
      continue;
    }

    const sameLine = curY !== null && Math.abs(y - curY) <= Math.max(3, fontSize * 0.45);
    if (!sameLine && curTokens.length > 0) {
      flushLine();
    }
    if (curY === null) {
      curY = y;
      curX = x;
    } else if (x < curX) {
      curX = x;
    }
    curTokens.push({ x, width, text: cleaned });
    curFontSizes.push(fontSize);
    if (item.hasEOL === true) {
      flushLine();
    }
  }
  flushLine();

  const lines = orderColumns(rawLines);
  if (lines.length === 0) return "";

  // Compute body font size and typical line step for paragraph/heading detection
  const bodyFont = median(
    lines.filter((l) => l.text.length >= 25).map((l) => l.fontSize),
    median(lines.map((l) => l.fontSize), 10),
  );
  const positiveSteps: number[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const dy = lines[i - 1]!.y - lines[i]!.y;
    if (dy > 2 && dy < bodyFont * 3) {
      positiveSteps.push(dy);
    }
  }
  const normalStep = median(positiveSteps, bodyFont * 1.25);

  const paragraphs: string[] = [];
  let buf = "";
  let prevLine: GeometricLine | null = null;

  const flushParagraph = () => {
    const trimmed = buf.replace(/[ \t]{2,}/gu, " ").trim();
    if (trimmed.length > 0) {
      paragraphs.push(trimmed);
    }
    buf = "";
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    // Skip lone page number footers/headers
    if (/^\d{1,3}$/u.test(line.text) && (i === 0 || i === lines.length - 1)) {
      continue;
    }

    const isLargeHeading =
      line.fontSize >= bodyFont * 1.18 &&
      line.text.length <= 120 &&
      !/[.!?]$/u.test(line.text);
    const isCanonicalHeading =
      line.text.length <= 96 &&
      !AFFILIATION_LINE_RE.test(line.text) &&
      CANONICAL_HEADING_RE.test(line.text) &&
      line.fontSize >= bodyFont * 0.98;
    const isCaptionStart = FIGURE_CAPTION_RE.test(line.text);

    if (isCanonicalHeading || (isLargeHeading && i < 3)) {
      flushParagraph();
      paragraphs.push(isLargeHeading && i < 2 ? `# ${line.text}` : `## ${line.text}`);
      prevLine = line;
      continue;
    }

    let breakBefore = false;
    if (prevLine) {
      const dy = prevLine.y - line.y;
      const columnJump = dy < -normalStep * 2;
      const verticalGap = dy > normalStep * 1.42;
      const prevEndedSentence = /[.!?。！？"”)\]]$/u.test(prevLine.text);
      const indented = line.x - prevLine.x > 10 && prevEndedSentence;
      const fontChange = Math.abs(line.fontSize - prevLine.fontSize) > bodyFont * 0.18;
      if (columnJump || verticalGap || indented || isCaptionStart || (fontChange && prevEndedSentence)) {
        breakBefore = true;
      }
    }

    if (breakBefore) {
      flushParagraph();
    }

    if (!buf) {
      buf = line.text;
    } else if (/[A-Za-z]-$/u.test(buf) && /^[a-z]/u.test(line.text)) {
      // Rejoin hyphenated line breaks cleanly
      buf = buf.slice(0, -1) + line.text;
    } else {
      buf = `${buf} ${line.text}`;
    }
    prevLine = line;
  }
  flushParagraph();

  return paragraphs.join("\n\n").trim();
}

const LARGE_PDF_RANGE_THRESHOLD_BYTES = 16 * 1024 * 1024;

export interface ExtractPdfPagesOptions {
  readonly maxTotalChars?: number | undefined;
  readonly maxBodyChars?: number | undefined;
  readonly maxDurationMs?: number | undefined;
  readonly assetDirOverride?: string | undefined;
  readonly executablePath?: string | undefined;
}

/**
 * Extracts 1-based physical page texts from a PDF file using `pdfjs-dist` legacy Node build
 * with explicit `cmaps/` and `standard_fonts/` asset directories.
 * Always preserves the true `pageCount` (`doc.numPages`), distinguishing `ok`, `empty_scan`,
 * `truncated`, and `skipped` pages.
 */
export async function extractPdfPagesFromFile(
  pdfFilePath: string,
  options: ExtractPdfPagesOptions = {},
): Promise<LibraryExtractedPdf> {
  const maxTotalChars = options.maxTotalChars ?? LIBRARY_PDF_MAX_EXTRACT_CHARS;
  const maxBodyChars = options.maxBodyChars ?? LIBRARY_MAX_BODY_CHARS;
  const maxDurationMs = options.maxDurationMs;
  const startedAt = performance.now();

  const stat = await NodeFSP.stat(pdfFilePath).catch((cause) => {
    throw new LibraryPdfExtractionError("Unable to read PDF file for text extraction.", {
      retryable: true,
      cause,
    });
  });

  if (stat.size === 0) {
    throw new LibraryPdfExtractionError("PDF file is empty.", { retryable: false });
  }

  const assets = resolvePdfjsAssetLocations({
    assetDirOverride: options.assetDirOverride,
    executablePath: options.executablePath,
  });

  const pdfjs = (await import(assets.pdfModuleUrl)) as PdfjsLegacyModule;
  pdfjs.GlobalWorkerOptions.workerSrc = assets.workerModuleUrl;

  let fileHandle: NodeFSP.FileHandle | null = null;
  let rangeClosed = false;
  let rangeFailure: ((err: unknown) => void) | null = null;
  const rangeErrorPromise = new Promise<never>((_, reject) => {
    rangeFailure = reject;
  });
  // Avoid unhandledRejection if extraction finishes normally before any range error.
  rangeErrorPromise.catch(() => undefined);
  let sourceOptions: Record<string, unknown>;

  async function readExactRange(handle: NodeFSP.FileHandle, begin: number, size: number): Promise<Uint8Array> {
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size && !rangeClosed) {
      const { bytesRead } = await handle.read(buf, offset, size - offset, begin + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, offset);
  }

  if (stat.size > LARGE_PDF_RANGE_THRESHOLD_BYTES && pdfjs.PDFDataRangeTransport) {
    const chunkSize = stat.size > 64 * 1024 * 1024 ? 524_288 : 262_144;
    fileHandle = await NodeFSP.open(pdfFilePath, "r").catch((cause) => {
      throw new LibraryPdfExtractionError("Unable to open PDF file for text extraction.", {
        retryable: true,
        cause,
      });
    });
    const initialLen = Math.min(chunkSize, stat.size);
    const initialData = await readExactRange(fileHandle, 0, initialLen).catch(async (cause) => {
      await fileHandle?.close().catch(() => undefined);
      fileHandle = null;
      throw new LibraryPdfExtractionError("Unable to read PDF file for text extraction.", {
        retryable: true,
        cause,
      });
    });
    const handle = fileHandle;
    const totalLength = stat.size;
    class NodeFileRangeTransport extends pdfjs.PDFDataRangeTransport {
      override requestDataRange(begin: number, end: number) {
        if (rangeClosed) return;
        const size = Math.max(0, Math.min(end, totalLength) - begin);
        if (size === 0) {
          this.onDataRange(begin, new Uint8Array(0));
          return;
        }
        void readExactRange(handle, begin, size)
          .then((data) => {
            if (!rangeClosed) {
              this.onDataRange(begin, data);
            }
          })
          .catch((cause) => {
            if (rangeClosed) return;
            rangeClosed = true;
            rangeFailure?.(
              new LibraryPdfExtractionError("Unable to read PDF file range for text extraction.", {
                retryable: true,
                cause,
              }),
            );
          });
      }
      override abort() {
        rangeClosed = true;
      }
    }
    sourceOptions = {
      range: new NodeFileRangeTransport(totalLength, initialData, true),
      rangeChunkSize: chunkSize,
      disableAutoFetch: true,
      disableStream: true,
    };
  } else {
    const bytes = await NodeFSP.readFile(pdfFilePath).catch((cause) => {
      throw new LibraryPdfExtractionError("Unable to read PDF file for text extraction.", {
        retryable: true,
        cause,
      });
    });
    sourceOptions = {
      data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    };
  }

  const loadingTask = pdfjs.getDocument({
    ...sourceOptions,
    cMapUrl: assets.cMapUrl,
    cMapPacked: true,
    standardFontDataUrl: assets.standardFontDataUrl,
    wasmUrl: assets.wasmUrl,
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });

  let doc: PdfjsDocumentProxy | null = null;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const openPromise = loadingTask.promise.catch((cause) => {
      throw new LibraryPdfExtractionError("Unable to parse PDF document.", {
        retryable: false,
        cause,
      });
    });
    const racers: Array<Promise<PdfjsDocumentProxy>> = [openPromise, rangeErrorPromise];
    if (maxDurationMs !== undefined) {
      const openBudget = Math.max(5_000, maxDurationMs);
      racers.push(
        new Promise<never>((_, reject) => {
          openTimer = setTimeout(() => {
            rangeClosed = true;
            void loadingTask.destroy().catch(() => undefined);
            reject(
              new LibraryPdfExtractionError("PDF document parsing timed out.", {
                retryable: true,
              }),
            );
          }, openBudget);
          openTimer.unref?.();
        }),
      );
    }
    doc = await Promise.race(racers);
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }

    const pageCount = Math.max(0, Math.trunc(doc.numPages));
    let title: string | null = null;
    try {
      const metadata = await doc.getMetadata();
      if (typeof metadata.info?.Title === "string") {
        const cleanedTitle = metadata.info.Title.replace(/\u0000/gu, "")
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, LIBRARY_MAX_TITLE_CHARS);
        // Browser-generated PDFs can inherit the empty tab as their title.
        // Leave it unset so the importer's filename (including CJK) wins.
        if (cleanedTitle && !/^(?:about:blank(?:#.*)?|untitled|无标题)$/iu.test(cleanedTitle)) {
          title = cleanedTitle;
        }
      }
    } catch {
      // Metadata parsing is optional.
    }

    const pages: LibraryEntryPage[] = [];
    const bodyParts: string[] = [];
    let bodyChars = 0;
    let totalExtractedChars = 0;
    let budgetExceeded = false;
    let lastYieldAt = performance.now();

    for (let physicalPage = 1; physicalPage <= pageCount; physicalPage += 1) {
      const nowMs = performance.now();
      if (
        !budgetExceeded &&
        maxDurationMs !== undefined &&
        physicalPage > 1 &&
        nowMs - startedAt >= maxDurationMs
      ) {
        budgetExceeded = true;
      }
      if (totalExtractedChars >= maxTotalChars || budgetExceeded) {
        pages.push({
          physicalPage,
          text: "",
          extractionStatus: "skipped",
        });
        continue;
      }

      // Yield frequently so local HTTP API requests (delete, role update, shelf list) stay responsive.
      if (physicalPage % 2 === 0 || nowMs - lastYieldAt >= 12) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYieldAt = performance.now();
      }

      let page: PdfjsPageProxy | null = null;
      let pageTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const remainingBudget =
          maxDurationMs !== undefined
            ? Math.max(250, maxDurationMs - (performance.now() - startedAt))
            : undefined;
        const extractOnePage = async (): Promise<string> => {
          const loaded = await doc!.getPage(physicalPage);
          page = loaded;
          const content = await loaded.getTextContent();
          return normalizePageText(content.items);
        };
        const rawText =
          remainingBudget !== undefined
            ? await Promise.race([
                extractOnePage(),
                rangeErrorPromise,
                new Promise<string>((_, reject) => {
                  pageTimer = setTimeout(() => reject(new Error("page_budget_exceeded")), remainingBudget);
                  pageTimer.unref?.();
                }),
              ])
            : await Promise.race([extractOnePage(), rangeErrorPromise]);
        if (pageTimer) {
          clearTimeout(pageTimer);
          pageTimer = undefined;
        }
        if (rawText.length === 0) {
          pages.push({
            physicalPage,
            text: "",
            extractionStatus: "empty_scan",
          });
          continue;
        }

        const remaining = maxTotalChars - totalExtractedChars;
        const truncated = rawText.length > remaining;
        const text = truncated ? rawText.slice(0, remaining) : rawText;
        totalExtractedChars += text.length;
        pages.push({
          physicalPage,
          text,
          extractionStatus: truncated ? "truncated" : "ok",
        });

        if (bodyChars < maxBodyChars) {
          const prefix =
            bodyParts.length > 0 ? `\n\n[p.${physicalPage}]\n` : `[p.${physicalPage}]\n`;
          const remainingBody = maxBodyChars - bodyChars - prefix.length;
          if (remainingBody > 0) {
            const chunk = text.length > remainingBody ? text.slice(0, remainingBody) : text;
            bodyParts.push(`${prefix}${chunk}`);
            bodyChars += prefix.length + chunk.length;
          }
        }
      } catch (err) {
        if (pageTimer) {
          clearTimeout(pageTimer);
          pageTimer = undefined;
        }
        if (err instanceof Error && err.message === "page_budget_exceeded") {
          budgetExceeded = true;
          pages.push({
            physicalPage,
            text: "",
            extractionStatus: "skipped",
          });
        } else {
          pages.push({
            physicalPage,
            text: "",
            extractionStatus: "empty_scan",
          });
        }
      } finally {
        if (pageTimer) clearTimeout(pageTimer);
        (page as PdfjsPageProxy | null)?.cleanup();
      }

      if (physicalPage % 60 === 0) {
        await Promise.resolve(doc.cleanup?.()).catch(() => undefined);
      }
    }

    return {
      pageCount,
      title,
      body: bodyParts.join("").slice(0, maxBodyChars),
      pages,
    };
  } finally {
    if (openTimer) clearTimeout(openTimer);
    rangeClosed = true;
    await Promise.resolve(doc?.cleanup?.()).catch(() => undefined);
    await loadingTask.destroy().catch(() => undefined);
    await fileHandle?.close().catch(() => undefined);
  }
}

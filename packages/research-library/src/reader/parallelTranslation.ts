import type { TranslationGlossaryEntry } from "./types.ts";

const PROTECTED_ABBR =
  /\b(?:Eq|Eqs|Fig|Figs|Ref|Refs|Vol|No|Sec|Ch|Chap|App|Dr|Mr|Mrs|Prof|vs|etc|al|cf|p|pp|e\.g|i\.e)\.$/iu;

const PROTECTED_TOKEN_RE =
  /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$[^$\n]+\$|`[^`\n]+`|!?\[[^\]\n]*\]\([^)\n]+\)|⟦D+\d+⟧)/gu;

const PLACEHOLDER_GUARD_RE = /⟦D+\d+⟧/u;

export interface ParallelSentenceAlignment {
  readonly aligned: boolean;
  readonly sourceSentences: ReadonlyArray<string>;
  readonly translationSentences: ReadonlyArray<string>;
}

export interface TranslationRevisionValidation {
  readonly ok: boolean;
  readonly translation: string;
  readonly missingTokens: ReadonlyArray<string>;
}

function maskProtectedSpans(text: string): {
  readonly masked: string;
  readonly tokens: ReadonlyArray<string>;
} {
  const tokens: string[] = [];
  const masked = text.replace(PROTECTED_TOKEN_RE, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `@@DRTOK_${idx}@@`;
  });
  return { masked, tokens };
}

function unmaskProtectedSpans(text: string, tokens: ReadonlyArray<string>): string {
  return text.replace(/@@DRTOK_(\d+)@@/gu, (_, rawIndex: string) => {
    const idx = Number(rawIndex);
    return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? (tokens[idx] ?? "") : "";
  });
}

function extractProtectedMarkerSignature(sentence: string): string {
  const matches = sentence.match(PROTECTED_TOKEN_RE) ?? [];
  return matches
    .map((m) => m.replace(/\s+/gu, " ").trim())
    .sort()
    .join("|");
}

/**
 * Splits academic prose into sentences while preserving inline/display math, code spans,
 * Markdown links/images, decimals, and scholarly abbreviations.
 */
export function splitTranslationSentences(text: string): ReadonlyArray<string> {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const { masked, tokens } = maskProtectedSpans(trimmed);
  const normalized = masked.replace(/\s+/gu, " ").trim();
  if (!normalized) return [];

  const chunks: string[] = [];
  let start = 0;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const next = normalized[i + 1] ?? "";

    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      let end = i + 1;
      while (end < normalized.length && /[”’）)】》」』"'\])]/u.test(normalized[end]!)) {
        end += 1;
      }
      const piece = normalized.slice(start, end).trim();
      if (piece) chunks.push(unmaskProtectedSpans(piece, tokens));
      start = end;
      while (start < normalized.length && /\s/u.test(normalized[start]!)) start += 1;
      i = start - 1;
      continue;
    }

    if ((ch === "." || ch === "!" || ch === "?" || ch === ";") && (!next || /\s/u.test(next))) {
      const prev = normalized[i - 1] ?? "";
      if (ch === "." && /\d/u.test(prev) && /\d/u.test(next)) continue;
      const candidate = normalized.slice(start, i + 1).trim();
      if (ch === "." && (PROTECTED_ABBR.test(candidate) || /\b[A-Z]\.$/u.test(candidate))) {
        continue;
      }
      let end = i + 1;
      while (end < normalized.length && /["')\]}”’]/u.test(normalized[end]!)) {
        end += 1;
      }
      const piece = normalized.slice(start, end).trim();
      if (piece) chunks.push(unmaskProtectedSpans(piece, tokens));
      start = end;
      while (start < normalized.length && /\s/u.test(normalized[start]!)) start += 1;
      i = start - 1;
    }
  }

  const tail = normalized.slice(start).trim();
  if (tail) chunks.push(unmaskProtectedSpans(tail, tokens));
  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Aligns source and translated sentences for bidirectional hover highlighting, falling back
 * to `aligned: false` (paragraph-level highlighting) if sentence counts or protected markers differ.
 */
export function alignParagraphSentences(
  source: string,
  translation: string,
): ParallelSentenceAlignment {
  const sourceSentences = splitTranslationSentences(source);
  const translationSentences = splitTranslationSentences(translation);
  if (sourceSentences.length < 2 || sourceSentences.length !== translationSentences.length) {
    return {
      aligned: false,
      sourceSentences,
      translationSentences,
    };
  }
  for (let i = 0; i < sourceSentences.length; i += 1) {
    if (
      extractProtectedMarkerSignature(sourceSentences[i]!) !==
      extractProtectedMarkerSignature(translationSentences[i]!)
    ) {
      return {
        aligned: false,
        sourceSentences,
        translationSentences,
      };
    }
  }
  return {
    aligned: true,
    sourceSentences,
    translationSentences,
  };
}

/** Extracts unique protected inline formulas, code spans, and DeepRead tokens from text. */
export function extractProtectedTokens(text: string): ReadonlyArray<string> {
  const matches = text.match(PROTECTED_TOKEN_RE) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const token = raw.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/**
 * Validates a manual translation edit before saving: requires non-empty text and verifies that
 * protected inline formulas, code spans, and placeholders from the baseline translation remain.
 */
export function validateTranslationRevision(
  baselineTranslation: string,
  draft: string,
): TranslationRevisionValidation {
  const cleaned = draft.trim();
  if (!cleaned) {
    return { ok: false, translation: "", missingTokens: [] };
  }
  const required = extractProtectedTokens(baselineTranslation);
  const missingTokens = required.filter((token) => !cleaned.includes(token));
  return {
    ok: missingTokens.length === 0,
    translation: cleaned,
    missingTokens,
  };
}

function glossaryKey(source: string): string {
  return source.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

/** Parses stored JSON custom glossary entries safely. */
export function parseTranslationGlossary(
  raw: string | null | undefined,
): ReadonlyArray<TranslationGlossaryEntry> {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: TranslationGlossaryEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const source = typeof obj.source === "string" ? obj.source.trim().replace(/\s+/gu, " ") : "";
      const target = typeof obj.target === "string" ? obj.target.trim().replace(/\s+/gu, " ") : "";
      const language =
        typeof obj.language === "string" && obj.language.trim() ? obj.language.trim() : undefined;
      if (!source || !target) continue;
      const dedupeKey = `${language ?? "*"}::${glossaryKey(source)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(language ? { source, target, language } : { source, target });
    }
    return out;
  } catch {
    return [];
  }
}

/** Serializes glossary entries into compact JSON for persistence in reading preferences. */
export function serializeTranslationGlossary(
  entries: ReadonlyArray<TranslationGlossaryEntry>,
): string {
  return JSON.stringify(
    entries.map((e) => ({
      source: e.source.trim().replace(/\s+/gu, " "),
      target: e.target.trim().replace(/\s+/gu, " "),
      ...(e.language?.trim() ? { language: e.language.trim() } : {}),
    })),
  );
}

/** Inserts or updates a custom glossary entry; rejects reserved placeholder syntax. */
export function upsertGlossaryTerm(
  entries: ReadonlyArray<TranslationGlossaryEntry>,
  input: {
    readonly source: string;
    readonly target: string;
    readonly previousSource?: string | undefined;
    readonly language?: string | undefined;
  },
): ReadonlyArray<TranslationGlossaryEntry> {
  const source = input.source.trim().replace(/\s+/gu, " ");
  const target = input.target.trim().replace(/\s+/gu, " ");
  const language = input.language?.trim() || undefined;
  if (!source || !target) {
    throw new Error("Enter both a source term and its preferred translation.");
  }
  if (PLACEHOLDER_GUARD_RE.test(source + target)) {
    throw new Error("Use plain text for glossary terms.");
  }
  const dropKeys = new Set([glossaryKey(source)]);
  if (input.previousSource?.trim()) dropKeys.add(glossaryKey(input.previousSource));
  const next = entries.filter(
    (entry) =>
      (entry.language ?? undefined) !== language || !dropKeys.has(glossaryKey(entry.source)),
  );
  next.push(language ? { source, target, language } : { source, target });
  return next;
}

/** Removes a glossary term matching `source` (and optional `language`). */
export function removeGlossaryTerm(
  entries: ReadonlyArray<TranslationGlossaryEntry>,
  source: string,
  language?: string | undefined,
): ReadonlyArray<TranslationGlossaryEntry> {
  const key = glossaryKey(source);
  const lang = language?.trim() || undefined;
  return entries.filter(
    (entry) => !((entry.language ?? undefined) === lang && glossaryKey(entry.source) === key),
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Finds non-overlapping glossary matches for a paragraph quote (longest match first, skipping
 * protected math/code spans so only relevant terms are injected into the translation prompt).
 */
export function matchGlossaryTermsForText(
  quote: string,
  entries: ReadonlyArray<TranslationGlossaryEntry>,
  language?: string | undefined,
): ReadonlyArray<TranslationGlossaryEntry> {
  if (!quote.trim() || entries.length === 0) return [];
  const scoped = entries.filter((e) => !e.language || !language || e.language === language);
  const sorted = [...scoped].sort((a, b) => b.source.length - a.source.length);
  const protectedRanges: Array<{ readonly start: number; readonly end: number }> = [];
  for (const m of quote.matchAll(PROTECTED_TOKEN_RE)) {
    if (m.index !== undefined) {
      protectedRanges.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  const matchedRanges: Array<{ readonly start: number; readonly end: number }> = [];
  const selected: TranslationGlossaryEntry[] = [];
  const seen = new Set<string>();

  for (const entry of sorted) {
    const key = glossaryKey(entry.source);
    if (seen.has(key)) continue;
    const pattern = escapeRegex(entry.source).replace(/\s+/gu, "\\s+");
    const re = new RegExp(`(?<![\\p{L}\\p{N}_-])${pattern}(?![\\p{L}\\p{N}_-])`, "giu");
    for (const m of quote.matchAll(re)) {
      if (m.index === undefined) continue;
      const start = m.index;
      const end = start + m[0].length;
      const overlapsProtected = protectedRanges.some((r) => r.start < end && start < r.end);
      const overlapsMatched = matchedRanges.some((r) => r.start < end && start < r.end);
      if (!overlapsProtected && !overlapsMatched) {
        matchedRanges.push({ start, end });
        selected.push(entry);
        seen.add(key);
        break;
      }
    }
  }
  return selected;
}

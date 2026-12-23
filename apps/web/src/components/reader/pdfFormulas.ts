import type { DocumentParagraph } from "../../api.ts";

export interface PdfFormulaGroup {
  readonly rows: readonly DocumentParagraph[];
  readonly primary: DocumentParagraph;
  readonly original: string;
  readonly translation: string;
}

const CAPTION_RE = /^(?:Fig(?:ure)?\.?|Tab(?:le)?\.?|Algorithm|图|表)\s*[A-Z]?\d+/iu;
const LIST_PROSE_RE = /^(?:[-•·◦▪▸➤*]|\d+[.)、]|[（(]\d+[)）])\s*[\p{Script=Han}A-Za-z]{2,}/u;
const REF_LINE_RE = /^\[\d{1,4}\]\s+[A-Z\p{Script=Han}]/u;
const LATEX_DELIM_RE = /(?:\$\$|\\\[|\\begin\{(?:equation|align|gather|multline|cases|matrix|bmatrix|pmatrix))/u;
const EQUATION_NUM_RE = /^(?:\(\d+(?:\.\d+)*[a-z]?\)|\[\d+(?:\.\d+)*[a-z]?\]|\([A-Z]\.\d+\))$/u;
const EQUATION_TAIL_NUM_RE = /(?:\(\d+(?:\.\d+)*[a-z]?\)|\[[A-Z]?\d+(?:\.\d+)*\])$/u;

const MATH_OPERATORS_RE = /[=∑∏∫∮∂∇≈≠≤≥≡∝∈∉⊂⊃⊆⊇∪∩→←↔⇒⇔∞±∓×÷·√ˆ¯˜′″∣∥⊤⊥∠∀∃¬∧∨⊕⊗⟨⟩]/u;
const GREEK_RE = /[α-ωΑ-ΩϕφθλμνξπρστυψωΓΔΘΛΞΠΣΦΨΩ]/u;
const MATH_FUNCS_RE =
  /\b(?:exp|sign|sgn|log|ln|lg|lim|sup|inf|max|min|argmax|argmin|arg\s*max|arg\s*min|sin|cos|tan|cot|sec|csc|sinh|cosh|tanh|arcsin|arccos|arctan|sqrt|softmax|sigmoid|relu|gelu|norm|clip|sum|prod|det|abs|diag|rank|span|dim|grad|cov|var|std|mean|mse|mae|bce|kl|tr|mod|gcd|lcm|Pr|dx|dy|dt|dz|du|dv|d\w)\b/giu;
const MATH_CONNECTOR_WORDS_RE =
  /\b(?:where|for|all|with|when|and|or|if|else|then|let|given|subject|to|otherwise|s\.t\.|i\.e\.|e\.g\.|const|true|false|loss|bias|prob|prior|post|ref|old|new|out|in|hat|bar|vec|mat|row|col)\b/giu;

function stripMathWords(text: string): string {
  return text.replace(MATH_FUNCS_RE, " ").replace(MATH_CONNECTOR_WORDS_RE, " ");
}

function hanCount(text: string): number {
  return (text.match(/\p{Script=Han}/gu) ?? []).length;
}

function proseWordCount(text: string): number {
  const stripped = stripMathWords(text);
  return (stripped.match(/[A-Za-z]{4,}/gu) ?? []).length;
}

function looksLikeProseSentence(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.length > 260) return true;
  if (CAPTION_RE.test(trimmed) || REF_LINE_RE.test(trimmed)) return true;
  if (/^https?:\/\//iu.test(trimmed)) return true;
  const han = hanCount(trimmed);
  const words = proseWordCount(trimmed);
  if (han >= 5 || words >= 4) return true;
  if (han >= 3 && /[，。；：！？]/u.test(trimmed)) return true;
  if (LIST_PROSE_RE.test(trimmed) && (han >= 2 || words >= 2)) return true;
  return false;
}

/** A strong standalone formula block extracted from a PDF (without raw LaTeX delimiters). */
export function isPdfFormulaCore(paragraph: DocumentParagraph): boolean {
  if (paragraph.kind === "heading" || paragraph.isAuthor || paragraph.frontMatter) return false;
  const text = paragraph.original.trim();
  if (!text || LATEX_DELIM_RE.test(text)) return false;
  if (paragraph.kind === "formula") return !CAPTION_RE.test(text);
  if (looksLikeProseSentence(text)) return false;
  const hasOp = MATH_OPERATORS_RE.test(text);
  const hasGreek = GREEK_RE.test(text);
  const hasFunc = new RegExp(MATH_FUNCS_RE.source, "iu").test(text);
  const hasEqNum = EQUATION_TAIL_NUM_RE.test(text);
  if (hasOp && (hasGreek || hasFunc || hasEqNum || /[()[\]{}_^/|]|\b[a-zA-Z]\b/u.test(text))) {
    // Reject simple plain prose like "A = 1" only if it's purely a prose word assignment; short formulas are fine.
    return proseWordCount(text) <= 2 && hanCount(text) <= 2;
  }
  if (hasGreek && text.length <= 120 && /[+\-*/^_()[\]{}|,0-9]/u.test(text)) {
    return proseWordCount(text) <= 1 && hanCount(text) <= 2;
  }
  return false;
}

/**
 * A fragment that commonly gets torn off a displayed equation by PDF text extractors
 * (especially Chrome+KaTeX or LaTeX PDFs): fraction numerators/denominators, limits (i=1, N),
 * standalone variables, operators, subscripts/superscripts, and equation numbers (3.12).
 */
export function isPdfMathFragment(paragraph: DocumentParagraph): boolean {
  if (paragraph.kind === "heading" || paragraph.isAuthor || paragraph.frontMatter) return false;
  const text = paragraph.original.trim();
  if (!text || text.length > 140 || LATEX_DELIM_RE.test(text)) return false;
  if (isPdfFormulaCore(paragraph)) return true;
  if (looksLikeProseSentence(text)) return false;
  if (EQUATION_NUM_RE.test(text)) return true;
  // Standalone numbers, short index/limit tokens, or short variable expressions
  if (/^[+-−]?\d+(?:\.\d+)?$/u.test(text) && text.length <= 10) return true;
  if (/^[A-Za-z\p{Script=Greek}][A-Za-z0-9\p{Script=Greek}_^′'∗*+-−,.\s()[\]{}|/\\]*$/u.test(text)) {
    if (text.length <= 42 && proseWordCount(text) === 0 && hanCount(text) === 0) return true;
  }
  if (MATH_OPERATORS_RE.test(text) || GREEK_RE.test(text)) {
    return proseWordCount(text) <= 2 && hanCount(text) <= 2;
  }
  if (text.length <= 28 && hanCount(text) <= 2 && proseWordCount(text) === 0) {
    // Allow short CJK math subscript labels (e.g. "最优", "总") or pure punctuation/delimiters
    if (/^[\s\p{P}\p{S}\p{N}A-Za-z\p{Script=Greek}\p{Script=Han}]{1,28}$/u.test(text)) {
      return !/[。！？!?：:]$/u.test(text);
    }
  }
  return false;
}

function hasAnnotation(p: DocumentParagraph): boolean {
  return Boolean(p.note || p.marked || p.edited || p.highlighted);
}

/**
 * Check if a contiguous sequence of math fragments contains enough strong mathematical signal
 * to be treated as a unified formula even if individual fragments didn't pass `isPdfFormulaCore`
 * on their own (e.g. a split fraction `P(B|A)P(A)` / `P(B)`).
 */
function hasClusterMathSignal(rows: readonly DocumentParagraph[]): boolean {
  if (rows.some((r) => isPdfFormulaCore(r))) return true;
  if (rows.length < 2) return false;
  const joined = rows.map((r) => r.original.trim()).join(" ");
  if (MATH_OPERATORS_RE.test(joined) || GREEK_RE.test(joined)) return true;
  const funcMatches = joined.match(MATH_FUNCS_RE)?.length ?? 0;
  const callMatches = joined.match(/\b[A-Za-z]\s*\([^()]{1,24}\)/gu)?.length ?? 0;
  const hasEqNum = rows.some((r) => EQUATION_NUM_RE.test(r.original.trim()));
  return funcMatches >= 1 || callMatches >= 2 || (hasEqNum && callMatches >= 1);
}

function isPureBareNumber(text: string): boolean {
  return /^\d{1,4}$/u.test(text.trim());
}

/**
 * Rejoin formula fragments split across consecutive paragraphs on the same PDF page
 * purely in the view layer. Every persisted anchor remains intact.
 */
export function pdfFormulas(
  paragraphs: readonly DocumentParagraph[],
  claimedAnchors: ReadonlySet<string> = new Set(),
): Map<string, PdfFormulaGroup> {
  const result = new Map<string, PdfFormulaGroup>();
  let i = 0;
  while (i < paragraphs.length) {
    const startPara = paragraphs[i]!;
    if (claimedAnchors.has(startPara.anchor) || !isPdfMathFragment(startPara)) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < paragraphs.length) {
      const next = paragraphs[end]!;
      if (
        next.physicalPage !== startPara.physicalPage ||
        claimedAnchors.has(next.anchor) ||
        !isPdfMathFragment(next)
      ) {
        break;
      }
      // Cap runaway runs (e.g. giant lists of bare numbers or index tables)
      if (end - i >= 24) break;
      end++;
    }

    // Trim leading/trailing lone bare page-like numbers if they aren't adjacent to a fraction/sum core
    let sliceStart = i;
    let sliceEnd = end;
    while (
      sliceStart < sliceEnd - 1 &&
      isPureBareNumber(paragraphs[sliceStart]!.original) &&
      !isPdfFormulaCore(paragraphs[sliceStart + 1]!)
    ) {
      sliceStart++;
    }
    while (
      sliceEnd - 1 > sliceStart &&
      isPureBareNumber(paragraphs[sliceEnd - 1]!.original) &&
      !isPdfFormulaCore(paragraphs[sliceEnd - 2]!)
    ) {
      sliceEnd--;
    }

    const cluster = paragraphs.slice(sliceStart, sliceEnd);
    const shouldGroup =
      cluster.length >= 2
        ? hasClusterMathSignal(cluster)
        : cluster.length === 1 && isPdfFormulaCore(cluster[0]!);

    if (shouldGroup) {
      // Never hide a user-annotated/edited non-primary paragraph inside another paragraph.
      const annotatedRows = cluster.filter(hasAnnotation);
      if (annotatedRows.length <= 1) {
        const primary =
          annotatedRows[0] ?? cluster.find((r) => isPdfFormulaCore(r)) ?? cluster[0]!;
        const original = cluster.map((r) => r.original.trim()).join("\n");
        const translatedParts = cluster
          .map((r) => r.translation.trim())
          .filter((t, idx) => t && t !== cluster[idx]!.original.trim());
        const translation = translatedParts.length ? translatedParts.join("\n") : "";
        const group: PdfFormulaGroup = {
          rows: cluster,
          primary,
          original,
          translation,
        };
        for (const row of cluster) {
          result.set(row.anchor, group);
        }
      }
    }
    i = end;
  }
  return result;
}

// Presentation MathML -> LaTeX converter for EPUB 3 XHTML and academic HTML pages.
// Pure linear parser (depth- and node-bounded) that turns inert `<math>` trees into
// KaTeX-ready LaTeX strings without ever preserving raw book XHTML or styles.

const MAX_MATHML_CHARS = 128 * 1024;
const MAX_MATHML_NODES = 4096;
const MAX_MATHML_DEPTH = 64;
const MAX_LATEX_CHARS = 8192;

interface MathNode {
  readonly kind: "element" | "text";
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly text: string;
  readonly children: MathNode[];
}

const NAMED_MATH_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: "\u2009",
  ThinSpace: "\u2009",
  VeryThinSpace: "\u200a",
  MediumSpace: "\u205f",
  ThickSpace: "\u2005",
  NegativeThinSpace: "",
  NegativeMediumSpace: "",
  NegativeThickSpace: "",
  NegativeVeryThinSpace: "",
  ZeroWidthSpace: "",
  ApplyFunction: "\u2061",
  af: "\u2061",
  InvisibleTimes: "\u2062",
  it: "\u2062",
  InvisibleComma: "\u2063",
  ic: "\u2063",
  DifferentialD: "d",
  dd: "d",
  ExponentialE: "e",
  ee: "e",
  ImaginaryI: "i",
  ii: "i",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
  mdash: "\u2014",
  ndash: "\u2013",
  minus: "−",
  plusmn: "±",
  pm: "±",
  mp: "∓",
  times: "×",
  divide: "÷",
  div: "÷",
  middot: "·",
  sdot: "⋅",
  cdot: "⋅",
  deg: "°",
  prime: "′",
  Prime: "″",
  hellip: "…",
  ctdot: "⋯",
  vellip: "⋮",
  dtdot: "⋱",
  infin: "∞",
  part: "∂",
  nabla: "∇",
  radic: "√",
  sum: "∑",
  prod: "∏",
  int: "∫",
  Int: "∬",
  tint: "∭",
  conint: "∮",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  ne: "≠",
  neq: "≠",
  asymp: "≈",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  simeq: "≃",
  cong: "≅",
  prop: "∝",
  propto: "∝",
  larr: "←",
  rarr: "→",
  harr: "↔",
  uarr: "↑",
  darr: "↓",
  lArr: "⇐",
  rArr: "⇒",
  hArr: "⇔",
  mapsto: "↦",
  forall: "∀",
  exist: "∃",
  exists: "∃",
  nexist: "∄",
  empty: "∅",
  emptyset: "∅",
  isin: "∈",
  notin: "∉",
  ni: "∋",
  sub: "⊂",
  sup: "⊃",
  nsub: "⊄",
  sube: "⊆",
  supe: "⊇",
  cup: "∪",
  cap: "∩",
  and: "∧",
  or: "∨",
  not: "¬",
  oplus: "⊕",
  otimes: "⊗",
  perp: "⊥",
  parallel: "∥",
  ang: "∠",
  lang: "⟨",
  rang: "⟩",
  langle: "⟨",
  rangle: "⟩",
  lfloor: "⌊",
  rfloor: "⌋",
  lceil: "⌈",
  rceil: "⌉",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  epsiv: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  thetasym: "ϑ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  omicron: "ο",
  pi: "π",
  piv: "ϖ",
  rho: "ρ",
  sigma: "σ",
  sigmaf: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  phiv: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Alpha: "Α",
  Beta: "Β",
  Gamma: "Γ",
  Delta: "Δ",
  Epsilon: "Ε",
  Zeta: "Ζ",
  Eta: "Η",
  Theta: "Θ",
  Iota: "Ι",
  Kappa: "Κ",
  Lambda: "Λ",
  Mu: "Μ",
  Nu: "Ν",
  Xi: "Ξ",
  Omicron: "Ο",
  Pi: "Π",
  Rho: "Ρ",
  Sigma: "Σ",
  Tau: "Τ",
  Upsilon: "Υ",
  Phi: "Φ",
  Chi: "Χ",
  Psi: "Ψ",
  Omega: "Ω",
  hbar: "ℏ",
  ell: "ℓ",
  real: "ℜ",
  image: "ℑ",
  weierp: "℘",
  alefsym: "ℵ",
};

export function decodeMathEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/gu, (full, hex, dec, name) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    }
    if (name) {
      const hit = NAMED_MATH_ENTITIES[name] ?? NAMED_MATH_ENTITIES[name.toLowerCase()];
      if (hit !== undefined) return hit;
    }
    return full;
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gu;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    const fullName = match[1]!.toLowerCase();
    const localName = fullName.includes(":") ? fullName.slice(fullName.indexOf(":") + 1) : fullName;
    attrs[localName] = decodeMathEntities(match[2] ?? match[3] ?? match[4] ?? "").trim();
  }
  return attrs;
}

function localTagName(raw: string): string {
  const lower = raw.toLowerCase();
  const colon = lower.indexOf(":");
  return colon >= 0 ? lower.slice(colon + 1) : lower;
}

function parseMathXml(xml: string): MathNode | null {
  if (xml.length > MAX_MATHML_CHARS) return null;
  const cleaned = xml
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, (_, data: string) =>
      data.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;"),
    );

  const root: MathNode = { kind: "element", tag: "__root__", attrs: {}, text: "", children: [] };
  const stack: MathNode[] = [root];
  let nodeCount = 0;

  const tokenRe =
    /<(\/)?([A-Za-z_][\w:.-]*)((?:\s+(?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)?)\s*(\/)?>|([^<]+)/gu;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(cleaned)) !== null) {
    if (++nodeCount > MAX_MATHML_NODES) return null;
    const textChunk = match[5];
    if (textChunk !== undefined) {
      const decoded = decodeMathEntities(textChunk);
      if (decoded.length > 0) {
        stack[stack.length - 1]!.children.push({
          kind: "text",
          tag: "",
          attrs: {},
          text: decoded,
          children: [],
        });
      }
      continue;
    }

    const isClosing = Boolean(match[1]);
    const tag = localTagName(match[2]!);
    const attrText = match[3] ?? "";
    const isSelfClosing = Boolean(match[4]);

    if (isClosing) {
      // Unwind to the matching open element, tolerating minor tag mismatches.
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i]!.tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const elem: MathNode = {
      kind: "element",
      tag,
      attrs: attrText ? parseAttributes(attrText) : {},
      text: "",
      children: [],
    };
    stack[stack.length - 1]!.children.push(elem);
    if (!isSelfClosing && stack.length < MAX_MATHML_DEPTH) {
      stack.push(elem);
    }
  }

  return root.children.find((child) => child.kind === "element" && child.tag === "math") ?? null;
}

function collectPlainText(node: MathNode): string {
  if (node.kind === "text") return node.text;
  let out = "";
  for (const child of node.children) out += collectPlainText(child);
  return out;
}

function elementChildren(node: MathNode): MathNode[] {
  return node.children.filter((c) => c.kind === "element");
}

function findFirstDescendant(node: MathNode, predicate: (n: MathNode) => boolean): MathNode | null {
  for (const child of node.children) {
    if (child.kind !== "element") continue;
    if (predicate(child)) return child;
    const nested = findFirstDescendant(child, predicate);
    if (nested) return nested;
  }
  return null;
}

const SYMBOL_MAP: Readonly<Record<string, string>> = {
  // Greek lowercase
  α: "\\alpha",
  β: "\\beta",
  γ: "\\gamma",
  δ: "\\delta",
  ε: "\\varepsilon",
  ϵ: "\\epsilon",
  ζ: "\\zeta",
  η: "\\eta",
  θ: "\\theta",
  ϑ: "\\vartheta",
  ι: "\\iota",
  κ: "\\kappa",
  ϰ: "\\varkappa",
  λ: "\\lambda",
  μ: "\\mu",
  ν: "\\nu",
  ξ: "\\xi",
  ο: "o",
  π: "\\pi",
  ϖ: "\\varpi",
  ρ: "\\rho",
  ϱ: "\\varrho",
  σ: "\\sigma",
  ς: "\\varsigma",
  τ: "\\tau",
  υ: "\\upsilon",
  φ: "\\varphi",
  ϕ: "\\phi",
  χ: "\\chi",
  ψ: "\\psi",
  ω: "\\omega",
  // Greek uppercase
  Α: "A",
  Β: "B",
  Γ: "\\Gamma",
  Δ: "\\Delta",
  Ε: "E",
  Ζ: "Z",
  Η: "H",
  Θ: "\\Theta",
  Ι: "I",
  Κ: "K",
  Λ: "\\Lambda",
  Μ: "M",
  Ν: "N",
  Ξ: "\\Xi",
  Ο: "O",
  Π: "\\Pi",
  Ρ: "P",
  Σ: "\\Sigma",
  Τ: "T",
  Υ: "\\Upsilon",
  Φ: "\\Phi",
  Χ: "X",
  Ψ: "\\Psi",
  Ω: "\\Omega",
  // Common math letter-like symbols
  "ℏ": "\\hbar",
  "ℓ": "\\ell",
  "∂": "\\partial",
  "∇": "\\nabla",
  "∞": "\\infty",
  "∅": "\\emptyset",
  "ℵ": "\\aleph",
  "℘": "\\wp",
  "ℜ": "\\Re",
  "ℑ": "\\Im",
  "⊤": "\\top",
  "⊥": "\\perp",
  // Blackboard bold Unicode
  "ℝ": "\\mathbb{R}",
  "ℕ": "\\mathbb{N}",
  "ℤ": "\\mathbb{Z}",
  "ℚ": "\\mathbb{Q}",
  "ℂ": "\\mathbb{C}",
  "ℙ": "\\mathbb{P}",
  "𝔼": "\\mathbb{E}",
  "ℍ": "\\mathbb{H}",
  "𝔽": "\\mathbb{F}",
  // Math italic Unicode Greek & special variants (common in Pandoc/LaTeXML)
  "𝛼": "\\alpha",
  "𝛽": "\\beta",
  "𝛾": "\\gamma",
  "𝛿": "\\delta",
  "𝜀": "\\varepsilon",
  "𝜖": "\\epsilon",
  "𝜁": "\\zeta",
  "𝜂": "\\eta",
  "𝜃": "\\theta",
  "𝜗": "\\vartheta",
  "𝜄": "\\iota",
  "𝜅": "\\kappa",
  "𝜆": "\\lambda",
  "𝜇": "\\mu",
  "𝜈": "\\nu",
  "𝜉": "\\xi",
  "𝜋": "\\pi",
  "𝜌": "\\rho",
  "𝜎": "\\sigma",
  "𝜏": "\\tau",
  "𝜐": "\\upsilon",
  "𝜑": "\\varphi",
  "𝜙": "\\phi",
  "𝜒": "\\chi",
  "𝜓": "\\psi",
  "𝜔": "\\omega",
  "𝛤": "\\Gamma",
  "𝛥": "\\Delta",
  "𝛩": "\\Theta",
  "𝛬": "\\Lambda",
  "𝛯": "\\Xi",
  "𝛱": "\\Pi",
  "𝛴": "\\Sigma",
  "𝛷": "\\Phi",
  "𝛹": "\\Psi",
  "𝛺": "\\Omega",
};

const KNOWN_MATH_FUNCTIONS = new Set([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "arcsin",
  "arccos",
  "arctan",
  "sinh",
  "cosh",
  "tanh",
  "coth",
  "ln",
  "log",
  "lg",
  "exp",
  "lim",
  "limsup",
  "liminf",
  "det",
  "dim",
  "ker",
  "hom",
  "deg",
  "gcd",
  "max",
  "min",
  "sup",
  "inf",
  "arg",
  "Pr",
]);

const CUSTOM_OPERATOR_NAMES = new Set([
  "argmax",
  "argmin",
  "tr",
  "Tr",
  "rank",
  "span",
  "diag",
  "sign",
  "sgn",
  "var",
  "Var",
  "cov",
  "Cov",
  "std",
  "softmax",
  "sigmoid",
  "ReLU",
  "KL",
  "mod",
]);

const OPERATOR_MAP: Readonly<Record<string, string>> = {
  "\u2061": "",
  "\u2062": "",
  "\u2063": "",
  "\u2064": "",
  "−": "-",
  "–": "-",
  "×": "\\times",
  "÷": "\\div",
  "·": "\\cdot",
  "⋅": "\\cdot",
  "∗": "*",
  "⋆": "\\star",
  "∘": "\\circ",
  "•": "\\bullet",
  "±": "\\pm",
  "∓": "\\mp",
  "≤": "\\le",
  "⩽": "\\le",
  "≥": "\\ge",
  "⩾": "\\ge",
  "≠": "\\ne",
  "≈": "\\approx",
  "≡": "\\equiv",
  "≢": "\\not\\equiv",
  "∼": "\\sim",
  "≃": "\\simeq",
  "≅": "\\cong",
  "∝": "\\propto",
  "≪": "\\ll",
  "≫": "\\gg",
  "≺": "\\prec",
  "≻": "\\succ",
  "⪯": "\\preceq",
  "⪰": "\\succeq",
  "→": "\\rightarrow",
  "←": "\\leftarrow",
  "↔": "\\leftrightarrow",
  "↑": "\\uparrow",
  "↓": "\\downarrow",
  "⇒": "\\Rightarrow",
  "⇐": "\\Leftarrow",
  "⇔": "\\Leftrightarrow",
  "↦": "\\mapsto",
  "⟶": "\\longrightarrow",
  "⟵": "\\longleftarrow",
  "⟹": "\\Longrightarrow",
  "⟸": "\\Longleftarrow",
  "⟺": "\\Longleftrightarrow",
  "∑": "\\sum",
  "∏": "\\prod",
  "∐": "\\coprod",
  "∫": "\\int",
  "∬": "\\iint",
  "∭": "\\iiint",
  "∮": "\\oint",
  "⋃": "\\bigcup",
  "⋂": "\\bigcap",
  "⨁": "\\bigoplus",
  "⨂": "\\bigotimes",
  "∈": "\\in",
  "∉": "\\notin",
  "∋": "\\ni",
  "⊂": "\\subset",
  "⊃": "\\supset",
  "⊆": "\\subseteq",
  "⊇": "\\supseteq",
  "⊄": "\\not\\subset",
  "∪": "\\cup",
  "∩": "\\cap",
  "∖": "\\setminus",
  "∀": "\\forall",
  "∃": "\\exists",
  "∄": "\\nexists",
  "¬": "\\neg",
  "∧": "\\wedge",
  "∨": "\\vee",
  "⊕": "\\oplus",
  "⊗": "\\otimes",
  "⊙": "\\odot",
  "⊥": "\\perp",
  "⊤": "\\top",
  "∥": "\\parallel",
  "‖": "\\|",
  "∣": "\\mid",
  "∠": "\\angle",
  "△": "\\triangle",
  "∇": "\\nabla",
  "∂": "\\partial",
  "†": "\\dagger",
  "‡": "\\ddagger",
  "…": "\\ldots",
  "⋯": "\\cdots",
  "⋮": "\\vdots",
  "⋱": "\\ddots",
  "⟨": "\\langle",
  "⟩": "\\rangle",
  "⌊": "\\lfloor",
  "⌋": "\\rfloor",
  "⌈": "\\lceil",
  "⌉": "\\rceil",
  "′": "'",
  "″": "''",
  "‴": "'''",
  "~": "\\sim",
  "ˆ": "\\hat{}",
  "^": "\\wedge",
  "{": "\\{",
  "}": "\\}",
  "%": "\\%",
  "#": "\\#",
  "&": "\\&",
  "_": "\\_",
};

const BIG_OPERATOR_LATEX = new Set([
  "\\sum",
  "\\prod",
  "\\coprod",
  "\\int",
  "\\iint",
  "\\iiint",
  "\\oint",
  "\\bigcup",
  "\\bigcap",
  "\\bigoplus",
  "\\bigotimes",
  "\\lim",
  "\\limsup",
  "\\liminf",
  "\\max",
  "\\min",
  "\\sup",
  "\\inf",
]);

function escapeTextArg(text: string): string {
  return text
    .replace(/\\/gu, "\\textbackslash ")
    .replace(/([#$%&_{}])/gu, "\\$1")
    .replace(/\^/gu, "\\^{}")
    .replace(/~/gu, "\\~{}");
}

function mapUnicodeAlphanumericSymbol(char: string): string | null {
  const cp = char.codePointAt(0);
  if (cp === undefined) return null;
  // Mathematical Bold A-Z / a-z / 0-9
  if (cp >= 0x1d400 && cp <= 0x1d419) return `\\mathbf{${String.fromCharCode(65 + cp - 0x1d400)}}`;
  if (cp >= 0x1d41a && cp <= 0x1d433) return `\\mathbf{${String.fromCharCode(97 + cp - 0x1d41a)}}`;
  if (cp >= 0x1d7ce && cp <= 0x1d7d7) return `\\mathbf{${String.fromCharCode(48 + cp - 0x1d7ce)}}`;
  // Mathematical Italic A-Z / a-z
  if (cp >= 0x1d434 && cp <= 0x1d44d) return String.fromCharCode(65 + cp - 0x1d434);
  if (cp >= 0x1d44e && cp <= 0x1d467) return String.fromCharCode(97 + cp - 0x1d44e);
  // Mathematical Bold Italic A-Z / a-z
  if (cp >= 0x1d468 && cp <= 0x1d481) return `\\boldsymbol{${String.fromCharCode(65 + cp - 0x1d468)}}`;
  if (cp >= 0x1d482 && cp <= 0x1d49b) return `\\boldsymbol{${String.fromCharCode(97 + cp - 0x1d482)}}`;
  // Mathematical Script / Calligraphic A-Z
  if (cp >= 0x1d49c && cp <= 0x1d4b5) return `\\mathcal{${String.fromCharCode(65 + cp - 0x1d49c)}}`;
  // Mathematical Double-Struck A-Z
  if (cp >= 0x1d538 && cp <= 0x1d551) return `\\mathbb{${String.fromCharCode(65 + cp - 0x1d538)}}`;
  // Mathematical Fraktur A-Z / a-z
  if (cp >= 0x1d504 && cp <= 0x1d51d) return `\\mathfrak{${String.fromCharCode(65 + cp - 0x1d504)}}`;
  if (cp >= 0x1d51e && cp <= 0x1d537) return `\\mathfrak{${String.fromCharCode(97 + cp - 0x1d51e)}}`;
  return null;
}

function applyMathVariant(latex: string, variant?: string): string {
  if (!latex || !variant) return latex;
  switch (variant.toLowerCase()) {
    case "bold":
      return `\\mathbf{${latex}}`;
    case "bold-italic":
      return `\\boldsymbol{${latex}}`;
    case "double-struck":
      return `\\mathbb{${latex}}`;
    case "script":
    case "bold-script":
      return `\\mathcal{${latex}}`;
    case "fraktur":
    case "bold-fraktur":
      return `\\mathfrak{${latex}}`;
    case "sans-serif":
    case "bold-sans-serif":
      return `\\mathsf{${latex}}`;
    case "monospace":
      return `\\mathtt{${latex}}`;
    case "normal":
      return /^[A-Za-z0-9]+$/u.test(latex) ? `\\mathrm{${latex}}` : latex;
    default:
      return latex;
  }
}

function mapSymbolText(raw: string, variant?: string): string {
  const s = raw.trim();
  if (!s) return "";
  const direct = SYMBOL_MAP[s];
  if (direct) return variant && variant !== "italic" && variant !== "normal" ? applyMathVariant(direct, variant) : direct;
  if (KNOWN_MATH_FUNCTIONS.has(s)) return `\\${s}`;
  if (CUSTOM_OPERATOR_NAMES.has(s)) return `\\operatorname{${s}}`;
  const chars = Array.from(s);
  if (chars.length === 1) {
    const mathAlpha = mapUnicodeAlphanumericSymbol(chars[0]!);
    if (mathAlpha) return mathAlpha;
    return applyMathVariant(s, variant === "italic" ? undefined : variant);
  }
  // Multi-character identifier in <mi> (e.g. "ReLU", "loss", "max")
  if (chars.every((c) => mapUnicodeAlphanumericSymbol(c) !== null || SYMBOL_MAP[c] !== undefined)) {
    return chars.map((c) => SYMBOL_MAP[c] ?? mapUnicodeAlphanumericSymbol(c) ?? c).join(" ");
  }
  if (/^[A-Za-z][A-Za-z0-9]*$/u.test(s)) {
    return applyMathVariant(s, variant ?? "normal");
  }
  return chars.map((c) => SYMBOL_MAP[c] ?? mapUnicodeAlphanumericSymbol(c) ?? c).join("");
}

function mapOperatorText(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (Object.hasOwn(OPERATOR_MAP, s)) return OPERATOR_MAP[s]!;
  if (KNOWN_MATH_FUNCTIONS.has(s)) return `\\${s}`;
  if (CUSTOM_OPERATOR_NAMES.has(s)) return `\\operatorname{${s}}`;
  return mapSymbolText(s);
}

function appendLatex(acc: string, piece: string): string {
  if (!piece) return acc;
  if (!acc) return piece;
  // Insert separating space when a TeX command word (e.g. `\alpha`) meets a letter (`x`).
  const lastIsLetter = /[A-Za-z]$/u.test(acc);
  const firstIsLetter = /^[A-Za-z]/u.test(piece);
  if (lastIsLetter && firstIsLetter) {
    const lastSlash = acc.lastIndexOf("\\");
    if (lastSlash >= 0 && /^[A-Za-z]+$/u.test(acc.slice(lastSlash + 1))) {
      return `${acc} ${piece}`;
    }
  }
  return acc + piece;
}

function wrapBaseForScript(base: string): string {
  const trimmed = base.trim();
  if (!trimmed) return "{}";
  if (/^[A-Za-z0-9]$/u.test(trimmed)) return trimmed;
  if (/^\\[A-Za-z]+$/u.test(trimmed)) return trimmed;
  return `{${trimmed}}`;
}

const KATEX_LEFT_RIGHT_DELIMS = new Set([
  ".",
  "(",
  ")",
  "[",
  "]",
  "\\{",
  "\\}",
  "|",
  "\\|",
  "/",
  "\\backslash",
  "\\langle",
  "\\rangle",
  "\\lfloor",
  "\\rfloor",
  "\\lceil",
  "\\rceil",
  "\\uparrow",
  "\\downarrow",
  "\\updownarrow",
  "\\Uparrow",
  "\\Downarrow",
  "\\Updownarrow",
]);

function fenceDelimiter(raw: string): string {
  const s = raw.trim();
  if (!s) return ".";
  if (s === "{") return "\\{";
  if (s === "}") return "\\}";
  if (s === "\\") return "\\backslash";
  if (Object.hasOwn(OPERATOR_MAP, s)) return OPERATOR_MAP[s]!;
  return s;
}

function formatSuperscriptContent(sup: string): string {
  if (/^'+$/u.test(sup)) return "\\prime".repeat(sup.length);
  return sup;
}

function isSingleLatexSymbol(latex: string): boolean {
  return /^(?:[A-Za-z0-9]|\\[A-Za-z]+)$/u.test(latex.trim());
}

function isBigOperator(latex: string): boolean {
  const trimmed = latex.trim();
  return BIG_OPERATOR_LATEX.has(trimmed) || trimmed.startsWith("\\operatorname{");
}

function renderMatrixRows(tableNode: MathNode): string {
  const rows: string[] = [];
  for (const child of elementChildren(tableNode)) {
    if (child.tag !== "mtr" && child.tag !== "mlabeledtr") continue;
    const cells = elementChildren(child).filter((c) => c.tag === "mtd");
    const cellList = child.tag === "mlabeledtr" && cells.length > 1 ? cells.slice(1) : cells;
    rows.push(cellList.map((cell) => renderChildren(cell)).join(" & "));
  }
  return rows.join(" \\\\ ");
}

function renderChildren(node: MathNode): string {
  const kids = node.children;
  // Detect common MathML pattern: <mrow><mo>(</mo><mtable>...</mtable><mo>)</mo></mrow> or cases `{ mtable`
  const elems = elementChildren(node);
  if (
    elems.length === 2 &&
    elems[0]!.tag === "mo" &&
    collectPlainText(elems[0]!).trim() === "{" &&
    elems[1]!.tag === "mtable"
  ) {
    return `\\begin{cases} ${renderMatrixRows(elems[1]!)} \\end{cases}`;
  }
  if (
    elems.length === 3 &&
    elems[0]!.tag === "mo" &&
    elems[1]!.tag === "mtable" &&
    elems[2]!.tag === "mo"
  ) {
    const open = collectPlainText(elems[0]!).trim();
    const close = collectPlainText(elems[2]!).trim();
    const body = renderMatrixRows(elems[1]!);
    if (open === "(" && close === ")") return `\\begin{pmatrix} ${body} \\end{pmatrix}`;
    if (open === "[" && close === "]") return `\\begin{bmatrix} ${body} \\end{bmatrix}`;
    if (open === "{" && close === "}") return `\\begin{Bmatrix} ${body} \\end{Bmatrix}`;
    if (open === "|" && close === "|") return `\\begin{vmatrix} ${body} \\end{vmatrix}`;
    if ((open === "‖" || open === "||") && (close === "‖" || close === "||")) {
      return `\\begin{Vmatrix} ${body} \\end{Vmatrix}`;
    }
  }

  let out = "";
  for (const child of kids) {
    if (child.kind === "element") {
      out = appendLatex(out, renderNode(child));
    } else {
      const trimmed = child.text.trim();
      if (trimmed) out = appendLatex(out, mapSymbolText(trimmed));
    }
  }
  return out;
}

function renderNode(node: MathNode): string {
  if (node.kind === "text") return mapSymbolText(node.text);
  const tag = node.tag;
  const variant = node.attrs.mathvariant;

  switch (tag) {
    case "annotation":
    case "annotation-xml":
    case "none":
    case "mprescripts":
    case "maligngroup":
    case "malignmark":
      return "";

    case "semantics": {
      const first = elementChildren(node)[0];
      return first ? renderNode(first) : "";
    }

    case "math":
    case "mrow":
    case "mpadded":
    case "merror":
      return renderChildren(node);

    case "mstyle": {
      const inner = renderChildren(node);
      return variant ? applyMathVariant(inner, variant) : inner;
    }

    case "mphantom":
      return `\\phantom{${renderChildren(node)}}`;

    case "mi":
      return mapSymbolText(collectPlainText(node), variant);

    case "mn": {
      const num = collectPlainText(node).trim();
      return variant ? applyMathVariant(num, variant) : num;
    }

    case "mo":
      return mapOperatorText(collectPlainText(node));

    case "mtext":
    case "ms": {
      const txt = collectPlainText(node).replace(/\s+/gu, " ");
      return txt.trim() ? `\\text{${escapeTextArg(txt)}}` : "";
    }

    case "mglyph": {
      const alt = node.attrs.alt?.trim();
      return alt ? `\\text{${escapeTextArg(alt)}}` : "";
    }

    case "mspace": {
      const w = (node.attrs.width ?? "").toLowerCase();
      if (w.includes("2em") || w.includes("veryverythick")) return "\\qquad";
      if (w.includes("1em") || w.includes("thick")) return "\\quad";
      if (w.includes("medium")) return "\\:";
      return "\\,";
    }

    case "mfrac": {
      const kids = elementChildren(node);
      if (kids.length < 2) return renderChildren(node);
      const num = renderNode(kids[0]!);
      const den = renderNode(kids[1]!);
      const lt = node.attrs.linethickness?.trim();
      if (lt === "0" || lt === "0px" || lt === "0pt" || lt === "0em") {
        return `\\genfrac{}{}{0pt}{}{${num}}{${den}}`;
      }
      return `\\frac{${num}}{${den}}`;
    }

    case "msqrt":
      return `\\sqrt{${renderChildren(node)}}`;

    case "mroot": {
      const kids = elementChildren(node);
      if (kids.length >= 2) {
        return `\\sqrt[${renderNode(kids[1]!)}]{${renderNode(kids[0]!)}}`;
      }
      return `\\sqrt{${renderChildren(node)}}`;
    }

    case "msup": {
      const kids = elementChildren(node);
      if (kids.length < 2) return renderChildren(node);
      const base = renderNode(kids[0]!);
      const sup = renderNode(kids[1]!);
      if (/^'+$/u.test(sup) && !base.endsWith("'")) return `${wrapBaseForScript(base)}${sup}`;
      return `${wrapBaseForScript(base)}^{${formatSuperscriptContent(sup)}}`;
    }

    case "msub": {
      const kids = elementChildren(node);
      if (kids.length < 2) return renderChildren(node);
      const base = renderNode(kids[0]!);
      const sub = renderNode(kids[1]!);
      return `${wrapBaseForScript(base)}_{${sub}}`;
    }

    case "msubsup": {
      const kids = elementChildren(node);
      if (kids.length < 3) return renderChildren(node);
      const base = renderNode(kids[0]!);
      const sub = renderNode(kids[1]!);
      const sup = renderNode(kids[2]!);
      return `${wrapBaseForScript(base)}_{${sub}}^{${formatSuperscriptContent(sup)}}`;
    }

    case "mover": {
      const kids = elementChildren(node);
      if (kids.length < 2) return renderChildren(node);
      const base = renderNode(kids[0]!);
      const overRaw = collectPlainText(kids[1]!).trim();
      const over = renderNode(kids[1]!);
      if (isBigOperator(base)) return `${base}^{${over}}`;
      const single = isSingleLatexSymbol(base);
      switch (overRaw) {
        case "^":
        case "ˆ":
        case "\u0302":
          return single ? `\\hat{${base}}` : `\\widehat{${base}}`;
        case "~":
        case "˜":
        case "\u0303":
          return single ? `\\tilde{${base}}` : `\\widetilde{${base}}`;
        case "-":
        case "−":
        case "–":
        case "―":
        case "¯":
        case "‾":
        case "⎯":
        case "\u0304":
        case "\u0305":
          return single ? `\\bar{${base}}` : `\\overline{${base}}`;
        case "→":
        case "\u20d7":
        case "→⃗":
        case "⇀":
          return `\\vec{${base}}`;
        case ".":
        case "˙":
        case "\u0307":
          return `\\dot{${base}}`;
        case "..":
        case "¨":
        case "\u0308":
          return `\\ddot{${base}}`;
        case "⏞":
        case "︷":
          return `\\overbrace{${base}}`;
        default:
          return `\\overset{${over}}{${base}}`;
      }
    }

    case "munder": {
      const kids = elementChildren(node);
      if (kids.length < 2) return renderChildren(node);
      const base = renderNode(kids[0]!);
      const underRaw = collectPlainText(kids[1]!).trim();
      const under = renderNode(kids[1]!);
      if (isBigOperator(base)) return `${base}_{${under}}`;
      if (
        underRaw === "_" ||
        underRaw === "-" ||
        underRaw === "−" ||
        underRaw === "¯" ||
        underRaw === "‾" ||
        underRaw === "⎯" ||
        underRaw === "\u0332"
      ) {
        return `\\underline{${base}}`;
      }
      if (underRaw === "⏟" || underRaw === "︸") return `\\underbrace{${base}}`;
      return `\\underset{${under}}{${base}}`;
    }

    case "munderover": {
      const kids = elementChildren(node);
      if (kids.length < 3) return renderChildren(node);
      const base = renderNode(kids[0]!);
      const under = renderNode(kids[1]!);
      const over = renderNode(kids[2]!);
      if (isBigOperator(base)) return `${base}_{${under}}^{${over}}`;
      return `\\overset{${over}}{\\underset{${under}}{${base}}}`;
    }

    case "mmultiscripts": {
      const kids = elementChildren(node);
      if (!kids.length) return "";
      const base = wrapBaseForScript(renderNode(kids[0]!));
      const preIdx = kids.findIndex((k) => k.tag === "mprescripts");
      const postKids = preIdx >= 0 ? kids.slice(1, preIdx) : kids.slice(1);
      const preKids = preIdx >= 0 ? kids.slice(preIdx + 1) : [];
      const formatPairs = (arr: MathNode[]) => {
        let s = "";
        for (let i = 0; i < arr.length; i += 2) {
          const sub = arr[i] && arr[i]!.tag !== "none" ? renderNode(arr[i]!) : "";
          const sup = arr[i + 1] && arr[i + 1]!.tag !== "none" ? renderNode(arr[i + 1]!) : "";
          if (sub) s += `_{${sub}}`;
          if (sup) s += `^{${formatSuperscriptContent(sup)}}`;
        }
        return s;
      };
      const pre = formatPairs(preKids);
      const post = formatPairs(postKids);
      return `${pre ? `{}${pre}` : ""}${base}${post}`;
    }

    case "mfenced": {
      const open = fenceDelimiter(node.attrs.open ?? "(");
      const close = fenceDelimiter(node.attrs.close ?? ")");
      const seps = node.attrs.separators ?? ",";
      const items = elementChildren(node).map(renderNode);
      let joined = "";
      for (let i = 0; i < items.length; i++) {
        if (i > 0) {
          const sepChar = seps.length > 0 ? seps[Math.min(i - 1, seps.length - 1)]! : "";
          if (sepChar && !/\s/u.test(sepChar)) joined += `${sepChar} `;
        }
        joined += items[i]!;
      }
      if (KATEX_LEFT_RIGHT_DELIMS.has(open) && KATEX_LEFT_RIGHT_DELIMS.has(close)) {
        return `\\left${open} ${joined} \\right${close}`;
      }
      return `${open === "." ? "" : open}${joined}${close === "." ? "" : close}`;
    }

    case "mtable": {
      const body = renderMatrixRows(node);
      return body ? `\\begin{matrix} ${body} \\end{matrix}` : "";
    }

    case "menclose": {
      const inner = renderChildren(node);
      const notation = (node.attrs.notation ?? "longdiv").toLowerCase();
      if (notation.includes("box")) return `\\boxed{${inner}}`;
      if (notation.includes("radical")) return `\\sqrt{${inner}}`;
      if (notation.includes("strike") || notation.includes("cancel")) return `\\cancel{${inner}}`;
      if (notation.includes("top")) return `\\overline{${inner}}`;
      if (notation.includes("bottom")) return `\\underline{${inner}}`;
      return inner;
    }

    default:
      return renderChildren(node);
  }
}

export interface ExtractedMathMl {
  readonly latex: string;
  readonly display: boolean;
}

// EPUB generators sometimes include math delimiters inside annotations. The
// desktop exporter adds its own pair when sending a formula to the mobile reader.
function bareTex(value: string | undefined): string | undefined {
  if (!value || value.length > MAX_LATEX_CHARS + 4) return undefined;
  let text = value.trim();
  for (const [open, close] of [["$$", "$$"], ["$", "$"], ["\\(", "\\)"], ["\\[", "\\]"]] as const) {
    if (text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, -close.length);
      break;
    }
  }
  text = text.replace(/\r?\n\s*\r?\n+/gu, "\n").trim();
  return text && text.length <= MAX_LATEX_CHARS ? text : undefined;
}

/**
 * Extract `(latex, display)` from a single `<math>...</math>` XML snippet.
 * 1. Explicit TeX `<annotation encoding="application/x-tex|...">`
 * 2. Explicit TeX attributes or mathematical alt text
 * 3. Presentation MathML, with descriptive alt text as a last resort
 */
export function mathMlToLatex(mathXml: string): ExtractedMathMl | null {
  const root = parseMathXml(mathXml);
  if (!root) return null;

  const display =
    root.attrs.display?.toLowerCase() === "block" || root.attrs.mode?.toLowerCase() === "display";

  const texAnnotation = findFirstDescendant(root, (n) => {
    if (n.tag !== "annotation") return false;
    const enc = n.attrs.encoding?.split(";", 1)[0]?.trim().toLowerCase();
    return (
      enc === "application/x-tex" ||
      enc === "application/x-latex" ||
      enc === "text/tex" ||
      enc === "text/x-tex" ||
      enc === "text/latex" ||
      enc === "text/x-latex" ||
      enc === "tex" ||
      enc === "latex"
    );
  });
  const annotation = texAnnotation ? bareTex(collectPlainText(texAnnotation)) : undefined;
  const alt = bareTex(root.attrs.alttext);
  // Preserve explicit TeX alternatives, but "one half" must not replace <mfrac>.
  const mathAlt = alt && /[\\^_+*/=<>≤≥−]|\s-\s|\d-\d/u.test(alt) ? alt : undefined;
  const explicit = annotation ?? bareTex(root.attrs["data-latex"]) ?? mathAlt;
  if (explicit) return { latex: explicit, display: display || explicit.includes("\n") };

  const converted = renderNode(root).replace(/\s+/gu, " ").trim();
  if (converted && converted.length <= MAX_LATEX_CHARS) return { latex: converted, display };
  return alt ? { latex: alt, display } : null;
}

/**
 * Balanced scanner that finds every top-level `<math>...</math>` (or `<m:math>...</m:math>`)
 * in an XHTML/HTML document and invokes `replace` with the extracted LaTeX.
 */
export function replaceMathMlInHtml(
  html: string,
  replace: (extracted: ExtractedMathMl, raw: string) => string,
): string {
  if (!/<(?:\w+:)?math\b/iu.test(html)) return html;
  const tagRe = /<(\/)?(?:\w+:)?math\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
  let out = "";
  let cursor = 0;
  let depth = 0;
  let start = -1;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(html)) !== null) {
    const rawTag = match[0]!;
    const isClose = Boolean(match[1]);
    const isSelfClose = !isClose && rawTag.endsWith("/>");
    if (isSelfClose) continue;
    if (!isClose) {
      if (depth === 0) start = match.index;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const end = match.index + rawTag.length;
        const segment = html.slice(start, end);
        out += html.slice(cursor, start);
        const extracted = mathMlToLatex(segment);
        out += extracted ? replace(extracted, segment) : segment;
        cursor = end;
        start = -1;
      }
    }
  }
  if (cursor === 0) return html;
  return out + html.slice(cursor);
}

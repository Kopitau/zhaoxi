import { expect, it } from "vitest";
import { epubPageChunks, parseBookBlock } from "./epubBlocks.ts";
import { buildMinimalEpubBuffer, extractEpubFromBuffer } from "../server/epubExtract.ts";

const split = (value: string) =>
  value
    .split(/\n\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
const image = /!\[[^\]]*\]\(epub-asset:\/\/[^)]+\)/gu;

it("preserves a fenced listing and inline image cells while retaining annotated legacy fragments", () => {
  const code = "```python\nprint(1)\n\n# note\nprint(2)\n```";
  const table = "| image | other |\n| --- | --- |\n| ![photo](epub-asset://one.jpg) | A\\|B |";
  const text = ["前言", code, table, "后记"].join("\n\n");
  expect(epubPageChunks(text, split, image)).toEqual(["前言", code, table, "后记"]);
  expect(parseBookBlock(table)).toMatchObject({
    kind: "table",
    rows: [["![photo](epub-asset://one.jpg)", "A|B"]],
  });
  expect(epubPageChunks(text, split, image, new Set(["![photo](epub-asset://one.jpg)"]))).toContain(
    "![photo](epub-asset://one.jpg)",
  );
  expect(parseBookBlock(code)).toEqual({
    kind: "code",
    language: "python",
    body: "print(1)\n\n# note\nprint(2)",
  });
});

it("displays malformed or excessive blocks as text, never dropping their content", () => {
  expect(parseBookBlock("| x | y |\n| --- | --- |\n| x |")).toBeNull();
  expect(parseBookBlock("1) One\n3) Three")).toBeNull();
  expect(parseBookBlock("```\nhello")).toBeNull();
  expect(parseBookBlock("```\n" + "x".repeat(8001) + "\n```")).toBeNull();
  expect(epubPageChunks("First\n\n```\nNext\n\nLast", split, image)).toEqual(["First", "```\nNext", "Last"]);
});

it("extracts structural EPUB blocks without executing XHTML or preserving untrusted markup", () => {
  const html = [
    "<h4>Examples</h4>",
    '<ol start="3"><li>Three</li><li>Four</li></ol>',
    "<blockquote><p>Say &quot;hello&quot;.</p><p>And goodbye.</p></blockquote>",
    '<pre><code class="language-python">if n &lt; 3:\n    print(n)\n\nprint(4)</code></pre>',
    '<math display="block"><semantics><mi>y</mi><annotation encoding="application/x-tex">y = x^2</annotation></semantics></math>',
    '<p>Let <math alttext="x + y"><mi>x</mi></math> be the result.</p>',
    "<table><tr><th>Label</th><th>Value</th></tr><tr><td>A|B</td><td>2</td></tr></table>",
    "<script>badCode()</script>",
  ].join("");
  const book = extractEpubFromBuffer(
    buildMinimalEpubBuffer({ title: "Example", chapters: [{ title: "One", html }] }),
  );
  const chunks = epubPageChunks(book.pages[0]!.text, split, image);
  expect(chunks).toContain("#### Examples");
  expect(chunks.some((c) => c.includes("badCode"))).toBe(false);
  expect(chunks).toContain("$$y = x^2$$");
  expect(chunks).toContain("Let $x + y$ be the result.");
  expect(chunks.map(parseBookBlock).filter(Boolean)).toEqual([
    { kind: "list", start: 3, items: ["Three", "Four"] },
    { kind: "quote", text: 'Say "hello".\nAnd goodbye.' },
    { kind: "code", language: "python", body: "if n < 3:\n    print(n)\n\nprint(4)" },
    { kind: "table", headers: ["Label", "Value"], rows: [["A|B", "2"]] },
  ]);
});

it("keeps visible captions, credits, other figure content and historical alt labels in reading order", () => {
  const html = [
    '<figure><img alt="Plot" src="one.png"/><figcaption>Figure 1. <em>Normalized</em> data.</figcaption>',
    '<p>Source: term 3.</p><img alt="Map" src="two.png"/></figure>',
    '<figure><img src="three.png"/><figcaption>Figure 2. A map</figcaption></figure>',
    "<table><caption>Table 1. Observations &amp; measurements</caption><tr><td>Value</td></tr><tr><td>6</td></tr></table>",
    '<figure><img src="https://example.invalid/never.png"/><figcaption>Credit only</figcaption></figure>',
    "<p>After the figure</p>",
  ].join("");
  const result = extractEpubFromBuffer(
    buildMinimalEpubBuffer({ title: "Example", chapters: [{ title: "One", html }] }),
  );
  const body = epubPageChunks(result.pages[0]!.text, split, image);
  expect(body.slice(1)).toEqual([
    "![Plot](epub-asset://OEBPS/one.png)",
    "Figure 1. Normalized data.",
    "Source: term 3.",
    "![Map](epub-asset://OEBPS/two.png)",
    "![Figure 2. A map](epub-asset://OEBPS/three.png)",
    "Figure 2. A map",
    "Table 1. Observations & measurements",
    "| Value |\n| --- |\n| 6 |",
    "Credit only",
    "After the figure",
  ]);
});

it("converts pure Presentation MathML in EPUB chapters and table cells into KaTeX-ready LaTeX", () => {
  const html = [
    "<p>Given <math><mi>a</mi><mo>&lt;</mo><mi>b</mi></math> and <m:math><m:msup><m:mi>&alpha;</m:mi><m:mn>2</m:mn></m:msup></m:math>:</p>",
    '<math display="block"><mi>x</mi><mo>=</mo><mfrac><mrow><mo>&#x2212;</mo><mi>b</mi><mo>&#x00B1;</mo><msqrt><msup><mi>b</mi><mn>2</mn></msup><mo>&#x2212;</mo><mn>4</mn><mi>a</mi><mi>c</mi></msqrt></mrow><mrow><mn>2</mn><mi>a</mi></mrow></mfrac></math>',
    '<table><tr><th>Metric</th><th>Formula</th></tr><tr><td>Norm</td><td><math display="block"><mo>&#x2016;</mo><mi>x</mi><mo>&#x2016;</mo><mo>=</mo><msqrt><munderover><mo>&sum;</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup></msqrt></math></td></tr></table>',
  ].join("");
  const book = extractEpubFromBuffer(
    buildMinimalEpubBuffer({ title: "Math Book", chapters: [{ title: "Algebra", html }] }),
  );
  const chunks = epubPageChunks(book.pages[0]!.text, split, image);
  expect(chunks).toContain("Given $a<b$ and $\\alpha^{2}$:");
  expect(chunks).toContain("$$x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}$$");
  expect(chunks.map(parseBookBlock).filter(Boolean)).toEqual([
    {
      kind: "table",
      headers: ["Metric", "Formula"],
      rows: [["Norm", "$\\|x\\|=\\sqrt{\\sum_{i=1}^{n}x_{i}^{2}}$"]],
    },
  ]);
});

it("normalizes orphan bullet breaks and preserves inline bold in EPUB lists", () => {
  expect(parseBookBlock("-\n证 (i) 落在 $S$ 且残差垂直于 $S$：")).toEqual({
    kind: "list",
    start: null,
    items: ["证 (i) 落在 $S$ 且残差垂直于 $S$："],
  });
  const html = "<ul><li>\n<p><strong>核心步骤</strong>：验证 $\\mathbf{P}^2=\\mathbf{P}$。</p>\n</li></ul>";
  const book = extractEpubFromBuffer(
    buildMinimalEpubBuffer({ title: "Proof", chapters: [{ title: "Ch1", html }] }),
  );
  const chunks = epubPageChunks(book.pages[0]!.text, split, image);
  expect(chunks.map(parseBookBlock).filter(Boolean)).toEqual([
    {
      kind: "list",
      start: null,
      items: ["**核心步骤**：验证 $\\mathbf{P}^2=\\mathbf{P}$。"],
    },
  ]);
});

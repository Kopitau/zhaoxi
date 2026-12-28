import { describe, expect, it } from "vitest";
import { mathMlToLatex, replaceMathMlInHtml } from "./mathmlToLatex.ts";
import { extractArticleFromHtml } from "./webFetch.ts";

describe("mathMlToLatex", () => {
  it("converts pure Presentation MathML fractions, roots, scripts, and operators", () => {
    const quadratic = `<math display="block" xmlns="http://www.w3.org/1998/Math/MathML">
      <mi>x</mi><mo>=</mo>
      <mfrac>
        <mrow>
          <mo>&#x2212;</mo><mi>b</mi><mo>&#x00B1;</mo>
          <msqrt>
            <msup><mi>b</mi><mn>2</mn></msup>
            <mo>&#x2212;</mo><mn>4</mn><mi>a</mi><mi>c</mi>
          </msqrt>
        </mrow>
        <mrow><mn>2</mn><mi>a</mi></mrow>
      </mfrac>
    </math>`;
    expect(mathMlToLatex(quadratic)).toEqual({
      latex: "x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}",
      display: true,
    });

    const nthRoot = `<math><mroot><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>3</mn></mroot></math>`;
    expect(mathMlToLatex(nthRoot)).toEqual({
      latex: "\\sqrt[3]{x+1}",
      display: false,
    });

    const binomial = `<math><mfenced open="(" close=")"><mfrac linethickness="0"><mi>n</mi><mi>k</mi></mfrac></mfenced></math>`;
    expect(mathMlToLatex(binomial)).toEqual({
      latex: "\\left( \\genfrac{}{}{0pt}{}{n}{k} \\right)",
      display: false,
    });
  });

  it("handles big operators, limits, accents, primes, and multiscripts", () => {
    const sum = `<math display="block">
      <munderover><mo>&sum;</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover>
      <msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>
    </math>`;
    expect(mathMlToLatex(sum)).toEqual({
      latex: "\\sum_{i=1}^{n}x_{i}^{2}",
      display: true,
    });

    const integral = `<math>
      <msubsup><mo>&int;</mo><mn>0</mn><mi>&infin;</mi></msubsup>
      <msup><mi>e</mi><mrow><mo>-</mo><msup><mi>x</mi><mn>2</mn></msup></mrow></msup>
      <mo>&InvisibleTimes;</mo><mi>d</mi><mi>x</mi>
    </math>`;
    expect(mathMlToLatex(integral)).toEqual({
      latex: "\\int_{0}^{\\infty}e^{-x^{2}}dx",
      display: false,
    });

    const accents = `<math>
      <mover><mi>&theta;</mi><mo>^</mo></mover><mo>+</mo>
      <mover><mrow><mi>A</mi><mi>B</mi></mrow><mo>&#x00AF;</mo></mover><mo>+</mo>
      <mover><mi>v</mi><mo>&rarr;</mo></mover><mo>+</mo>
      <munder><mo>lim</mo><mrow><mi>n</mi><mo>&rarr;</mo><mi>&infin;</mi></mrow></munder>
      <msubsup><mi>f</mi><mi>n</mi><mo>&prime;</mo></msubsup><mo>(</mo><mi>x</mi><mo>)</mo>
    </math>`;
    expect(mathMlToLatex(accents)).toEqual({
      latex: "\\hat{\\theta}+\\overline{AB}+\\vec{v}+\\lim_{n\\rightarrow\\infty}f_{n}^{\\prime}(x)",
      display: false,
    });

    const isotope = `<math><mmultiscripts><mi>U</mi><none/><none/><mprescripts/><mn>92</mn><mn>235</mn></mmultiscripts></math>`;
    expect(mathMlToLatex(isotope)).toEqual({
      latex: "{}_{92}^{235}U",
      display: false,
    });

    const withSelfClosingMspace = `<math display="block"><mrow><msup><mi mathvariant="bold">Q</mi><mi mathvariant="normal">⊤</mi></msup><mi mathvariant="bold">Q</mi><mo>=</mo><msub><mi mathvariant="bold">I</mi><mi>k</mi></msub><mspace width="2em"/><mo>(</mo><mtext>尺寸：</mtext><mo>(</mo><mi>k</mi><mo>,</mo><mi>n</mi><mo>)</mo><mo>)</mo></mrow></math>`;
    expect(mathMlToLatex(withSelfClosingMspace)).toEqual({
      latex: "{\\mathbf{Q}}^{\\top}\\mathbf{Q}={\\mathbf{I}}_{k}\\qquad(\\text{尺寸：}(k,n))",
      display: true,
    });
  });

  it("handles matrices, piecewise cases, styles, text, and standalone tilde safely", () => {
    const matrix = `<math display="block"><mrow>
      <mo>[</mo>
      <mtable>
        <mtr><mtd><mi>a</mi></mtd><mtd><mi>b</mi></mtd></mtr>
        <mtr><mtd><mi>c</mi></mtd><mtd><mi>d</mi></mtd></mtr>
      </mtable>
      <mo>]</mo>
    </mrow></math>`;
    expect(mathMlToLatex(matrix)).toEqual({
      latex: "\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}",
      display: true,
    });

    const cases = `<math display="block"><mrow>
      <mi>f</mi><mo>(</mo><mi>x</mi><mo>)</mo><mo>=</mo>
      <mrow><mo>{</mo><mtable>
        <mtr><mtd><mn>1</mn></mtd><mtd><mtext> if </mtext><mi>x</mi><mo>&gt;</mo><mn>0</mn></mtd></mtr>
        <mtr><mtd><mn>0</mn></mtd><mtd><mtext> otherwise</mtext></mtd></mtr>
      </mtable></mrow>
    </mrow></math>`;
    expect(mathMlToLatex(cases)).toEqual({
      latex: "f(x)=\\begin{cases} 1 & \\text{ if }x>0 \\\\ 0 & \\text{ otherwise} \\end{cases}",
      display: true,
    });

    const dist = `<math><mi>X</mi><mo>~</mo><mi mathvariant="script">N</mi><mo>(</mo><mi>&mu;</mi><mo>,</mo><msup><mi>&sigma;</mi><mn>2</mn></msup><mo>)</mo></math>`;
    expect(mathMlToLatex(dist)).toEqual({
      latex: "X\\sim\\mathcal{N}(\\mu,\\sigma^{2})",
      display: false,
    });

    const styled = `<math><mi mathvariant="double-struck">E</mi><mo>[</mo><mi mathvariant="bold">x</mi><mo>]</mo><mo>&isin;</mo><mi>&#x211D;</mi></math>`;
    expect(mathMlToLatex(styled)).toEqual({
      latex: "\\mathbb{E}[\\mathbf{x}]\\in\\mathbb{R}",
      display: false,
    });
  });

  it("supports namespaced MathML, semantics fallback, and explicit TeX precedence", () => {
    const namespaced = `<m:math xmlns:m="http://www.w3.org/1998/Math/MathML">
      <m:semantics>
        <m:mfrac><m:mi>&alpha;</m:mi><m:mi>&beta;</m:mi></m:mfrac>
        <m:annotation-xml encoding="MathML-Content"><m:apply><m:divide/></m:apply></m:annotation-xml>
      </m:semantics>
    </m:math>`;
    expect(mathMlToLatex(namespaced)).toEqual({
      latex: "\\frac{\\alpha}{\\beta}",
      display: false,
    });

    const withTexAnnotation = `<math display="block">
      <semantics>
        <mi>ignored</mi>
        <annotation encoding="application/x-tex">E = mc^2</annotation>
      </semantics>
    </math>`;
    expect(mathMlToLatex(withTexAnnotation)).toEqual({
      latex: "E = mc^2",
      display: true,
    });

    const withAlt = `<math alttext="a &lt; b"><mi>a</mi><mo>&lt;</mo><mi>b</mi></math>`;
    expect(mathMlToLatex(withAlt)).toEqual({
      latex: "a < b",
      display: false,
    });
  });

  it("exports presentation fractions and wrapped TeX without losing structure on mobile", () => {
    for (const alt of ["one half", "one-half", "二分之一"]) {
      const xml = '<math alttext="' + alt + '"><mfrac><mn>1</mn><mn>2</mn></mfrac></math>';
      expect(mathMlToLatex(xml)).toEqual({ latex: "\\frac{1}{2}", display: false });
    }
    expect(mathMlToLatex('<math><semantics><mi>E</mi><annotation encoding="text/x-tex; charset=utf-8">\\(E=mc^2\\)</annotation></semantics></math>'))
      .toEqual({ latex: "E=mc^2", display: false });
    expect(mathMlToLatex('<math display="block" data-latex="\\[x_i\\]"><mi>x</mi></math>'))
      .toEqual({ latex: "x_i", display: true });
  });

  it("replaces multiple balanced MathML blocks in HTML and in web article extraction", () => {
    const html = `<article><h1>Math Note</h1>
      <p>When <math><mi>a</mi><mo>&lt;</mo><mi>b</mi></math> and <math><mi>&epsilon;</mi><mo>&gt;</mo><mn>0</mn></math>, we have:</p>
      <math display="block"><mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac><mo>&le;</mo><mi>b</mi></math>
    </article>`;
    const replaced = replaceMathMlInHtml(html, ({ latex, display }) =>
      display ? `$$${latex}$$` : `$${latex}$`,
    );
    expect(replaced).toContain("$a<b$");
    expect(replaced).toContain("$\\varepsilon>0$");
    expect(replaced).toContain("$$\\frac{a+b}{2}\\le b$$");

    const article = extractArticleFromHtml(`<html><body>${html}</body></html>`, "https://example.org/math");
    expect(article.body).toContain("$a<b$");
    expect(article.body).toContain("$\\varepsilon>0$");
    expect(article.body).toContain("$$\\frac{a+b}{2}\\le b$$");
  });
});

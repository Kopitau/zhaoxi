// Leave machine-readable content in the original column. Never classify prose
// solely by a keyword such as "model", an API name, or the presence of digits.
export function isTechnicalLiteral(source: string): boolean {
  const text = source.trim();
  if (/^(?:```|~~~)/.test(text)) return true;
  if (/^(?:brew install |winget install |uv (?:tool install|run) |(?:[.\w-]+\/)+python\d* - <<)/u.test(text))
    return true;
  if (/^(?:if hasattr\s*\([^\n]+:|\w+\.append\(\{|Path\([^\n]+\)\.write_text\()/u.test(text)) return true;
  if (/^(?:[A-Z] ){4,}[A-Z](?: [↑↓←→])*$/u.test(text)) return true;
  if (/^[a-z]+(?:_[a-z]+)+\n[\d.]+(?:[KMGT] tokens)?$/u.test(text)) return true;
  if (/^(?:[\w.-]+\/)?[\w.-]+(?:\.gguf|\.safetensors)(?:\s+[\d.]+\s*[KMGT]B)?$/iu.test(text)) return true;
  if (/^[\w.-]*\d[\w.-]*(?: [A-Z][a-z]+)? \((?:max|high|medium|low)\)$/u.test(text)) return true;
  if (/^(?:\d+ )?https?:\/\/\S+$/u.test(text)) return true;
  if (/^@[a-z]+\s*\{[^,]+,/i.test(text)) return true;
  // An imported block may contain a command followed by an explanatory sentence.
  if (/\n[A-Z][a-z]+(?:[ ,]+[a-z]{2,}){2,}/u.test(text)) return false;
  if (
    /^(?:from [\w.]+ import |import [\w.]+(?: as \w+)?(?:\r?\n|$)|(?:async )?def \w+\s*\(|(?:export )?[\w.]+\s*=\s*(?:["'[{]|\w+[.(]|\d|True|False)|(?:const|let|var) \w+\s*=|for \w+ in .+:\s*$)/u.test(
      text.split("\n")[0] ?? "",
    )
  ) {
    return !/^[A-Za-z]+\s*=\s*\d+\b.*\s[a-z]{3,}\s+[a-z]{3,}/i.test(text);
  }
  if (
    /^(?:pip3? install|git clone|uv (?:venv|pip)|hf (?:download|auth)|llama-(?:cli|server) -|(?:[A-Z_]+=\S+ )*python3? (?:-m |\S+\.py\b)|[a-z]+ -[a-z]+ \S+\/)/.test(
      text,
    )
  )
    return true;
  if (/^[{[]/.test(text)) {
    try {
      JSON.parse(text);
      return true;
    } catch {
      /* Not JSON. */
    }
  }
  if (/^(?:[A-Za-z0-9_-]+\/)?[\w.-]*\d[\w.-]*$/.test(text) && /[A-Z_-]/.test(text)) return true;
  if (/^(?:[A-Z]{2,5}\d*|[A-Z]+[A-Z0-9_-]*_[A-Z0-9_-]+|[\w-]+\.(?:cpp|py|gguf|json|safetensors))$/.test(text))
    return true;
  if (
    /^(?:\d+(?:\.\d+)?\s*[KMGT]i?B\s+)?(?:MTP\s+)?(?=[A-Z0-9_-]*[0-9_-])[A-Z0-9_-]+(?:\n[\d →./%±·-]+)*$/.test(
      text,
    )
  )
    return true;
  if (/^(?:\w+\.)+\w+\([^\n]*\)$/.test(text)) return true;
  if (
    /[∑∈∇⊤∥θλϕ]|[=≈∼]\s*[^=]/u.test(text) &&
    /[∑∈∇⊤∥θλϕαβγσ]|\(\d+\)\s*$/u.test(text) &&
    !/[a-z]{3,}\s+[a-z]{3,}/i.test(text) &&
    !/\p{Script=Han}/u.test(text)
  )
    return true;
  return false;
}

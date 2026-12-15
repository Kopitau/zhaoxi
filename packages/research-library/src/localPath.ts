// Local links are evaluated within one explicit folder import. This resolver
// returns a logical key only and never grants filesystem access.
export function safeRelativeName(name: string) {
  if (!name || name.length > 1024 || /[\\:\u0000-\u001f]/u.test(name)) return;
  const parts = name.normalize("NFC").split("/");
  if (parts.some((p) => !p || p.startsWith(".") || p === "node_modules")) return;
  return parts.join("/");
}
export function localTarget(from: string, raw: string) {
  const path = raw.split(/[?#]/u, 1)[0];
  if (!path) return;
  let ref: string;
  try {
    ref = decodeURIComponent(path).normalize("NFC");
  } catch {
    return;
  }
  if (!ref || ref.startsWith("/") || /[\\:\u0000-\u001f]/u.test(ref)) return;
  const parts = from.split("/").slice(0, -1);
  for (const part of ref.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return safeRelativeName(parts.join("/"));
}

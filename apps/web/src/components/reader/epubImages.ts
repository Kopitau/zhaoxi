const localImage = /!\[([^\]\r\n]*)\]\(epub-asset:\/\/((?:[^()\r\n]|\([^()\r\n]*\))*)\)/giu;

export function epubTextLabel(text: string) {
  if (!text.includes("epub-asset://")) return text;
  return text
    .replace(localImage, (_match, alt: string) => alt.trim() || "插图")
    .replace(/epub-asset:\/\/\S*/giu, "插图");
}

export interface BookImage {
  src: string;
  caption: string;
}

export function epubImageParts(entryId: string, text: string) {
  const result: (string | BookImage)[] = [];
  let previous = 0;
  for (const match of text.matchAll(localImage)) {
    if (match.index > previous) result.push(epubTextLabel(text.slice(previous, match.index)));
    const caption = match[1]?.trim() || "";
    let path = "";
    try {
      path = decodeURIComponent(match[2] ?? "");
    } catch {
      /* invalid encoded archive href */
    }
    if (
      !path ||
      path.length > 4096 ||
      /[:\\\u0000-\u001f]/u.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      result.push(caption || "插图不可用");
    } else {
      result.push({
        src: `/api/library/entries/${encodeURIComponent(entryId)}/epub-image?path=${encodeURIComponent(path)}`,
        caption,
      });
    }
    previous = match.index + match[0].length;
  }
  if (previous < text.length) result.push(epubTextLabel(text.slice(previous)));
  return result;
}

/** Some conversions put both an image label and a physical caption in reading order.
 * Only the redundant label is hidden. Do not conflate Figure 2.3 with 2.30 or 23. */
export function captionInText(caption: string, next: string): "same" | "prefix" | null {
  if (!caption || !next || next.includes("epub-asset://")) return null;
  const normalize = (s: string) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/^\s*#+\s*/u, "")
      .replace(/[\s\u200b]+/gu, "")
      .replace(/[.。:：、,，-]+$/u, "");
  const label = normalize(caption);
  const text = normalize(next);
  if (!label) return null;
  if (text === label) return "same";
  if (!text.startsWith(label) || !/^(?:图|表|插图|fig(?:ure)?\.?|table)\d+/iu.test(label)) return null;
  return /^(?:\d|[.\-]\d|[a-z]\b)/iu.test(text.slice(label.length)) ? null : "prefix";
}

export function followsIllustration(previous: string, text: string): boolean {
  if (text.length > 132 || !previous.includes("epub-asset://")) return false;
  const image = [...previous.matchAll(localImage)].at(-1);
  return (
    !!image &&
    image.index + image[0].length === previous.trimEnd().length &&
    captionInText(image[1] ?? "", text) === "same"
  );
}

interface Bounds {
  readonly top: number;
  readonly bottom: number;
}

// A paragraph can reflow from a few PDF lines to many translated lines, or
// vice versa. Keep the same position *inside* the matched text, not the same
// number of pixels from the first glyph. Outside a match, use its nearest edge.
export function counterpartPosition(y: number, from: Bounds, to: Bounds) {
  const height = from.bottom - from.top;
  if (height <= 0 || to.bottom <= to.top) return to.top;
  const fraction = Math.min(1, Math.max(0, (y - from.top) / height));
  return to.top + (to.bottom - to.top) * fraction;
}

export function boundsInPane(pane: HTMLElement, page: HTMLElement, anchor: string) {
  const escaped = CSS.escape(anchor);
  const elements = page.querySelectorAll<HTMLElement>(`[data-anchor="${escaped}"],[data-rows~="${escaped}"]`);
  let top = Infinity;
  let bottom = -Infinity;
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (!rect.height) continue;
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.bottom);
  }
  if (top > bottom) return null;
  const offset = pane.scrollTop - pane.getBoundingClientRect().top;
  return { top: top + offset, bottom: bottom + offset };
}

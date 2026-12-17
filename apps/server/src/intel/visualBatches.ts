import { ModelUnavailableError } from "@wagent/model-router";
import type { VisualPage } from "../reading/paperVision.ts";
import type { PaperImages } from "./paperReview.ts";

// Transport granularity only. Every selected page is processed, in order.
export const visualBatchSize = 8;

export interface Observation {
  page: number;
  ref: string;
  note: string;
}
export interface VisualProgress {
  pages: number[];
  notes: Observation[];
}

export function requestTooLarge(error: unknown) {
  return (
    error instanceof ModelUnavailableError &&
    /413|too (?:many (?:images|tokens)|large|long)|context[_ ]length|maximum context|payload|request size|image limit|上下文长度|图片过多|输入过长/iu.test(
      error.message,
    )
  );
}

export async function inspectBatches(
  source: PaperImages,
  inspect: (batch: VisualPage[]) => Promise<Observation[]>,
  signal: AbortSignal,
  prior: VisualProgress = { pages: [], notes: [] },
  save: (progress: VisualProgress) => void = () => {},
) {
  const done = new Set(prior.pages);
  const notes = [...prior.notes];
  const remaining = source.pages.filter((page) => !done.has(page));
  async function submit(batch: VisualPage[]): Promise<void> {
    signal.throwIfAborted();
    if (!batch.length) return;
    let rows: Observation[];
    try {
      rows = await inspect(batch);
    } catch (error) {
      signal.throwIfAborted();
      if (!requestTooLarge(error)) throw error;
      if (batch.length === 1) return; // The provider rejected this page. Do not claim it as read.
      const middle = Math.ceil(batch.length / 2);
      await submit(batch.slice(0, middle));
      await submit(batch.slice(middle));
      return;
    }
    signal.throwIfAborted();
    for (const row of rows) {
      if (
        batch.some((v) => v.page === row?.page) &&
        typeof row.ref === "string" &&
        typeof row.note === "string"
      )
        notes.push({ page: row.page, ref: row.ref, note: row.note });
    }
    for (const v of batch) done.add(v.page);
    save({ pages: [...done], notes: [...notes] });
  }
  for (let i = 0; i < remaining.length; i += visualBatchSize) {
    signal.throwIfAborted();
    const selection = remaining.slice(i, i + visualBatchSize);
    const rendered = await source.render(selection);
    await submit(rendered);
    // A worker can exit early on a malformed PDF. Retry missing pages
    // individually so an unreadable page cannot hide later figures.
    for (const page of selection) {
      if (!rendered.some((v) => v.page === page)) await submit(await source.render([page]));
    }
  }
  signal.throwIfAborted();
  return { pages: source.pages.filter((page) => done.has(page)), notes };
}

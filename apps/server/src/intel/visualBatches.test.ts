import { expect, it } from "vitest";
import { ModelUnavailableError } from "@wagent/model-router";
import { inspectBatches, type VisualProgress } from "./visualBatches.ts";

const pages = Array.from({ length: 41 }, (_, i) => i + 1);
const signal = new AbortController().signal;
const source = {
  pages,
  hash: "abc",
  text: pages.map(() => "Figure 1: Results"),
  render: async (selection: number[]) =>
    selection.map((page) => ({ page, jpeg: "x".repeat(page === 19 ? 2200000 : 410000) })),
};

it("passes every page including large individual images and the last partial batch", async () => {
  const seen: number[] = [];
  let bytes = 0;
  const result = await inspectBatches(
    source,
    async (batch) => {
      for (const { page, jpeg } of batch) {
        seen.push(page);
        bytes += jpeg.length;
      }
      return batch.map((v) => ({ page: v.page, ref: "Figure 1", note: "趋势" }));
    },
    signal,
  );
  expect(bytes).toBeGreaterThan(12000000);
  expect(seen).toEqual(pages);
  expect(result.notes.map((v) => v.page)).toEqual(pages);
});

it("splits requests rejected by the provider without truncating later pages", async () => {
  const seen: number[] = [];
  const result = await inspectBatches(
    source,
    async (batch) => {
      if (batch.length > 2) throw new ModelUnavailableError("HTTP 413");
      seen.push(...batch.map((v) => v.page));
      return [];
    },
    signal,
  );
  expect(seen).toEqual(pages);
  expect(result.pages).toEqual(pages);
});

it("resumes after an interruption without dispatching finished images twice", async () => {
  let saved: VisualProgress | undefined;
  const seen: number[] = [];
  await expect(
    inspectBatches(
      source,
      async (batch) => {
        if (seen.length) throw Error("paused");
        seen.push(...batch.map((v) => v.page));
        return [{ page: 1, ref: "Figure 1", note: "冲突" }];
      },
      signal,
      undefined,
      (p) => {
        saved = p;
      },
    ),
  ).rejects.toThrow("paused");
  expect(saved?.pages).toEqual(seen);
  const result = await inspectBatches(
    source,
    async (batch) => {
      seen.push(...batch.map((v) => v.page));
      return [];
    },
    signal,
    saved,
  );
  expect(seen).toEqual(pages);
  expect(result.notes[0]?.note).toBe("冲突");
  expect(JSON.stringify(saved)).not.toContain("jpeg");
});

it("does not report a rejected or unreadable page as analyzed", async () => {
  const result = await inspectBatches(
    { ...source, render: async (selection) => source.render(selection.filter((p) => p !== 8)) },
    async (batch) => {
      if (batch.some((p) => p.page === 17)) throw new ModelUnavailableError("image limit");
      return [];
    },
    signal,
  );
  expect(result.pages).toEqual(pages.filter((p) => p !== 8 && p !== 17));
});

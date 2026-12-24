import type * as pdfjs from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";

import type { LibrarySummary } from "../../api.ts";
import { resolveEntryRole } from "../../../../../packages/research-library/src/entryTags.ts";
import { localPdf } from "./localPdf.ts";
import "./document-cover.css";
import { binding, shortBookTitle } from "./bookLabels.ts";

type Listener = (image: string) => void;
interface CoverJob {
  readonly id: string;
  readonly epub: boolean;
  readonly key: string;
  readonly controller: AbortController;
  readonly listeners: Set<Listener>;
  running: boolean;
}

const MAX_CONCURRENT = 1;
const MAX_CACHED = 48;
const COVER_TIMEOUT_MS = 8_000;
const previews = new Map<string, string>();
const failedKeys = new Set<string>();
const jobs = new Map<string, CoverJob>();
let running = 0;

async function renderBookCover(id: string, signal: AbortSignal) {
  const response = await fetch(`/api/library/entries/${encodeURIComponent(id)}/epub-cover`, { signal });
  if (!response.ok || response.status === 204) return "";
  const image = await createImageBitmap(await response.blob());
  const canvas = document.createElement("canvas");
  try {
    signal.throwIfAborted();
    const scale = Math.min(222 / image.width, 294 / image.height, 1);
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.93);
  } finally {
    image.close();
    canvas.width = canvas.height = 0;
  }
}

async function renderCover({ id, controller, epub }: CoverJob) {
  if (epub) return renderBookCover(id, controller.signal);
  const task = localPdf(`/api/library/entries/${encodeURIComponent(id)}/pdf`, { cover: true });
  const canvas = document.createElement("canvas");
  const { signal } = controller;
  let render: pdfjs.RenderTask | undefined;
  let closing: Promise<void> | undefined;
  const release = () => {
    render?.cancel();
    closing ??= task.destroy();
  };
  const timeout = window.setTimeout(() => {
    if (!signal.aborted) controller.abort(new Error("Cover render timeout"));
  }, COVER_TIMEOUT_MS);
  signal.addEventListener("abort", release, { once: true });
  try {
    const pdf = await task.promise;
    signal.throwIfAborted();
    const page = await pdf.getPage(1);
    signal.throwIfAborted();
    const base = page.getViewport({ scale: 1 });
    // Three device pixels per CSS pixel on the largest shelf cover.
    const viewport = page.getViewport({ scale: Math.min(222 / base.width, 294 / base.height) });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    render = page.render({ canvas, viewport });
    await render.promise;
    signal.throwIfAborted();
    return canvas.toDataURL("image/jpeg", 0.92);
  } finally {
    window.clearTimeout(timeout);
    signal.removeEventListener("abort", release);
    canvas.width = canvas.height = 0;
    release();
    // Never let a stalled PDF.js worker cleanup wedge the cover queue forever.
    await Promise.race([closing, new Promise<void>((resolve) => window.setTimeout(resolve, 1200))]);
  }
}

function schedule() {
  for (const job of jobs.values()) {
    if (running >= MAX_CONCURRENT) break;
    if (job.running) continue;
    job.running = true;
    running++;
    void renderCover(job)
      .then((image) => {
        if (job.controller.signal.aborted || !image.startsWith("data:image/")) return;
        previews.set(job.key, image);
        if (previews.size > MAX_CACHED) previews.delete(previews.keys().next().value!);
        for (const listener of job.listeners) listener(image);
      })
      .catch(() => {
        // Password-protected, non-linearized bloated, or damaged documents keep their typeset covers
        // without repeatedly hammering the local HTTP connection pool on every shelf redraw.
        if (job.listeners.size > 0) {
          failedKeys.add(job.key);
          if (failedKeys.size > 128) failedKeys.delete(failedKeys.values().next().value!);
        }
      })
      .finally(() => {
        running--;
        if (jobs.get(job.key) === job) jobs.delete(job.key);
        schedule();
      });
  }
}

function subscribe(id: string, key: string, epub: boolean, listener: Listener) {
  const cached = previews.get(key);
  if (cached) {
    previews.delete(key);
    previews.set(key, cached);
    listener(cached);
    return;
  }
  if (failedKeys.has(key)) return;

  // The same volume can appear in the continue-reading row and in the collection.
  const job = jobs.get(key) ?? {
    key,
    id,
    epub,
    listeners: new Set<Listener>(),
    controller: new AbortController(),
    running: false,
  };
  jobs.set(key, job);
  job.listeners.add(listener);
  schedule();
  return () => {
    job.listeners.delete(listener);
    if (job.listeners.size || jobs.get(key) !== job) return;
    jobs.delete(key);
    job.controller.abort();
  };
}

function imprint(entry: LibrarySummary) {
  const role = resolveEntryRole(entry);
  if (entry.kind === "epub") return "W.";
  if (entry.kind === "pdf") return "PDF";
  if (entry.kind === "video") return entry.tags.includes("音频") ? "音频" : "视频";
  const format = entry.tags.find((t) => /^(?:docx?|pptx?|html?|srt|vtt)$/iu.test(t));
  if (format) return format.toUpperCase();
  if (entry.tags.includes("markdown") || entry.tags.includes("md")) {
    return role === "book" ? "MD" : role === "paper" ? "论文" : "MD";
  }
  if (role === "book") return "书籍";
  if (role === "paper") return "论文";
  if (entry.kind === "note") return "笔记";
  if (entry.url) {
    try {
      return new URL(entry.url).hostname.replace(/^www\./u, "");
    } catch {
      // Legacy imports may have a partial URL.
    }
  }
  return entry.kind === "file" ? "文档" : "网页";
}

export function DocumentCover({ entry }: { entry: LibrarySummary }) {
  const host = useRef<HTMLSpanElement>(null);
  const [cover, setCover] = useState<{ key: string; image: string } | null>(null);
  // Metadata edits (role/title/tags/note) bump entry.revision without changing the underlying
  // PDF/EPUB binary. Key the cover cache by binary identity so role toggles never re-download the file.
  const key = `${entry.id}:${entry.kind}:${entry.pageCount}:${entry.hasLocalPdf ? 1 : 0}`;
  const { id, hasLocalPdf } = entry;
  const epub = entry.kind === "epub" && entry.pageCount > 0;
  const isBook = resolveEntryRole(entry) === "book";

  useEffect(() => {
    const element = host.current;
    if (!element || (!hasLocalPdf && !epub)) return;
    let unsubscribe: (() => void) | undefined;
    const observer = new IntersectionObserver(
      ([visibility]) => {
        unsubscribe?.();
        if (visibility?.isIntersecting) {
          unsubscribe = subscribe(id, key, epub, (image) => setCover({ key, image }));
        } else {
          unsubscribe = undefined;
          setCover(null);
        }
      },
      { root: element.closest(".dr-shelf-page"), rootMargin: "90px 0px" },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      unsubscribe?.();
    };
  }, [id, key, hasLocalPdf, epub]);

  return (
    <span
      ref={host}
      className="document-cover"
      aria-hidden="true"
      data-kind={entry.kind}
      data-cloth={isBook ? binding(entry.title) : undefined}
    >
      {(epub || hasLocalPdf) && cover?.key === key ? (
        <img src={cover.image} alt="" draggable={false} />
      ) : (
        <span className="cover-letterpress">
          <span className="cover-book-title" lang={/^[\x00-\x7F]+$/u.test(entry.title) ? "en" : undefined}>
            {isBook ? shortBookTitle(entry.title) : entry.title}
          </span>
          <span className="cover-imprint">{imprint(entry)}</span>
        </span>
      )}
    </span>
  );
}

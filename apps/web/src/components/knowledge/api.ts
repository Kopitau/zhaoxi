import { requestJson } from "../../api.ts";
export type Scope = "all" | "notes" | "highlight" | "question" | "marked" | "edited";
export type Mode = "exact" | "semantic";
export type Choice = { entryId: string; key: string; query: string };
export type Hit = {
  entryId: string;
  key: string;
  title: string;
  page: number;
  anchor: string | null;
  seconds?: number;
  kind: string;
  type: string;
  original: string;
  translation: string;
  note: string;
  edited: boolean;
  marked: boolean;
  highlighted: boolean;
  section?: string;
  reason: string;
  updatedAt: string;
  orphan?: boolean;
};
export type Link = { leftId: string; rightId: string; note: string };
export type Source = { id: string; title: string; kind: string };
export interface Results {
  hits: Hit[];
  related: string[];
  total: number;
  documents: number;
  sources: Source[];
  links: Link[];
}
export type Answer = {
  provider: string;
  model: string;
  sources: Hit[];
  claims: { text: string; citations: { id: number; quote: string }[] }[];
};
const post = <T>(route: string, data: unknown, signal?: AbortSignal) =>
  requestJson<T>("/api/knowledge/" + route, {
    method: "POST",
    body: JSON.stringify(data),
    signal,
  });

export const knowledge = {
  search: (
    data: { query: string; mode: Mode; kind: Scope; entries?: string[]; offset: number },
    signal: AbortSignal,
  ) => post<Results>("search", data, signal),
  locate: (choice: Choice, signal: AbortSignal) =>
    post<Pick<Hit, "entryId" | "page" | "seconds" | "anchor">>("locate", choice, signal),
  ask: (question: string, choices: Choice[], signal: AbortSignal) =>
    post<Answer>("ask", { question, choices }, signal),
  link: (leftId: string, rightId: string, note: string | null) =>
    post<{ links: Link[] }>("link", { leftId, rightId, note }),
  note: (title: string, body: string, choices: Choice[]) =>
    post<{ entryId: string }>("note", { title, body, choices }),
  async export(entries: string[], format: "markdown" | "obsidian", attachments: boolean) {
    const res = await fetch("/api/knowledge/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entries,
        format,
        attachments,
        saveToDownloads: "__TAURI_INTERNALS__" in window,
      }),
    });
    if (!res.ok) throw Error(String((await res.json()).error ?? "导出失败。"));
    if (res.headers.get("content-type")?.includes("application/json")) {
      const { saved } = await res.json();
      return "已保存到 " + saved;
    }
    const link = document.createElement("a");
    const url = URL.createObjectURL(await res.blob());
    link.href = url;
    link.download =
      "朝夕笔记-" + new Date().toISOString().slice(0, 10) + (format === "obsidian" ? ".zip" : ".md");
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    return "已生成 " + entries.length + " 份资料的笔记。";
  },
};

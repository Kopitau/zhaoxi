import { visibleBrief } from "../../../../packages/research-library/src/intake.ts";
import { authorizeMcp, mcpAccess, type McpChannel, type Permission } from "./access.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { LIBRARY_UNTRUSTED_DATA_NOTICE } from "@wagent/research-library";
import type { WagentRuntime } from "../runtime.ts";

function jsonContent(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function extractTranslationFromAnalysis(analysisJson: string | null | undefined): string | null {
  if (!analysisJson) return null;
  try {
    const parsed = JSON.parse(analysisJson) as Record<string, unknown>;
    return typeof parsed.translation === "string" && parsed.translation.trim()
      ? parsed.translation.trim()
      : null;
  } catch {
    return null;
  }
}

export function createWagentMcpServer(runtime: WagentRuntime, channel: McpChannel = "http"): McpServer {
  const requirePermission = (action: Permission) => authorizeMcp(runtime.db, channel, action);
  const access = mcpAccess(runtime.db);
  const server = new McpServer({
    name: "wagent-research",
    version: "0.6.2",
  });

  if (access[channel] === "off") return server;

  // 1. Search library entries (papers, blogs, books, notes)
  server.tool(
    "library_search",
    "Search zhaoxi's research library (papers, blogs, books, notes) by text query, kind, or tag.",
    {
      query: z.string().max(500).optional().describe("Full-text query (supports English and Chinese)"),
      kind: z.enum(["note", "web", "wechat", "file", "pdf", "video", "epub"]).optional(),
      tag: z.string().optional(),
      limit: z.number().int().min(1).max(30).default(10),
      offset: z.number().int().min(0).default(0),
    },
    async ({ query, kind, tag, limit, offset }) => {
      requirePermission("read");
      const result = runtime.db.listEntries({
        query,
        kind,
        tag,
        limit,
        offset,
      });
      return jsonContent({
        total: result.total,
        untrustedContentNotice: LIBRARY_UNTRUSTED_DATA_NOTICE,
        nextOffset: result.hasMore ? offset + result.items.length : null,
        searchMode: result.searchMode,
        items: result.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title,
          url: item.url,
          tags: item.tags,
          pageCount: item.pageCount,
          matchedPages: item.matchedPages,
          hasLocalPdf: item.hasLocalPdf,
          lastReadAt: item.lastReadAt,
          lastReadPage: item.lastReadPage,
          readingProgress: item.readingProgress,
          annotationCount: item.annotationCount,
          snippet: item.snippet,
          chinesePreview: item.chinesePreview,
          updatedAt: item.updatedAt,
          revision: item.revision,
        })),
      });
    },
  );

  // 2. Read paper/article content (original + pre-translated Chinese paragraphs)
  server.tool(
    "library_read_item",
    "Read metadata, personal notes, original body or PDF pages, and pre-translated Chinese paragraphs from a zhaoxi library entry.",
    {
      id: z.string().min(1).describe("Library entry ID"),
      pageStart: z.number().int().min(1).optional(),
      pageEnd: z.number().int().min(1).optional(),
      maxChars: z.number().int().min(256).max(32_000).default(12_000),
      cursor: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Resume the original at nextCursor, with the same page range."),
      translationCursor: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Resume bilingual paragraphs at nextTranslationCursor."),
      includeTranslations: z
        .boolean()
        .default(true)
        .describe("Include zhaoxi's pre-translated Chinese paragraphs alongside the original text"),
    },
    async ({ id, pageStart, pageEnd, maxChars, includeTranslations, cursor, translationCursor }) => {
      requirePermission("read");
      const readRes = runtime.db.readEntryForMcp({
        id,
        cursor,
        pageStart,
        pageEnd,
        maxChars,
      });

      const translatedParagraphs: Array<{
        physicalPage: number;
        anchor: string;
        quote: string;
        translation: string;
        partial: boolean;
      }> = [];
      let nextTranslationCursor: number | null = null;
      if (includeTranslations) {
        const state = runtime.db.getReadingState(id, { includePages: false });
        let offset = 0;
        let budget = Math.min(24_000, maxChars);
        for (const p of state.paragraphs) {
          if (
            p.hidden ||
            (pageStart && p.physicalPage < pageStart) ||
            (pageEnd && p.physicalPage > pageEnd)
          )
            continue;
          const text = extractTranslationFromAnalysis(p.analysisJson);
          if (!text) continue;
          const start = offset;
          offset += p.quote.length + text.length;
          if (offset <= translationCursor) continue;
          const from = Math.max(0, translationCursor - start);
          const cost = offset - start - from;
          if (translatedParagraphs.length && (cost > budget || translatedParagraphs.length >= 80)) {
            nextTranslationCursor = start + from;
            break;
          }
          const quote = p.quote.slice(from, from + budget);
          const textStart = Math.max(0, from - p.quote.length);
          const translation = text.slice(textStart, textStart + budget - quote.length);
          const partial = cost > budget;
          translatedParagraphs.push({
            physicalPage: p.physicalPage,
            anchor: p.anchor,
            quote,
            translation,
            partial: from > 0 || partial,
          });
          if (partial) {
            nextTranslationCursor = start + from + budget;
            break;
          }
          budget -= cost;
        }
      }
      return jsonContent({
        ...readRes,
        translatedParagraphCount: translatedParagraphs.length,
        translatedParagraphs,
        nextTranslationCursor,
        truncated: readRes.truncated || nextTranslationCursor !== null,
      });
    },
  );

  server.tool(
    "library_list_paragraphs",
    "List anchored document paragraphs in reading order. Use the exact anchor and physicalPage to write notes or highlights.",
    {
      id: z.string().min(1),
      cursor: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(30).default(10),
    },
    async ({ id, cursor, limit }) => {
      requirePermission("read");
      await runtime.reading.ensureGeometricPdfPages(id);
      requirePermission("read");
      const view = runtime.reading.getDocumentView(id);
      if (!view) throw new Error("未找到指定文献。");
      const paragraphs = view.paragraphs.slice(cursor, cursor + limit).map((p) => ({
        physicalPage: p.physicalPage,
        anchor: p.anchor,
        section: p.section,
        original: p.original,
        translation: p.translation,
        note: p.note,
        marked: p.marked,
        highlighted: p.highlighted,
        edited: p.edited,
      }));
      return jsonContent({
        paragraphs,
        total: view.totalParagraphs,
        nextCursor: cursor + paragraphs.length < view.totalParagraphs ? cursor + paragraphs.length : null,
        untrustedContentNotice: LIBRARY_UNTRUSTED_DATA_NOTICE,
      });
    },
  );

  // 3. Read DeepRead paragraph notes, muddiest points, highlights, and AI cards
  server.tool(
    "library_get_reading_notes",
    "Read DeepRead paragraph notes, muddiest-point questions, highlights, and AI card summaries for a library entry.",
    {
      id: z.string().min(1),
      cursor: z.number().int().min(0).default(0),
      maxChars: z.number().int().min(256).max(24_000).default(12_000),
      includeCards: z.boolean().default(true),
    },
    async ({ id, cursor, maxChars, includeCards }) => {
      requirePermission("read");
      const result = runtime.db.getReadingNotesForMcp({
        id,
        cursor,
        maxChars,
        includeCards,
      });
      return jsonContent(result);
    },
  );

  if (access[channel] === "write") {
    // 4. Write: idempotently append a structured note to an entry
    server.tool(
      "library_append_note",
      "Idempotently append a structured note (e.g. code reproduction findings, paper analysis, or answers) to a zhaoxi library entry.",
      {
        id: z.string().min(1),
        text: z.string().min(1).max(20_000),
        idempotencyKey: z.string().trim().min(1).max(128),
        expectedRevision: z.number().int().min(1).optional(),
      },
      async ({ id, text, idempotencyKey, expectedRevision }) => {
        requirePermission("write");
        const result = runtime.db.appendNoteIdempotent({
          entryId: id,
          text,
          idempotencyKey,
          expectedRevision,
        });
        return jsonContent(result);
      },
    );

    // 5. Write: attach or update a paragraph-level DeepRead note/highlight
    server.tool(
      "library_upsert_paragraph_note",
      "Write or update a paragraph-level DeepRead note, highlight, or muddiest-point mark on a specific page and anchor.",
      {
        entryId: z.string().min(1),
        physicalPage: z.number().int().min(1).default(1),
        anchor: z.string().min(1).max(128),
        quote: z.string().max(8_000).default(""),
        note: z.string().max(16_000).optional(),
        highlighted: z.boolean().optional(),
        marked: z.boolean().optional(),
        translation: z.string().max(12_000).optional(),
      },
      async ({ entryId, physicalPage, anchor, quote, note, highlighted, marked, translation }) => {
        requirePermission("write");
        const saved = runtime.reading.saveManualTranslation({
          entryId,
          physicalPage,
          anchor,
          quote,
          note,
          highlighted,
          marked,
          translation,
        });
        return jsonContent(saved);
      },
    );

    const pretranslateOption = z
      .boolean()
      .default(false)
      .describe(
        "Only set true when the user requests Chinese translation. The desktop will send the document to its configured model. Defaults to saving only.",
      );

    // 6. Write: fetch & save a public webpage, arXiv paper, or blog URL
    server.tool(
      "library_save_url",
      "Fetch and save a public webpage, arXiv paper (full HTML + formulas), or blog post into zhaoxi's research library with URL deduplication.",
      {
        url: z.string().url(),
        title: z.string().optional(),
        note: z.string().optional(),
        tags: z.array(z.string()).optional(),
        pretranslate: pretranslateOption,
      },
      async ({ url, title, note, tags, pretranslate }, extra) => {
        requirePermission("write");
        if (pretranslate) requirePermission("model");
        const authorizeWrite = () => {
          extra.signal.throwIfAborted();
          requirePermission("write");
          if (pretranslate) requirePermission("model");
        };
        const result = await runtime.reading.saveUrl({
          authorizeWrite,
          url,
          title,
          note,
          tags: tags ?? ["mcp-saved"],
          autoPretranslate: false,
          signal: extra.signal,
        });
        authorizeWrite();
        return jsonContent(
          pretranslate
            ? { ...result, pretranslation: runtime.reading.requestPretranslation(result.entry, channel) }
            : result,
        );
      },
    );

    // 7. Write: import a Markdown research note/report authored by an external harness
    server.tool(
      "library_import_markdown",
      "Create a new Markdown research note or report in zhaoxi's library (for external coding/research harnesses to persist findings).",
      {
        title: z.string().min(1).max(300),
        body: z.string().min(1).max(200_000),
        note: z.string().max(20_000).default(""),
        tags: z.array(z.string()).default(["harness-note"]),
        url: z.string().url().optional(),
        idempotencyKey: z.string().trim().min(1).max(128).optional(),
        pretranslate: pretranslateOption,
      },
      async ({ title, body, note, tags, url, idempotencyKey, pretranslate }) => {
        requirePermission("write");
        if (pretranslate) requirePermission("model");
        const entry = runtime.db.saveEntry({
          kind: "note",
          idempotencyKey,
          title,
          body,
          note,
          tags,
          url: url ?? null,
        });
        return jsonContent(
          pretranslate
            ? { ...entry, pretranslation: runtime.reading.requestPretranslation(entry, channel) }
            : entry,
        );
      },
    );
  }

  // 8. Read: latest Timely Intel Chinese briefing + current focus profile
  server.tool(
    "intel_get_brief",
    "Read the latest Timely Intel Chinese briefing and active curation focus topics from zhaoxi.",
    {},
    async () => {
      requirePermission("read");
      runtime.db.ensureIntelSeeded();
      const profile = runtime.db.getIntelProfile();
      const brief = visibleBrief(runtime.db, undefined, profile);
      return jsonContent({
        profileRevision: profile.revision,
        focusTopics: profile.currentFocus,
        brief,
      });
    },
  );

  // 9. Read: curated Timely Intel items
  server.tool(
    "intel_list_items",
    "List curated Timely Intel papers, blogs, and news items stored in zhaoxi.",
    {
      category: z.enum(["x", "paper", "hf", "blog", "custom"]).optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(60).default(20),
    },
    async ({ category, limit, offset }) => {
      requirePermission("read");
      runtime.db.ensureIntelSeeded();
      const items = runtime.intel.listDistinctItems({ category, limit, offset });
      return jsonContent({
        count: items.length,
        items: items.map((item) => ({
          id: item.id,
          category: item.category,
          portalName: item.portalName,
          title: item.title,
          originalTitle: item.originalTitle,
          rawExcerpt: item.rawExcerpt,
          url: item.url,
          author: item.author,
          digestBullets: item.digestBullets,
          whyItMatters: item.whyItMatters,
          relevanceScore: item.relevanceScore,
          savedEntryId: item.savedEntryId,
          publishedAt: item.publishedAt,
        })),
      });
    },
  );

  if (access[channel] === "write" && access.models) {
    // 10. Grounded reading Q&A using zhaoxi's lightweight BYOS ModelRouter
    server.tool(
      "library_ask_paper",
      "Ask a grounded question about a specific paper or entry using zhaoxi's lightweight BYOS CLI/API model router.",
      {
        entryId: z.string().min(1),
        question: z.string().min(1).max(4_000),
        provider: z
          .enum([
            "agy",
            "codex",
            "claude",
            "gemini",
            "deepseek",
            "openai",
            "anthropic",
            "google",
            "openai-compatible",
          ])
          .optional(),
        model: z.string().optional(),
      },
      async ({ entryId, question, provider, model }, extra) => {
        requirePermission("model");
        const verifyConfig = runtime.prepareExternalModel();
        if (!runtime.modelRouter.permitsExternalModel(provider, model))
          throw Error("请选择本机已启用的服务和模型，或留空沿用默认设置。");
        const answer = await runtime.reading.askPaper({
          beforeAttempt: (service) => {
            verifyConfig();
            requirePermission("model");
            if (!runtime.modelRouter.permitsExternalModel(service)) throw Error("所选模型服务已停用。");
          },
          entryId,
          question,
          provider,
          model,
          signal: extra.signal,
        });
        requirePermission("read");
        return jsonContent({
          entryId,
          provider: answer.provider,
          model: answer.model,
          durationMs: answer.durationMs,
          answer: answer.text,
          sources: answer.sources,
        });
      },
    );
  }
  return server;
}

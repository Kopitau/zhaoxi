import type { LibraryContentRole } from "../../../packages/research-library/src/entryTags.ts";

export interface ProviderInfo {
  readonly id: string;
  readonly kind: "cli" | "api";
  readonly label: string;
  readonly available: boolean;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly binaryPath?: string;
  readonly endpoint?: string;
  readonly reason?: string;
}

export interface CodingHarnessInfo {
  readonly id: "t3code" | "orca" | "claude" | "codex" | "agy";
  readonly label: string;
  readonly available: boolean;
  readonly binaryPath?: string;
  readonly description: string;
}

export interface IntelFocusTopic {
  readonly quota?: number | undefined;
  readonly id: string;
  readonly label: string;
  readonly weight: number;
  readonly expiresAt?: string | null;
  readonly notes?: string;
}

export interface IntelPortal {
  readonly authMode?: "none" | "t3_browser" | "bearer_secret";
  readonly intervalMinutes?: number;
  readonly health?: {
    readonly history: readonly {
      at: string;
      state: "ok" | "empty" | "partial" | "limited" | "error";
      count: number;
    }[];
    readonly retryAt: string | null;
  };
  readonly id: string;
  readonly name: string;
  readonly category: "x" | "paper" | "hf" | "blog" | "custom";
  readonly adapter: string;
  readonly target: string;
  readonly enabled: boolean;
  readonly lastStatus: string;
  readonly lastError: string | null;
  readonly lastFetchedCount: number;
  readonly lastFetchedAt?: string | null;
  readonly maxItems: number;
}

export interface IntelBrief {
  readonly id: string;
  readonly generatedAt: string;
  readonly profileRevision: number;
  readonly headline: string;
  readonly overviewBullets: readonly string[];
  readonly itemIds: readonly string[];
  readonly filteredCount: number;
  readonly modelId: string;
}

export interface IntelItem {
  readonly translationProgress?: { translated: number; total: number; complete: boolean } | null;
  readonly localPdf?: { readonly id: string; readonly version: string; readonly title: string };
  readonly id: string;
  readonly portalName: string;
  readonly portalId: string;
  readonly originalTitle?: string | null;
  readonly openedAt?: string | null;
  readonly publishedAt: string | null;
  readonly fetchedAt: string;
  readonly rawExcerpt: string;
  readonly filterReason?: string | null;
  readonly category: "x" | "paper" | "hf" | "blog" | "custom";
  readonly title: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly digestBullets: readonly string[];
  readonly whyItMatters: string;
  readonly relevanceScore: number;
  readonly matchedFocus: readonly string[];
  readonly filteredOut: boolean;
  readonly dismissed: boolean;
  readonly savedEntryId: string | null;
}

export interface IntelDirectorMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly proposedPatch: { readonly summary: string; readonly [key: string]: unknown } | null;
  readonly patchStatus: "none" | "pending" | "applied" | "ignored";
  readonly createdAt: string;
}

export interface IntelBootstrap {
  readonly cloudFocus?: {
    focusTopics: IntelFocusTopic[];
    strictFocus: boolean;
    excludedTopics: string[];
    blockedSubjects?: readonly ("recommendations" | "databases")[];
    blockedSubjectsInExcerpt?: boolean;
  } | null;
  readonly more?: boolean;
  readonly revisions: readonly { revision: number; summaryNote: string; updatedAt: string }[];
  readonly profile: {
    readonly preferredInstanceId?: string | null;
    readonly preferredModel?: string | null;
    readonly revision: number;
    readonly currentFocus: readonly IntelFocusTopic[];
    readonly categoryRules: readonly {
      category: string;
      mustInclude: string[];
      mustExclude: string[];
      customInstruction: string;
    }[];
    readonly digestFormat: {
      strictFocus?: boolean;
      blockedSubjects?: readonly ("recommendations" | "databases")[];
      blockedSubjectsInExcerpt?: boolean;
      excludedTopics?: string[];
      style: string;
      language: string;
      includeWhyItMatters: boolean;
      maxItemsPerRun: number;
    };
  };
  readonly portals: readonly IntelPortal[];
  readonly archivedPortals?: readonly IntelPortal[];
  readonly latestBrief: IntelBrief | null;
  readonly items: readonly IntelItem[];
  readonly directorMessages: readonly IntelDirectorMessage[];
  readonly syncing: boolean;
  readonly lastError: string | null;
}

export interface LibrarySummary {
  readonly sendToPhone?: {
    confirmation: string;
    host: string;
    progressPct: number;
    physicalPage: number;
    remotePct: number;
  };
  readonly syncResume?: { physicalPage: number; progressPct: number };
  readonly hasLocalPdf: boolean;
  readonly lastReadAt?: string | null;
  readonly lastReadPage?: number | null;
  readonly lastChapterTitle?: string;
  readonly contentsPreview?: string;
  readonly readingProgress?: number | null;
  readonly annotationCount?: number;
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly url: string | null;
  readonly tags: readonly string[];
  readonly snippet: string;
  readonly note?: string;
  readonly notePreview?: string;
  readonly chinesePreview?: string;
  readonly revision?: number;
  readonly createdAt?: string;
  readonly pageCount: number;
  readonly updatedAt: string;
}

export type ParagraphRole =
  | "background"
  | "gap"
  | "prior"
  | "contribution"
  | "method"
  | "result"
  | "limitation";

export interface DocumentParagraph {
  readonly isAuthor?: boolean;
  readonly frontMatter?: "title" | "title-part" | "affiliation" | "resources";
  readonly index: number;
  readonly anchor: string;
  readonly physicalPage: number;
  readonly section: string | null;
  readonly kind: "paragraph" | "formula" | "heading";
  readonly original: string;
  readonly translation: string;
  readonly edited: boolean;
  readonly translatable?: boolean;
  readonly role: ParagraphRole;
  readonly importance: number;
  readonly summary: string;
  readonly points: readonly string[];
  readonly explanation: string;
  readonly keySentence: string;
  readonly highlighted: boolean;
  readonly highlightColor: string;
  readonly marked: boolean;
  readonly note: string;
}

export interface DocumentSection {
  readonly cfi?: string;
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly startPage: number;
  readonly endPage: number;
  readonly estimatedMinutes: number;
  readonly startParagraph: number;
}

export interface DocumentFigure {
  readonly id: string;
  readonly kind: "figure" | "table";
  readonly number: string;
  readonly label: string;
  readonly caption: string;
  readonly physicalPage: number;
  readonly paragraphKey: string;
}

export interface DocumentReference {
  readonly index: number | null;
  readonly key: string;
  readonly rawText: string;
  readonly authors: string;
  readonly year: string | null;
  readonly title: string | null;
  readonly doi: string | null;
  readonly physicalPage: number;
}

export interface DeepReadSkim5 {
  readonly problem: string;
  readonly method: string;
  readonly findings: string;
  readonly evidence: string;
  readonly limitations: string;
}

export interface DeepReadQuizItem {
  readonly question: string;
  readonly answer: string;
  readonly physicalPage: number;
  readonly quote: string;
}

export interface DeepReadFigureGuide {
  readonly label: string;
  readonly title: string;
  readonly physicalPage: number;
  readonly steps: readonly string[];
  readonly takeaway: string;
}

export interface GlossaryTerm {
  readonly source: string;
  readonly target: string;
  readonly note?: string;
}

export interface AnswerSource {
  physicalPage: number;
  anchor: string;
  quote: string;
}

export type OpenLocation = {
  studyModuleId?: string;
  page?: number;
  anchor?: string | null;
  heading?: string;
  seconds?: number;
};
export interface MediaSource {
  readonly kind: "audio" | "video";
  readonly url: string;
  readonly cues: readonly { seconds: number; text: string; page?: number; anchor?: string }[];
}

export interface DocumentView {
  readonly media?: MediaSource;
  readonly localFiles?: {
    folder?: { name: string; files: readonly { name: string; id: string }[] };
    images: readonly { path: string; url: string }[];
    references?: readonly {
      id: string;
      title: string;
      ordinal: number;
      page: number;
      anchor: string | null;
      seconds: number | null;
      revision: number;
      currentRevision: number;
    }[];
    source?: { name: string; url: string };
  };
  readonly scanPages?: readonly number[];
  readonly ocrPages?: readonly number[];
  readonly authors?: readonly string[];
  readonly legacyPageTranslations?: readonly {
    physicalPage: number;
    anchor: string;
    translation: string;
    edited: boolean;
    note: string;
  }[];
  readonly locationJson?: string | null;
  readonly translationError?: string | null;
  readonly translatableCount?: number;
  readonly truncatedPages?: number;
  readonly questions?: readonly {
    id: string;
    question: string;
    answer: string;
    physicalPage: number;
    anchor: string | null;
    sourcesJson?: string | null;
    createdAt: string;
  }[];
  readonly entry: {
    readonly body?: string;
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly url: string | null;
    readonly note: string;
    readonly revision?: number;
    readonly tags: readonly string[];
  };
  readonly hasPdf: boolean;
  readonly pdfUrl: string | null;
  readonly physicalPage: number;
  readonly totalPages: number;
  readonly estimatedMinutes: number;
  readonly sections: readonly DocumentSection[];
  readonly figures: readonly DocumentFigure[];
  readonly references: readonly DocumentReference[];
  readonly paragraphs: readonly DocumentParagraph[];
  readonly translatedCount: number;
  readonly analyzedCount: number;
  readonly totalParagraphs: number;
  readonly insights: {
    readonly skim5: DeepReadSkim5 | null;
    readonly quiz5: readonly DeepReadQuizItem[];
    readonly figureGuides: readonly DeepReadFigureGuide[];
  };
  readonly glossary: readonly GlossaryTerm[];
  readonly pretranslating: boolean;
  readonly analyzing: boolean;
}

export interface VpsSyncStatus {
  readonly coordination?: {
    phase:
      | "idle"
      | "checking"
      | "paused"
      | "busy"
      | "budget"
      | "limit"
      | "curating"
      | "translating"
      | "sharing"
      | "error";
    claimedToday: number;
    message?: string;
    title?: string;
    lastChecked?: number;
    lastCompleted?: number;
    queue?: {
      pending: number;
      working: number;
      complete: number;
      failed: number;
      sources: {
        source: string;
        name: string;
        lastAt: number | null;
        nextAt: number;
        received: number;
        status: "idle" | "ok" | "empty" | "partial" | "limited" | "error";
      }[];
    };
  };
  readonly focusConflict?: {
    current: NonNullable<IntelBootstrap["cloudFocus"]>;
    incoming: NonNullable<IntelBootstrap["cloudFocus"]>;
    merged: NonNullable<IntelBootstrap["cloudFocus"]> | null;
    firstContact: boolean;
    confirmation: string;
  };
  readonly transfer?: {
    action: "upload" | "download" | "check" | "translations";
    index: number;
    total: number;
    percent?: number;
  };
  readonly pairing?: { session: string; vpsUrl: string; workerId: string; code: string };
  readonly phase: "connecting" | "intel" | "library" | "bilingual" | null;
  readonly lastSuccessAt: string | null;
  readonly viaSsh?: boolean;
  readonly config: {
    readonly connectionId?: string;
    readonly enabled: boolean;
    readonly vpsUrl: string;
    readonly hasDeviceToken: boolean;
    readonly workerId: string;
    readonly syncMode: "push_and_pull" | "pull_only" | "push_only";
    readonly syncIntel: boolean;
    readonly sourceMode: "local" | "publish" | "follow";
    readonly coordinateIntel: boolean;
    readonly coordinationLimit: number;
    readonly syncLibrary: boolean;
    readonly syncNotes: boolean;
    readonly syncProgress: boolean;
    readonly syncOriginals: boolean;
    readonly pollIntervalMs: number;
    readonly wkbMcpUrl: string;
  };
  readonly connected: boolean;
  readonly deviceRole: "desktop" | "mobile" | null;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
  readonly lastIntelPushed: number;
  readonly lastIntelPulled: number;
  readonly lastLibraryPulled: number;
  readonly lastLibraryChangeAt: string | null;
  readonly lastNotesPulled: number;
  readonly lastBilingualPushed: number;
}

export interface VpsSyncDevice {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly status: "pending" | "active" | "denied" | "revoked";
  readonly role: "desktop" | "mobile";
  readonly lastSeenAt: string | null;
}

export interface ModelSettings {
  providers: ProviderInfo[];
  defaultProvider: string;
  defaultModel: string;
  failoverOrder: string[];
  api: Record<string, { hasKey: boolean; defaultModel: string; baseUrl: string }>;
}

export interface JobStatus {
  queuedReviewed?: number;
  review?: {
    reviewed: number;
    resolved: number;
    remaining: number;
    details: {
      key: string;
      count: number;
      error: string;
      blocked: boolean;
      skipReason: string | null;
      fingerprint: string;
      samples: { page: number; text: string }[];
    }[];
  };
  dailyTime: string;
  dailyTimes?: string[];
  lastSlot?: string | null;
  translateFiles: boolean;
  lastRun: string | null;
  lastError: string | null;
  intel: {
    budget?: { used: number; limit: number | null; resetAt: number; exhausted: boolean; invalid: boolean };
    screenBeforeModel?: boolean;
    resumeAt?: number | null;
    paused: boolean;
    running: boolean;
    remaining: number;
    completed: number;
    failed: number;
    lastError: string | null;
  };
  reading: {
    paused: boolean;
    running: boolean;
    queued: number;
    completed: number;
    failed: number;
    lastError: string | null;
    resumeAt?: number | null;
    failures?: { key: string; title: string; error: string }[];
    activeTitle: string | null;
    progress?: { translated: number; total: number } | null;
  };
}

const API_BASE = "";

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.body instanceof FormData ? {} : { "content-type": "application/json" }),
        ...(init?.headers ?? {}),
      },
    });
    text = await res.text();
  } catch (error) {
    if ((error instanceof DOMException && error.name === "TimeoutError") ||
        (init?.signal?.aborted && init.signal.reason?.name === "TimeoutError")) {
      throw new Error("请求响应超时，本地服务可能正忙，请稍后重试。", { cause: error });
    }
    throw error;
  }
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new Error(String(data.error ?? data.message ?? `HTTP ${res.status}`));
  }
  return data as T;
}

export const wagentApi = {
  getProviders: () => requestJson<{ providers: ProviderInfo[] }>("/api/providers"),
  getStdioCommand: () => requestJson<{ command: string; script: string }>("/api/mcp/stdio-command"),
  getHandoffTargets: () =>
    requestJson<{ targets: CodingHarnessInfo[]; httpAccess: "off" | "read" | "write" }>(
      "/api/handoff/targets",
    ),
  openDraftProject: (workdir: string, signal?: AbortSignal) =>
    requestJson<{ opened: true; dispatched: false }>("/api/handoff/open-project", {
      method: "POST",
      body: JSON.stringify({ target: "t3code", openProject: true, workdir }),
      signal,
    }),
  sendHandoff: (
    body: {
      target: CodingHarnessInfo["id"];
      title: string;
      prompt: string;
      entryId?: string;
      localPdf?: { itemId: string; version: string };
      dryRun: boolean;
      workdir?: string;
    },
    signal?: AbortSignal,
  ) =>
    requestJson<{ ok: boolean; fullPrompt: string; message: string; dispatched: boolean }>(
      "/api/handoff/send",
      { method: "POST", body: JSON.stringify(body), signal },
    ),

  async getIntelBootstrap(category = "all"): Promise<IntelBootstrap> {
    // Bound the whole refresh even when the local service stalls between pages.
    const signal = AbortSignal.timeout(25_000);
    const get = (offset: number) =>
      requestJson<IntelBootstrap>(
        `/api/intel/bootstrap?category=${encodeURIComponent(category)}&offset=${offset}`,
        { signal },
      );
    const first = await get(0);
    const items = new Map(first.items.map((item) => [item.id, item]));
    let page = first;
    let offset = page.items.length;
    while (page.more && page.items.length) {
      page = await get(offset);
      offset += page.items.length;
      for (const item of page.items) items.set(item.id, item);
    }
    return { ...first, items: [...items.values()] };
  },
  updateIntelItem: (id: string, patch: { dismissed?: boolean; markOpened?: boolean; markUnread?: boolean }) =>
    requestJson<{ item: IntelItem }>(`/api/intel/items/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  ignoreProposal: (messageId: string) =>
    requestJson("/api/intel/profile/ignore", { method: "POST", body: JSON.stringify({ messageId }) }),
  rollbackProfile: (targetRevision: number) =>
    requestJson("/api/intel/profile/rollback", {
      method: "POST",
      body: JSON.stringify({ targetRevision }),
    }),
  jobs: (
    input?: Partial<{
      paused: boolean;
      dailyTime: string;
      dailyTimes: string[];
      retry: boolean;
      reviewReading: boolean;
      automaticAiLimit: number | null;
      screenBeforeModel: boolean;
      retryReading: string;
      retryReviewed: string[];
      backfill: boolean;
      translateFiles: boolean;
    }>,
  ) =>
    requestJson<JobStatus>("/api/jobs", input ? { method: "PATCH", body: JSON.stringify(input) } : undefined),
  models: (input?: Record<string, unknown>) =>
    requestJson<ModelSettings>(
      "/api/preferences/models",
      input ? { method: "PUT", body: JSON.stringify(input) } : undefined,
    ),
  refreshIntel: (category?: string, provider?: string, portalId?: string) =>
    requestJson<{
      ok: boolean;
      fetchedCount: number;
      keptCount: number;
      warnings: string[];
      modelUsed: string;
    }>("/api/intel/refresh", {
      method: "POST",
      body: JSON.stringify({
        ...(category && category !== "all" ? { category } : {}),
        ...(portalId ? { portalId } : {}),
        ...(provider ? { provider } : {}),
      }),
    }),
  sendDirector: (message: string, provider?: string) =>
    requestJson<{
      assistantMessage: IntelDirectorMessage;
      appliedRevision: number | null;
    }>("/api/intel/director", {
      method: "POST",
      body: JSON.stringify({ message, provider }),
    }),
  applyProfilePatch: (baseRevision: number, patch: unknown, messageId?: string) =>
    requestJson("/api/intel/profile/apply", {
      method: "POST",
      body: JSON.stringify({ baseRevision, patch, messageId }),
    }),
  upsertPortal: (portal: {
    authMode?: "none" | "t3_browser" | "bearer_secret";
    intervalMinutes?: number;
    id?: string;
    enabled?: boolean;
    maxItems?: number;
    name: string;
    category: "x" | "paper" | "hf" | "blog" | "custom";
    adapter:
      | "rss"
      | "arxiv"
      | "hf_daily_papers"
      | "hf_trending"
      | "github_releases"
      | "x_watchlist"
      | "web_index";
    target: string;
  }) => requestJson("/api/intel/portals", { method: "POST", body: JSON.stringify(portal) }),
  togglePortal: (id: string, enabled: boolean) =>
    requestJson(`/api/intel/portals/${encodeURIComponent(id)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  restorePortal: (id: string) =>
    requestJson(`/api/intel/portals/${encodeURIComponent(id)}/restore`, { method: "POST", body: "{}" }),
  deletePortal: (id: string) =>
    requestJson(`/api/intel/portals/${encodeURIComponent(id)}`, { method: "DELETE" }),
  prepareStudyMaterial: (id: string) =>
    requestJson<{ entry: { id: string; title: string }; localPdf?: boolean }>(
      `/api/intel/items/${encodeURIComponent(id)}/study-entry`,
      { method: "POST", body: "{}" },
    ),
  openIntelInDeepRead: (id: string) =>
    requestJson<{ entry: { id: string }; localPdf?: boolean }>(
      `/api/intel/items/${encodeURIComponent(id)}/open`,
      {
        method: "POST",
        body: "{}",
      },
    ),
  dismissIntelItem: (id: string) =>
    requestJson(`/api/intel/items/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ dismissed: true }),
    }),

  listLibrary: (query?: string, offset = 0) =>
    requestJson<{ items: LibrarySummary[]; total: number }>(
      query?.trim()
        ? `/api/library/entries?query=${encodeURIComponent(query.trim())}&limit=60&offset=${offset}`
        : `/api/library/entries?limit=60&offset=${offset}`,
      { signal: AbortSignal.timeout(25_000) },
    ),
  getEntryMeta: (id: string) =>
    requestJson<{
      entry: {
        id: string;
        kind: LibrarySummary["kind"];
        title: string;
        url: string | null;
        note: string;
        tags: string[];
        pageCount: number;
        createdAt: string;
        updatedAt: string;
        revision: number;
      };
    }>(`/api/library/entries/${encodeURIComponent(id)}?meta=1`, {
      signal: AbortSignal.timeout(20_000),
    }),
  sendPositionToPhone: (id: string, confirmation: string) =>
    requestJson<{ ok: boolean }>(`/api/library/entries/${encodeURIComponent(id)}/send-position`, {
      method: "POST",
      body: JSON.stringify({ confirmation }),
    }),
  ocrPdf: (id: string, page?: number, signal?: AbortSignal) =>
    requestJson<DocumentView>(`/api/library/entries/${encodeURIComponent(id)}/ocr`, {
      method: "POST",
      body: JSON.stringify({ page }),
      signal,
    }),
  getDocumentView: (id: string, fromSync = false) =>
    requestJson<DocumentView>(
      `/api/library/entries/${encodeURIComponent(id)}/view${fromSync ? "?resume=sync" : ""}`,
      { signal: AbortSignal.timeout(30_000) },
    ),
  pretranslateEntry: (id: string, provider?: string) =>
    requestJson<{ translatedCount: number; totalParagraphs: number }>(
      `/api/library/entries/${encodeURIComponent(id)}/pretranslate`,
      { method: "POST", body: JSON.stringify(provider ? { provider } : {}) },
    ),
  analyzeDeepRead: (id: string, provider?: string) =>
    requestJson<{
      entryId: string;
      analyzedParagraphs: number;
      hasSkim: boolean;
      quizCount: number;
      modelUsed: string;
    }>(`/api/library/entries/${encodeURIComponent(id)}/deepread`, {
      method: "POST",
      body: JSON.stringify(provider ? { provider } : {}),
    }),
  saveReadingPosition: (id: string, physicalPage: number, locationJson?: string) =>
    requestJson<{ physicalPage: number }>(`/api/library/entries/${encodeURIComponent(id)}/position`, {
      method: "POST",
      body: JSON.stringify({ physicalPage, locationJson }),
    }),
  deleteEntry: (id: string, expectedRevision?: number) =>
    requestJson(
      `/api/library/entries/${encodeURIComponent(id)}${expectedRevision ? "?revision=" + expectedRevision : ""}`,
      { method: "DELETE", signal: AbortSignal.timeout(25_000) },
    ),
  updateEntry: (
    id: string,
    patch: {
      title?: string;
      tags?: string[];
      note?: string;
      role?: LibraryContentRole | "auto";
      expectedRevision?: number;
    },
  ) =>
    requestJson<{ entry: LibrarySummary & { note?: string } }>(
      `/api/library/entries/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
        signal: AbortSignal.timeout(25_000),
      },
    ),
  uploadEpubFile: (
    file: File,
    options?: { role?: LibraryContentRole; tags?: readonly string[] },
  ) => {
    const params = new URLSearchParams({ filename: file.name });
    if (options?.role) params.set("role", options.role);
    for (const tag of options?.tags ?? []) params.append("tag", tag);
    return requestJson<{ entry: { id: string; title: string } }>(
      `/api/library/upload-epub?${params.toString()}`,
      { method: "POST", headers: { "content-type": "application/epub+zip" }, body: file },
    );
  },
  uploadPdfFile: async (
    file: File,
    options?: { role?: LibraryContentRole; tags?: readonly string[] },
  ): Promise<{ entry: { id: string; title: string } }> => {
    const params = new URLSearchParams({ filename: file.name });
    if (options?.role) params.set("role", options.role);
    for (const tag of options?.tags ?? []) params.append("tag", tag);
    let res: Response;
    try {
      res = await fetch(`/api/library/upload-pdf?${params.toString()}`, {
        method: "POST",
        headers: { "content-type": "application/pdf" },
        body: file,
      });
    } catch (error) {
      throw new Error(
        error instanceof TypeError ? "PDF 上传连接中断，请稍后重试。" : String(error),
        { cause: error },
      );
    }
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // Fall back to HTTP status when a proxy/server returns non-JSON text.
    }
    if (!res.ok) throw new Error(String(data.error ?? data.message ?? `上传失败（HTTP ${res.status}）`));
    return data as { entry: { id: string; title: string } };
  },
  saveParagraphEdit: (
    entryId: string,
    payload: {
      expectedRevision?: number;
      physicalPage: number;
      anchor: string;
      quote: string;
      translation?: string;
      note?: string;
      highlighted?: boolean;
      highlightColor?: string;
      marked?: boolean;
    },
  ) =>
    requestJson(`/api/library/entries/${encodeURIComponent(entryId)}/paragraph`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getPdfHighlights: (entryId: string) =>
    requestJson<{ highlights: unknown[] }>(
      `/api/library/entries/${encodeURIComponent(entryId)}/pdf-highlights`,
      { signal: AbortSignal.timeout(15_000) },
    ),
  savePdfHighlights: (entryId: string, highlights: readonly unknown[]) =>
    requestJson<{ ok: boolean; count: number }>(
      `/api/library/entries/${encodeURIComponent(entryId)}/pdf-highlights`,
      {
        method: "PUT",
        body: JSON.stringify({ highlights }),
        signal: AbortSignal.timeout(15_000),
      },
    ),
  saveUrl: (
    url: string,
    title?: string,
    options?: { role?: LibraryContentRole; tags?: readonly string[] },
  ) =>
    requestJson<{ entry: { id: string }; deduplicated: boolean }>("/api/library/save-url", {
      method: "POST",
      body: JSON.stringify({
        url,
        ...(title ? { title } : {}),
        ...(options?.role ? { role: options.role } : {}),
        ...(options?.tags?.length ? { tags: options.tags } : {}),
      }),
    }),
  saveMarkdown: (id: string, body: string, expectedRevision: number) =>
    requestJson<{ entry: { body: string; revision: number } }>(
      `/api/library/entries/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ body, expectedRevision }),
      },
    ),
  importMaterial: (form: FormData) =>
    requestJson<{ entry: { id: string; title: string } }>("/api/library/materials", {
      method: "POST",
      body: form,
    }),
  saveTranscript: (id: string, expectedRevision: number, transcript: string, bodyText: string) =>
    requestJson(`/api/library/entries/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ expectedRevision, transcript, bodyText }),
    }),
  importMarkdown: (title: string, body: string, markdown = true, copyOf?: string) =>
    requestJson<{ entry: { id: string } }>("/api/library/import-markdown", {
      method: "POST",
      body: JSON.stringify({ title, body, copyOf, tags: markdown ? ["note", "markdown"] : ["note", "txt"] }),
    }),
  saveGlossary: (terms: readonly GlossaryTerm[]) =>
    requestJson<{ terms: GlossaryTerm[] }>("/api/reading/glossary", {
      method: "PUT",
      body: JSON.stringify({ terms }),
    }),

  getVpsStatus: () => requestJson<VpsSyncStatus>("/api/vps/status"),
  updateVpsConfig: (cfg: Record<string, unknown>) =>
    requestJson<VpsSyncStatus>("/api/vps/config", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  requestComputer: (vpsUrl: string, workerId: string) =>
    requestJson<NonNullable<VpsSyncStatus["pairing"]>>("/api/vps/pair-computer", {
      method: "POST",
      body: JSON.stringify({ vpsUrl, workerId }),
    }),
  finishComputer: (session: string) =>
    requestJson<VpsSyncStatus>("/api/vps/pair-computer", {
      method: "POST",
      body: JSON.stringify({ session }),
    }),
  testVps: (body: { vpsUrl?: string; deviceToken?: string }) =>
    requestJson<{ ok: boolean; message: string }>("/api/vps/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  publishSharedFocus: (confirmation: string, choice: "local" | "cloud" | "merge") =>
    requestJson<VpsSyncStatus>("/api/vps/publish-focus", {
      method: "POST",
      body: JSON.stringify({ confirmation, choice }),
    }),
  syncVpsNow: () =>
    requestJson<{
      ok: boolean;
      intelPushed: number;
      intelPulled: number;
      notesPushed: number;
      originalsPushed: number;
      bilingualPulled: number;
      bilingualPushed: number;
      libraryPulled: number;
      notesPulled: number;
      positionsPulled: number;
      positionsPushed: number;
      warnings: string[];
    }>("/api/vps/sync-now", { method: "POST", body: "{}" }),
  listVpsDevices: () => requestJson<{ devices: VpsSyncDevice[] }>("/api/vps/devices"),
  manageVpsDevice: (deviceId: string, action: "approve" | "deny" | "revoke", role?: "desktop" | "mobile") =>
    requestJson<{ device: VpsSyncDevice }>(`/api/vps/devices/${encodeURIComponent(deviceId)}/manage`, {
      method: "POST",
      body: JSON.stringify({ action, ...(role ? { role } : {}) }),
    }),

  async streamPaperAsk(
    entryId: string,
    payload: {
      question: string;
      selectedQuote?: string;
      chapterPage?: number;
      currentPage?: number;
      history?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
      provider?: string;
    },
    onDelta: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<{ provider?: string; model?: string; text: string; sources?: readonly AnswerSource[] }> {
    const res = await fetch(`/api/library/entries/${encodeURIComponent(entryId)}/ask-stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Ask stream failed (HTTP ${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let fullText = "";
    let completed = false;
    let meta: { provider?: string; model?: string; sources?: readonly AnswerSource[] } = {};

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const data = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
          if (eventName === "delta" && typeof data.delta === "string") {
            fullText += data.delta;
            onDelta(data.delta);
          } else if (eventName === "done") {
            completed = true;
            if (typeof data.text === "string") fullText = data.text;
            meta = {
              sources: Array.isArray(data.sources) ? (data.sources as AnswerSource[]) : [],
              provider: typeof data.provider === "string" ? data.provider : undefined,
              model: typeof data.model === "string" ? data.model : undefined,
            };
          } else if (eventName === "error") {
            throw new Error(String(data.message ?? "Streaming failed"));
          }
        }
      }
    }
    if (!completed) throw new Error("回答连接中断，请重试。");
    return { ...meta, text: fullText };
  },
};

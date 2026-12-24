import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure non-Effect storage package accesses node:fs directly for SQLite directory setup.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure non-Effect storage package accesses node:path directly for SQLite paths.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { composeLibraryDraft } from "../draft.ts";
import {
  LibraryDuplicateUrlError,
  LibraryEditConflictError,
  LibraryNotFoundError,
  LibraryValidationError,
} from "../errors.ts";
import {
  LIBRARY_DEFAULT_LIST_LIMIT,
  LIBRARY_FEED_DEFAULT_DAILY_AI_BUDGET,
  LIBRARY_FEED_DEFAULT_INTERVAL_MINUTES,
  LIBRARY_FEED_DEFAULT_ITEMS_PER_RUN,
  LIBRARY_FEED_KINDS,
  LIBRARY_FEED_MAX_DAILY_AI_BUDGET,
  LIBRARY_FEED_MAX_INTERVAL_MINUTES,
  LIBRARY_FEED_MAX_ITEMS_PER_RUN,
  LIBRARY_FEED_MIN_INTERVAL_MINUTES,
  LIBRARY_MAX_DRAFT_ITEMS,
  LIBRARY_MAX_BODY_CHARS,
  LIBRARY_PDF_MAX_EXTRACT_CHARS,
  LIBRARY_MAX_LIST_LIMIT,
  LIBRARY_MCP_DEFAULT_READ_CHARS,
  LIBRARY_MCP_MAX_READ_CHARS,
  LIBRARY_PAGE_EXTRACTION_STATUSES,
  LIBRARY_SNIPPET_MAX_CHARS,
  LIBRARY_UNTRUSTED_DATA_NOTICE,
  type AppendLibraryNoteIdempotentInput,
  type AppendLibraryNoteIdempotentResult,
  type ComposeLibraryDraftResult,
  type DeleteLibraryEntryInput,
  type DeleteLibraryEntryResult,
  type DeleteStudyNodeKind,
  type ImportTextFileInput,
  type IngestLibraryFeedItemInput,
  type IngestLibraryFeedItemResult,
  type IntelBriefRecord,
  type IntelCategory,
  type IntelDirectorMessageRecord,
  type IntelItemRecord,
  type IntelPortalRecord,
  type IntelPortalStatus,
  type IntelProfilePatchRecord,
  type IntelProfileRecord,
  type IntelProfileRevisionSummaryRecord,
  type LibraryBookChapter,
  type LibraryDailyAiBudgetAttempt,
  type LibraryEntry,
  type LibraryEntryKind,
  type LibraryEntryPage,
  type LibraryEntrySummary,
  type LibraryFeed,
  type LibraryFeedKind,
  type LibraryMcpReadItemInput,
  type LibraryMcpReadItemResult,
  type LibraryMcpReadingNoteItem,
  type LibraryMcpReadingNotesInput,
  type LibraryMcpReadingNotesResult,
  type LibraryPageExtractionStatus,
  type LibraryReadingInsight,
  type LibraryReadingParagraph,
  type LibraryReadingQuestion,
  type LibraryReadingState,
  type LibrarySearchMode,
  type ListLibraryEntriesInput,
  type ListLibraryEntriesResult,
  type SaveLibraryEntryInput,
  type StudyItem,
  type StudyModule,
  type StudyPlan,
  type StudySubject,
  type StudyTree,
  type UpdateLibraryEntryInput,
  type UpdateStudyItemRecordInput,
  type UpsertIntelItemRecordInput,
  type UpsertIntelPortalRecordInput,
  type UpsertLibraryFeedInput,
  type UpsertReadingParagraphInput,
  type UpsertReadingQuestionInput,
  type UpsertStudyItemRecordInput,
  type UpsertStudyModuleInput,
  type UpsertStudyPlanInput,
  type UpsertStudySubjectInput,
} from "../types.ts";
import { createStudyPractice, migrateStudyPractice } from "./studyPractice.ts";
import { createResourceStore, migrateResources, type ResourceSet } from "./libraryResources.ts";
import { createJobStore, migrateBackgroundJobs } from "./backgroundJobs.ts";
import { isValidBlobSha256, resolveBlobPath } from "./blobs.ts";
import { createWagentStorageMethods, migrateWagentWindowTables } from "./wagentStorage.ts";
import {
  normalizeLibraryBody,
  normalizeLibraryNote,
  normalizeLibraryQuery,
  normalizeLibraryTags,
  normalizeLibraryTitle,
  normalizeLibraryUrl,
  validateLibraryKind,
  validateTextImportFile,
} from "../validation.ts";

export const SCHEMA_VERSION = 13;
const MAX_QUERY_TERMS = 8;
const MAX_MATCHED_PAGES_PER_SUMMARY = 8;
const VALID_PAGE_STATUSES: ReadonlySet<string> = new Set(LIBRARY_PAGE_EXTRACTION_STATUSES);
const VALID_FEED_KINDS: ReadonlySet<string> = new Set(LIBRARY_FEED_KINDS);

interface EntryRow {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly url: string | null;
  readonly body: string;
  readonly note: string;
  readonly tags_json: string;
  readonly blob_sha256: string | null;
  readonly blob_bytes: number | null;
  readonly page_count: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly revision: number;
}

interface SummaryRow {
  readonly blob_sha256: string | null;
  readonly last_read_at: string | null;
  readonly last_read_page: number | null;
  readonly last_location: string | null;
  readonly annotation_count: number;
  readonly digest_bullets_json?: string | null;
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly url: string | null;
  readonly tags_json: string;
  readonly body_snippet: string;
  readonly note_snippet: string;
  readonly page_count: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly revision: number;
}

const parseLocation = (value: string | undefined | null) => {
  try {
    const parsed = value ? JSON.parse(value) : null;
    return {
      anchor: typeof parsed?.anchor === "string" ? parsed.anchor : null,
      pct: typeof parsed?.progressPct === "number" && Number.isFinite(parsed.progressPct)
        ? Math.max(0, Math.min(100, Math.floor(parsed.progressPct))) : null,
    };
  } catch {
    return { anchor: null, pct: null };
  }
};

// Match the partial index exactly. Most rows in this table contain automatic
// translations only, which should neither be scanned nor counted as annotations.
const PERSONAL_ANNOTATION = `hidden = 0 AND (
  marked != 0 OR highlighted != 0 OR trim(note, char(9,10,13,32,12288)) != '' OR trim(wkb_kind) != ''
)`;

const READING_METADATA = `
  e.blob_sha256,
  pos.updated_at AS last_read_at,
  pos.physical_page AS last_read_page,
  pos.location_json AS last_location,
  (SELECT count(*) FROM reading_paragraphs WHERE entry_id=e.id AND ${PERSONAL_ANNOTATION})
    + (SELECT count(*) FROM reading_questions WHERE entry_id=e.id AND trim(question) != '')
    + CASE WHEN trim(e.note, char(9,10,13,32,12288)) = '' THEN 0
        WHEN e.note LIKE '关注理由：%' AND instr(e.note, char(10,10)) = 0 THEN 0
        ELSE 1 END AS annotation_count`;

interface PageRow {
  readonly physical_page: number;
  readonly text: string;
  readonly extraction_status: string;
}

export interface OpenLibraryDatabaseOptions {
  readonly dbPath: string;
  readonly forceDisableFts?: boolean | undefined;
  readonly isWindows?: boolean | undefined;
  readonly now?: (() => Date) | undefined;
}

interface UpgradeProjection {
  readonly id: string;
  readonly expectedRevision: number;
  readonly blocks: ReadonlyArray<{ readonly anchor:string; readonly physicalPage:number; readonly text:string }>;
  readonly previousBlocks: UpgradeProjection["blocks"];
}

interface HydrateSyncedBookInput {
  readonly id: string;
  readonly expectedRevision: number;
  readonly kind: "pdf" | "epub";
  readonly blobSha256: string;
  readonly blobBytes: number;
  readonly body: string;
  readonly pageCount: number;
  readonly pages: ReadonlyArray<LibraryEntryPage>;
  readonly chapters?: ReadonlyArray<LibraryBookChapter>;
  readonly source?: {
    readonly id: string;
    readonly version: number;
    readonly title: string;
    readonly url: string;
  };
}

function validateBookSource(source: NonNullable<HydrateSyncedBookInput["source"]>) {
  const { id, version } = source;
  const url = normalizeLibraryUrl(source.url);
  if (!url || !Number.isSafeInteger(version) || version < 1 ||
      typeof id !== "string" || !id || id.length > 512 || id === "." || id === ".." ||
      /[\s\p{Cc}\\/?#%\x60]/u.test(id)) {
    throw new LibraryValidationError("source", "书籍来源标识或版本无效。");
  }
  const filePath = "/api/v1/sources/" + encodeURIComponent(id) + "/file";
  const target = new URL(url);
  if (target.protocol !== "https:" || !target.pathname.endsWith(filePath) || target.search || target.hash) {
    throw new LibraryValidationError("source", "新原件地址须为同一来源的 HTTPS 文件地址。");
  }
  return { id, version, url, filePath, title: normalizeLibraryTitle(source.title) };
}

/** A lightweight bookmark, independent of the book's notes, pages and translations. */
export interface SavedReadingPosition {
  readonly physicalPage: number;
  readonly locationJson: string | null;
  readonly updatedAt: string;
}

export interface LibraryDatabase {
  readonly jobs: ReturnType<typeof createJobStore>;
  readonly studyPractice: ReturnType<typeof createStudyPractice>;
  readonly resources: ReturnType<typeof createResourceStore>;
  readonly saveWithResources: (input: SaveLibraryEntryInput, resources: ResourceSet) => LibraryEntry;
  readonly snapshot: (destination: string) => Promise<number>;
  readonly dbPath: string;
  readonly ftsEnabled: boolean;
  readonly close: () => void;
  readonly rebuildSearchIndex: () => void;
  readonly saveEntry: (input: SaveLibraryEntryInput) => LibraryEntry;
  readonly promoteBilingualCopy: (input: SaveLibraryEntryInput, target: UpgradeProjection) => LibraryEntry;
  // Local changes and commits from other SQLite connections (including MCP).
  readonly syncRevision: () => string;
  readonly knownImportedMark: (anchor:string,digest:string) => boolean;
  readonly hydrateSyncedBook: (input: HydrateSyncedBookInput) => LibraryEntry;
  readonly importTextFile: (input: ImportTextFileInput) => LibraryEntry;
  readonly getEntry: (id: string) => LibraryEntry | null;
  readonly findEntryByUrl: (url: string) => LibraryEntry | null;
  readonly getDocumentBlob: (id: string, kind: "pdf" | "epub") =>
    Pick<LibraryEntry, "blobSha256" | "pageCount"> | null;
  readonly getChapterLocations: (id: string) =>
    ReadonlyArray<Pick<LibraryBookChapter, "chapterIndex" | "href">>;
  readonly getEntryChapters: (entryId: string) => ReadonlyArray<LibraryBookChapter>;
  readonly getEntryPages: (
    entryId: string,
    range?: { readonly pageStart?: number | undefined; readonly pageEnd?: number | undefined },
  ) => ReadonlyArray<LibraryEntryPage>;
  readonly saveRecognizedPages: (
    id: string,
    expectedRevision: number,
    digest: string,
    pages: readonly { page: number; text: string; confidence: number }[],
  ) => void;
  readonly countBlobReferences: (sha256: string) => number;
  readonly listReferencedBlobSha256s: () => ReadonlySet<string>;
  readonly listEntries: (input?: ListLibraryEntriesInput) => ListLibraryEntriesResult;
  readonly readEntryForMcp: (
    input: LibraryMcpReadItemInput,
    options?: { readonly blobMissing?: boolean | undefined },
  ) => LibraryMcpReadItemResult;
  readonly updateEntry: (input: UpdateLibraryEntryInput) => LibraryEntry;
  readonly deleteEntry: (input: DeleteLibraryEntryInput) => DeleteLibraryEntryResult;
  readonly composeDraft: (input: {
    readonly environmentId: string;
    readonly entryIds: ReadonlyArray<string>;
    readonly question: string;
    readonly maxTotalChars?: number | undefined;
  }) => ComposeLibraryDraftResult;
  readonly translationStamp: (entryId: string) => string | null;
  readonly getReadingState: (
    entryId: string,
    options?: { readonly includePages?: boolean | undefined },
  ) => LibraryReadingState;
  readonly getReadingPosition: (entryId: string) => SavedReadingPosition | null;
  /** Apply only if nobody moved the bookmark while the remote request was in flight. */
  readonly restoreReadingPosition: (
    entryId: string,
    expected: SavedReadingPosition | null,
    next: SavedReadingPosition,
  ) => SavedReadingPosition | null;
  readonly setReadingPosition: (
    entryId: string,
    physicalPage: number,
    locationJson?: string | null,
  ) => number;
  readonly upsertReadingParagraph: (input: UpsertReadingParagraphInput) => LibraryReadingParagraph;
  readonly upsertReadingQuestion: (input: UpsertReadingQuestionInput) => LibraryReadingQuestion;
  readonly deleteReadingQuestion: (entryId: string, questionId: string) => boolean;
  readonly upsertReadingInsight: (input: {
    readonly entryId: string;
    readonly kind: string;
    readonly payloadJson: string;
    readonly modelId?: string | undefined;
  }) => LibraryReadingInsight;
  readonly getReadingPreference: (scopeKey: string) => string | null;
  readonly setReadingPreference: (scopeKey: string, valueJson: string, expectedValue?: string | null) => void;
  readonly getReadingNotesForMcp: (
    input: LibraryMcpReadingNotesInput,
  ) => LibraryMcpReadingNotesResult;
  readonly appendNoteIdempotent: (
    input: AppendLibraryNoteIdempotentInput,
  ) => AppendLibraryNoteIdempotentResult;
  readonly listFeeds: () => ReadonlyArray<LibraryFeed>;
  readonly getFeed: (id: string) => LibraryFeed | null;
  readonly upsertFeed: (input: UpsertLibraryFeedInput) => LibraryFeed;
  readonly setFeedEnabled: (id: string, enabled: boolean) => LibraryFeed;
  readonly deleteFeed: (id: string) => boolean;
  readonly hasFeedSeenItem: (
    feedId: string,
    externalId: string,
    normalizedUrl: string | null,
  ) => boolean;
  readonly markFeedItemSeen: (
    feedId: string,
    externalId: string,
    normalizedUrl: string | null,
    entryId: string | null,
  ) => void;
  readonly ingestFeedItem: (input: IngestLibraryFeedItemInput) => IngestLibraryFeedItemResult;
  readonly recordFeedRun: (input: {
    readonly feedId: string;
    readonly status: string;
    readonly error: string | null;
    readonly importedCount: number;
  }) => LibraryFeed;
  readonly getDailyAiUsageCount: (usageDate?: string) => number;
  readonly consumeDailyAiBudget: (
    limit: number,
    usageDate?: string,
    feedId?: string,
  ) => LibraryDailyAiBudgetAttempt;
  readonly listStudyTree: () => StudyTree;
  readonly createStudyCollection: ReturnType<typeof createWagentStorageMethods>["createStudyCollection"];
  readonly upsertStudySubject: (input: UpsertStudySubjectInput) => StudySubject;
  readonly upsertStudyPlan: (input: UpsertStudyPlanInput) => StudyPlan;
  readonly upsertStudyModule: (input: UpsertStudyModuleInput) => StudyModule;
  readonly deleteStudyNode: (kind: DeleteStudyNodeKind, id: string) => boolean;
  readonly upsertStudyItemRecord: (input: UpsertStudyItemRecordInput) => StudyItem;
  readonly updateStudyItemRecord: (input: UpdateStudyItemRecordInput) => StudyItem;
  readonly reorderStudyItems: (moduleId: string, orderedItemIds: ReadonlyArray<string>) => number;
  readonly ensureIntelSeeded: () => void;
  readonly listIntelPortals: (options?: { includeArchived?: boolean }) => ReadonlyArray<IntelPortalRecord>;
  readonly getIntelPortal: (id: string) => IntelPortalRecord | null;
  readonly upsertIntelPortal: (input: UpsertIntelPortalRecordInput) => IntelPortalRecord;
  readonly toggleIntelPortal: (id: string, enabled: boolean) => IntelPortalRecord;
  readonly deleteIntelPortal: (id: string) => boolean;
  readonly restoreIntelPortal: (id: string) => IntelPortalRecord;
  readonly recordIntelPortalRun: (input: {
    readonly id: string;
    readonly status: IntelPortalStatus;
    readonly error: string | null;
    readonly fetchedCount: number;
  }) => IntelPortalRecord;
  readonly getIntelProfile: () => IntelProfileRecord;
  readonly listIntelProfileRevisions: () => ReadonlyArray<IntelProfileRevisionSummaryRecord>;
  readonly applyIntelProfilePatch: (input: {
    readonly baseRevision: number;
    readonly patch: IntelProfilePatchRecord;
    readonly messageId?: string | undefined;
  }) => {
    readonly profile: IntelProfileRecord;
    readonly revisions: ReadonlyArray<IntelProfileRevisionSummaryRecord>;
    readonly portals: ReadonlyArray<IntelPortalRecord>;
    readonly updatedMessage: IntelDirectorMessageRecord | null;
  };
  readonly rollbackIntelProfile: (targetRevision: number) => {
    readonly profile: IntelProfileRecord;
    readonly revisions: ReadonlyArray<IntelProfileRevisionSummaryRecord>;
  };
  readonly upsertIntelItems: (
    items: ReadonlyArray<UpsertIntelItemRecordInput>,
  ) => ReadonlyArray<IntelItemRecord>;
  readonly listIntelItems: (options?: {
    readonly category?: IntelCategory | undefined;
    readonly includeDismissed?: boolean | undefined;
    readonly offset?: number;
    readonly limit?: number | undefined;
  }) => ReadonlyArray<IntelItemRecord>;
  readonly getIntelItem: (id: string) => IntelItemRecord | null;
  readonly findIntelItemByKey: (key: string) => IntelItemRecord | null;
  readonly updateIntelItemState: (input: {
    readonly id: string;
    readonly dismissed?: boolean | undefined;
    readonly savedEntryId?: string | null | undefined;
    readonly savedToModuleId?: string | null | undefined;
    readonly markSentToT3?: boolean | undefined;
    readonly markOpened?: boolean | undefined;
    readonly markUnread?: boolean;
  }) => IntelItemRecord;
  readonly saveIntelBrief: (input: {
    readonly updateId?: string;
    readonly profileRevision: number;
    readonly headline: string;
    readonly overviewBullets: ReadonlyArray<string>;
    readonly itemIds: ReadonlyArray<string>;
    readonly filteredCount: number;
    readonly modelId: string;
  }) => IntelBriefRecord;
  readonly getLatestIntelBrief: () => IntelBriefRecord | null;
  readonly appendIntelDirectorMessage: (input: {
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly proposedPatch?: IntelProfilePatchRecord | null | undefined;
    readonly proposalBase?: { revision: number; portalRevision: string | null };
    readonly patchStatus?: "none" | "pending" | "applied" | "ignored" | undefined;
  }) => IntelDirectorMessageRecord;
  readonly listIntelDirectorMessages: (limit?: number) => ReadonlyArray<IntelDirectorMessageRecord>;
  readonly ignoreIntelDirectorProposal: (messageId: string) => IntelDirectorMessageRecord | null;
}

function parseTagsJson(raw: string): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function rowToEntry(row: EntryRow): LibraryEntry {
  return {
    id: row.id,
    kind: row.kind as LibraryEntryKind,
    title: row.title,
    url: row.url,
    body: row.body,
    note: row.note,
    tags: parseTagsJson(row.tags_json),
    blobSha256: row.blob_sha256,
    blobBytes: row.blob_bytes,
    blobMissing: false,
    pageCount: row.page_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

function clampSnippet(text: string): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= LIBRARY_SNIPPET_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, LIBRARY_SNIPPET_MAX_CHARS - 1).trimEnd()}…`;
}

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/gu, '""')}"`;
}

function splitQueryTerms(query: string): ReadonlyArray<string> {
  if (query.length === 0) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of query.split(/\s+/u)) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
    if (terms.length >= MAX_QUERY_TERMS) break;
  }
  return terms;
}

function isUniqueUrlConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes("UNIQUE constraint failed: entries.url");
}

function validatePages(
  pages: ReadonlyArray<LibraryEntryPage> | undefined,
): ReadonlyArray<LibraryEntryPage> {
  if (!pages || pages.length === 0) return [];
  const seen = new Set<number>();
  const validated: LibraryEntryPage[] = [];
  for (const page of pages) {
    if (!Number.isInteger(page.physicalPage) || page.physicalPage < 1) {
      throw new LibraryValidationError("pages", "Page physicalPage must be a 1-based integer.");
    }
    if (seen.has(page.physicalPage)) {
      throw new LibraryValidationError("pages", `Duplicate physicalPage: ${page.physicalPage}`);
    }
    if (!VALID_PAGE_STATUSES.has(page.extractionStatus)) {
      throw new LibraryValidationError(
        "pages",
        `Invalid page extractionStatus: ${page.extractionStatus}`,
      );
    }
    if (page.text.includes("\u0000")) {
      throw new LibraryValidationError("pages", "Page text must not contain NUL bytes.");
    }
    seen.add(page.physicalPage);
    validated.push({
      physicalPage: page.physicalPage,
      text: page.text,
      extractionStatus: page.extractionStatus,
    });
  }
  return validated;
}

function validateRevision(expectedRevision: number): number {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new LibraryValidationError(
      "expectedRevision",
      "expectedRevision must be a positive integer.",
    );
  }
  return expectedRevision;
}

function chmodPosixBestEffort(targetPath: string, mode: number, isWindows: boolean): void {
  if (isWindows) return;
  try {
    NodeFS.chmodSync(targetPath, mode);
  } catch {
    // Non-fatal on filesystems that disallow chmod.
  }
}

function runInImmediateTransaction<T>(db: NodeSqlite.DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure after a failed statement.
    }
    throw error;
  }
}

function setupFts(db: NodeSqlite.DatabaseSync): boolean {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        title,
        url,
        body,
        note,
        content = 'entries',
        content_rowid = 'rowid',
        tokenize = 'trigram remove_diacritics 1'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS entry_pages_fts USING fts5(
        text,
        content = 'entry_pages',
        content_rowid = 'rowid',
        tokenize = 'trigram remove_diacritics 1'
      );
      CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts(rowid, title, url, body, note)
        VALUES (new.rowid, new.title, new.url, new.body, new.note);
      END;
      CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, title, url, body, note)
        VALUES ('delete', old.rowid, old.title, old.url, old.body, old.note);
      END;
      CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE OF title, url, body, note ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, title, url, body, note)
        VALUES ('delete', old.rowid, old.title, old.url, old.body, old.note);
        INSERT INTO entries_fts(rowid, title, url, body, note)
        VALUES (new.rowid, new.title, new.url, new.body, new.note);
      END;
      CREATE TRIGGER IF NOT EXISTS entry_pages_ai AFTER INSERT ON entry_pages BEGIN
        INSERT INTO entry_pages_fts(rowid, text)
        VALUES (new.rowid, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS entry_pages_ad AFTER DELETE ON entry_pages BEGIN
        INSERT INTO entry_pages_fts(entry_pages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS entry_pages_au AFTER UPDATE OF text ON entry_pages BEGIN
        INSERT INTO entry_pages_fts(entry_pages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
        INSERT INTO entry_pages_fts(rowid, text)
        VALUES (new.rowid, new.text);
      END;
    `);
    return true;
  } catch {
    return false;
  }
}

export function openLibraryDatabase(options: OpenLibraryDatabaseOptions): LibraryDatabase {
  const { dbPath } = options;
  const isWindows = options.isWindows ?? false;
  // @effect-diagnostics-next-line globalDate:off -- Pure non-Effect storage package defaults to wall-clock Date when no clock is injected.
  const now = options.now ?? (() => new Date());

  if (dbPath !== ":memory:") {
    const parentDir = NodePath.dirname(dbPath);
    NodeFS.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    chmodPosixBestEffort(parentDir, 0o700, isWindows);
  }

  const db = new NodeSqlite.DatabaseSync(dbPath);
  let closed = false;

  try {
    if (dbPath !== ":memory:") {
      chmodPosixBestEffort(dbPath, 0o600, isWindows);
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA synchronous = NORMAL;");

    const versionRow = db.prepare("PRAGMA user_version").get() as
      | { readonly user_version: number }
      | undefined;
    const currentVersion = Number(versionRow?.user_version ?? 0);

    if (currentVersion > SCHEMA_VERSION)
      throw new LibraryValidationError("database", "书库由更新版本的朝夕创建，请更新应用后再打开。");
    if (currentVersion < SCHEMA_VERSION) {
      runInImmediateTransaction(db, () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS entries (
            rowid INTEGER PRIMARY KEY,
            id TEXT UNIQUE NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            url TEXT UNIQUE,
            body TEXT NOT NULL,
            note TEXT NOT NULL,
            tags_json TEXT NOT NULL DEFAULT '[]',
            blob_sha256 TEXT,
            blob_bytes INTEGER,
            page_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1
          ) STRICT;

          CREATE TABLE IF NOT EXISTS entry_pages (
            rowid INTEGER PRIMARY KEY,
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
            text TEXT NOT NULL,
            extraction_status TEXT NOT NULL,
            UNIQUE(entry_id, physical_page)
          ) STRICT;

          CREATE INDEX IF NOT EXISTS idx_entries_updated_at
            ON entries(updated_at DESC, rowid DESC);
          CREATE INDEX IF NOT EXISTS idx_entries_kind_updated_at
            ON entries(kind, updated_at DESC, rowid DESC);
          CREATE INDEX IF NOT EXISTS idx_entry_pages_entry_page
            ON entry_pages(entry_id, physical_page);
          CREATE INDEX IF NOT EXISTS idx_entries_blob_sha256
            ON entries(blob_sha256)
            WHERE blob_sha256 IS NOT NULL;

          CREATE TABLE IF NOT EXISTS reading_positions (
            entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
            physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
            location_json TEXT,
            updated_at TEXT NOT NULL
          ) STRICT;

          CREATE TABLE IF NOT EXISTS reading_paragraphs (
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
            anchor TEXT NOT NULL,
            blob_sha256 TEXT,
            anchor_algo_version INTEGER NOT NULL DEFAULT 1,
            quote TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            marked INTEGER NOT NULL DEFAULT 0,
            highlighted INTEGER NOT NULL DEFAULT 0,
            highlight_color TEXT NOT NULL DEFAULT '',
            wkb_kind TEXT NOT NULL DEFAULT '',
            hidden INTEGER NOT NULL DEFAULT 0,
            merged_into TEXT,
            analysis_json TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (entry_id, physical_page, anchor)
          ) STRICT;

          CREATE TABLE IF NOT EXISTS reading_questions (
            id TEXT PRIMARY KEY,
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
            anchor TEXT,
            question TEXT NOT NULL,
            self_answer TEXT NOT NULL DEFAULT '',
            answer TEXT NOT NULL DEFAULT '',
            sources_json TEXT NOT NULL DEFAULT '[]',
            model_id TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;

          CREATE TABLE IF NOT EXISTS reading_insights (
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            model_id TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (entry_id, kind)
          ) STRICT;

          CREATE TABLE IF NOT EXISTS reading_preferences (
            scope_key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;

          CREATE TABLE IF NOT EXISTS library_idempotency (
            key TEXT PRIMARY KEY,
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            result_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          ) STRICT;

          CREATE INDEX IF NOT EXISTS idx_reading_paragraphs_entry
            ON reading_paragraphs(entry_id, physical_page);
          CREATE INDEX IF NOT EXISTS idx_reading_questions_entry
            ON reading_questions(entry_id, created_at DESC);

          CREATE TABLE IF NOT EXISTS library_feeds (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            url TEXT UNIQUE NOT NULL,
            tags_json TEXT NOT NULL DEFAULT '[]',
            enabled INTEGER NOT NULL DEFAULT 1,
            interval_minutes INTEGER NOT NULL DEFAULT 360,
            max_items_per_run INTEGER NOT NULL DEFAULT 10,
            auto_summarize INTEGER NOT NULL DEFAULT 0,
            ai_instance_id TEXT,
            ai_model TEXT,
            daily_ai_budget INTEGER NOT NULL DEFAULT 5,
            last_run_at TEXT,
            last_status TEXT,
            last_error TEXT,
            last_imported_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;

          CREATE TABLE IF NOT EXISTS library_feed_seen (
            feed_id TEXT NOT NULL REFERENCES library_feeds(id) ON DELETE CASCADE,
            external_id TEXT NOT NULL,
            normalized_url TEXT,
            entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL,
            seen_at TEXT NOT NULL,
            PRIMARY KEY (feed_id, external_id)
          ) STRICT;

          CREATE INDEX IF NOT EXISTS idx_library_feed_seen_url
            ON library_feed_seen(feed_id, normalized_url)
            WHERE normalized_url IS NOT NULL;

          CREATE TABLE IF NOT EXISTS library_ai_daily_usage (
            usage_date TEXT PRIMARY KEY,
            count INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
          ) STRICT;
        `);
        migrateWagentWindowTables(db);
        migrateStudyPractice(db);
        migrateBackgroundJobs(db);
        migrateResources(db);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      });
    }

    const resources = createResourceStore(db);
    const jobs = createJobStore(db, (fn) => runInImmediateTransaction(db, fn));
    db.exec("CREATE INDEX IF NOT EXISTS idx_intel_items_library ON intel_items(saved_entry_id) WHERE saved_entry_id IS NOT NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_library_idempotency_entry ON library_idempotency(entry_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_library_feed_seen_entry ON library_feed_seen(entry_id) WHERE entry_id IS NOT NULL");
    db.exec(`CREATE INDEX IF NOT EXISTS idx_reading_personal ON reading_paragraphs(entry_id)
      WHERE ${PERSONAL_ANNOTATION}`);
    const ftsEnabled = options.forceDisableFts ? false : setupFts(db);

    const selectEntryByIdStmt = db.prepare(`
      SELECT id, kind, title, url, body, note, tags_json, blob_sha256, blob_bytes,
             page_count, created_at, updated_at, revision
      FROM entries
      WHERE id = ?
    `);

    const selectEntryIdByUrlStmt = db.prepare(`
      SELECT id FROM entries WHERE url = ?
    `);

    const selectPagesByEntryIdStmt = db.prepare(`
      SELECT physical_page, text, extraction_status
      FROM entry_pages
      WHERE entry_id = ?
      ORDER BY physical_page ASC
    `);

    const selectPagesRangeByEntryIdStmt = db.prepare(`
      SELECT physical_page, text, extraction_status
      FROM entry_pages
      WHERE entry_id = ?
        AND physical_page >= ?
        AND physical_page <= ?
      ORDER BY physical_page ASC
    `);

    const countBlobReferencesStmt = db.prepare(`
      SELECT COUNT(*) AS count
      FROM entries
      WHERE blob_sha256 = ?
    `);

    const selectDistinctBlobSha256Stmt = db.prepare(`
      SELECT DISTINCT blob_sha256
      FROM entries
      WHERE blob_sha256 IS NOT NULL
    `);

    const insertEntryStmt = db.prepare(`
      INSERT INTO entries (
        id, kind, title, url, body, note, tags_json,
        blob_sha256, blob_bytes, page_count, created_at, updated_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);

    const insertPageStmt = db.prepare(`
      INSERT INTO entry_pages (entry_id, physical_page, text, extraction_status)
      VALUES (?, ?, ?, ?)
    `);

    const updateEntryStmt = db.prepare(`
      UPDATE entries
      SET title = ?, url = ?, body = ?, note = ?, tags_json = ?,
          updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ?
    `);

    // Tags-only updates (such as toggling book/paper role or categories) skip
    // title/url/body/note in SET so SQLite's FTS5 trigram trigger never re-indexes the book body.
    const updateEntryTagsOnlyStmt = db.prepare(`
      UPDATE entries
      SET tags_json = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ?
    `);

    const deletePagesByEntryStmt = db.prepare(`
      DELETE FROM entry_pages WHERE entry_id = ?
    `);

    const deleteEntryStmt = db.prepare(`
      DELETE FROM entries WHERE id = ? AND revision = ?
    `);

    const getEntry = (id: string): LibraryEntry | null => {
      const trimmedId = id.trim();
      if (trimmedId.length === 0) return null;
      const row = selectEntryByIdStmt.get(trimmedId) as EntryRow | undefined;
      return row ? rowToEntry(row) : null;
    };

    // A single illustration request must not materialize a multi-volume book's text.
    const documentBlob = db.prepare(`
      SELECT blob_sha256 AS blobSha256, page_count AS pageCount
      FROM entries WHERE id=? AND kind=? AND blob_sha256 IS NOT NULL
    `);
    const chapterLocations = db.prepare(`
      SELECT chapter_index AS chapterIndex, href FROM entry_chapters
      WHERE entry_id = ? ORDER BY chapter_index
    `);
    const getDocumentBlob: LibraryDatabase["getDocumentBlob"] = (id, kind) => {
      const row = documentBlob.get(id.trim(), kind);
      return (row as Pick<LibraryEntry, "blobSha256" | "pageCount"> | undefined) ?? null;
    };
    const getChapterLocations: LibraryDatabase["getChapterLocations"] = (id) =>
      chapterLocations.all(id.trim()) as unknown as ReadonlyArray<Pick<LibraryBookChapter, "chapterIndex" | "href">>;

    const findEntryByUrl = (rawUrl: string): LibraryEntry | null => {
      const normalized = normalizeLibraryUrl(rawUrl);
      if (!normalized) return null;
      const found = selectEntryIdByUrlStmt.get(normalized) as { readonly id: string } | undefined;
      return found ? getEntry(found.id) : null;
    };

    const blobsDir = dbPath === ":memory:" ? null : NodePath.join(NodePath.dirname(dbPath), "blobs");
    const localPdfExists = (row: SummaryRow): boolean => {
      if (!blobsDir || row.kind !== "pdf" || !row.blob_sha256) return false;
      const file = resolveBlobPath(blobsDir, row.blob_sha256);
      if (!file) return false;
      try {
        const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
        return Boolean(stat?.isFile() && stat.size > 0);
      } catch {
        return false;
      }
    };
    const chapterLabels = db.prepare(`
      SELECT chapter_index, title FROM entry_chapters
      WHERE entry_id=? AND (chapter_index<=20 OR chapter_index=?) ORDER BY chapter_index
    `);
    const skipFrontMatter =
      /^(?:封面|版权|扉页|总?目录|前言|献词|图书在版|chapter \d+$|cover$|title page|table of contents|copyright|contents$)/iu;
    const readingMetadata = (row: SummaryRow) => {
      const page = row.last_read_page;
      const pct = page === null ? null : parseLocation(row.last_location).pct;
      const labels = row.kind === "epub" && row.page_count
        ? chapterLabels.all(row.id, page ?? 0) as unknown as { chapter_index: number; title: string }[]
        : [];
      const chapters = labels
        .map((label) => label.title.trim())
        .filter((title) => title && title !== row.title && !skipFrontMatter.test(title) &&
          !title.includes("epub-asset://"));
      const contents = [...new Set(chapters)].slice(0, 4).join("　·　");
      const chapter = page && labels.find((label) => label.chapter_index === page)?.title;
      return {
        ...(contents ? { contentsPreview: contents } : {}),
        ...(chapter ? { lastChapterTitle: chapter } : {}),
        hasLocalPdf: localPdfExists(row),
        lastReadAt: row.last_read_at,
        lastReadPage: page,
        readingProgress: pct ?? (page !== null && row.page_count > 1
          ? Math.min(100, Math.floor(page * 100 / row.page_count)) : null),
        annotationCount: row.annotation_count,
      };
    };

    const listAllEntrySummaries = (entryId?: string): ReadonlyArray<LibraryEntrySummary> => {
      // The recent-unfiled limit must never hide an entry already assigned to a module.
      const where = entryId !== undefined ? "e.id = ?" : `e.id IN (
        SELECT entry_id FROM study_items
        UNION
        SELECT id FROM (
          SELECT id FROM entries r WHERE NOT EXISTS (SELECT 1 FROM study_items i WHERE i.entry_id=r.id)
          ORDER BY r.updated_at DESC, r.rowid DESC LIMIT 500
        )
      )`;
      const rows = db
        .prepare(
          `SELECT
             e.id,
             e.kind,
             e.title,
             e.url,
             e.tags_json,
             substr(e.body, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40}) AS body_snippet,
             substr(e.note, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40}) AS note_snippet,
             e.page_count,
             e.created_at,
             e.updated_at,
             e.revision,
             ${READING_METADATA}
           FROM entries e
           LEFT JOIN reading_positions pos ON pos.entry_id=e.id
           WHERE ${where}
           ORDER BY e.updated_at DESC, e.rowid DESC`,
        )
        .all(...(entryId !== undefined ? [entryId] : [])) as unknown as ReadonlyArray<SummaryRow>;
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind as LibraryEntryKind,
        title: row.title,
        url: row.url,
        tags: parseTagsJson(row.tags_json),
        snippet: clampSnippet(row.body_snippet),
        notePreview: clampSnippet(row.note_snippet),
        matchedPages: [],
        ...readingMetadata(row),
        pageCount: row.page_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        revision: row.revision,
      }));
    };

    const wagentStorage = createWagentStorageMethods({
      db,
      now,
      runInImmediateTransaction: (fn) => runInImmediateTransaction(db, fn),
      requireEntryExists: (id) => {
        const existing = getEntry(id);
        if (!existing) throw new LibraryNotFoundError(id);
        return existing;
      },
      listAllEntrySummaries,
    });

    const ocrPageIds = db.prepare(
      "SELECT kind FROM reading_insights WHERE entry_id=? AND kind GLOB 'ocr:[0-9]*' AND model_id='tesseract-local'",
    );
    const getEntryPages = (
      entryId: string,
      range?: { readonly pageStart?: number | undefined; readonly pageEnd?: number | undefined },
    ): ReadonlyArray<LibraryEntryPage> => {
      const hasRange = range?.pageStart !== undefined || range?.pageEnd !== undefined;
      const rows = (hasRange
        ? selectPagesRangeByEntryIdStmt.all(
            entryId,
            Math.max(1, Math.floor(range?.pageStart ?? 1)),
            Math.max(1, Math.floor(range?.pageEnd ?? 1_000_000)),
          )
        : selectPagesByEntryIdStmt.all(entryId)) as unknown as ReadonlyArray<PageRow>;
      const recognized = new Set(ocrPageIds.all(entryId).map((row) => Number(String(row.kind).slice(4))));
      return rows.map((row) => ({
        ...(recognized.has(row.physical_page) ? { ocr: true } : {}),
        physicalPage: row.physical_page,
        text: row.text,
        extractionStatus: row.extraction_status as LibraryPageExtractionStatus,
      }));
    };

    const saveRecognizedPages: LibraryDatabase["saveRecognizedPages"] = (id, revision, digest, recognized) =>
      runInImmediateTransaction(db, () => {
        const entry = getEntry(id);
        if (!entry) throw new LibraryNotFoundError(id);
        if (entry.kind !== "pdf" || entry.revision !== revision || !digest || entry.blobSha256 !== digest)
          throw new LibraryEditConflictError(id, revision, entry.revision);
        if (!recognized.length) throw new LibraryValidationError("pages", "没有识别到可保存的正文。");
        const update = db.prepare(`UPDATE entry_pages SET text=?, extraction_status='ok'
          WHERE entry_id=? AND physical_page=? AND extraction_status='empty_scan' AND trim(text)=''`);
        const mark = db.prepare(`INSERT OR REPLACE INTO reading_insights
          (entry_id,kind,payload_json,model_id,updated_at) VALUES (?,?,?,'tesseract-local',?)`);
        const timestamp = now().toISOString();
        for (const row of recognized) {
          const text = row.text.trim();
          if (
            !text ||
            text.includes("\0") ||
            !Number.isSafeInteger(row.page) ||
            update.run(text, id, row.page).changes !== 1
          )
            throw new LibraryValidationError("page", "只可向尚无正文的扫描页添加识别结果。");
          mark.run(id, "ocr:" + row.page, JSON.stringify({ confidence: row.confidence }), timestamp);
        }
        const pages = getEntryPages(id);
        if (pages.reduce((sum, p) => sum + p.text.length, 0) > LIBRARY_PDF_MAX_EXTRACT_CHARS)
          throw new LibraryValidationError("pages", "识别结果超过书库可存储的页文字上限。");
        const body = pages
          .filter((p) => p.text)
          .map((p) => `[p.${p.physicalPage}]\n${p.text}`)
          .join("\n\n");
        // Preserve nonstandard bodies on older imported copies. Full-text search
        // indexes the individual pages independently of the preview field.
        const preview =
          !entry.body || /^\[p\.\d+\]/u.test(entry.body) ? body.slice(0, LIBRARY_MAX_BODY_CHARS) : entry.body;
        db.prepare("UPDATE entries SET body=?, updated_at=?, revision=revision+1 WHERE id=?").run(
          preview,
          timestamp,
          id,
        );
        db.prepare(
          "DELETE FROM reading_insights WHERE entry_id=? AND kind IN ('skim5','quiz5','figure_guides')",
        ).run(id);
        db.prepare("DELETE FROM background_jobs WHERE lane='entry' AND target_id=? AND state='complete'").run(
          id,
        );
      });

    const countBlobReferences = (sha256: string): number => {
      const row = countBlobReferencesStmt.get(sha256) as { readonly count: number } | undefined;
      return Number(row?.count ?? 0);
    };

    const listReferencedBlobSha256s = (): ReadonlySet<string> => {
      const rows = selectDistinctBlobSha256Stmt.all() as unknown as ReadonlyArray<{
        readonly blob_sha256: string;
      }>;
      return new Set(rows.map((row) => row.blob_sha256));
    };

    // Old desktop builds stored salted mapping keys and an anchor/digest
    // value, but no per-book list of phone IDs. Use a value match only to
    // suppress a legacy echo, never to overwrite a newer local annotation.
    const changes = db.prepare("SELECT total_changes() AS n");
    const dataVersion = db.prepare("PRAGMA data_version");
    const syncRevision = () => String(changes.get()?.n) + "/" + String(dataVersion.get()?.data_version);
    const knownImportedMark = (anchor:string,digest:string) =>
      Boolean(db.prepare("SELECT 1 FROM reading_preferences WHERE scope_key LIKE 'sync:%' AND value_json=? LIMIT 1")
        .get(JSON.stringify({anchor,digest})));

    const saveEntry = (input: SaveLibraryEntryInput): LibraryEntry => persistEntry(input);

    const persistEntry = (
      input: SaveLibraryEntryInput,
      projection?: UpgradeProjection,
      attachments?: ResourceSet,
    ): LibraryEntry => {
      const kind = validateLibraryKind(input.kind);
      const title = normalizeLibraryTitle(input.title);
      const url = normalizeLibraryUrl(input.url);
      const body = normalizeLibraryBody(input.body);
      const note = normalizeLibraryNote(input.note);
      const tags = normalizeLibraryTags(input.tags);
      const pages = validatePages(input.pages);
      const pageCount =
        input.pageCount !== undefined
          ? Math.max(0, Math.floor(input.pageCount))
          : pages.length > 0
            ? Math.max(...pages.map((page) => page.physicalPage))
            : 0;
      const blobSha256 = input.blobSha256 ?? null;
      const blobBytes = input.blobBytes ?? null;

      if ((kind === "web" || kind === "wechat") && url === null) {
        throw new LibraryValidationError("url", "Web and WeChat entries require a valid URL.");
      }

      const idempotencyKey = input.idempotencyKey?.trim();
      if (input.idempotencyKey !== undefined && (!idempotencyKey || idempotencyKey.length > 128)) {
        throw new LibraryValidationError("idempotencyKey", "Use an idempotency key of 1–128 characters.");
      }
      const importHash = idempotencyKey
        ? NodeCrypto.createHash("sha256").update(JSON.stringify([kind, title, url, body, note, tags, blobSha256])).digest("hex")
        : null;
      let id: string = NodeCrypto.randomUUID();
      const timestamp = now().toISOString();

      try {
        runInImmediateTransaction(db, () => {
          if (idempotencyKey) {
            const existingReceipt = db
              .prepare("SELECT entry_id, result_json FROM library_idempotency WHERE key = ?")
              .get(idempotencyKey) as { entry_id: string; result_json: string } | undefined;
            if (existingReceipt) {
              if (JSON.parse(existingReceipt.result_json).importHash !== importHash) {
                throw new LibraryValidationError("idempotencyKey", "This key was already used for another write.");
              }
              id = existingReceipt.entry_id;
              return;
            }
          }
          if (projection) {
            id=projection.id;
            const current=getEntry(id);
            if(!current || current.revision!==projection.expectedRevision || current.blobSha256 ||
                !current.tags.includes("vps-bilingual")||!current.tags.includes("vps-sync") ||
                !tags.includes("vps-book") || !tags.includes("vps-sync"))
              throw new LibraryValidationError("id","旧双语副本已变化，已暂停补全原件。");
            const oldPages=getEntryPages(id);
            const marks=db.prepare("SELECT rowid,physical_page,anchor,quote,merged_into,highlighted,marked,note,analysis_json FROM reading_paragraphs WHERE entry_id=?")
                .all(id) as {rowid:number;physical_page:number;anchor:string;quote:string;merged_into:string|null;highlighted:number;marked:number;note:string;analysis_json:string|null}[];
            const normalized=(text:string)=>text.replace(/\s+/gu," ").trim();
            const choices=new Map<string,UpgradeProjection["blocks"][number]|null>();
            for(const b of projection.blocks){
              const key=normalized(b.text);
              choices.set(key,choices.has(key)?null:b);
            }
            const byAnchor=new Map(projection.blocks.map(b=>[b.anchor,b]));
            const moves=new Map<string,UpgradeProjection["blocks"][number]>();
            const used=new Set<string>();
            const oldCount=new Map<string,number>();
            for(const b of projection.previousBlocks)oldCount.set(normalized(b.text),(oldCount.get(normalized(b.text))??0)+1);
            const aligned=projection.previousBlocks.length===projection.blocks.length &&
              projection.previousBlocks.every((block,i)=>normalized(block.text)===normalized(projection.blocks[i]!.text));
            for(const [i,old] of projection.previousBlocks.entries()){
              if(aligned){moves.set(old.anchor,projection.blocks[i]!);continue}
              const key=normalized(old.text);
              const direct=byAnchor.get(old.anchor);
              const dest=direct&&normalized(direct.text)===key?direct:oldCount.get(key)===1?choices.get(key):null;
              if(dest)moves.set(old.anchor,dest);
            }
            if(!moves.size && current.body.trim())throw new LibraryValidationError("id","本机正文已经变化，已保留双语副本。");
            for(const mark of marks) {
              const key=normalized(mark.quote);
              const direct=byAnchor.get(mark.anchor);
              const dest=moves.get(mark.anchor)??(direct&&normalized(direct.text)===key?direct:
                (oldCount.get(key)??0)<=1 ? choices.get(key) : null);
              if (!dest || used.has(dest.anchor)) {
                if(mark.highlighted||mark.marked||mark.note||mark.merged_into||/"edited"\s*:\s*true/u.test(mark.analysis_json??""))
                  throw new LibraryValidationError("id","旧副本含暂时无法定位的批注，原内容已保留。");
                continue;
              }
              used.add(dest.anchor);
              moves.set(mark.anchor,dest);
            }
            // Keep the entry ID and all references to it. The previous text
            // remains local for inspection even after the upgrade.
            const pos=getReadingPosition(id);
            db.prepare("INSERT INTO reading_insights(entry_id,kind,payload_json,model_id,updated_at) VALUES (?,?,?,'',?)")
              .run(id,"vps_bilingual_previous",JSON.stringify({kind:current.kind,title:current.title,url:current.url,
                tags:current.tags,body:current.body,pages:oldPages,position:pos}),timestamp);
            for(const mark of marks) {
              const dest=moves.get(mark.anchor);
              if(!dest)continue;
              db.prepare("UPDATE reading_paragraphs SET physical_page=?,anchor=?,blob_sha256=?,merged_into=? WHERE entry_id=? AND rowid=?")
                .run(dest.physicalPage,dest.anchor,blobSha256,
                    (mark.merged_into && moves.get(mark.merged_into)?.anchor)||mark.merged_into,id,mark.rowid);
            }
            for(const [original,dest] of moves) {
              if (original===dest.anchor) continue;
              db.prepare("UPDATE reading_questions SET physical_page=?,anchor=? WHERE entry_id=? AND anchor=?")
                .run(dest.physicalPage,dest.anchor,id,original);
            }
            if (pos?.locationJson) {
              const anchor=parseLocation(pos.locationJson).anchor;
              const dest=anchor?moves.get(anchor):null;
              if (anchor && !dest)throw new LibraryValidationError("id","书签未能唯一定位，已保留旧版正文和位置。");
              if (dest) db.prepare("UPDATE reading_positions SET physical_page=?,location_json=? WHERE entry_id=?")
                .run(dest.physicalPage,JSON.stringify({...JSON.parse(pos.locationJson),anchor:dest.anchor}),id);
            }
            db.prepare("DELETE FROM entry_pages WHERE entry_id=?").run(id);
            db.prepare("UPDATE entries SET kind=?,title=?,url=?,body=?,tags_json=?,blob_sha256=?,blob_bytes=?,page_count=?,updated_at=?,revision=revision+1 WHERE id=?")
              .run(kind,title,url,body,JSON.stringify(tags),blobSha256,blobBytes,pageCount,timestamp,id);
            for(const p of pages) insertPageStmt.run(id,p.physicalPage,p.text,p.extractionStatus);
            wagentStorage.insertEntryChapters(id,input.chapters);
            return;
          }
          if (url !== null) {
            const existing = selectEntryIdByUrlStmt.get(url) as { readonly id: string } | undefined;
            if (existing) {
              throw new LibraryDuplicateUrlError(url, existing.id);
            }
          }
          insertEntryStmt.run(
            id,
            kind,
            title,
            url,
            body,
            note,
            JSON.stringify(tags),
            blobSha256,
            blobBytes,
            pageCount,
            timestamp,
            timestamp,
          );
          for (const page of pages) {
            insertPageStmt.run(id, page.physicalPage, page.text, page.extractionStatus);
          }
          wagentStorage.insertEntryChapters(id, input.chapters);
          if (attachments) resources.attach(id, attachments);
          if (idempotencyKey) {
            db.prepare("INSERT INTO library_idempotency (key, entry_id, result_json, created_at) VALUES (?, ?, ?, ?)")
              .run(idempotencyKey, id, JSON.stringify({ importHash }), timestamp);
          }
        });
      } catch (error) {
        if (error instanceof LibraryDuplicateUrlError) throw error;
        if (url !== null && isUniqueUrlConstraintError(error)) {
          const existing = selectEntryIdByUrlStmt.get(url) as { readonly id: string } | undefined;
          throw new LibraryDuplicateUrlError(url, existing?.id ?? "");
        }
        throw error;
      }

      const saved = getEntry(id);
      if (!saved) {
        throw new LibraryNotFoundError(id);
      }
      return saved;
    };

    const importTextFile = (input: ImportTextFileInput): LibraryEntry => {
      const validated = validateTextImportFile({
        fileName: input.fileName,
        content: input.content,
        title: input.title,
      });
      return saveEntry({
        kind: "file",
        title: validated.title,
        body: validated.body,
        note: input.note,
        tags: input.tags,
      });
    };

    // A published blob can fill an old VPS stub exactly once. This is not a
    // general replace-file operation. Locally edited metadata stays on its row.
    const hydrateSyncedBook = (input: HydrateSyncedBookInput): LibraryEntry => {
      const id = input.id.trim();
      const expectedRevision = validateRevision(input.expectedRevision);
      const { kind, blobSha256, blobBytes, pageCount } = input;
      if (!id || (kind !== "pdf" && kind !== "epub")) {
        throw new LibraryValidationError("id", "请选择要补全的同步书籍。");
      }
      if (!isValidBlobSha256(blobSha256) || !Number.isSafeInteger(blobBytes) || blobBytes < 1) {
        throw new LibraryValidationError("blobSha256", "书籍原件的校验值或大小无效。");
      }
      const source = input.source === undefined ? null : validateBookSource(input.source);
      const body = normalizeLibraryBody(input.body);
      const pages = validatePages(input.pages);
      if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount !== pages.length ||
          pages.some((page) => page.physicalPage > pageCount)) {
        throw new LibraryValidationError("pages", "书籍页码不完整。");
      }
      const chapters = input.chapters ?? [];
      if (chapters.length !== (kind === "epub" ? pageCount : 0) ||
          chapters.some((chapter, index) => chapter.chapterIndex !== index + 1 ||
            [chapter.cfi, chapter.href, chapter.title, chapter.text].some(
              (value) => typeof value !== "string" || value.includes("\u0000"),
            ))) {
        throw new LibraryValidationError("chapters", "电子书章节与提取页不一致。");
      }

      // Build the retry receipt outside the write lock, without allocating a
      // second copy of an entire book. Only fields we actually write take part.
      const hash = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([id, expectedRevision, kind, blobSha256, blobBytes, pageCount, body, source]));
      for (const page of pages) hash.update(JSON.stringify([page.physicalPage, page.text, page.extractionStatus]));
      for (const ch of chapters) hash.update(JSON.stringify([ch.chapterIndex, ch.cfi, ch.href, ch.title, ch.text]));
      const requestHash = hash.digest("hex");
      const snapshotKind = "vps_book_legacy_excerpt";
      return runInImmediateTransaction(db, () => {
        const current = getEntry(id);
        if (!current) throw new LibraryNotFoundError(id);
        const snapshot = db.prepare(`SELECT payload_json FROM reading_insights WHERE entry_id=? AND kind=?`)
          .get(id, snapshotKind);
        const sameKind = current.kind === kind;
        const newEdition = source && current.kind === "pdf" && kind === "epub" && source.version >= 2;
        const eligible = (sameKind || newEdition) && current.tags.includes("vps-sync") && current.tags.includes("vps-book");
        if (current.revision !== expectedRevision) {
          if (sameKind && eligible && current.revision === expectedRevision + 1 &&
              current.blobSha256 === blobSha256 && current.blobBytes === blobBytes &&
              current.pageCount === pageCount && current.body === body && typeof snapshot?.payload_json === "string") {
            try {
              if (JSON.parse(snapshot.payload_json)?.requestHash === requestHash) return current;
            } catch {
              // A missing or corrupt receipt is a conflict, never a fresh import.
            }
          }
          throw new LibraryEditConflictError(id, expectedRevision, current.revision);
        }
        if (!eligible || snapshot || current.pageCount !== 0 || current.blobSha256 !== null ||
            db.prepare("SELECT 1 FROM entry_pages WHERE entry_id=? LIMIT 1").get(id) ||
            db.prepare("SELECT 1 FROM entry_chapters WHERE entry_id=? LIMIT 1").get(id)) {
          throw new LibraryValidationError("id", "仅可补全没有本地原件或页面的旧同步书籍。");
        }

        let title = current.title;
        let url = current.url;
        if (source) {
          // The old desktop importer encoded the source ID both in the
          // canonical file path and on a dedicated Markdown metadata line.
          const original = current.url ? URL.parse(current.url) : null;
          const lines = current.body.split(/\r?\n/u);
          const markers = lines.filter((line) => line.startsWith("- 来源：VPS 书库同步（"));
          const expectedMarker = "- 来源：VPS 书库同步（\x60" + source.id + "\x60）";
          if (!original || !["http:", "https:"].includes(original.protocol) ||
              !original.pathname.endsWith(source.filePath) || original.search || original.hash ||
              markers.length !== 1 || markers[0] !== expectedMarker) {
            throw new LibraryValidationError("source", "旧摘要、原件地址与新版本的书籍来源不一致。");
          }
          const conflict = selectEntryIdByUrlStmt.get(source.url);
          if (conflict && conflict.id !== id) throw new LibraryDuplicateUrlError(source.url, String(conflict.id));
          if (lines[0] === "# " + current.title) title = source.title;
          url = source.url;
        }

        const timestamp = now().toISOString();
        db.prepare(`INSERT INTO reading_insights (entry_id, kind, payload_json, model_id, updated_at)
          VALUES (?, ?, ?, '', ?)`).run(id, snapshotKind, JSON.stringify({
            kind: current.kind, title: current.title, url: current.url, body: current.body,
            revision: current.revision, updatedAt: current.updatedAt, requestHash,
            sourceVersion: source?.version,
          }), timestamp);
        // The entry and page FTS triggers run in the same transaction. No
        // delete/reinsert means all study links and reading annotations survive.
        const changed = db.prepare(`UPDATE entries SET kind=?, title=?, url=?, body=?, blob_sha256=?, blob_bytes=?,
            page_count=?, updated_at=?, revision=revision+1
          WHERE id=? AND revision=? AND kind=? AND blob_sha256 IS NULL AND page_count=0`)
          .run(kind, title, url, body, blobSha256, blobBytes, pageCount, timestamp, id, expectedRevision, current.kind);
        if (!changed.changes) throw new LibraryEditConflictError(id, expectedRevision, current.revision);
        for (const page of pages) {
          insertPageStmt.run(id, page.physicalPage, page.text, page.extractionStatus);
        }
        wagentStorage.insertEntryChapters(id, chapters);
        return getEntry(id)!;
      });
    };

    const updateEntry = (input: UpdateLibraryEntryInput): LibraryEntry => {
      const id = input.id.trim();
      if (id.length === 0) {
        throw new LibraryValidationError("id", "Entry ID must not be empty.");
      }
      const expectedRevision = validateRevision(input.expectedRevision);

      const hasTitle = input.title !== undefined;
      const hasUrl = input.url !== undefined;
      const hasBody = input.body !== undefined;
      const textPages = input.textPages === undefined ? undefined : validatePages(input.textPages);
      const hasNote = input.note !== undefined;
      const hasTags = input.tags !== undefined;

      const nextTitle = hasTitle ? normalizeLibraryTitle(input.title!) : undefined;
      const nextUrl = hasUrl ? normalizeLibraryUrl(input.url) : undefined;
      const nextBody = hasBody ? normalizeLibraryBody(input.body) : undefined;
      const nextNote = hasNote ? normalizeLibraryNote(input.note) : undefined;
      const nextTags = hasTags ? normalizeLibraryTags(input.tags) : undefined;

      const timestamp = now().toISOString();

      try {
        runInImmediateTransaction(db, () => {
          const current = selectEntryByIdStmt.get(id) as EntryRow | undefined;
          if (!current) {
            throw new LibraryNotFoundError(id);
          }
          if (current.revision !== expectedRevision) {
            throw new LibraryEditConflictError(id, expectedRevision, current.revision);
          }

          const finalTitle = nextTitle ?? current.title;
          const finalUrl = hasUrl ? nextUrl! : current.url;
          const finalBody = nextBody ?? current.body;
          const finalNote = nextNote ?? current.note;
          const finalTagsJson =
            nextTags !== undefined ? JSON.stringify(nextTags) : current.tags_json;

          if ((current.kind === "web" || current.kind === "wechat") && finalUrl === null) {
            throw new LibraryValidationError("url", "Web and WeChat entries require a valid URL.");
          }

          if (finalUrl !== null && finalUrl !== current.url) {
            const existing = selectEntryIdByUrlStmt.get(finalUrl) as
              | { readonly id: string }
              | undefined;
            if (existing && existing.id !== id) {
              throw new LibraryDuplicateUrlError(finalUrl, existing.id);
            }
          }

          if (textPages) {
            const local = resources.list(id);
            const editable =
              (current.kind === "video" && local.some((file) => file.role === "media")) ||
              current.kind === "note" ||
              (current.kind === "file" &&
                local.some((file) => file.role === "source" && /\.(?:md|markdown)$/iu.test(file.name)));
            if (!hasBody || !editable || textPages.some((page, index) => page.physicalPage !== index + 1))
              throw new LibraryValidationError("pages", "只能替换本地文稿的连续分页。");
            deletePagesByEntryStmt.run(id);
            for (const page of textPages)
              insertPageStmt.run(id, page.physicalPage, page.text, page.extractionStatus);
            db.prepare("UPDATE entries SET page_count=? WHERE id=?").run(textPages.length, id);
            db.prepare(
              "UPDATE reading_positions SET physical_page=1,location_json=NULL WHERE entry_id=? AND physical_page>?",
            ).run(id, Math.max(1, textPages.length));
          }
          if (textPages || finalBody !== current.body) {
            db.prepare(
              "DELETE FROM reading_insights WHERE entry_id=? AND kind IN ('skim5','quiz5','figure_guides')",
            ).run(id);
          }
          const ftsColumnsChanged =
            finalTitle !== current.title ||
            finalUrl !== current.url ||
            finalBody !== current.body ||
            finalNote !== current.note;
          const result = ftsColumnsChanged
            ? updateEntryStmt.run(
                finalTitle,
                finalUrl,
                finalBody,
                finalNote,
                finalTagsJson,
                timestamp,
                id,
                expectedRevision,
              )
            : updateEntryTagsOnlyStmt.run(finalTagsJson, timestamp, id, expectedRevision);
          if (result.changes === 0) {
            const latest = selectEntryByIdStmt.get(id) as EntryRow | undefined;
            if (!latest) throw new LibraryNotFoundError(id);
            throw new LibraryEditConflictError(id, expectedRevision, latest.revision);
          }
        });
      } catch (error) {
        if (
          error instanceof LibraryNotFoundError ||
          error instanceof LibraryEditConflictError ||
          error instanceof LibraryDuplicateUrlError ||
          error instanceof LibraryValidationError
        ) {
          throw error;
        }
        if (
          hasUrl &&
          nextUrl !== null &&
          nextUrl !== undefined &&
          isUniqueUrlConstraintError(error)
        ) {
          const existing = selectEntryIdByUrlStmt.get(nextUrl) as
            | { readonly id: string }
            | undefined;
          throw new LibraryDuplicateUrlError(nextUrl, existing?.id ?? "");
        }
        throw error;
      }

      const updated = getEntry(id);
      if (!updated) {
        throw new LibraryNotFoundError(id);
      }
      return updated;
    };

    const deleteEntry = (input: DeleteLibraryEntryInput): DeleteLibraryEntryResult => {
      const id = input.id.trim();
      if (id.length === 0) {
        throw new LibraryValidationError("id", "Entry ID must not be empty.");
      }
      const expectedRevision = validateRevision(input.expectedRevision);

      runInImmediateTransaction(db, () => {
        const current = selectEntryByIdStmt.get(id) as EntryRow | undefined;
        if (!current) {
          throw new LibraryNotFoundError(id);
        }
        if (current.revision !== expectedRevision) {
          throw new LibraryEditConflictError(id, expectedRevision, current.revision);
        }
        // Explicitly clear child pages before deleting the parent so FTS5 triggers always run cleanly.
        deletePagesByEntryStmt.run(id);
        const result = deleteEntryStmt.run(id, expectedRevision);
        if (result.changes === 0) {
          const latest = selectEntryByIdStmt.get(id) as EntryRow | undefined;
          if (!latest) throw new LibraryNotFoundError(id);
          throw new LibraryEditConflictError(id, expectedRevision, latest.revision);
        }
      });

      return { id, deletedRevision: expectedRevision };
    };

    const listEntries = (input: ListLibraryEntriesInput = {}): ListLibraryEntriesResult => {
      const query = normalizeLibraryQuery(input.query);
      const terms = splitQueryTerms(query);
      const kind = input.kind !== undefined ? validateLibraryKind(input.kind) : undefined;
      const tag = input.tag?.trim() || undefined;
      const rawLimit = input.limit ?? LIBRARY_DEFAULT_LIST_LIMIT;
      const rawOffset = input.offset ?? 0;

      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > LIBRARY_MAX_LIST_LIMIT) {
        throw new LibraryValidationError(
          "limit",
          `limit must be an integer between 1 and ${LIBRARY_MAX_LIST_LIMIT}.`,
        );
      }
      if (!Number.isInteger(rawOffset) || rawOffset < 0) {
        throw new LibraryValidationError("offset", "offset must be a non-negative integer.");
      }

      const whereClauses: string[] = [];
      const whereParams: Array<string | number> = [];

      if (kind !== undefined) {
        whereClauses.push("e.kind = ?");
        whereParams.push(kind);
      }
      if (tag !== undefined) {
        whereClauses.push(
          "EXISTS (SELECT 1 FROM json_each(e.tags_json) WHERE lower(value) = lower(?))",
        );
        whereParams.push(tag);
      }

      const allTermsSupportFts =
        ftsEnabled && terms.length > 0 && terms.every((term) => Array.from(term).length >= 3);
      const searchMode: LibrarySearchMode =
        terms.length === 0 ? "browse" : allTermsSupportFts ? "fts5" : "substring";

      const annotationText = "CASE WHEN json_valid(rp.analysis_json) THEN " +
        "COALESCE(json_extract(rp.analysis_json, '$.translation'), '') || ' ' || " +
        "COALESCE(json_extract(rp.analysis_json, '$.summary'), '') ELSE '' END || ' ' || rp.note";
      for (const term of terms) {
        const lowered = term.toLowerCase();
        const useFts = ftsEnabled && Array.from(term).length >= 3;
        const byOriginal = useFts
          ? "e.rowid IN (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?) OR " +
            "EXISTS (SELECT 1 FROM entry_pages p JOIN entry_pages_fts pf ON pf.rowid = p.rowid WHERE p.entry_id = e.id AND entry_pages_fts MATCH ?)"
          : "instr(lower(e.title), ?) > 0 OR instr(lower(COALESCE(e.url, '')), ?) > 0 OR " +
            "instr(lower(e.body), ?) > 0 OR instr(lower(e.note), ?) > 0 OR " +
            "EXISTS (SELECT 1 FROM entry_pages p WHERE p.entry_id = e.id AND instr(lower(p.text), ?) > 0)";
        whereClauses.push("(" + byOriginal +
          " OR EXISTS (SELECT 1 FROM reading_paragraphs rp WHERE rp.entry_id = e.id AND rp.hidden=0 " +
          "AND instr(lower(" + annotationText + "), ?) > 0)" +
          " OR EXISTS (SELECT 1 FROM intel_items i WHERE i.saved_entry_id = e.id AND " +
          "instr(lower(COALESCE(i.original_title, '') || ' ' || i.digest_bullets_json), ?) > 0))");
        if (useFts) whereParams.push(quoteFtsTerm(term), quoteFtsTerm(term));
        else whereParams.push(lowered, lowered, lowered, lowered, lowered);
        whereParams.push(lowered, lowered);
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

      const countRow = db
        .prepare(`SELECT COUNT(*) AS total FROM entries e ${whereSql}`)
        .get(...whereParams) as { readonly total: number } | undefined;
      const total = Number(countRow?.total ?? 0);

      if (total === 0 || rawOffset >= total) {
        return { items: [], total, hasMore: false, searchMode };
      }

      const primaryTerm = terms[0]?.toLowerCase() ?? "";
      const snippetSelect =
        primaryTerm.length > 0
          ? `
            CASE
              WHEN instr(lower(e.body), ?) > 0 THEN substr(e.body, max(1, instr(lower(e.body), ?) - 60), ${LIBRARY_SNIPPET_MAX_CHARS + 40})
              ELSE substr(e.body, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40})
            END AS body_snippet,
            CASE
              WHEN instr(lower(e.note), ?) > 0 THEN substr(e.note, max(1, instr(lower(e.note), ?) - 60), ${LIBRARY_SNIPPET_MAX_CHARS + 40})
              ELSE substr(e.note, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40})
            END AS note_snippet
          `
          : `
            substr(e.body, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40}) AS body_snippet,
            substr(e.note, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40}) AS note_snippet
          `;

      const selectParams: Array<string | number> =
        primaryTerm.length > 0
          ? [
              primaryTerm,
              primaryTerm,
              primaryTerm,
              primaryTerm,
              ...whereParams,
              rawLimit,
              rawOffset,
            ]
          : [...whereParams, rawLimit, rawOffset];

      const rows = db
        .prepare(`
          SELECT
            e.id,
            e.kind,
            e.title,
            e.url,
            e.tags_json,
            ${snippetSelect},
            e.page_count,
            e.created_at,
            e.updated_at,
            e.revision,
            ${READING_METADATA},
            (SELECT digest_bullets_json FROM intel_items WHERE saved_entry_id=e.id
              ORDER BY fetched_at DESC LIMIT 1) AS digest_bullets_json
          FROM entries e
          LEFT JOIN reading_positions pos ON pos.entry_id=e.id
          ${whereSql}
          ORDER BY e.updated_at DESC, e.rowid DESC
          LIMIT ? OFFSET ?
        `)
        .all(...selectParams) as unknown as ReadonlyArray<SummaryRow>;

      const matchedPagesByEntry = new Map<string, number[]>();
      const pageSnippetByEntry = new Map<string, string>();
      if (terms.length > 0 && rows.length > 0) {
        const entryIds = rows.map((row) => row.id);
        const idPlaceholders = entryIds.map(() => "?").join(", ");
        const pageConditions: string[] = [];
        const pageParams: Array<string | number> = [...entryIds];
        for (const term of terms) {
          pageConditions.push("instr(lower(p.text), ?) > 0");
          pageParams.push(term.toLowerCase());
        }
        const matchedPageRows = db
          .prepare(`
            SELECT
              p.entry_id,
              p.physical_page,
              CASE
                WHEN instr(lower(p.text), ?) > 0 THEN substr(p.text, max(1, instr(lower(p.text), ?) - 60), ${LIBRARY_SNIPPET_MAX_CHARS + 40})
                ELSE substr(p.text, 1, ${LIBRARY_SNIPPET_MAX_CHARS + 40})
              END AS page_snippet
            FROM (
              SELECT entry_id, physical_page, text FROM entry_pages
              UNION ALL
              SELECT entry_id, physical_page, ${annotationText} AS text
                FROM reading_paragraphs rp WHERE rp.hidden = 0
            ) p
            WHERE p.entry_id IN (${idPlaceholders})
              AND (${pageConditions.join(" OR ")})
            ORDER BY p.entry_id ASC, p.physical_page ASC
          `)
          .all(primaryTerm, primaryTerm, ...pageParams) as unknown as ReadonlyArray<{
          readonly entry_id: string;
          readonly physical_page: number;
          readonly page_snippet: string;
        }>;
        for (const matched of matchedPageRows) {
          const list = matchedPagesByEntry.get(matched.entry_id) ?? [];
          if (!list.includes(matched.physical_page) && list.length < MAX_MATCHED_PAGES_PER_SUMMARY) {
            list.push(matched.physical_page);
            matchedPagesByEntry.set(matched.entry_id, list);
          }
          if (!pageSnippetByEntry.has(matched.entry_id) && matched.page_snippet.trim().length > 0) {
            pageSnippetByEntry.set(matched.entry_id, matched.page_snippet);
          }
        }
      }

      const translationForEntry = db.prepare(`
        SELECT CASE WHEN json_valid(analysis_json) THEN json_extract(analysis_json, '$.translation') END AS text
        FROM reading_paragraphs WHERE entry_id = ? AND hidden = 0 AND analysis_json IS NOT NULL
        ORDER BY physical_page ASC, rowid ASC LIMIT 16
      `);
      const preview = (row: SummaryRow): string | undefined => {
        const digest = row.digest_bullets_json;
        const bullets = typeof digest === "string" ? parseTagsJson(digest) : [];
        const chinese = bullets.filter((line) => /\p{Script=Han}/u.test(line));
        if (chinese.length) return clampSnippet(chinese.join(" "));
        const translated = translationForEntry.all(row.id).map((hit) => hit.text)
          .find((text): text is string => typeof text === "string" && text.length > 16 &&
            /\p{Script=Han}/u.test(text) && !/^(?:图|表|作者|正文加载|导航栏|排版)/u.test(text));
        return translated ? clampSnippet(translated) : undefined;
      };

      const items: ReadonlyArray<LibraryEntrySummary> = rows.map((row) => {
        const bodySnippet = clampSnippet(row.body_snippet);
        const notePreview = clampSnippet(row.note_snippet);
        const pageSnippet = pageSnippetByEntry.get(row.id);
        const snippet = pageSnippet && !bodySnippet.toLowerCase().includes(primaryTerm)
          ? clampSnippet(pageSnippet)
          : bodySnippet || notePreview;
        return {
          id: row.id,
          kind: row.kind as LibraryEntryKind,
          title: row.title,
          url: row.url,
          tags: parseTagsJson(row.tags_json),
          snippet,
          chinesePreview: preview(row),
          ...readingMetadata(row),
          notePreview,
          matchedPages: matchedPagesByEntry.get(row.id) ?? [],
          pageCount: row.page_count,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          revision: row.revision,
        };
      });

      return {
        items,
        total,
        hasMore: rawOffset + items.length < total,
        searchMode,
      };
    };

    const composeDraft = (input: {
      readonly environmentId: string;
      readonly entryIds: ReadonlyArray<string>;
      readonly question: string;
      readonly maxTotalChars?: number | undefined;
    }): ComposeLibraryDraftResult => {
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of input.entryIds) {
        const trimmed = rawId.trim();
        if (trimmed.length === 0 || seen.has(trimmed)) continue;
        seen.add(trimmed);
        uniqueIds.push(trimmed);
      }
      if (uniqueIds.length === 0) {
        throw new LibraryValidationError("entryIds", "Select at least one library entry.");
      }
      if (uniqueIds.length > LIBRARY_MAX_DRAFT_ITEMS) {
        throw new LibraryValidationError(
          "entryIds",
          `At most ${LIBRARY_MAX_DRAFT_ITEMS} library entries can be attached to one draft.`,
        );
      }

      const entries = uniqueIds.map((entryId) => {
        const entry = getEntry(entryId);
        if (!entry) {
          throw new LibraryNotFoundError(entryId);
        }
        const pages = getEntryPages(entryId);
        return {
          ...entry,
          ...(pages.length > 0 ? { pages } : {}),
        };
      });

      return composeLibraryDraft({
        environmentId: input.environmentId,
        question: input.question,
        entries,
        maxTotalChars: input.maxTotalChars,
      });
    };

    const readEntryForMcp = (
      input: LibraryMcpReadItemInput,
      options?: { readonly blobMissing?: boolean | undefined },
    ): LibraryMcpReadItemResult => {
      const id = input.id.trim();
      if (id.length === 0) {
        throw new LibraryValidationError("id", "Entry ID must not be empty.");
      }
      const entry = getEntry(id);
      if (!entry) {
        throw new LibraryNotFoundError(id);
      }
      const pageStart = input.pageStart !== undefined ? Math.floor(input.pageStart) : undefined;
      const pageEnd = input.pageEnd !== undefined ? Math.floor(input.pageEnd) : undefined;
      if (pageStart !== undefined && (!Number.isInteger(pageStart) || pageStart < 1)) {
        throw new LibraryValidationError(
          "pageStart",
          "pageStart must be a 1-based positive integer.",
        );
      }
      if (pageEnd !== undefined && (!Number.isInteger(pageEnd) || pageEnd < 1)) {
        throw new LibraryValidationError("pageEnd", "pageEnd must be a 1-based positive integer.");
      }
      if (pageStart !== undefined && pageEnd !== undefined && pageEnd < pageStart) {
        throw new LibraryValidationError(
          "pageEnd",
          "pageEnd must be greater than or equal to pageStart.",
        );
      }
      const maxChars = Math.max(
        256,
        Math.min(
          LIBRARY_MCP_MAX_READ_CHARS,
          Math.floor(input.maxChars ?? LIBRARY_MCP_DEFAULT_READ_CHARS),
        ),
      );

      let budget = maxChars;
      let truncated = false;
      const rawNote = entry.note;
      const noteCap = Math.min(rawNote.length, Math.floor(maxChars / 4));
      const note = rawNote.slice(0, noteCap);
      if (note.length < rawNote.length) truncated = true;
      budget = Math.max(0, budget - note.length);

      const selectedPages = getEntryPages(
        entry.id,
        pageStart !== undefined || pageEnd !== undefined ? { pageStart, pageEnd } : undefined,
      );

      const pages: LibraryEntryPage[] = [];
      let body = "";

      const cursor = Math.max(0, Math.floor(input.cursor ?? 0));
      let nextCursor: number | null = null;
      if (selectedPages.length > 0) {
        let offset = 0;
        for (const page of selectedPages) {
          const pageStart = offset;
          offset += page.text.length;
          if (cursor > 0 && offset <= cursor) continue;
          if (pages.length >= 200 && page.text.length === 0) continue;
          const from = Math.max(0, cursor - pageStart);
          if (budget <= 0 || (pages.length >= 200 && pageStart > cursor)) {
            nextCursor = Math.max(cursor, pageStart);
            break;
          }
          const text = page.text.slice(from, from + budget);
          const partial = text.length + from < page.text.length;
          pages.push({ ...page, text, extractionStatus: partial ? "truncated" : page.extractionStatus });
          budget -= text.length;
          if (partial) {
            nextCursor = pageStart + from + text.length;
            break;
          }
        }
      } else if ((pageStart === undefined && pageEnd === undefined) ||
                 (entry.pageCount === 0 && (pageStart ?? 1) === 1)) {
        body = entry.body.slice(cursor, cursor + budget);
        if (cursor + body.length < entry.body.length) nextCursor = cursor + body.length;
      }
      truncated ||= nextCursor !== null;

      return {
        nextCursor,
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        url: entry.url,
        tags: entry.tags,
        note,
        pageCount: entry.pageCount,
        revision: entry.revision,
        blobMissing: options?.blobMissing ?? entry.blobMissing,
        body,
        pages,
        truncated,
        untrustedContentNotice: LIBRARY_UNTRUSTED_DATA_NOTICE,
      };
    };

    const requireEntryExists = (entryId: string): LibraryEntry => {
      const existing = getEntry(entryId);
      if (!existing) {
        throw new LibraryNotFoundError(entryId);
      }
      return existing;
    };

    const readingPosition = db.prepare(
      "SELECT physical_page AS physicalPage, location_json AS locationJson, updated_at AS updatedAt FROM reading_positions WHERE entry_id=?",
    );
    const getReadingPosition = (entryId: string): SavedReadingPosition | null =>
      (readingPosition.get(entryId) as SavedReadingPosition | undefined) ?? null;

    // Skip document reconstruction for entries without translated paragraphs.
    const translationRevision = db.prepare(`
      SELECT e.updated_at || ':' || max(p.updated_at) || ':' || count(*) || ':' ||
        sum(length(p.analysis_json)) AS stamp
      FROM entries e JOIN reading_paragraphs p ON p.entry_id=e.id
      WHERE e.id=? AND p.hidden=0 AND p.analysis_json IS NOT NULL
      HAVING max(CASE WHEN json_valid(p.analysis_json) THEN
        length(trim(json_extract(p.analysis_json,'$.translation'))) > 0 END) = 1
    `);
    const translationStamp = (entryId: string) =>
      (translationRevision.get(entryId)?.stamp as string | undefined) ?? null;

    const getReadingState = (
      entryId: string,
      options?: { readonly includePages?: boolean | undefined },
    ): LibraryReadingState => {
      requireEntryExists(entryId);
      const posRow = getReadingPosition(entryId);

      const paragraphRows = db
        .prepare(
          `SELECT entry_id, physical_page, anchor, blob_sha256, anchor_algo_version, quote,
                  note, marked, highlighted, highlight_color, wkb_kind, hidden, merged_into,
                  analysis_json, updated_at
           FROM reading_paragraphs
           WHERE entry_id = ?
           ORDER BY physical_page ASC, rowid ASC`,
        )
        .all(entryId) as unknown as ReadonlyArray<{
        readonly entry_id: string;
        readonly physical_page: number;
        readonly anchor: string;
        readonly blob_sha256: string | null;
        readonly anchor_algo_version: number;
        readonly quote: string;
        readonly note: string;
        readonly marked: number;
        readonly highlighted: number;
        readonly highlight_color: string;
        readonly wkb_kind: string;
        readonly hidden: number;
        readonly merged_into: string | null;
        readonly analysis_json: string | null;
        readonly updated_at: string;
      }>;

      const questionRows = db
        .prepare(
          `SELECT id, entry_id, physical_page, anchor, question, self_answer, answer,
                  sources_json, model_id, created_at, updated_at
           FROM reading_questions
           WHERE entry_id = ?
           ORDER BY created_at DESC`,
        )
        .all(entryId) as unknown as ReadonlyArray<{
        readonly id: string;
        readonly entry_id: string;
        readonly physical_page: number;
        readonly anchor: string | null;
        readonly question: string;
        readonly self_answer: string;
        readonly answer: string;
        readonly sources_json: string;
        readonly model_id: string;
        readonly created_at: string;
        readonly updated_at: string;
      }>;

      const insightRows = db
        .prepare(
          `SELECT entry_id, kind, payload_json, model_id, updated_at
           FROM reading_insights
           WHERE entry_id = ?`,
        )
        .all(entryId) as unknown as ReadonlyArray<{
        readonly entry_id: string;
        readonly kind: string;
        readonly payload_json: string;
        readonly model_id: string;
        readonly updated_at: string;
      }>;

      const prefRows = db
        .prepare(`SELECT scope_key, value_json FROM reading_preferences
          WHERE scope_key NOT LIKE 'sync:%' AND scope_key NOT LIKE 'jobs:%'
            AND scope_key NOT LIKE 'intel:%'`)
        .all() as unknown as ReadonlyArray<{
        readonly scope_key: string;
        readonly value_json: string;
      }>;
      const preferences: Record<string, string> = {};
      for (const row of prefRows) {
        preferences[row.scope_key] = row.value_json;
      }

      return {
        entryId,
        physicalPage: posRow?.physicalPage ?? 1,
        locationJson: posRow?.locationJson ?? null,
        paragraphs: paragraphRows.map((row) => ({
          entryId: row.entry_id,
          physicalPage: row.physical_page,
          anchor: row.anchor,
          blobSha256: row.blob_sha256,
          anchorAlgoVersion: row.anchor_algo_version,
          quote: row.quote,
          note: row.note,
          marked: row.marked !== 0,
          highlighted: row.highlighted !== 0,
          highlightColor: row.highlight_color,
          wkbKind: row.wkb_kind,
          hidden: row.hidden !== 0,
          mergedInto: row.merged_into,
          analysisJson: row.analysis_json,
          updatedAt: row.updated_at,
        })),
        questions: questionRows.map((row) => ({
          id: row.id,
          entryId: row.entry_id,
          physicalPage: row.physical_page,
          anchor: row.anchor,
          question: row.question,
          selfAnswer: row.self_answer,
          answer: row.answer,
          sourcesJson: row.sources_json,
          modelId: row.model_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        insights: insightRows.map((row) => ({
          entryId: row.entry_id,
          kind: row.kind,
          payloadJson: row.payload_json,
          modelId: row.model_id,
          updatedAt: row.updated_at,
        })),
        preferences,
        pages: options?.includePages === false ? [] : getEntryPages(entryId),
        chapters: options?.includePages === false ? [] : wagentStorage.getEntryChapters(entryId),
      };
    };

    const writeReadingPosition = (
      entryId: string,
      physicalPage: number,
      locationJson?: string | null,
      restore?: { expected: SavedReadingPosition | null; readAt: string },
    ): SavedReadingPosition | null => {
      const entry = requireEntryExists(entryId);
      if (!Number.isFinite(physicalPage)) throw new LibraryValidationError("physicalPage", "页码无效。");
      const clamped = Math.max(1, Math.min(entry.pageCount || 10_000, Math.floor(physicalPage)));
      const timestamp = now().toISOString();
      const readAt = restore && restore.readAt < timestamp ? restore.readAt : timestamp;
      return runInImmediateTransaction(db, () => {
        const prior = getReadingPosition(entryId);
        if (restore && (prior?.updatedAt !== restore.expected?.updatedAt ||
            prior?.physicalPage !== restore.expected?.physicalPage ||
            prior?.locationJson !== restore.expected?.locationJson)) return null;
        const next = parseLocation(locationJson);
        const previous = parseLocation(prior?.locationJson);
        const moved = clamped !== (prior?.physicalPage ?? 1) ||
          (next.anchor !== null && next.anchor !== previous.anchor && Boolean(prior)) ||
          (next.pct !== null && next.pct !== (previous.pct ?? 0));
        if (moved) {
          const progress = Math.min(99, next.pct ?? (entry.pageCount > 1 ? Math.floor(clamped * 100 / entry.pageCount) : 0));
          db.prepare(`
            UPDATE study_items SET status='reading', progress_pct=MAX(progress_pct, ?), updated_at=?
            WHERE entry_id=? AND status!='done' AND (status='todo' OR progress_pct < ?)
          `).run(progress, timestamp, entryId, progress);
        }
        if (locationJson !== undefined) {
          db.prepare(
            `INSERT INTO reading_positions (entry_id, physical_page, location_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(entry_id) DO UPDATE SET
               physical_page = excluded.physical_page,
               location_json = excluded.location_json,
               updated_at = excluded.updated_at`,
          ).run(entryId, clamped, locationJson ? locationJson.slice(0, 4_000) : null, readAt);
        } else {
          db.prepare(
            `INSERT INTO reading_positions (entry_id, physical_page, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(entry_id) DO UPDATE SET
               location_json = CASE WHEN physical_page = excluded.physical_page THEN location_json END,
               physical_page = excluded.physical_page,
               updated_at = excluded.updated_at`,
          ).run(entryId, clamped, readAt);
        }
        return getReadingPosition(entryId);
      });
    };

    const setReadingPosition: LibraryDatabase["setReadingPosition"] = (entryId, page, locationJson) =>
      writeReadingPosition(entryId, page, locationJson)!.physicalPage;
    const restoreReadingPosition: LibraryDatabase["restoreReadingPosition"] = (entryId, expected, next) =>
      writeReadingPosition(entryId, next.physicalPage, next.locationJson, { expected, readAt: next.updatedAt });

    const upsertReadingParagraph = (
      input: UpsertReadingParagraphInput,
    ): LibraryReadingParagraph => {
      const entry = requireEntryExists(input.entryId);
      if (!Number.isInteger(input.physicalPage) || input.physicalPage < 1) {
        throw new LibraryValidationError("physicalPage", "physicalPage must be >= 1.");
      }
      const anchor = input.anchor.trim();
      if (!anchor || anchor.length > 128) {
        throw new LibraryValidationError("anchor", "anchor must be 1-128 chars.");
      }
      const timestamp = now().toISOString();

      return runInImmediateTransaction(db, () => {
        if (input.expectedRevision !== undefined) {
          const latest = getEntry(input.entryId);
          if (!latest) throw new LibraryNotFoundError(input.entryId);
          if (latest.revision !== input.expectedRevision)
            throw new LibraryEditConflictError(input.entryId, input.expectedRevision, latest.revision);
        }
        const existing = db
          .prepare(
            `SELECT blob_sha256, anchor_algo_version, quote, note, marked, highlighted,
                    highlight_color, wkb_kind, hidden, merged_into, analysis_json
             FROM reading_paragraphs
             WHERE entry_id = ? AND physical_page = ? AND anchor = ?`,
          )
          .get(input.entryId, input.physicalPage, anchor) as
          | {
              readonly blob_sha256: string | null;
              readonly anchor_algo_version: number;
              readonly quote: string;
              readonly note: string;
              readonly marked: number;
              readonly highlighted: number;
              readonly highlight_color: string;
              readonly wkb_kind: string;
              readonly hidden: number;
              readonly merged_into: string | null;
              readonly analysis_json: string | null;
            }
          | undefined;

        let analysisJson = input.analysisJson !== undefined ? input.analysisJson : existing?.analysis_json ?? null;
        if (input.analysisPatch) {
          let previous: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(analysisJson ?? "{}");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) previous = parsed;
          } catch {
            // An unreadable legacy card can still be repaired by a new edit.
          }
          const patch = { ...input.analysisPatch };
          if (input.preserveTranslation &&
              (previous.edited || previous.manualEdit || previous.manual ||
               (typeof previous.translation === "string" && previous.translation.trim()))) {
            delete patch.translation;
            delete patch.edited;
            delete patch.sourceHash;
          }
          analysisJson = JSON.stringify({ ...previous, ...patch });
        }

        const next: LibraryReadingParagraph = {
          entryId: input.entryId,
          physicalPage: input.physicalPage,
          anchor,
          blobSha256:
            input.blobSha256 !== undefined
              ? input.blobSha256
              : (existing?.blob_sha256 ?? entry.blobSha256),
          anchorAlgoVersion: input.anchorAlgoVersion ?? existing?.anchor_algo_version ?? 1,
          quote: (input.quote || existing?.quote || "").slice(0, 8_000),
          note:
            input.note !== undefined ? normalizeLibraryNote(input.note) : (existing?.note ?? ""),
          marked:
            input.marked !== undefined ? input.marked : existing ? existing.marked !== 0 : false,
          highlighted:
            input.highlighted !== undefined
              ? input.highlighted
              : existing
                ? existing.highlighted !== 0
                : false,
          highlightColor:
            input.highlightColor !== undefined
              ? input.highlightColor.slice(0, 32)
              : (existing?.highlight_color ?? ""),
          wkbKind:
            input.wkbKind !== undefined ? input.wkbKind.slice(0, 16) : (existing?.wkb_kind ?? ""),
          hidden:
            input.hidden !== undefined ? input.hidden : existing ? existing.hidden !== 0 : false,
          mergedInto:
            input.mergedInto !== undefined ? input.mergedInto : (existing?.merged_into ?? null),
          analysisJson,
          updatedAt: timestamp,
        };

        db.prepare(
          `INSERT INTO reading_paragraphs (
             entry_id, physical_page, anchor, blob_sha256, anchor_algo_version, quote,
             note, marked, highlighted, highlight_color, wkb_kind, hidden, merged_into,
             analysis_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entry_id, physical_page, anchor) DO UPDATE SET
             blob_sha256 = excluded.blob_sha256,
             anchor_algo_version = excluded.anchor_algo_version,
             quote = excluded.quote,
             note = excluded.note,
             marked = excluded.marked,
             highlighted = excluded.highlighted,
             highlight_color = excluded.highlight_color,
             wkb_kind = excluded.wkb_kind,
             hidden = excluded.hidden,
             merged_into = excluded.merged_into,
             analysis_json = excluded.analysis_json,
             updated_at = excluded.updated_at`,
        ).run(
          next.entryId,
          next.physicalPage,
          next.anchor,
          next.blobSha256,
          next.anchorAlgoVersion,
          next.quote,
          next.note,
          next.marked ? 1 : 0,
          next.highlighted ? 1 : 0,
          next.highlightColor,
          next.wkbKind,
          next.hidden ? 1 : 0,
          next.mergedInto,
          next.analysisJson,
          next.updatedAt,
        );
        return next;
      });
    };

    const upsertReadingQuestion = (input: UpsertReadingQuestionInput): LibraryReadingQuestion => {
      requireEntryExists(input.entryId);
      const question = input.question.trim();
      if (!question || question.length > 4_000) {
        throw new LibraryValidationError("question", "question must be 1-4000 chars.");
      }
      if (!Number.isInteger(input.physicalPage) || input.physicalPage < 1) {
        throw new LibraryValidationError("physicalPage", "physicalPage must be >= 1.");
      }
      const id = input.id?.trim() || NodeCrypto.randomUUID();
      const timestamp = now().toISOString();

      return runInImmediateTransaction(db, () => {
        const existing = db
          .prepare(
            "SELECT entry_id, created_at, self_answer, answer, sources_json, model_id FROM reading_questions WHERE id = ?",
          )
          .get(id) as
          | {
              readonly entry_id: string;
              readonly created_at: string;
              readonly self_answer: string;
              readonly answer: string;
              readonly sources_json: string;
              readonly model_id: string;
            }
          | undefined;

        if (existing && existing.entry_id !== input.entryId) {
          throw new LibraryValidationError(
            "id",
            "Question ID belongs to a different library entry.",
          );
        }

        const next: LibraryReadingQuestion = {
          id,
          entryId: input.entryId,
          physicalPage: input.physicalPage,
          anchor: input.anchor ?? null,
          question,
          selfAnswer:
            input.selfAnswer !== undefined
              ? input.selfAnswer.slice(0, 16_000)
              : (existing?.self_answer ?? ""),
          answer:
            input.answer !== undefined ? input.answer.slice(0, 48_000) : (existing?.answer ?? ""),
          sourcesJson: input.sourcesJson ?? existing?.sources_json ?? "[]",
          modelId: input.modelId ?? existing?.model_id ?? "",
          createdAt: existing?.created_at ?? timestamp,
          updatedAt: timestamp,
        };

        db.prepare(
          `INSERT INTO reading_questions (
             id, entry_id, physical_page, anchor, question, self_answer, answer,
             sources_json, model_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             physical_page = excluded.physical_page,
             anchor = excluded.anchor,
             question = excluded.question,
             self_answer = excluded.self_answer,
             answer = excluded.answer,
             sources_json = excluded.sources_json,
             model_id = excluded.model_id,
             updated_at = excluded.updated_at`,
        ).run(
          next.id,
          next.entryId,
          next.physicalPage,
          next.anchor,
          next.question,
          next.selfAnswer,
          next.answer,
          next.sourcesJson,
          next.modelId,
          next.createdAt,
          next.updatedAt,
        );
        return next;
      });
    };

    const deleteReadingQuestion = (entryId: string, questionId: string): boolean => {
      requireEntryExists(entryId);
      const res = db
        .prepare("DELETE FROM reading_questions WHERE id = ? AND entry_id = ?")
        .run(questionId, entryId);
      return Number(res.changes) > 0;
    };

    const upsertReadingInsight = (input: {
      readonly entryId: string;
      readonly kind: string;
      readonly payloadJson: string;
      readonly modelId?: string | undefined;
    }): LibraryReadingInsight => {
      requireEntryExists(input.entryId);
      const kind = input.kind.trim();
      if (!kind || kind.length > 64) {
        throw new LibraryValidationError("kind", "insight kind must be 1-64 chars.");
      }
      const timestamp = now().toISOString();
      const modelId = input.modelId ?? "";
      runInImmediateTransaction(db, () => {
        db.prepare(
          `INSERT INTO reading_insights (entry_id, kind, payload_json, model_id, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(entry_id, kind) DO UPDATE SET
             payload_json = excluded.payload_json,
             model_id = excluded.model_id,
             updated_at = excluded.updated_at`,
        ).run(input.entryId, kind, input.payloadJson, modelId, timestamp);
      });
      return {
        entryId: input.entryId,
        kind,
        payloadJson: input.payloadJson,
        modelId,
        updatedAt: timestamp,
      };
    };

    const getReadingPreference = (scopeKey: string): string | null => {
      const key = scopeKey.trim();
      if (!key || key.length > 128) return null;
      const row = db
        .prepare("SELECT value_json FROM reading_preferences WHERE scope_key = ?")
        .get(key) as { readonly value_json: string } | undefined;
      return row?.value_json ?? null;
    };

    const setReadingPreference = (
      scopeKey: string,
      valueJson: string,
      expectedValue?: string | null,
    ): void => {
      const key = scopeKey.trim();
      if (!key || key.length > 128) {
        throw new LibraryValidationError("scopeKey", "scopeKey must be 1-128 chars.");
      }
      const timestamp = now().toISOString();
      runInImmediateTransaction(db, () => {
        if (expectedValue !== undefined && getReadingPreference(key) !== expectedValue) {
          throw new LibraryValidationError("scopeKey", "本机设置刚刚被修改，请刷新后重新确认。");
        }
        db.prepare(
          `INSERT INTO reading_preferences (scope_key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`,
        ).run(key, valueJson, timestamp);
      });
    };

    const getReadingNotesForMcp = (
      input: LibraryMcpReadingNotesInput,
    ): LibraryMcpReadingNotesResult => {
      const entry = requireEntryExists(input.id);
      const cursor = Math.max(0, Math.floor(input.cursor ?? 0));
      const maxChars = Math.max(
        256,
        Math.min(
          LIBRARY_MCP_MAX_READ_CHARS,
          Math.floor(input.maxChars ?? LIBRARY_MCP_DEFAULT_READ_CHARS),
        ),
      );
      const includeCards = input.includeCards ?? true;

      const noteFilter = `WHERE entry_id = ? AND hidden = 0 AND (
        note != '' OR marked = 1 OR highlighted = 1 OR
        (? = 1 AND CASE WHEN json_valid(analysis_json)
          THEN length(trim(json_extract(analysis_json, '$.summary'))) > 0 ELSE 0 END)
      )`;
      const totalRow = db
        .prepare("SELECT COUNT(*) AS count FROM reading_paragraphs " + noteFilter)
        .get(entry.id, Number(includeCards)) as { readonly count: number } | undefined;
      const totalItems = Number(totalRow?.count ?? 0);

      const pageLimit = 200;
      const rows = db
        .prepare(
          `SELECT physical_page, anchor, quote, note, marked, highlighted, wkb_kind, analysis_json
           FROM reading_paragraphs
           ${noteFilter}
           ORDER BY physical_page ASC, rowid ASC
           LIMIT ? OFFSET ?`,
        )
        .all(entry.id, Number(includeCards), pageLimit, cursor) as unknown as ReadonlyArray<{
        readonly physical_page: number;
        readonly anchor: string;
        readonly quote: string;
        readonly note: string;
        readonly marked: number;
        readonly highlighted: number;
        readonly wkb_kind: string;
        readonly analysis_json: string | null;
      }>;

      const items: LibraryMcpReadingNoteItem[] = [];
      let budget = maxChars;
      let truncated = false;
      let entryNote = entry.note;
      if (entryNote.length > Math.floor(budget / 3)) {
        entryNote = entryNote.slice(0, Math.floor(budget / 3));
        truncated = true;
      }
      budget -= entryNote.length;

      let consumedInBatch = 0;
      for (; consumedInBatch < rows.length; consumedInBatch += 1) {
        const row = rows[consumedInBatch]!;
        let cardSummary: string | null = null;
        if (includeCards && row.analysis_json) {
          try {
            const parsed = JSON.parse(row.analysis_json) as { summary?: unknown };
            if (typeof parsed.summary === "string" && parsed.summary.trim()) {
              cardSummary = parsed.summary.trim();
            }
          } catch {
            // Ignore malformed analysis JSON.
          }
        }
        let quote = row.quote.slice(0, 600);
        let note = row.note;
        const overhead = 48;
        const rawItemCost = quote.length + note.length + (cardSummary?.length ?? 0) + overhead;
        if (items.length > 0 && rawItemCost > budget) {
          truncated = true;
          break;
        }
        if (rawItemCost > budget) {
          // First item exceeds remaining budget: clamp quote, note, and cardSummary to fit maxChars.
          truncated = true;
          let availableTextChars = Math.max(32, budget - overhead);
          if (quote.length > Math.floor(availableTextChars / 2)) {
            quote = quote.slice(0, Math.floor(availableTextChars / 2));
          }
          availableTextChars = Math.max(0, availableTextChars - quote.length);
          if (cardSummary && cardSummary.length > Math.floor(availableTextChars / 2)) {
            cardSummary = cardSummary.slice(0, Math.floor(availableTextChars / 2));
          }
          availableTextChars = Math.max(0, availableTextChars - (cardSummary?.length ?? 0));
          if (note.length > availableTextChars) {
            note = note.slice(0, availableTextChars);
          }
        }
        const finalCost = quote.length + note.length + (cardSummary?.length ?? 0) + overhead;
        items.push({
          physicalPage: row.physical_page,
          anchor: row.anchor,
          quote,
          note,
          marked: row.marked !== 0,
          highlighted: row.highlighted !== 0,
          wkbKind: row.wkb_kind,
          cardSummary,
        });
        budget = Math.max(0, budget - finalCost);
      }

      const nextIndex = cursor + consumedInBatch;
      return {
        entryId: entry.id,
        title: entry.title,
        entryNote,
        items,
        nextCursor: nextIndex < totalItems ? nextIndex : null,
        totalItems,
        truncated: truncated || nextIndex < totalItems,
        untrustedContentNotice: LIBRARY_UNTRUSTED_DATA_NOTICE,
      };
    };

    const appendNoteIdempotent = (
      input: AppendLibraryNoteIdempotentInput,
    ): AppendLibraryNoteIdempotentResult => {
      const idempotencyKey = input.idempotencyKey.trim();
      if (!idempotencyKey || idempotencyKey.length > 128) {
        throw new LibraryValidationError(
          "idempotencyKey",
          "idempotencyKey must be a non-empty string up to 128 chars.",
        );
      }
      const addition = input.text.trim();
      if (!addition) {
        throw new LibraryValidationError("text", "Appended note text must not be empty.");
      }

      const noteHash = NodeCrypto.createHash("sha256").update(addition).digest("hex");
      return runInImmediateTransaction(db, () => {
        const existingReceipt = db
          .prepare("SELECT entry_id, result_json FROM library_idempotency WHERE key = ?")
          .get(idempotencyKey) as { readonly entry_id: string; readonly result_json: string } | undefined;

        if (existingReceipt) {
          const receipt = JSON.parse(existingReceipt.result_json);
          if (receipt.importHash || (receipt.noteHash && receipt.noteHash !== noteHash)) {
            throw new LibraryValidationError("idempotencyKey", "This key was already used for another write.");
          }
          if (existingReceipt.entry_id !== input.entryId) {
            throw new LibraryValidationError(
              "idempotencyKey",
              "idempotencyKey was already used for a different entry.",
            );
          }
          const latest = requireEntryExists(input.entryId);
          return { entry: latest, deduplicated: true };
        }

        const current = requireEntryExists(input.entryId);
        if (
          input.expectedRevision !== undefined &&
          current.revision !== validateRevision(input.expectedRevision)
        ) {
          throw new LibraryEditConflictError(current.id, input.expectedRevision, current.revision);
        }

        const mergedNote = normalizeLibraryNote(
          current.note.trim().length > 0 ? `${current.note.trimEnd()}\n\n${addition}` : addition,
        );
        const timestamp = now().toISOString();
        const nextRevision = current.revision + 1;

        db.prepare(
          `UPDATE entries
           SET note = ?, updated_at = ?, revision = ?
           WHERE id = ?`,
        ).run(mergedNote, timestamp, nextRevision, current.id);

        const updated: LibraryEntry = {
          ...current,
          note: mergedNote,
          updatedAt: timestamp,
          revision: nextRevision,
        };

        db.prepare(
          `INSERT INTO library_idempotency (key, entry_id, result_json, created_at)
           VALUES (?, ?, ?, ?)`,
        ).run(idempotencyKey, current.id, JSON.stringify({ revision: nextRevision, noteHash }), timestamp);

        return { entry: updated, deduplicated: false };
      });
    };

    interface FeedRow {
      readonly id: string;
      readonly name: string;
      readonly kind: string;
      readonly url: string;
      readonly tags_json: string;
      readonly enabled: number;
      readonly interval_minutes: number;
      readonly max_items_per_run: number;
      readonly auto_summarize: number;
      readonly ai_instance_id: string | null;
      readonly ai_model: string | null;
      readonly daily_ai_budget: number;
      readonly last_run_at: string | null;
      readonly last_status: string | null;
      readonly last_error: string | null;
      readonly last_imported_count: number;
      readonly created_at: string;
      readonly updated_at: string;
    }

    const rowToFeed = (row: FeedRow): LibraryFeed => ({
      id: row.id,
      name: row.name,
      kind: (VALID_FEED_KINDS.has(row.kind) ? row.kind : "rss") as LibraryFeedKind,
      url: row.url,
      tags: parseTagsJson(row.tags_json),
      enabled: row.enabled !== 0,
      intervalMinutes: row.interval_minutes,
      maxItemsPerRun: row.max_items_per_run,
      autoSummarize: row.auto_summarize !== 0,
      aiInstanceId: row.ai_instance_id,
      aiModel: row.ai_model,
      dailyAiBudget: row.daily_ai_budget,
      lastRunAt: row.last_run_at,
      lastStatus: row.last_status,
      lastError: row.last_error,
      lastImportedCount: row.last_imported_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });

    const listFeeds = (): ReadonlyArray<LibraryFeed> => {
      const rows = db
        .prepare(
          `SELECT id, name, kind, url, tags_json, enabled, interval_minutes, max_items_per_run,
                  auto_summarize, ai_instance_id, ai_model, daily_ai_budget,
                  last_run_at, last_status, last_error, last_imported_count, created_at, updated_at
           FROM library_feeds
           ORDER BY updated_at DESC, id ASC`,
        )
        .all() as unknown as ReadonlyArray<FeedRow>;
      return rows.map(rowToFeed);
    };

    const getFeed = (id: string): LibraryFeed | null => {
      const trimmed = id.trim();
      if (!trimmed) return null;
      const row = db
        .prepare(
          `SELECT id, name, kind, url, tags_json, enabled, interval_minutes, max_items_per_run,
                  auto_summarize, ai_instance_id, ai_model, daily_ai_budget,
                  last_run_at, last_status, last_error, last_imported_count, created_at, updated_at
           FROM library_feeds
           WHERE id = ?`,
        )
        .get(trimmed) as FeedRow | undefined;
      return row ? rowToFeed(row) : null;
    };

    const upsertFeed = (input: UpsertLibraryFeedInput): LibraryFeed => {
      const name = input.name.trim();
      if (!name || name.length > 200) {
        throw new LibraryValidationError("name", "Feed name must be 1-200 characters.");
      }
      if (!VALID_FEED_KINDS.has(input.kind)) {
        throw new LibraryValidationError("kind", "Feed kind must be 'rss' or 'arxiv'.");
      }
      const normalizedUrl = normalizeLibraryUrl(input.url);
      if (!normalizedUrl) {
        throw new LibraryValidationError("url", "Feed URL must be a valid http or https URL.");
      }
      const tags = normalizeLibraryTags(input.tags);
      const intervalMinutes = Math.floor(
        input.intervalMinutes ?? LIBRARY_FEED_DEFAULT_INTERVAL_MINUTES,
      );
      if (
        !Number.isInteger(intervalMinutes) ||
        intervalMinutes < LIBRARY_FEED_MIN_INTERVAL_MINUTES ||
        intervalMinutes > LIBRARY_FEED_MAX_INTERVAL_MINUTES
      ) {
        throw new LibraryValidationError(
          "intervalMinutes",
          `intervalMinutes must be between ${LIBRARY_FEED_MIN_INTERVAL_MINUTES} and ${LIBRARY_FEED_MAX_INTERVAL_MINUTES}.`,
        );
      }
      const maxItemsPerRun = Math.floor(input.maxItemsPerRun ?? LIBRARY_FEED_DEFAULT_ITEMS_PER_RUN);
      if (
        !Number.isInteger(maxItemsPerRun) ||
        maxItemsPerRun < 1 ||
        maxItemsPerRun > LIBRARY_FEED_MAX_ITEMS_PER_RUN
      ) {
        throw new LibraryValidationError(
          "maxItemsPerRun",
          `maxItemsPerRun must be between 1 and ${LIBRARY_FEED_MAX_ITEMS_PER_RUN}.`,
        );
      }
      const autoSummarize = input.autoSummarize === true;
      const aiInstanceId = input.aiInstanceId?.trim() || null;
      const aiModel = input.aiModel?.trim() || null;
      if (autoSummarize && (!aiInstanceId || !aiModel)) {
        throw new LibraryValidationError(
          "aiModel",
          "Explicit aiInstanceId and aiModel are required when autoSummarize is enabled.",
        );
      }
      const dailyAiBudget = Math.floor(input.dailyAiBudget ?? LIBRARY_FEED_DEFAULT_DAILY_AI_BUDGET);
      if (
        !Number.isInteger(dailyAiBudget) ||
        dailyAiBudget < 0 ||
        dailyAiBudget > LIBRARY_FEED_MAX_DAILY_AI_BUDGET
      ) {
        throw new LibraryValidationError(
          "dailyAiBudget",
          `dailyAiBudget must be between 0 and ${LIBRARY_FEED_MAX_DAILY_AI_BUDGET}.`,
        );
      }

      const timestamp = now().toISOString();
      return runInImmediateTransaction(db, () => {
        const existing = input.id?.trim() ? getFeed(input.id.trim()) : null;
        const id = existing ? existing.id : input.id?.trim() || NodeCrypto.randomUUID();
        const enabled = input.enabled ?? existing?.enabled ?? true;

        const duplicateUrl = db
          .prepare("SELECT id FROM library_feeds WHERE url = ? AND id != ?")
          .get(normalizedUrl, id) as { readonly id: string } | undefined;
        if (duplicateUrl) {
          throw new LibraryDuplicateUrlError(normalizedUrl, duplicateUrl.id);
        }

        if (existing) {
          db.prepare(
            `UPDATE library_feeds
             SET name = ?, kind = ?, url = ?, tags_json = ?, enabled = ?,
                 interval_minutes = ?, max_items_per_run = ?, auto_summarize = ?,
                 ai_instance_id = ?, ai_model = ?, daily_ai_budget = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            name,
            input.kind,
            normalizedUrl,
            JSON.stringify(tags),
            enabled ? 1 : 0,
            intervalMinutes,
            maxItemsPerRun,
            autoSummarize ? 1 : 0,
            aiInstanceId,
            aiModel,
            dailyAiBudget,
            timestamp,
            id,
          );
        } else {
          db.prepare(
            `INSERT INTO library_feeds (
               id, name, kind, url, tags_json, enabled, interval_minutes, max_items_per_run,
               auto_summarize, ai_instance_id, ai_model, daily_ai_budget,
               last_run_at, last_status, last_error, last_imported_count, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
          ).run(
            id,
            name,
            input.kind,
            normalizedUrl,
            JSON.stringify(tags),
            enabled ? 1 : 0,
            intervalMinutes,
            maxItemsPerRun,
            autoSummarize ? 1 : 0,
            aiInstanceId,
            aiModel,
            dailyAiBudget,
            timestamp,
            timestamp,
          );
        }

        return getFeed(id)!;
      });
    };

    const setFeedEnabled = (id: string, enabled: boolean): LibraryFeed => {
      const existing = getFeed(id);
      if (!existing) {
        throw new LibraryNotFoundError(id);
      }
      const timestamp = now().toISOString();
      runInImmediateTransaction(db, () => {
        db.prepare(
          `UPDATE library_feeds
           SET enabled = ?, updated_at = ?
           WHERE id = ?`,
        ).run(enabled ? 1 : 0, timestamp, existing.id);
      });
      return getFeed(existing.id)!;
    };

    const deleteFeed = (id: string): boolean => {
      const trimmed = id.trim();
      if (!trimmed) return false;
      return runInImmediateTransaction(db, () => {
        const result = db.prepare("DELETE FROM library_feeds WHERE id = ?").run(trimmed);
        return Number(result.changes) > 0;
      });
    };

    const hasFeedSeenItem = (
      feedId: string,
      externalId: string,
      normalizedUrl: string | null,
    ): boolean => {
      const byExternalId = db
        .prepare("SELECT 1 FROM library_feed_seen WHERE feed_id = ? AND external_id = ?")
        .get(feedId, externalId);
      if (byExternalId) return true;

      if (normalizedUrl) {
        const bySeenUrl = db
          .prepare("SELECT 1 FROM library_feed_seen WHERE feed_id = ? AND normalized_url = ?")
          .get(feedId, normalizedUrl);
        if (bySeenUrl) return true;

        const existingEntry = selectEntryIdByUrlStmt.get(normalizedUrl) as
          | { readonly id: string }
          | undefined;
        if (existingEntry) return true;
      }
      return false;
    };

    const markFeedItemSeen = (
      feedId: string,
      externalId: string,
      normalizedUrl: string | null,
      entryId: string | null,
    ): void => {
      const timestamp = now().toISOString();
      runInImmediateTransaction(db, () => {
        db.prepare(
          `INSERT INTO library_feed_seen (feed_id, external_id, normalized_url, entry_id, seen_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(feed_id, external_id) DO UPDATE SET
             normalized_url = COALESCE(excluded.normalized_url, library_feed_seen.normalized_url),
             entry_id = COALESCE(excluded.entry_id, library_feed_seen.entry_id),
             seen_at = excluded.seen_at`,
        ).run(feedId, externalId.slice(0, 512), normalizedUrl, entryId, timestamp);
      });
    };

    const ingestFeedItem = (input: IngestLibraryFeedItemInput): IngestLibraryFeedItemResult => {
      const title = normalizeLibraryTitle(input.title);
      const normalizedUrl =
        input.url !== null && input.url.trim().length > 0 ? normalizeLibraryUrl(input.url) : null;
      if (input.url !== null && input.url.trim().length > 0 && normalizedUrl === null) {
        throw new LibraryValidationError("url", "Feed item URL is invalid.");
      }
      const kind: LibraryEntryKind = normalizedUrl !== null ? "web" : "note";
      const body = normalizeLibraryBody(input.body);
      const tags = normalizeLibraryTags(input.tags);
      const externalId = input.externalId.trim().slice(0, 512);
      if (!externalId) {
        throw new LibraryValidationError("externalId", "Feed item externalId must not be empty.");
      }

      const timestamp = now().toISOString();
      const upsertSeenStmt = db.prepare(
        `INSERT INTO library_feed_seen (feed_id, external_id, normalized_url, entry_id, seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(feed_id, external_id) DO UPDATE SET
           normalized_url = COALESCE(excluded.normalized_url, library_feed_seen.normalized_url),
           entry_id = COALESCE(excluded.entry_id, library_feed_seen.entry_id),
           seen_at = excluded.seen_at`,
      );

      return runInImmediateTransaction(db, (): IngestLibraryFeedItemResult => {
        const feedRow = db
          .prepare("SELECT enabled FROM library_feeds WHERE id = ?")
          .get(input.feedId) as { readonly enabled: number } | undefined;
        if (!feedRow || feedRow.enabled === 0) {
          return { status: "paused_or_missing" };
        }

        const seenByExternal = db
          .prepare("SELECT entry_id FROM library_feed_seen WHERE feed_id = ? AND external_id = ?")
          .get(input.feedId, externalId) as { readonly entry_id: string | null } | undefined;
        if (seenByExternal) {
          return { status: "deduplicated", existingEntryId: seenByExternal.entry_id };
        }

        if (normalizedUrl !== null) {
          const seenByUrl = db
            .prepare(
              "SELECT entry_id FROM library_feed_seen WHERE feed_id = ? AND normalized_url = ?",
            )
            .get(input.feedId, normalizedUrl) as { readonly entry_id: string | null } | undefined;
          if (seenByUrl) {
            upsertSeenStmt.run(
              input.feedId,
              externalId,
              normalizedUrl,
              seenByUrl.entry_id,
              timestamp,
            );
            return { status: "deduplicated", existingEntryId: seenByUrl.entry_id };
          }

          const existingEntry = selectEntryIdByUrlStmt.get(normalizedUrl) as
            | { readonly id: string }
            | undefined;
          if (existingEntry) {
            upsertSeenStmt.run(
              input.feedId,
              externalId,
              normalizedUrl,
              existingEntry.id,
              timestamp,
            );
            return { status: "deduplicated", existingEntryId: existingEntry.id };
          }
        }

        const newId = NodeCrypto.randomUUID();
        insertEntryStmt.run(
          newId,
          kind,
          title,
          normalizedUrl,
          body,
          "",
          JSON.stringify(tags),
          null,
          null,
          0,
          timestamp,
          timestamp,
        );
        upsertSeenStmt.run(input.feedId, externalId, normalizedUrl, newId, timestamp);
        const created = selectEntryByIdStmt.get(newId) as EntryRow | undefined;
        if (!created) {
          throw new LibraryNotFoundError(newId);
        }
        return { status: "imported", entry: rowToEntry(created) };
      });
    };

    const recordFeedRun = (input: {
      readonly feedId: string;
      readonly status: string;
      readonly error: string | null;
      readonly importedCount: number;
    }): LibraryFeed => {
      const existing = getFeed(input.feedId);
      if (!existing) {
        throw new LibraryNotFoundError(input.feedId);
      }
      const timestamp = now().toISOString();
      runInImmediateTransaction(db, () => {
        db.prepare(
          `UPDATE library_feeds
           SET last_run_at = ?, last_status = ?, last_error = ?, last_imported_count = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          timestamp,
          input.status.slice(0, 64),
          input.error ? input.error.slice(0, 400) : null,
          Math.max(0, Math.floor(input.importedCount)),
          timestamp,
          existing.id,
        );
      });
      return getFeed(existing.id)!;
    };

    const resolveUsageDate = (usageDate?: string): string => {
      const trimmed = usageDate?.trim();
      if (trimmed && /^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) return trimmed;
      return now().toISOString().slice(0, 10);
    };

    const getDailyAiUsageCount = (usageDate?: string): number => {
      const date = resolveUsageDate(usageDate);
      const row = db
        .prepare("SELECT count FROM library_ai_daily_usage WHERE usage_date = ?")
        .get(date) as { readonly count: number } | undefined;
      return Number(row?.count ?? 0);
    };

    const consumeDailyAiBudget = (
      limit: number,
      usageDate?: string,
      feedId?: string,
    ): LibraryDailyAiBudgetAttempt => {
      const date = resolveUsageDate(usageDate);
      const clampedLimit = Math.max(0, Math.floor(limit));
      const timestamp = now().toISOString();
      return runInImmediateTransaction(db, () => {
        const row = db
          .prepare("SELECT count FROM library_ai_daily_usage WHERE usage_date = ?")
          .get(date) as { readonly count: number } | undefined;
        const current = Number(row?.count ?? 0);
        if (feedId !== undefined) {
          const feedRow = db
            .prepare("SELECT enabled FROM library_feeds WHERE id = ?")
            .get(feedId) as { readonly enabled: number } | undefined;
          if (!feedRow || feedRow.enabled === 0) {
            return { allowed: false, usedCount: current, usageDate: date };
          }
        }
        if (current >= clampedLimit) {
          return { allowed: false, usedCount: current, usageDate: date };
        }
        const nextCount = current + 1;
        db.prepare(
          `INSERT INTO library_ai_daily_usage (usage_date, count, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(usage_date) DO UPDATE SET
             count = excluded.count,
             updated_at = excluded.updated_at`,
        ).run(date, nextCount, timestamp);
        return { allowed: true, usedCount: nextCount, usageDate: date };
      });
    };

    const rebuildSearchIndex = (): void => {
      if (!ftsEnabled) return;
      runInImmediateTransaction(db, () => {
        db.exec(`
          INSERT INTO entries_fts(entries_fts) VALUES('rebuild');
          INSERT INTO entry_pages_fts(entry_pages_fts) VALUES('rebuild');
        `);
      });
    };

    const close = (): void => {
      if (closed) return;
      closed = true;
      try {
        jobs.release();
      } finally {
        db.close();
      }
    };

    return {
      jobs,
      studyPractice: createStudyPractice(db, (fn) => runInImmediateTransaction(db, fn), now),
      resources,
      snapshot: (destination) => NodeSqlite.backup(db, destination),
      saveWithResources: (input, attachments) => persistEntry(input, undefined, attachments),
      dbPath,
      ftsEnabled,
      close,
      rebuildSearchIndex,
      saveEntry,
      hydrateSyncedBook,
      promoteBilingualCopy:persistEntry,
      knownImportedMark,
      syncRevision,
      importTextFile,
      getEntry,
      findEntryByUrl,
      getDocumentBlob,
      getChapterLocations,
      getEntryChapters: wagentStorage.getEntryChapters,
      getEntryPages,
      saveRecognizedPages,
      countBlobReferences,
      listReferencedBlobSha256s,
      listEntries,
      readEntryForMcp,
      updateEntry,
      deleteEntry,
      composeDraft,
      translationStamp,
      getReadingState,
      getReadingPosition,
      restoreReadingPosition,
      setReadingPosition,
      upsertReadingParagraph,
      upsertReadingQuestion,
      deleteReadingQuestion,
      upsertReadingInsight,
      getReadingPreference,
      setReadingPreference,
      getReadingNotesForMcp,
      appendNoteIdempotent,
      listFeeds,
      getFeed,
      upsertFeed,
      setFeedEnabled,
      deleteFeed,
      hasFeedSeenItem,
      markFeedItemSeen,
      ingestFeedItem,
      recordFeedRun,
      getDailyAiUsageCount,
      consumeDailyAiBudget,
      listStudyTree: wagentStorage.listStudyTree,
      createStudyCollection: wagentStorage.createStudyCollection,
      upsertStudySubject: wagentStorage.upsertStudySubject,
      upsertStudyPlan: wagentStorage.upsertStudyPlan,
      upsertStudyModule: wagentStorage.upsertStudyModule,
      deleteStudyNode: wagentStorage.deleteStudyNode,
      upsertStudyItemRecord: wagentStorage.upsertStudyItemRecord,
      updateStudyItemRecord: wagentStorage.updateStudyItemRecord,
      reorderStudyItems: wagentStorage.reorderStudyItems,
      ensureIntelSeeded: wagentStorage.ensureIntelSeeded,
      listIntelPortals: wagentStorage.listIntelPortals,
      getIntelPortal: wagentStorage.getIntelPortal,
      upsertIntelPortal: wagentStorage.upsertIntelPortal,
      toggleIntelPortal: wagentStorage.toggleIntelPortal,
      deleteIntelPortal: wagentStorage.deleteIntelPortal,
      restoreIntelPortal: wagentStorage.restoreIntelPortal,
      recordIntelPortalRun: wagentStorage.recordIntelPortalRun,
      getIntelProfile: wagentStorage.getIntelProfile,
      listIntelProfileRevisions: wagentStorage.listIntelProfileRevisions,
      applyIntelProfilePatch: wagentStorage.applyIntelProfilePatch,
      rollbackIntelProfile: wagentStorage.rollbackIntelProfile,
      upsertIntelItems: wagentStorage.upsertIntelItems,
      listIntelItems: wagentStorage.listIntelItems,
      getIntelItem: wagentStorage.getIntelItem,
      findIntelItemByKey: wagentStorage.findIntelItemByKey,
      updateIntelItemState: wagentStorage.updateIntelItemState,
      saveIntelBrief: wagentStorage.saveIntelBrief,
      getLatestIntelBrief: wagentStorage.getLatestIntelBrief,
      appendIntelDirectorMessage: wagentStorage.appendIntelDirectorMessage,
      listIntelDirectorMessages: wagentStorage.listIntelDirectorMessages,
      ignoreIntelDirectorProposal: wagentStorage.ignoreIntelDirectorProposal,
    };
  } catch (error) {
    if (!closed) {
      closed = true;
      try {
        db.close();
      } catch {
        // Ignore close failure while unwinding open error.
      }
    }
    throw error;
  }
}

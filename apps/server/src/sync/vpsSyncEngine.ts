import { publishDaily, importDaily } from "../intel/dailyEdition.ts";
import { paperSource, reviewRevision, visualReviewStatus } from "../../../../packages/research-library/src/paperDigest.ts";
import { confirmResult, unconfirmed, type Hold } from "./coordination/holds.ts";
import {
  DesktopCoordinator,
  canCoordinate,
  type CoordinationEngines,
  type CoordinationState,
} from "./coordination/worker.ts";
import { containsCredentialLink } from "./publicLinks.ts";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { focusReason, visibleBrief, sources } from "../../../../packages/research-library/src/intake.ts";
import { createHash, randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  advancesLocation,
  deliveryOption,
  deliveryPayload,
  fileDigestMatches,
  sameRemoteBook,
  sharedBook,
  type SharedBook,
} from "./readingHandoff.ts";
import { bookChunks, BookDownloadError } from "./bookDownload.ts";
import { MAX_EPUB_BYTES, MAX_PDF_BYTES } from "../reading/uploadLimits.ts";
import { RelayConfigurationError } from "./relayTransport.ts";
import { proxyAwareFetch, type FetchLike } from "@wagent/model-router";
import {
  LIBRARY_MAX_BODY_CHARS,
  LibraryValidationError,
  normalizeLibraryUrl,
  type IntelCategory,
  type IntelItemRecord,
  type LibraryEntry,
  type SaveLibraryEntryInput,
  type LibraryReadingParagraph,
  type UpsertIntelItemRecordInput,
} from "@wagent/research-library";
import {
  cleanupStagedBlob,
  extractEpubFromFile,
  extractPdfPagesFromFile,
  publishStagedEpubBlob,
  publishStagedPdfBlob,
  resolveBlobPath,
  resolveEpubBlobPath,
  stageEpubBlobFromStream,
  stagePdfBlobFromStream,
  type LibraryDatabase,
} from "@wagent/research-library/server";

import {
  extractStoredTranslation,
  boundPageTranslation,
  legacyPageCopies,
  resolveReadingBlocks,
  parseGlossaryText,
  splitEntryIntoParagraphBlocks,
} from "../reading/readingEngine.ts";

export type VpsSyncMode = "push_and_pull" | "pull_only" | "push_only";
export type VpsDeviceRole = "desktop" | "mobile";

export interface VpsSyncConfig {
  // Rotation isolates the server-side bindings of a replaced destination.
  // Existing libraries keep the original scope until the first switch.
  readonly connectionId?: string | undefined;
  readonly enabled: boolean;
  readonly vpsUrl: string;
  readonly deviceToken: string;
  readonly workerId: string;
  readonly syncMode: VpsSyncMode;
  readonly syncIntel: boolean;
  readonly sourceMode: "local" | "publish" | "follow";
  readonly coordinateIntel: boolean;
  readonly coordinationLimit: number;
  readonly syncLibrary: boolean;
  readonly syncOriginals: boolean;
  readonly syncNotes: boolean;
  readonly syncProgress: boolean;
  readonly wkbMcpUrl: string;
  readonly pollIntervalMs: number;
}

export interface VpsSyncConfigSummary {
  readonly connectionId?: string | undefined;
  readonly enabled: boolean;
  readonly vpsUrl: string;
  readonly hasDeviceToken: boolean;
  readonly workerId: string;
  readonly syncMode: VpsSyncMode;
  readonly syncIntel: boolean;
  readonly sourceMode: "local" | "publish" | "follow";
  readonly coordinateIntel: boolean;
  readonly coordinationLimit: number;
  readonly syncLibrary: boolean;
  readonly syncOriginals: boolean;
  readonly syncNotes: boolean;
  readonly syncProgress: boolean;
  readonly wkbMcpUrl: string;
  readonly pollIntervalMs: number;
}

export type SyncPhase = "connecting" | "intel" | "library" | "bilingual";
export interface DesktopPairing {
  readonly session: string;
  readonly vpsUrl: string;
  readonly workerId: string;
  readonly code: string;
}

export interface SyncTransfer {
  readonly action: "upload" | "download" | "check" | "translations";
  readonly index: number;
  readonly total: number;
  readonly percent?: number;
}

export interface VpsSyncStatus {
  readonly transfer?: SyncTransfer;
  readonly focusConflict?: FocusConflict;
  readonly coordination?: CoordinationState;
  readonly pairing?: DesktopPairing;
  readonly phase: SyncPhase | null;
  readonly lastSuccessAt: string | null;
  readonly config: VpsSyncConfigSummary;
  readonly connected: boolean;
  readonly deviceRole: VpsDeviceRole | null;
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
  readonly role: VpsDeviceRole;
  readonly userAgent: string;
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
}

export interface VpsSyncRunResult {
  readonly ok: boolean;
  readonly intelPushed: number;
  readonly intelPulled: number;
  readonly libraryPulled: number;
  readonly notesPulled: number;
  readonly positionsPulled: number;
  readonly positionsPushed: number;
  readonly bilingualPushed: number;
  readonly bilingualPulled: number;
  readonly originalsPushed: number;
  readonly notesPushed: number;
  readonly warnings: readonly string[];
  readonly status: VpsSyncStatus;
}

export interface VpsSyncTestResult {
  readonly ok: boolean;
  readonly reachable: boolean;
  readonly authenticated: boolean;
  readonly deviceRole: VpsDeviceRole | null;
  readonly remoteIntelItemCount: number;
  readonly remoteSourceCount: number;
  readonly message: string;
}

const initialConnection = "initial";
function defaultConfig(): VpsSyncConfig {
  return {
    connectionId: initialConnection,
    enabled: false,
    vpsUrl: "",
    deviceToken: "",
    workerId: "wagent-desktop",
    syncMode: "push_and_pull",
    syncIntel: true,
    sourceMode: "local",
    coordinateIntel: false,
    coordinationLimit: 3,
    syncLibrary: true,
    syncOriginals: false,
    syncNotes: false,
    syncProgress: false,
    wkbMcpUrl: "",
    pollIntervalMs: 30_000,
  };
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
    return parsed.toString().replace(/\/+$/u, "");
  } catch {
    return "";
  }
}

function normalizeLookupUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password || !["https:", "http:"].includes(u.protocol)) return "";
    u.hash = "";
    const p = u.pathname.replace(/\/+$/u, "") || "/";
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${p}${u.search}`;
  } catch {
    return "";
  }
}

// A paired service may listen on a non-standard port. Its authenticated file
// endpoint is a transport address, not necessarily a valid library web link.
// Keep the original port for requests and rely on the durable source mapping
// when a link cannot be represented. Never silently rewrite it to port 443.
function libraryLink(value: string): string | null {
  try {
    return normalizeLibraryUrl(value);
  } catch {
    return null;
  }
}

type ShareableEntry = Pick<LibraryEntry, "id" | "kind" | "url" | "title" | "tags">;
const documentTag = /^(?:md|markdown|txt|html?|srt|vtt|docx?|pptx?)$/iu;
function privateNote(entry: ShareableEntry, db: LibraryDatabase) {
  // Importing the same manuscript can produce a note, a paginated file or
  // a media transcript. Length and editable tags must not grant permission.
  if (entry.kind === "note" || entry.kind === "video") return true;
  if (entry.tags.some((tag) => /^(?:md|markdown)$/iu.test(tag))) return true;
  if (entry.kind !== "file") return false;
  return (
    entry.tags.some((tag) => documentTag.test(tag)) ||
    db.resources
      .list(entry.id)
      .some((asset) => asset.role === "source" && documentTag.test(path.extname(asset.name).slice(1)))
  );
}

function shareEntry(entry: ShareableEntry, notes: boolean, db: LibraryDatabase): boolean {
  return (
    (notes || !privateNote(entry, db)) &&
    !containsCredentialLink([entry.url, entry.title, ...entry.tags].join("\n"))
  );
}

function supportsOriginal(entry: LibraryEntry, db: LibraryDatabase) {
  if (entry.kind === "pdf" || entry.kind === "epub") return !!entry.blobSha256;
  // The current Hub accepts those two binary formats and complete plain
  // text. Never label a preview, an Office extraction or a media transcript
  // as the original, or silently drop assets from a document.
  if (
    entry.blobSha256 ||
    entry.kind === "video" ||
    entry.pageCount > 1 ||
    (entry.kind === "file" && entry.pageCount > 0) ||
    entry.tags.some((tag) => /^(?:docx?|pptx?|html?)$/iu.test(tag))
  )
    return false;
  return db.resources
    .list(entry.id)
    .every((asset) => asset.role === "source" && /\.(?:md|markdown|txt)$/iu.test(asset.name));
}

function contentDigest(entry: LibraryEntry): string {
  return entry.blobSha256 || createHash("sha256").update(entry.body, "utf8").digest("hex");
}

function editionKey(kind: string, digest: string, url: string | null, id: string) {
  if (kind === "epub" || kind === "pdf") return kind + ":" + digest;
  return fingerprint([kind, digest, normalizeLookupUrl(url) || "entry:" + id]);
}

function sourceEntryId(meta: Row) {
  const key = text(meta.bundle_key);
  // Old, URL-less notes used the original entry key before entry_id was added.
  return text(meta.entry_id) || (key.startsWith("entry:") ? key.slice(6) : "");
}

function sourceDigest(source: Row): string {
  const version = asRow(source.version);
  return text(version.blob_sha256 ?? version.sha256 ?? source.blob_sha256 ?? source.sha256).toLowerCase();
}

function parseDevice(raw: unknown): VpsSyncDevice | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  if (!id) return null;
  const statusRaw = typeof r.status === "string" ? r.status.trim() : "pending";
  const status: VpsSyncDevice["status"] =
    statusRaw === "active" || statusRaw === "denied" || statusRaw === "revoked" ? statusRaw : "pending";
  const role: VpsDeviceRole = r.role === "desktop" ? "desktop" : "mobile";
  return {
    id,
    name: typeof r.name === "string" ? r.name.trim() : "Device",
    code: typeof r.code === "string" ? r.code.trim() : "",
    status,
    role,
    userAgent: typeof r.user_agent === "string" ? r.user_agent.trim() : "",
    createdAt: typeof r.created_at === "string" ? r.created_at.trim() : "",
    lastSeenAt: typeof r.last_seen_at === "string" ? r.last_seen_at.trim() : null,
  };
}

type Row = Record<string, unknown>;

function asRow(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : [];
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const sharedFocus = z.object({
  focusTopics: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        label: z.string().min(1).max(200),
        weight: z.number().min(0).max(100),
        quota: z.number().int().min(1).max(100).optional(),
        expiresAt: z
          .string()
          .refine((value) => Number.isFinite(Date.parse(value)))
          .nullable()
          .default(null),
      }),
    )
    .max(24)
    .refine(
      (rows) =>
        rows.every((t) => t.id.trim() && t.label.trim()) &&
        new Set(rows.map((t) => t.id.trim())).size === rows.length &&
        new Set(rows.map((t) => t.label.trim().toLowerCase())).size === rows.length,
    ),
  strictFocus: z.boolean().default(false),
  excludedTopics: z.array(z.string().min(1).max(200)).max(100).default([]),
  // Missing on legacy snapshots is distinct from an explicit empty list.
  blockedSubjectsInExcerpt: z.boolean().optional(),
  blockedSubjects: z
    .array(z.enum(["recommendations", "databases"]))
    .max(2)
    .refine((rows) => new Set(rows).size === rows.length)
    .optional(),
});
function readSharedFocus(value: unknown) {
  const row = asRow(value),
    fmt = asRow(row.digestFormat);
  const parsed = sharedFocus.safeParse({
    focusTopics: row.focusTopics,
    strictFocus: fmt.strictFocus,
    excludedTopics: fmt.excludedTopics,
    ...(fmt.blockedSubjectsInExcerpt === undefined
      ? {}
      : { blockedSubjectsInExcerpt: fmt.blockedSubjectsInExcerpt }),
    ...(fmt.blockedSubjects === undefined ? {} : { blockedSubjects: fmt.blockedSubjects }),
  });
  return parsed.success && !containsCredentialLink(JSON.stringify(parsed.data)) ? parsed.data : null;
}
type SharedFocus = z.infer<typeof sharedFocus>;
type Resolution = { confirmation: string; choice: "local" | "cloud" | "merge" };
interface FocusConflict {
  readonly merged: SharedFocus | null;
  readonly firstContact: boolean;
  readonly current: SharedFocus;
  readonly incoming: SharedFocus;
  readonly confirmation: string;
}
// A union is explicit and previewed. Never truncate a topic or an exclusion.
function mergeFocus(local: SharedFocus, cloud: SharedFocus) {
  const focusTopics = [...local.focusTopics];
  const normalized = (s: string) => s.trim().toLowerCase();
  for (const topic of cloud.focusTopics) {
    if (focusTopics.some((t) => normalized(t.label) === normalized(topic.label))) continue;
    const id = focusTopics.some((t) => t.id === topic.id) ? "merged-" + fingerprint(topic) : topic.id;
    focusTopics.push({ ...topic, id });
  }
  const merged = sharedFocus.safeParse({
    focusTopics,
    strictFocus: local.strictFocus || cloud.strictFocus,
    excludedTopics: [...new Set([...local.excludedTopics, ...cloud.excludedTopics])],
    blockedSubjects: [...new Set([...(local.blockedSubjects ?? []), ...(cloud.blockedSubjects ?? [])])],
    blockedSubjectsInExcerpt:
      (local.blockedSubjectsInExcerpt ?? true) || (cloud.blockedSubjectsInExcerpt ?? true),
  });
  return merged.success ? merged.data : null;
}

function adoptFocus(db: LibraryDatabase, baseRevision: number, value: SharedFocus) {
  const { focusTopics, ...digestFormatPatch } = value;
  return db.applyIntelProfilePatch({
    baseRevision,
    patch: {
      summary: "同步关注规则",
      replaceFocus: focusTopics,
      digestFormatPatch,
    },
  }).profile;
}

// Only known public presets are addressable. Never accept a URL or credential
// from the relay, or overwrite custom settings on the receiving computer.
const catalog = sources.map((source) => ({ source, key: fingerprint(source.target) }));
function presetState(db: LibraryDatabase) {
  const portals = db.listIntelPortals({ includeArchived: true });
  return catalog.map(({ source, key }) => {
    const matches = portals.filter(
      (p) =>
        p.target === source.target ||
        (source.target === "https://api-docs.deepseek.com/" &&
          p.target === "https://api-docs.deepseek.com/news/news261214/"),
    );
    const item = matches[0];
    const protectedSource =
      matches.length > 1 ||
      (item &&
        (item.archived ||
          item.authMode !== "none" ||
          item.adapter !== source.adapter ||
          item.category !== source.category ||
          item.id.startsWith("vps-")));
    return { key, source, item, protectedSource };
  });
}
function sourceSelection(db: LibraryDatabase) {
  return Object.fromEntries(
    presetState(db)
      .filter((p) => !p.protectedSource)
      .map(({ key, item }) => [key, !!item?.enabled]),
  );
}
function selectionHash(value: unknown) {
  return fingerprint(Object.entries(asRow(value)).sort(([a], [b]) => a.localeCompare(b)));
}
function followSelection(db: LibraryDatabase, selection: unknown) {
  const parsed = z.record(z.string().regex(/^[a-f0-9]{64}$/), z.boolean()).safeParse(selection);
  if (!parsed.success) return;
  const safe = presetState(db).filter((p) => !p.protectedSource && Object.hasOwn(parsed.data, p.key));
  const upsertPortals = safe.flatMap(({ item, source, key }) =>
    !item && parsed.data[key] ? [{ ...source, enabled: true }] : [],
  );
  const togglePortalIds = safe.flatMap(({ item, key }) =>
    item && item.enabled !== parsed.data[key] ? [{ id: item.id, enabled: parsed.data[key]! }] : [],
  );
  if (upsertPortals.length || togglePortalIds.length)
    db.applyIntelProfilePatch({
      baseRevision: db.getIntelProfile().revision,
      patch: { summary: "跟随云端推荐来源", upsertPortals, togglePortalIds },
    });
}

function withSharedFocus(profile: unknown, focus: SharedFocus) {
  const remote = asRow(profile);
  return {
    ...remote,
    focusTopics: focus.focusTopics,
    digestFormat: {
      ...asRow(remote.digestFormat),
      strictFocus: focus.strictFocus,
      excludedTopics: focus.excludedTopics,
      ...(focus.blockedSubjectsInExcerpt === undefined
        ? {}
        : { blockedSubjectsInExcerpt: focus.blockedSubjectsInExcerpt }),
      ...(focus.blockedSubjects === undefined ? {} : { blockedSubjects: focus.blockedSubjects }),
    },
  };
}
function syncScope(config: VpsSyncConfig) {
  const identity = [config.vpsUrl, config.workerId];
  if (config.connectionId && config.connectionId !== initialConnection) identity.push(config.connectionId);
  return fingerprint(identity);
}
function focusCache(config: VpsSyncConfig) {
  return "shared-focus:" + fingerprint(config.deviceToken);
}
function localFocus(profile: ReturnType<LibraryDatabase["getIntelProfile"]>, cloud: SharedFocus | null) {
  // An older local library has no selection for these controls. Keep the
  // remote side's explicit value when sharing changes to the other fields.
  const digestFormat = {
    blockedSubjects: cloud?.blockedSubjects,
    blockedSubjectsInExcerpt: cloud?.blockedSubjectsInExcerpt,
    ...profile.digestFormat,
  };
  return readSharedFocus({ focusTopics: profile.currentFocus, digestFormat });
}
function focusConfirmation(
  config: VpsSyncConfig,
  local: SharedFocus,
  revision: number,
  remote: SharedFocus,
  remoteRevision: number,
) {
  return fingerprint([syncScope(config), focusCache(config), local, revision, remote, remoteRevision]);
}
function parseRecord(raw: string | null | undefined): Row {
  if (!raw) return {};
  try {
    return asRow(JSON.parse(raw));
  } catch {
    return {};
  }
}

function pollDelay(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(5_000, Math.min(300_000, Math.floor(value)))
    : 30_000;
}

function dailyClaims(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 50 ? value : 3;
}

function loadConfigFile(configPath: string): VpsSyncConfig {
  if (!fs.existsSync(configPath)) return defaultConfig();
  const parsed = parseRecord(fs.readFileSync(configPath, "utf8"));
  return {
    connectionId: text(parsed.connectionId) || initialConnection,
    enabled: parsed.enabled === true,
    vpsUrl: normalizeUrl(text(parsed.vpsUrl)),
    deviceToken: text(parsed.deviceToken),
    workerId: text(parsed.workerId) || "wagent-desktop",
    syncMode:
      parsed.syncMode === "pull_only" || parsed.syncMode === "push_only" ? parsed.syncMode : "push_and_pull",
    syncIntel: parsed.syncIntel !== false,
    sourceMode:
      parsed.syncIntel !== false &&
      parsed.enabled === true &&
      ((parsed.sourceMode === "publish" && parsed.syncMode !== "pull_only") ||
        (parsed.sourceMode === "follow" && parsed.syncMode !== "push_only"))
        ? parsed.sourceMode
        : "local",
    coordinateIntel:
      parsed.coordinateIntel === true &&
      parsed.enabled === true &&
      parsed.syncIntel !== false &&
      parsed.syncMode === "push_and_pull" &&
      normalizeUrl(text(parsed.vpsUrl)).startsWith("https://"),
    coordinationLimit: dailyClaims(parsed.coordinationLimit),
    syncLibrary: parsed.syncLibrary !== false,
    syncOriginals: parsed.syncOriginals === true,
    syncNotes: parsed.syncNotes === true,
    syncProgress: parsed.syncProgress === true,
    wkbMcpUrl: normalizeUrl(text(parsed.wkbMcpUrl)),
    pollIntervalMs: pollDelay(parsed.pollIntervalMs),
  };
}

class RelayError extends Error {}
class MissingBilingual extends RelayError {}

// The relay API replaces its entire snapshot on POST. Never treat an unknown
// representation (or a partial row we don't know how to merge) as an empty feed.
function verifyIntelSnapshot(snap: Row): asserts snap is Row & { items: Row[] } {
  const invalid = () => new RelayError("资讯快照无效，已保留两端内容");
  const isObject = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  if (
    !Array.isArray(snap.items) ||
    (snap.profile_revision !== undefined &&
      (!Number.isInteger(snap.profile_revision) || Number(snap.profile_revision) < 1)) ||
    (snap.profile !== undefined && !isObject(snap.profile)) ||
    [snap.portals, snap.director_messages].some(
      (v) => v !== undefined && (!Array.isArray(v) || !v.every(isObject)),
    )
  ) {
    throw invalid();
  }
  const ids = new Set<string>();
  for (const item of snap.items) {
    const row = asRow(item);
    const id = text(row.id);
    if (
      !id ||
      ids.has(id) ||
      !text(row.title) ||
      (row.openedAt != null && typeof row.openedAt !== "string") ||
      (row.dismissed !== undefined && typeof row.dismissed !== "boolean")
    )
      throw invalid();
    ids.add(id);
  }
  if (snap.brief != null) {
    const brief = asRow(snap.brief);
    if (
      !text(brief.id) ||
      !text(brief.headline) ||
      !Number.isFinite(Date.parse(text(brief.generatedAt))) ||
      [brief.itemIds, brief.overviewBullets].some(
        (v) => v !== undefined && (!Array.isArray(v) || !v.every((s) => typeof s === "string")),
      )
    )
      throw invalid();
  }
}

// An issue is progressively translated in place. Neither its ID nor its
// publication time changes when its headline, summary or ranking is ready.
function issueHash(brief: unknown): string {
  const b = asRow(brief);
  return fingerprint([
    text(b.id),
    text(b.generatedAt),
    text(b.headline),
    strings(b.overviewBullets),
    strings(b.itemIds),
    Number(b.filteredCount) || 0,
    text(b.modelId),
  ]);
}

function diagnostic(error: unknown): string {
  // Transport errors may contain request headers. Keep diagnostics independent of credentials.
  if (
    error instanceof RelayError ||
    error instanceof RelayConfigurationError ||
    error instanceof BookDownloadError
  )
    return error.message;
  if (error instanceof Error && error.name === "TimeoutError") return "请求超时";
  return "请求失败，请检查网络及服务状态";
}

const compressSnapshot = promisify(gzip);

class RelayClient {
  versioned = false;
  chunkBytes = 0;
  pageTranslations = false;
  bundleRows = 300;
  revision = "";
  transfer?: SyncTransfer;
  showBytes(action: "upload" | "download", progress: number, bytes: number) {
    if (!this.transfer || !bytes) return;
    const percent = Math.min(100, Math.floor((100 * progress) / bytes));
    if (action !== this.transfer.action || percent !== this.transfer.percent)
      this.transfer = { ...this.transfer, action, percent };
  }
  constructor(
    readonly config: VpsSyncConfig,
    private readonly fetchFn: FetchLike,
    readonly signal: AbortSignal,
  ) {}

  async request(
    endpoint: string,
    body?: unknown,
    timeoutMs = 35_000,
    range?: string,
    writeMethod: "POST" | "PUT" | "PATCH" = "POST",
    ifMatch?: string,
  ): Promise<Response> {
    this.signal.throwIfAborted();
    const { deviceToken, vpsUrl } = this.config;
    if (!vpsUrl) throw new RelayError("请先填写有效的 VPS 地址");
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-zhaoxi-client": "wagent-desktop",
    };
    if (ifMatch) headers["if-match"] = ifMatch;
    if (range) {
      headers.range = range;
      headers["accept-encoding"] = "identity";
    }
    if (deviceToken) headers.authorization = `Bearer ${deviceToken}`;
    let encoded: BodyInit | undefined;
    if (body instanceof Uint8Array) {
      headers["content-type"] = "application/octet-stream";
      headers["x-wagent-part-sha256"] = createHash("sha256").update(body).digest("hex");
      encoded = Uint8Array.from(body).buffer;
    } else if (body instanceof FormData) {
      // The standalone undici version and Node's global FormData have different brands.
      // Serialize with the matching global Response, then send bytes through either transport.
      const multipart = new Response(body);
      headers["content-type"] = multipart.headers.get("content-type")!;
      encoded = await multipart.arrayBuffer();
    } else if (body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      encoded = JSON.stringify(body);
      if (containsCredentialLink(encoded)) {
        throw new RelayError("检测到含凭据的链接，本批内容未上传");
      }
    }
    this.signal.throwIfAborted();
    const response = await this.fetchFn(`${vpsUrl}/api/v1/${endpoint}`, {
      method: body === undefined ? "GET" : writeMethod,
      headers,
      body: encoded,
      // Never carry a request body or the bearer token across a redirect.
      redirect: "error",
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]),
    });
    this.signal.throwIfAborted();
    return response;
  }

  async json(endpoint: string, body?: unknown, timeoutMs?: number): Promise<unknown> {
    const response = await this.request(endpoint, body, timeoutMs);
    if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
    const result: unknown = await response.json();
    this.signal.throwIfAborted();
    return result;
  }

  // A timeout on a write can mean the relay committed it but lost the reply.
  // Retry only bilingual reads here. Writes must reconcile against a fresh index.
  async readBilingual(key?: string, offset = 0): Promise<unknown> {
    const endpoint =
      key === undefined
        ? "hub/bilingual/index?limit=400" + (offset ? "&offset=" + offset : "")
        : "hub/bilingual?key=" + encodeURIComponent(key);
    const read = async () => {
      if (key === undefined) return this.json(endpoint, undefined, 35_000);
      const response = await this.request(endpoint, undefined, 75_000);
      if (response.status === 404) {
        // A generic reverse-proxy 404 or an unimplemented route is not proof
        // of absence. The Hub identifies missing documents in a domain error.
        const problem = asRow(await response.json().catch(() => null));
        this.signal.throwIfAborted();
        if (problem.status === 404 && problem.code === "not_found")
          throw new MissingBilingual("远端尚无该双语包");
        throw new RelayError("服务端未明确确认双语包缺失，已暂停覆盖");
      }
      if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
      const result: unknown = await response.json();
      this.signal.throwIfAborted();
      return result;
    };
    try {
      return await read();
    } catch (error) {
      this.signal.throwIfAborted();
      const timeoutError = error instanceof Error && error.name === "TimeoutError";
      const temporary = error instanceof RelayError && /^HTTP (502|503|504)$/u.test(error.message);
      if (!timeoutError && !temporary) throw error;
      await delay(750, undefined, { signal: this.signal });
      return read();
    }
  }

  async bilingualIndex() {
    const items: Row[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    let revision: string | undefined;
    for (let n = 0; n < 512; n++) {
      const page = asRow(await this.readBilingual(undefined, items.length));
      const more = page.has_more ?? page.hasMore;
      if (n === 0) revision = text(page.revision);
      else if (revision !== text(page.revision)) throw new RelayError("双语包目录在读取时已变化，请稍后重试");
      if (
        !Array.isArray(page.items) ||
        (more !== undefined && typeof more !== "boolean") ||
        (page.total !== undefined && (!Number.isSafeInteger(page.total) || Number(page.total) < 0))
      )
        throw new RelayError("双语包目录不可用，已停止覆盖远端版本");
      if (page.total !== undefined) {
        if (total !== undefined && total !== page.total)
          throw new RelayError("双语包目录在读取时已变化，请稍后重试");
        total = Number(page.total);
      }
      for (const raw of page.items) {
        const row = asRow(raw);
        const key = text(row.bundle_key);
        if (!key || seen.has(key)) throw new RelayError("双语包目录有缺失或分页重复，已停止覆盖远端版本");
        seen.add(key);
        items.push(row);
      }
      if (
        (total !== undefined &&
          (items.length > total || (more !== undefined && more !== items.length < total))) ||
        (!page.items.length && (more || (total !== undefined && items.length < total)))
      )
        throw new RelayError("双语包目录的分页不完整，已停止覆盖远端版本");
      if (more || (total !== undefined && items.length < total)) continue;
      // The original Hub ignores offset, hard-limits the list to 400, and
      // returns neither total nor has_more. A full page cannot prove absence.
      return { items, complete: more === false || total !== undefined || page.items.length < 400 };
    }
    throw new RelayError("双语包目录分页过多，已停止覆盖远端版本");
  }

  async sendParts(bytes: Buffer, digest: string, kind: "pdf" | "epub") {
    const path = `hub/mac/sync-blob/${digest}?size=${bytes.length}`;
    const check = (value: Row) => {
      const offset = Number(value.offset);
      if (
        value.blob_sha256 !== digest ||
        value.size !== bytes.length ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > bytes.length ||
        (offset !== bytes.length && offset % this.chunkBytes !== 0)
      )
        throw new RelayError("断点与本机原件不匹配");
      return offset;
    };
    let receipt = asRow(await this.json(path));
    let offset = check(receipt);
    this.showBytes("upload", offset, bytes.length);
    while (offset < bytes.length) {
      const part = bytes.subarray(offset, offset + this.chunkBytes);
      receipt = asRow(await this.json(`${path}&offset=${offset}&kind=${kind}`, part, 120_000));
      const end = check(receipt);
      if (end !== offset + part.byteLength && end !== bytes.length)
        throw new RelayError("分块未获完整确认，稍后从断点续传");
      offset = end;
      this.showBytes("upload", offset, bytes.length);
    }
    return receipt;
  }

  async role(): Promise<VpsDeviceRole> {
    if (!this.config.deviceToken) throw new RelayError("请先填写设备令牌");
    const response = await this.request("devices/me");
    if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
    const me = asRow(await response.json());
    this.signal.throwIfAborted();
    this.versioned = me.role === "desktop" && response.headers.get("x-wagent-sync") === "1";
    this.pageTranslations = this.versioned && response.headers.get("x-wagent-page-translations") === "1";
    const rows = Number(response.headers.get("x-wagent-bundle-rows"));
    this.bundleRows = this.versioned && Number.isSafeInteger(rows) && rows > 300 ? Math.min(rows, 6000) : 300;
    const revision = response.headers.get("x-wagent-revision") ?? "";
    this.revision = this.versioned && /^[0-9a-f]{32}$/u.test(revision) ? revision : "";
    const bytes = Number(response.headers.get("x-wagent-part-bytes"));
    this.chunkBytes =
      this.versioned && Number.isSafeInteger(bytes) && bytes >= 65536 && bytes <= 1024 * 1024 ? bytes : 0;
    if (me.status && !["active", "local"].includes(text(me.status))) {
      throw new RelayError("设备未配对或已失效，请在已配对的设备上批准后重试");
    }
    if (me.role !== "desktop" && me.role !== "mobile") throw new RelayError("无法确认设备权限");
    return me.role;
  }

  // Large libraries return the complete merged snapshot as the receipt. Allow
  // time for both directions over a slow relay. Never retry a write blindly.
  async sendIntel(remote: Row, payload: Row): Promise<Row> {
    if (remote.gzip_intel === true && this.versioned) {
      const raw = JSON.stringify(payload);
      const size = Buffer.byteLength(raw);
      if (size >= 64 * 1024 && size <= 96 * 1024 * 1024) {
        if (containsCredentialLink(raw)) throw new RelayError("检测到含凭据的链接，本批内容未上传");
        const data = await compressSnapshot(raw);
        if (data.length <= 32 * 1024 * 1024) {
          return asRow(await this.json("hub/mac/sync-intel-gzip", data, 420_000));
        }
      }
    }
    return asRow(await this.json("hub/mac/sync-intel", payload, 420_000));
  }

  async intel(): Promise<Row & { items: Row[] }> {
    const response = await this.request("hub/intel", undefined, 240_000);
    let snap: Row;
    if (response.status === 404) {
      snap = asRow(asRow(await this.json("hub/overview")).intel);
    } else {
      if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
      snap = asRow(await response.json());
    }
    this.signal.throwIfAborted();
    verifyIntelSnapshot(snap);
    return snap;
  }

  async action(name: string, params: Row, key: string): Promise<Row> {
    const response = asRow(
      await this.json(`actions/${name}`, {
        params,
        idempotency_key: "wagent:" + fingerprint([name, key, params]),
      }),
    );
    if (response.status === "pending_approval") throw new RelayError("请在服务端确认同步请求");
    if (response.status !== "done") throw new RelayError("服务端未确认操作");
    return asRow(response.result);
  }
}

type PdfPages = (id: string) => Promise<readonly { physicalPage: number; text: string }[] | undefined>;
interface BundleLocation {
  wagent_anchor: string;
  page: number;
  cfi?: string;
  progression: number;
}

interface BundleParagraph {
  locations?: BundleLocation[];
  index: number;
  section: string | null;
  kind: string;
  original: string;
  translation: string;
  edited: boolean;
}

function cleanQuote(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

// The relay also sends naive UTC datetimes. Windows Date.parse otherwise
// interprets them in the local time zone, mixing server and device clocks.
function bookmarkTime(raw: string): number {
  if (!raw) return 0;
  const date = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?$/u.test(raw) ? raw + "Z" : raw;
  return Date.parse(date) || 0;
}

function positiveTime(value: unknown): number {
  return Date.parse(text(value)) || 0;
}

function incomingItem(row: Row, timestamp: string): UpsertIntelItemRecordInput | null {
  const title = text(row.title);
  if (!title) return null;
  const url = normalizeLookupUrl(text(row.url));
  const category = ["paper", "hf", "blog", "x"].includes(text(row.category))
    ? (row.category as IntelCategory)
    : "custom";
  const rawScore = Number(row.relevanceScore);
  return {
    dedupeKey: url
      ? "url:" + url
      : text(row.dedupeKey).slice(0, 256) || "vps:" + fingerprint(text(row.id) || title),
    portalId: "vps-" + category,
    portalName: text(row.portalName) || "跨设备资讯",
    category,
    title,
    originalTitle: text(row.originalTitle) || null,
    url: url || null,
    author: text(row.author) || null,
    publishedAt: text(row.publishedAt) || null,
    fetchedAt: positiveTime(row.fetchedAt) ? text(row.fetchedAt) : timestamp,
    rawExcerpt: text(row.rawExcerpt),
    digestBullets: strings(row.digestBullets),
    whyItMatters: text(row.whyItMatters),
    relevanceScore: Number.isFinite(rawScore) ? Math.max(0, Math.min(100, rawScore)) : 0,
    matchedFocus: strings(row.matchedFocus),
    filteredOut: row.filteredOut === true,
    filterReason: text(row.filterReason) || null,
  };
}

function intelKey(item: IntelItemRecord): string {
  return item.url ? "url:" + normalizeLookupUrl(item.url) : item.dedupeKey || "vps:" + fingerprint(item.id);
}

type IntelFlags = { openedAt: boolean; dismissed: boolean };

function intelFlags(item: { openedAt?: unknown; dismissed?: unknown }): IntelFlags {
  return { openedAt: Boolean(item.openedAt), dismissed: item.dismissed === true };
}

// Different IDs can represent the same URL. A changed alias takes precedence
// over an untouched one, including when the edit clears a previous flag.
function changedFlag(
  aliases: { current: IntelFlags; previous: Row }[],
  field: keyof IntelFlags,
): boolean | undefined {
  let cleared = false;
  for (const { current, previous } of aliases) {
    if (current[field] && !previous[field]) return true;
    if (!current[field] && previous[field]) cleared = true;
  }
  return cleared ? false : undefined;
}

type IntelContent = Pick<IntelItemRecord, "title" | "digestBullets" | "fetchedAt">;

function compareIntel(a: IntelContent, b: IntelContent): number {
  const chinese = (s: string) => /[\u3400-\u9fff]/u.test(s);
  const quality = (item: IntelContent) =>
    2 * Number(chinese(item.title)) + Number(item.digestBullets.some(chinese));
  const depth = (item: IntelContent) => {
    const source = paperSource(item.digestBullets);
    return source ? { article: 4, articleSample: 3, paper: 4, sample: 3, excerpt: 2, listing: 1 }[source] : 0;
  };
  return quality(a) - quality(b) || positiveTime(a.fetchedAt) - positiveTime(b.fetchedAt) || depth(a) - depth(b) || Number(visualReviewStatus(a.digestBullets)==="reviewed")-Number(visualReviewStatus(b.digestBullets)==="reviewed") || reviewRevision(a.digestBullets) - reviewRevision(b.digestBullets);
}

const emptyCounts = () => ({
  intelPushed: 0,
  intelPulled: 0,
  libraryPulled: 0,
  notesPulled: 0,
  positionsPulled: 0,
  positionsPushed: 0,
  bilingualPushed: 0,
  bilingualPulled: 0,
  originalsPushed: 0,
  notesPushed: 0,
});

interface ResumeChoice {
  readonly localAt: string;
  readonly physicalPage: number;
  readonly anchor: string | null;
  readonly progressPct: number;
}

// One immutable destination per run. Checkpoints never include source text or credentials.
// A failed request is retried on the next run, including after restarting the application.
class SyncRun {
  readonly counts = emptyCounts();
  readonly confirmedBundles = new Set<string>();
  private readonly oversize = new Set<string>();
  readonly choices = new Map<string, ResumeChoice>();
  readonly books = new Map<string, SharedBook | null>();
  readonly warnings: string[] = [];
  private readonly config: VpsSyncConfig;
  private readonly allowPush: boolean;
  private readonly allowPull: boolean;
  private readonly desktop: boolean;
  private readonly shareNotes: boolean;
  private readonly scope: string;
  private readonly pageCopies = new Map<string, ReturnType<typeof legacyPageCopies>>();

  constructor(
    private readonly db: LibraryDatabase,
    private readonly client: RelayClient,
    role: VpsDeviceRole,
    private readonly onPhase: (phase: SyncPhase) => void,
    private readonly pdfPages?: PdfPages,
    private readonly permit?: Hold,
    private readonly onPreferencesChanged?: () => void,
  ) {
    this.config = client.config;
    this.scope = syncScope(this.config);
    this.allowPush = role === "desktop" && this.config.syncMode !== "pull_only";
    this.desktop = role === "desktop";
    this.allowPull = this.config.syncMode !== "push_only";
    this.shareNotes = this.config.syncLibrary && this.config.syncNotes;
    if (role === "mobile" && this.config.syncMode !== "pull_only") {
      this.warnings.push("手机令牌只能拉取资料，请使用已配对的电脑令牌上传");
    }
  }

  private previous(key: string): Row {
    return parseRecord(this.db.getReadingPreference("sync:" + fingerprint([this.scope, key])));
  }

  private remember(key: string, value: Row): void {
    this.client.signal.throwIfAborted();
    this.db.setReadingPreference("sync:" + fingerprint([this.scope, key]), JSON.stringify(value));
  }

  private async attempt(label: string, fn: () => Promise<void>): Promise<void> {
    this.client.signal.throwIfAborted();
    try {
      await fn();
    } catch (error) {
      this.client.signal.throwIfAborted();
      this.warnings.push(`${label}失败（${diagnostic(error)}）`);
    }
  }

  async sync(bundlesOnly: boolean, publish?: Resolution): Promise<void> {
    this.db.ensureIntelSeeded();
    if (!bundlesOnly) {
      if (this.config.syncIntel) {
        this.onPhase("intel");
        const before = this.db.getIntelProfile().revision;
        await this.attempt("同步资讯", () => this.syncIntel(publish));
        if (this.db.getIntelProfile().revision !== before) this.onPreferencesChanged?.();
        if (publish) return;
      }
      if (this.config.syncLibrary) {
        this.onPhase("library");
        await this.attempt("同步书库", () => this.syncLibrary());
      }
    }
    this.onPhase("bilingual");
    await this.attempt("同步双语全文", () => this.syncBundles());
    if (this.oversize.size) {
      this.warnings.unshift(`${this.oversize.size} 份双语文献超出服务器容量，原文和译文已保留在本机。当前上限为每份 ${this.client.bundleRows} 行，每行 12,000 字。`);
    }
  }

  // This action has a narrower scope than "sync now". Never publish unrelated
  // local edits, alter item flags, or pull a brief just because the user has
  // chosen which of the two sets of topics to keep on the Hub.
  private async publishFocus(remote: Row & { items: Row[] }, { confirmation, choice }: Resolution) {
    const profile = this.db.getIntelProfile();
    const cloud = readSharedFocus(remote.profile);
    const current = localFocus(profile, cloud);
    const revision = Number(remote.profile_revision);
    const preferenceKey = focusCache(this.config);
    if (
      !this.allowPush ||
      !this.allowPull ||
      !cloud ||
      !current ||
      !Number.isSafeInteger(revision) ||
      confirmation !== focusConfirmation(this.config, current, profile.revision, cloud, revision)
    ) {
      if (this.allowPull && cloud && Number.isSafeInteger(revision))
        this.remember(preferenceKey, { ...this.previous(preferenceKey), value: cloud, revision });
      throw new RelayError("关注规则已变化，请对照最新内容后重新确认");
    }
    if (choice === "cloud") {
      this.client.signal.throwIfAborted();
      const adopted = adoptFocus(this.db, profile.revision, cloud);
      this.remember(preferenceKey, {
        value: cloud,
        revision,
        agreed: fingerprint(cloud),
        localBase: fingerprint(localFocus(adopted, null)),
      });
      return;
    }
    const chosen = choice === "merge" ? mergeFocus(current, cloud) : current;
    if (!chosen) throw new RelayError("合并后超过主题或排除词上限，请先精简规则");
    const payload = {
      ...(remote.read_marks === true ? { expected_updated_at: text(remote.updated_at) } : {}),
      profile_revision: Math.max(revision + 1, profile.revision),
      profile: withSharedFocus(remote.profile, chosen),
      portals: remote.portals ?? [],
      items: remote.items,
      brief: remote.brief ?? null,
      director_messages: remote.director_messages ?? [],
    };
    if (
      fingerprint(await this.client.intel()) !== fingerprint(remote) ||
      this.db.getIntelProfile().revision !== profile.revision
    )
      throw new RelayError("关注规则或资讯已变化，请重新核对");
    const ack = await this.client.sendIntel(remote, payload);
    verifyIntelSnapshot(ack);
    if (
      ack.profile_revision !== payload.profile_revision ||
      fingerprint(readSharedFocus(ack.profile)) !== fingerprint(chosen) ||
      ack.items.length !== remote.items.length ||
      issueHash(ack.brief) !== issueHash(remote.brief)
    )
      throw new RelayError("服务端未确认云端关注规则");
    this.client.signal.throwIfAborted();
    if (choice === "merge") {
      if (this.db.getIntelProfile().revision !== profile.revision) {
        this.remember(preferenceKey, {
          ...this.previous(preferenceKey),
          value: chosen,
          revision: payload.profile_revision,
        });
        throw new RelayError("云端已合并，本机规则刚发生变化，请重新核对");
      }
      adoptFocus(this.db, profile.revision, chosen);
    }
    this.remember(preferenceKey, {
      value: chosen,
      revision: payload.profile_revision,
      agreed: fingerprint(chosen),
    });
  }

  private async syncIntel(publish?: Resolution): Promise<void> {
    // The server replaces a single shared snapshot. Read it before each write, including
    // on a push-only machine, to keep the other desktop's items and newer profile.
    const remote = await this.client.intel();
    if (publish) return this.publishFocus(remote, publish);
    const held = unconfirmed(this.db, this.permit);
    const localOnly = new Set<string>(held.items.keys());
    const local = this.allIntel().filter((item) => {
      if ((!item.url || normalizeLookupUrl(item.url)) && !containsCredentialLink(JSON.stringify(item)))
        return true;
      localOnly.add(item.id);
      return false;
    });
    const byKey = new Map<string, IntelItemRecord>();
    for (const item of local) {
      const key = intelKey(item);
      const saved = byKey.get(key);
      if (!saved) byKey.set(key, item);
      else
        byKey.set(key, {
          ...(compareIntel(item, saved) > 0 ? item : saved),
          openedAt: saved.openedAt || item.openedAt || null,
          dismissed: saved.dismissed || item.dismissed,
        });
    }
    // One normalized URL can have several historical IDs in a shared snapshot.
    // Keep every remote ID and its private fields even when the local UI groups them.
    const merged = new Map(remote.items.map((row) => [text(row.id), row]));
    const localIds = new Map<string, string>();
    const remoteIds = new Map<string, string>();
    const timestamp = text(remote.updated_at) || "1970-01-01T00:00:00.000Z";
    const toImport: UpsertIntelItemRecordInput[] = [];
    const incoming = new Map<string, { row: Row; item: UpsertIntelItemRecordInput }>();
    const remoteAliases = new Map<string, Row[]>();
    const rows = remote.items.map((row) => ({ row, item: incomingItem(row, timestamp)! }));
    for (const { row, item } of rows) {
      const aliases = remoteAliases.get(item.dedupeKey) ?? [];
      aliases.push(row);
      remoteAliases.set(item.dedupeKey, aliases);
      const old = incoming.get(item.dedupeKey);
      if (!old || compareIntel(item, old.item) > 0) incoming.set(item.dedupeKey, { row, item });
    }
    for (const [key, { item }] of incoming) {
      const saved = byKey.get(key);
      if (!this.allowPull || (saved && compareIntel(saved, item) >= 0)) continue;
      const portalId = saved?.portalId || item.portalId;
      if (!this.db.getIntelPortal(portalId)) {
        // Imported content must never subscribe this machine to a remote feed.
        this.db.upsertIntelPortal({
          id: portalId,
          name: "跨设备同步",
          category: item.category,
          adapter: "web_index",
          target: this.config.vpsUrl + "/api/v1/hub/intel",
          enabled: false,
        });
      }
      toImport.push({
        ...item,
        portalId,
        dedupeKey: saved?.dedupeKey ?? key,
        originalTitle: item.originalTitle || saved?.originalTitle || null,
      });
    }
    for (const saved of this.db.upsertIntelItems(toImport)) {
      const key = intelKey(saved);
      if (!incoming.has(key)) continue;
      byKey.set(key, saved);
      this.counts.intelPulled += 1;
    }
    const localAliases = new Map<string, IntelItemRecord[]>();
    for (const item of local) {
      const key = intelKey(item);
      remoteIds.set(item.id, text(incoming.get(key)?.row.id) || byKey.get(key)!.id);
      const aliases = localAliases.get(key) ?? [];
      aliases.push(item);
      localAliases.set(key, aliases);
    }
    const stateKey = "intel-state:" + fingerprint(this.config.deviceToken);
    const oldState = this.previous(stateKey);
    const nextState: Row = {};
    const saveState = () => {
      if (fingerprint(oldState) !== fingerprint(nextState)) this.remember(stateKey, nextState);
    };
    let stateChanged = false;
    for (const [key, aliases] of remoteAliases) {
      const saved = byKey.get(key);
      if (!saved) continue;
      const locals = (localAliases.get(key) ?? [saved]).map((item) => {
        const id = fingerprint(["local", key, item.id]);
        return { id, item, current: intelFlags(item), previous: asRow(oldState[id]) };
      });
      const remotes = aliases.map((row) => {
        if (this.allowPull) localIds.set(text(row.id), saved.id);
        const id = fingerprint(["remote", key, row.id]);
        const previous = asRow(oldState[id]);
        const current = intelFlags(row);
        // Legacy content-only snapshots do not express a restore or an unread action.
        if (row.openedAt === undefined) current.openedAt = previous.openedAt === true;
        if (row.dismissed === undefined) current.dismissed = previous.dismissed === true;
        return { id, row, current, previous };
      });
      const resolve = (field: keyof IntelFlags) => {
        const localEdit = this.allowPush ? changedFlag(locals, field) : undefined;
        const remoteEdit = this.allowPull ? changedFlag(remotes, field) : undefined;
        return localEdit ?? remoteEdit;
      };
      const opened = resolve("openedAt");
      const dismissed = resolve("dismissed");
      // A disabled direction may still have unsent edits. Only advance its
      // baseline for fields actually reconciled by the other direction.
      const baseline = (enabled: boolean, previous: Row, result: IntelFlags) => ({
        openedAt: enabled || opened !== undefined ? result.openedAt : previous.openedAt,
        dismissed: enabled || dismissed !== undefined ? result.dismissed : previous.dismissed,
      });
      for (const { id, item, current, previous } of locals) {
        let result = item;
        if (
          this.allowPull &&
          ((opened !== undefined && opened !== current.openedAt) ||
            (dismissed !== undefined && dismissed !== current.dismissed))
        ) {
          result = this.db.updateIntelItemState({
            id: item.id,
            markOpened: opened === true,
            markUnread: opened === false,
            dismissed,
          });
          if (item.id === saved.id) byKey.set(key, result);
        }
        nextState[id] = baseline(this.allowPush, previous, intelFlags(result));
      }
      // Preserve historical aliases on first import; an explicit reversal
      // must clear every copy so a stale positive flag cannot reappear.
      const pushOpened = opened && remotes.some((r) => r.current.openedAt) ? undefined : opened;
      const pushDismissed = dismissed && remotes.some((r) => r.current.dismissed) ? undefined : dismissed;
      const openedAt = locals.find(({ item }) => item.openedAt)?.item.openedAt;
      for (const { id, row, current, previous } of remotes) {
        const result = { ...current };
        const updateOpened = pushOpened !== undefined && pushOpened !== current.openedAt;
        const updateDismissed = pushDismissed !== undefined && pushDismissed !== current.dismissed;
        if (this.allowPush && (updateOpened || updateDismissed)) {
          merged.set(text(row.id), {
            ...row,
            ...(updateOpened ? { openedAt: pushOpened ? openedAt : null } : {}),
            ...(updateDismissed ? { dismissed: pushDismissed } : {}),
          });
          if (updateOpened) result.openedAt = pushOpened;
          if (updateDismissed) result.dismissed = pushDismissed;
          stateChanged = true;
        }
        nextState[id] = baseline(this.allowPull, previous, result);
      }
    }

    this.client.signal.throwIfAborted();
    const remoteSelection = asRow(remote.profile).sourceSelection;
    const publishing = this.config.sourceMode === "publish" && this.allowPush;
    const selection = publishing ? sourceSelection(this.db) : undefined;
    const shareSources = !!selection && selectionHash(selection) !== selectionHash(remoteSelection);
    const preferenceKey = focusCache(this.config);
    const cached = this.previous(preferenceKey);
    const cloud = readSharedFocus(remote.profile);
    const revision = Number(remote.profile_revision ?? 1);
    let profile = this.db.getIntelProfile();
    let current = localFocus(profile, cloud);
    const unchanged = () =>
      cached.localBase
        ? cached.localBase === fingerprint(localFocus(profile, null))
        : cached.agreed === fingerprint(current);
    // Never compare revision numbers between devices. A stock profile may
    // accept the initial cloud copy, edited profiles need a common baseline.
    let adopted = false;
    const cloudChanged = !!cloud && cached.agreed !== fingerprint(cloud);
    if (
      this.allowPull &&
      this.allowPush &&
      current &&
      cloud &&
      ((cloudChanged &&
        fingerprint(current) !== fingerprint(cloud) &&
        (unchanged() || (!cached.agreed && profile.revision === 1))) ||
        (fingerprint(current) === fingerprint(cloud) &&
          fingerprint(localFocus(profile, null)) !== fingerprint(cloud)))
    ) {
      profile = adoptFocus(this.db, profile.revision, cloud);
      adopted = true;
      current = localFocus(profile, cloud);
    }
    const aligned = !!cloud && !!current && fingerprint(cloud) === fingerprint(current);
    const cacheFocus = (value: SharedFocus | null, version: number, agree: boolean) => {
      const state = {
        value,
        revision: version,
        agreed: agree ? fingerprint(value) : cached.agreed,
        localBase: agree ? fingerprint(localFocus(profile, null)) : cached.localBase,
      };
      if (fingerprint(state) !== fingerprint(this.previous(preferenceKey)))
        this.remember(preferenceKey, state);
    };
    if (this.allowPull) cacheFocus(cloud, revision, aligned || adopted);
    const emptyProfile = !Object.keys(asRow(remote.profile)).length;
    const shareEdit =
      !!current &&
      !aligned &&
      (cloud ? !cloudChanged && !unchanged() : emptyProfile && profile.revision > revision);
    if (this.config.sourceMode === "follow" && this.allowPull && this.desktop) {
      followSelection(this.db, remoteSelection);
      profile = this.db.getIntelProfile();
    }
    const previous = this.previous("intel");
    const remoteBrief = asRow(remote.brief);
    // Build the public issue from the same set that can actually be sent.
    // A removed topic must not survive in an old headline, overview or ID.
    const publishable = Array.from(byKey.values()).filter(
      (item) =>
        !localOnly.has(item.id) &&
        !item.filteredOut &&
        !item.dismissed &&
        !focusReason(item, profile) &&
        (!item.portalId.startsWith("vps-") || incoming.has(intelKey(item))),
    );
    const priorDaily = asRow(remote.profile).dailyEdition;
    if (this.allowPull && !publishing) importDaily(this.db, priorDaily, publishable, localIds);
    const daily = publishing ? publishDaily(this.db, publishable, remoteIds) : undefined;
    const outboundDaily = daily && (daily.picks.length || daily.radar.length || daily.themes.length) ? daily : null;
    const updateDaily = publishing && fingerprint(priorDaily ?? null) !== fingerprint(outboundDaily);
    const allowedIds = new Set(publishable.map((item) => item.id));
    const brief = visibleBrief(this.db, allowedIds, profile);
    const privateIssue =
      brief &&
      (brief.itemIds.some((id) => localOnly.has(id)) || containsCredentialLink(JSON.stringify(brief)));
    const localBrief =
      brief && brief.id !== previous.importedBriefId
        ? { ...brief, itemIds: [...new Set(brief.itemIds.map((id) => remoteIds.get(id) || id))] }
        : null;
    const localBriefHash = issueHash(localBrief);
    const remoteBriefHash = issueHash(remoteBrief);
    const sameIssue = localBrief?.id !== undefined && localBrief.id === remoteBrief.id;
    const localPending = localBrief?.headline.includes("待中文整理") ?? false;
    const remotePending = text(remoteBrief.headline).includes("待中文整理");
    // Prefer a finished issue to a pending copy. For two finished revisions,
    // retain a change made on the other device until the local issue changes.
    const preferRemoteEdit =
      localPending !== remotePending
        ? localPending
        : previous.localBriefHash &&
          (previous.briefHash !== remoteBriefHash || previous.localBriefHash === localBriefHash);
    const takeRemoteBrief = Boolean(
      text(remoteBrief.headline) &&
        (!localBrief ||
          positiveTime(remoteBrief.generatedAt) > positiveTime(localBrief.generatedAt) ||
          (sameIssue && localBriefHash !== remoteBriefHash && preferRemoteEdit)),
    );
    let importedBriefId = text(previous.importedBriefId);
    let sourceBriefId = text(previous.sourceBriefId);
    if (
      this.allowPull &&
      !privateIssue &&
      takeRemoteBrief &&
      (previous.briefHash !== remoteBriefHash || importedBriefId !== brief?.id)
    ) {
      const refresh = importedBriefId === brief?.id && sourceBriefId === remoteBrief.id;
      importedBriefId = this.db.saveIntelBrief({
        updateId: refresh ? importedBriefId : undefined,
        profileRevision: profile.revision,
        headline: text(remoteBrief.headline),
        overviewBullets: strings(remoteBrief.overviewBullets),
        itemIds: [
          ...new Set(
            strings(remoteBrief.itemIds)
              .map((id) => localIds.get(id))
              .filter((id): id is string => !!id),
          ),
        ],
        filteredCount: Number(remoteBrief.filteredCount) || 0,
        modelId: text(remoteBrief.modelId) || "vps",
      }).id;
      sourceBriefId = text(remoteBrief.id);
      // A later upload can fail. Record the origin as soon as the import commits
      // so a retry never mistakes a downloaded copy for a newly published issue.
      this.remember("intel", { ...previous, importedBriefId, sourceBriefId, briefHash: remoteBriefHash });
    }

    const privateEntries = new Set(
      this.config.syncLibrary && local.some((item) => item.savedEntryId)
        ? this.allEntries()
            .filter((entry) => !shareEntry(entry, this.shareNotes, this.db))
            .map((entry) => entry.id)
        : [],
    );
    const selected = publishable
      .map((item) =>
        item.savedEntryId && (!this.config.syncLibrary || privateEntries.has(item.savedEntryId))
          ? { ...item, savedEntryId: null, savedToModuleId: null }
          : item,
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    const changeHash = fingerprint([selected, profile.revision, localBriefHash]);
    const checkpoint = {
      importedBriefId,
      sourceBriefId,
      briefHash: remoteBriefHash,
      localBriefHash,
      changeHash,
    };

    const newerBrief = localBrief && !privateIssue && !takeRemoteBrief && localBriefHash !== remoteBriefHash;
    let hasLocalChange = false;
    for (const item of selected) {
      const key = intelKey(item);
      const match = incoming.get(key);
      if (!match) {
        if (item.portalId.startsWith("vps-")) continue;
        if (merged.has(item.id)) throw new RelayError("同一资讯编号指向不同来源，已保留两端内容");
        merged.set(item.id, { ...item });
        if (this.allowPush) {
          nextState[fingerprint(["local", key, item.id])] = intelFlags(item);
          nextState[fingerprint(["remote", key, item.id])] = intelFlags(item);
        }
      } else {
        if (compareIntel(item, match.item) <= 0) continue;
        const id = text(match.row.id);
        const remoteItem = merged.get(id)!;
        // Preserve any server-only metadata and the other desktop's links.
        merged.set(id, {
          ...remoteItem,
          ...item,
          id,
          portalId: remoteItem.portalId || item.portalId,
          dedupeKey: remoteItem.dedupeKey || item.dedupeKey,
          originalTitle: item.originalTitle || text(remoteItem.originalTitle) || null,
          savedEntryId: remoteItem.savedEntryId || item.savedEntryId,
          savedToModuleId: remoteItem.savedToModuleId || item.savedToModuleId,
          sentToT3At: remoteItem.sentToT3At || item.sentToT3At,
          dismissed: remoteItem.dismissed,
          openedAt: remoteItem.openedAt,
        });
      }
      hasLocalChange = true;
    }
    if (
      !this.allowPush ||
      (!shareSources &&
        !updateDaily &&
        !shareEdit &&
        !stateChanged &&
        (previous.sentHash === changeHash || !(newerBrief || hasLocalChange)))
    ) {
      saveState();
      if (previous.changeHash !== changeHash || previous.briefHash !== checkpoint.briefHash) {
        this.remember("intel", { ...checkpoint, sentHash: previous.sentHash });
      }
      return;
    }

    if (!remote.profile_revision) throw new RelayError("服务端没有返回资讯版本，已取消覆盖");
    const bootstrap =
      emptyProfile && revision === 1 && !remote.updated_at && !remote.brief && !remote.items.length;
    const sendingFocus = current && (shareEdit || bootstrap);
    const outbound = sendingFocus && current ? withSharedFocus(remote.profile, current) : remote.profile;
    const payload = {
      ...(remote.read_marks === true ? { expected_updated_at: text(remote.updated_at) } : {}),
      profile_revision: shareEdit || shareSources ? Math.max(revision + 1, profile.revision) : revision,
      // Share only the fields accepted in the editorial preview. Preserve
      // server-only data, never send model IDs, local prompts or feed URLs.
      profile: shareSources || updateDaily ? {
        ...asRow(outbound),
        ...(shareSources ? {sourceSelection: selection} : {}),
        ...(updateDaily ? {dailyEdition: outboundDaily} : {}),
      } : outbound,
      portals: !bootstrap
        ? remote.portals
        : presetState(this.db).flatMap(({ item, source, protectedSource }) =>
            item && !protectedSource
              ? [
                  {
                    id: item.id,
                    name: source.name,
                    category: source.category,
                    adapter: source.adapter,
                    enabled: item.enabled,
                  },
                ]
              : [],
          ),
      brief:
        takeRemoteBrief || privateIssue
          ? remote.brief
          : sameIssue
            ? { ...remoteBrief, ...localBrief }
            : localBrief,
      items: [...merged.values()].sort(
        (a, b) =>
          Number(Boolean(a.dismissed)) - Number(Boolean(b.dismissed)) ||
          Number(Boolean(a.openedAt)) - Number(Boolean(b.openedAt)) ||
          positiveTime(b.fetchedAt) - positiveTime(a.fetchedAt),
      ),
      // Keep local editorial conversations private. The relay replaces this field on POST.
      director_messages: remote.director_messages ?? [],
    };
    // The relay currently has no conditional PATCH. Re-read immediately before
    // replacing a snapshot, and defer if another device modified it meanwhile.
    if (fingerprint(await this.client.intel()) !== fingerprint(remote)) {
      throw new RelayError("另一台设备刚更新了资讯，稍后重新合并");
    }
    if (
      (shareSources && fingerprint(sourceSelection(this.db)) !== fingerprint(selection)) ||
      this.db.getIntelProfile().revision !== profile.revision ||
      (localBrief &&
        !privateIssue &&
        !takeRemoteBrief &&
        issueHash(visibleBrief(this.db, allowedIds)) !== issueHash(brief))
    )
      throw new RelayError("本机关注规则或简报已修改，稍后重新合并");
    const ack = await this.client.sendIntel(remote, payload);
    verifyIntelSnapshot(ack);
    if (
      ack.profile_revision !== payload.profile_revision ||
      (updateDaily && fingerprint(asRow(ack.profile).dailyEdition ?? null) !== fingerprint(outboundDaily)) ||
      (shareSources && selectionHash(asRow(ack.profile).sourceSelection) !== selectionHash(selection)) ||
      (shareEdit && fingerprint(readSharedFocus(ack.profile)) !== fingerprint(current)) ||
      ack.items.length !== merged.size ||
      ack.items.some((item) => {
        const expected = merged.get(text(item.id));
        return (
          !expected ||
          Boolean(expected.openedAt) !== Boolean(item.openedAt) ||
          Boolean(expected.dismissed) !== Boolean(item.dismissed)
        );
      }) ||
      issueHash(ack.brief) !== issueHash(payload.brief)
    ) {
      throw new RelayError("服务端未确认完整的资讯和简报");
    }
    saveState();
    if (
      sendingFocus &&
      this.allowPull &&
      current &&
      fingerprint(readSharedFocus(ack.profile)) === fingerprint(current)
    )
      cacheFocus(current, payload.profile_revision, true);
    this.remember("intel", { ...checkpoint, briefHash: issueHash(payload.brief), sentHash: changeHash });
    this.counts.intelPushed = payload.items.length;
  }

  private allIntel(): IntelItemRecord[] {
    const items: IntelItemRecord[] = [];
    while (true) {
      const batch = this.db.listIntelItems({ limit: 200, offset: items.length, includeDismissed: true });
      items.push(...batch);
      if (batch.length < 200) return items;
    }
  }

  private allEntries() {
    const result = [];
    let offset = 0;
    while (true) {
      const batch = this.db.listEntries({ limit: 100, offset });
      result.push(...batch.items);
      if (!batch.hasMore || batch.items.length === 0) break;
      offset += batch.items.length;
    }
    return result;
  }

  private readonly byDigest = new Map<string, string | null>();
  private readonly currentSources = new Map<string, string>();
  private reasons?: Map<string, string>;
  private readonly blockedKeys = new Set<string>();

  // A cached article can enter a full sync through the library as well as
  // the independent bilingual push. Apply the same eligibility at both.
  private articleScope?: { revision: number; ids: Set<string>; urls: Set<string> };

  private indexArticleScope(rows: readonly IntelItemRecord[]) {
    const profile = this.db.getIntelProfile();
    const ids = new Set<string>();
    const urls = new Set<string>();
    for (const row of rows) {
      if (this.config.syncIntel && !row.dismissed && !row.filteredOut && !focusReason(row, profile)) continue;
      if (row.savedEntryId) ids.add(row.savedEntryId);
      const url = normalizeLookupUrl(row.url);
      if (url) urls.add(url);
    }
    this.articleScope = { revision: profile.revision, ids, urls };
  }

  private restrictedArticle(entry: ShareableEntry) {
    return (
      !!this.articleScope &&
      (this.articleScope.ids.has(entry.id) ||
        (entry.tags.includes("intel") && this.articleScope.urls.has(normalizeLookupUrl(entry.url))))
    );
  }

  private checkArticleScope() {
    if (this.articleScope && this.db.getIntelProfile().revision !== this.articleScope.revision)
      throw new RelayError("关注规则已变化，请重新同步");
  }

  private mayShare(entry: LibraryEntry) {
    return (
      this.config.syncLibrary &&
      !this.restrictedArticle(entry) &&
      (this.config.syncIntel || !entry.tags.includes("intel")) &&
      shareEntry(entry, this.shareNotes, this.db) &&
      (Boolean(entry.blobSha256) || !containsCredentialLink(entry.body))
    );
  }

  // The same source may have been imported independently on several desktops.
  // Titles and URLs are not content identifiers, especially for journal PDFs.
  private bind(entry: LibraryEntry, source: Row) {
    const sourceId = text(source.id);
    const key = "source:" + sourceId;
    const previous = this.previous(key);
    const version = text(asRow(source.version).id);
    if (previous.entryId !== entry.id || previous.version !== version) return false;
    const hash = sourceDigest(source);
    if (entry.blobSha256 && !fileDigestMatches(source, entry.blobSha256)) return false;
    if (this.client.versioned && (!version || !hash || !fileDigestMatches(source, hash))) return false;
    if (hash && (entry.blobSha256 || asRow(source.wagent).kind) && contentDigest(entry) !== hash)
      return false;
    if (
      !entry.blobSha256 &&
      !entry.tags.includes("vps-sync") &&
      asRow(source.wagent).kind &&
      (asRow(source.wagent).kind !== entry.kind ||
        normalizeLookupUrl(text(asRow(source.wagent).url)) !== normalizeLookupUrl(entry.url))
    )
      return false;
    this.currentSources.set(sourceId, entry.id);
    const binding = this.previous("binding:" + entry.id);
    const bundleKey = text(asRow(source.wagent).bundle_key);
    if (binding.sourceId !== sourceId || binding.version !== version || binding.bundleKey !== bundleKey)
      this.remember("binding:" + entry.id, {
        sourceId,
        version,
        digest: hash || entry.blobSha256,
        bundleKey,
      });
    return true;
  }

  private async syncLibrary(): Promise<void> {
    if (this.allowPush) this.indexArticleScope(this.allIntel());
    const held = unconfirmed(this.db, this.permit);
    const entries = this.allEntries().filter(
      (entry) =>
        !held.entries.has(entry.id) &&
        !this.restrictedArticle(entry) &&
        shareEntry(entry, this.shareNotes, this.db) &&
        !entry.tags.includes("vps-sync") &&
        (this.config.syncIntel || !entry.tags.includes("intel")),
    );
    if (this.allowPush && entries.length > 0) {
      await this.attempt("推送书库目录", async () => {
        const payload = {
          worker_id: this.config.workerId,
          total: entries.length,
          // The VPS stores only the first 200 entries. Never send note previews or local file paths.
          entries: entries.slice(0, 200).map(({ id, kind, title, tags, url, pageCount }) => ({
            id,
            kind,
            title,
            tags,
            url: normalizeLookupUrl(url) || null,
            pageCount,
          })),
        };
        const digest = fingerprint(payload);
        if (this.previous("library").digest === digest) return;
        const acknowledgement = asRow(await this.client.json("hub/mac/sync-library", payload));
        if (
          typeof acknowledgement.synced_count === "number" &&
          acknowledgement.synced_count !== payload.entries.length
        ) {
          throw new RelayError("服务端未完整接收目录");
        }
        this.remember("library", { digest });
      });
    }

    let catalog: Row[] | undefined;
    if (this.client.versioned) {
      const list = await this.client.json("hub/mac/sync-index", undefined, 150_000);
      if (!Array.isArray(list)) throw new RelayError("书库目录格式不正确");
      catalog = list.map(asRow);
      // Build a digest index only for editions that exist on the relay.
      for (const summary of this.allEntries()) {
        const entry = this.db.getEntry(summary.id);
        if (
          !entry ||
          entry.blobMissing ||
          !this.mayShare(entry) ||
          !supportsOriginal(entry, this.db) ||
          entry.tags.includes("vps-bilingual")
        )
          continue;
        const key = editionKey(entry.kind, contentDigest(entry), entry.url, entry.id);
        this.byDigest.set(key, this.byDigest.has(key) ? null : entry.id);
      }
    }
    if (this.allowPush && this.config.syncOriginals) {
      for (const [offset, summary] of entries.entries()) {
        this.client.transfer = { action: "check", index: offset + 1, total: entries.length };
        const entry = this.db.getEntry(summary.id);
        if (!entry || (!entry.blobSha256 && !entry.body.trim()) || !supportsOriginal(entry, this.db))
          continue;
        if (!this.mayShare(entry)) {
          this.warnings.push("检测到含凭据的链接，本批内容未上传");
          continue;
        }
        await this.attempt("上传书库原件", () => this.uploadOriginal(entry, catalog));
      }
    }

    if (!catalog && !this.allowPull && !(this.allowPush && (this.shareNotes || this.config.syncProgress)))
      return;
    const sources = catalog ?? (await this.client.json("sources"));
    if (!Array.isArray(sources)) throw new RelayError("书库目录格式不正确");
    // The former desktop wrote metadata-only books using an absolute relay URL.
    // A server rename must not produce a second row for the same source ID.
    const stubs = new Map<string, string | null>();
    for (const entry of this.allEntries()) {
      if (
        entry.pageCount ||
        !entry.tags.includes("vps-sync") ||
        !entry.tags.includes("vps-book") ||
        !entry.url
      )
        continue;
      const url = URL.parse(entry.url);
      if (!url || url.protocol !== "https:" || url.search || url.hash) continue;
      const suffix = /\/api\/v1\/sources\/[^/]+\/file$/u.exec(url.pathname)?.[0];
      if (suffix) stubs.set(suffix, stubs.has(suffix) ? null : entry.id);
    }
    for (const [offset, raw] of sources.entries()) {
      this.client.transfer = { action: "check", index: offset + 1, total: sources.length };
      const source = asRow(raw);
      const id = text(source.id);
      if (!id || !text(source.title)) continue;
      const tags = strings(asRow(source.wagent).tags);
      const bundleKey = text(asRow(source.wagent).bundle_key);
      if (bundleKey) this.blockedKeys.add(bundleKey);
      if (!this.config.syncIntel && tags.includes("intel")) continue;
      if (source.status && source.status !== "active") continue;
      await this.attempt("同步书库资料", async () => {
        const entry = await this.resolveSource(source, stubs);
        if (!entry || !this.bind(entry, source)) return;
        if (bundleKey) this.blockedKeys.delete(bundleKey);
        const book = sharedBook(entry, source, this.previous("source:" + id));
        if (book && this.allowPull && this.allowPush) {
          this.books.set(entry.id, this.books.has(entry.id) ? null : book);
        }
        if (this.client.versioned && this.allowPush && this.config.syncProgress && this.mayShare(entry)) {
          await this.attempt("同步阅读进度", () => this.publishReadingPoint(entry, source, book));
        }
        if (
          this.allowPull &&
          (entry.pageCount || this.client.versioned) &&
          typeof source.progress === "number" &&
          source.progress >= 0 &&
          source.progress <= 1
        ) {
          await this.attempt("恢复阅读位置", () => this.restoreReadingPoint(entry, source));
        }
        if (this.allowPull || (this.allowPush && this.shareNotes)) await this.syncAnnotations(entry, source);
      });
    }
    if (this.client.versioned && (this.allowPush || this.allowPull)) {
      await this.attempt("同步学习科目", () => this.syncStudy());
    }
  }

  private async syncStudy(): Promise<void> {
    const statusRank = (status: string) => (status === "done" ? 2 : status === "reading" ? 1 : 0);
    const asStudyStatus = (value: unknown): "todo" | "reading" | "done" =>
      value === "done" || value === "reading" ? value : "todo";
    const asStudyMode = (value: unknown): "plan" | "library" => (value === "library" ? "library" : "plan");

    const response = await this.client.request("hub/study", undefined, 30_000);
    if (response.status === 404 || response.status === 405) return;
    if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
    const remoteRaw = asRow(await response.json());
    const remoteSubjects = Array.isArray(remoteRaw.subjects) ? remoteRaw.subjects.map(asRow) : [];

    const entryToSource = new Map<string, string>();
    for (const [sourceId, entryId] of this.currentSources.entries()) {
      if (!entryToSource.has(entryId)) entryToSource.set(entryId, sourceId);
    }

    if (this.allowPush) {
      const local = this.db.listStudyTree();
      for (const subject of local.subjects) {
        const subjectName = subject.name.trim();
        if (!subjectName) continue;
        let remoteSubject = remoteSubjects.find((item) => text(item.name).trim() === subjectName);
        if (!remoteSubject) {
          remoteSubject = asRow(
            await this.client.json("hub/study/subjects", {
              name: subjectName,
              goal: subject.goal ?? "",
            }),
          );
          remoteSubject.plans = Array.isArray(remoteSubject.plans) ? remoteSubject.plans : [];
          remoteSubjects.push(remoteSubject);
        }
        const remoteSubjectId = text(remoteSubject.id);
        if (!remoteSubjectId) continue;
        const remotePlans = Array.isArray(remoteSubject.plans)
          ? (remoteSubject.plans as unknown[]).map(asRow)
          : [];
        remoteSubject.plans = remotePlans;

        const localPlans = local.plans.filter((plan) => plan.subjectId === subject.id);
        for (const plan of localPlans) {
          const planName = plan.name.trim();
          if (!planName) continue;
          let remotePlan = remotePlans.find((item) => text(item.name).trim() === planName);
          if (!remotePlan) {
            remotePlan = asRow(
              await this.client.json("hub/study/plans", {
                subject_id: remoteSubjectId,
                name: planName,
                mode: plan.mode,
                target_date: plan.targetDate ?? null,
              }),
            );
            remotePlan.modules = Array.isArray(remotePlan.modules) ? remotePlan.modules : [];
            remotePlans.push(remotePlan);
          }
          const remotePlanId = text(remotePlan.id);
          if (!remotePlanId) continue;
          const remoteModules = Array.isArray(remotePlan.modules)
            ? (remotePlan.modules as unknown[]).map(asRow)
            : [];
          remotePlan.modules = remoteModules;

          const localModules = local.modules.filter((mod) => mod.planId === plan.id);
          for (const mod of localModules) {
            const modName = mod.name.trim();
            if (!modName) continue;
            let remoteMod = remoteModules.find((item) => text(item.name).trim() === modName);
            if (!remoteMod) {
              remoteMod = asRow(
                await this.client.json("hub/study/modules", {
                  plan_id: remotePlanId,
                  name: modName,
                  goal: mod.goal ?? "",
                }),
              );
              remoteMod.items = Array.isArray(remoteMod.items) ? remoteMod.items : [];
              remoteModules.push(remoteMod);
            }
            const remoteModId = text(remoteMod.id);
            if (!remoteModId) continue;
            const remoteItems = Array.isArray(remoteMod.items)
              ? (remoteMod.items as unknown[]).map(asRow)
              : [];
            remoteMod.items = remoteItems;

            const localItems = local.items.filter((item) => item.moduleId === mod.id);
            for (const item of localItems) {
              const sourceId = entryToSource.get(item.entryId);
              if (!sourceId) continue;
              const existingRemote = remoteItems.find((ri) => text(ri.source_id) === sourceId);
              if (!existingRemote) {
                const created = asRow(
                  await this.client.json("hub/study/items", {
                    module_id: remoteModId,
                    source_id: sourceId,
                    status: item.status,
                  }),
                );
                remoteItems.push(created);
              } else {
                const remoteItemId = text(existingRemote.id);
                if (remoteItemId && statusRank(item.status) > statusRank(text(existingRemote.status))) {
                  const patchRes = await this.client.request(
                    `hub/study/items/${encodeURIComponent(remoteItemId)}`,
                    { status: item.status },
                    30_000,
                    undefined,
                    "PATCH",
                  );
                  if (patchRes.ok) existingRemote.status = item.status;
                }
              }
            }
          }
        }
      }
    }

    if (this.allowPull) {
      const local = this.db.listStudyTree();
      const localSubjects = [...local.subjects];
      const localPlans = [...local.plans];
      const localModules = [...local.modules];
      const localItems = [...local.items];

      for (const rs of remoteSubjects) {
        const subjectName = text(rs.name).trim();
        if (!subjectName) continue;
        let ls = localSubjects.find((s) => s.name.trim() === subjectName);
        if (!ls) {
          ls = this.db.upsertStudySubject({ name: subjectName, goal: text(rs.goal) });
          localSubjects.push(ls);
        }

        const remotePlans = Array.isArray(rs.plans) ? (rs.plans as unknown[]).map(asRow) : [];
        for (const rp of remotePlans) {
          const planName = text(rp.name).trim();
          if (!planName) continue;
          let lp = localPlans.find((p) => p.subjectId === ls.id && p.name.trim() === planName);
          if (!lp) {
            lp = this.db.upsertStudyPlan({
              subjectId: ls.id,
              name: planName,
              mode: asStudyMode(rp.mode),
              targetDate: text(rp.target_date) || null,
            });
            localPlans.push(lp);
          }

          const remoteModules = Array.isArray(rp.modules) ? (rp.modules as unknown[]).map(asRow) : [];
          for (const rm of remoteModules) {
            const modName = text(rm.name).trim();
            if (!modName) continue;
            let lm = localModules.find((m) => m.planId === lp.id && m.name.trim() === modName);
            if (!lm) {
              lm = this.db.upsertStudyModule({
                planId: lp.id,
                name: modName,
                goal: text(rm.goal),
              });
              localModules.push(lm);
            }

            const remoteItems = Array.isArray(rm.items) ? (rm.items as unknown[]).map(asRow) : [];
            for (const ri of remoteItems) {
              const sourceId = text(ri.source_id);
              if (!sourceId) continue;
              const entryId = this.currentSources.get(sourceId);
              if (!entryId) continue;
              const remoteStatus = asStudyStatus(ri.status);
              const existingLocal = localItems.find((li) => li.moduleId === lm.id && li.entryId === entryId);
              if (!existingLocal) {
                const created = this.db.upsertStudyItemRecord({
                  moduleId: lm.id,
                  entryId,
                  addedFrom: "manual",
                  status: remoteStatus,
                });
                if (remoteStatus === "done") {
                  this.db.updateStudyItemRecord({ id: created.id, status: "done", progressPct: 100 });
                }
                localItems.push(created);
              } else if (statusRank(remoteStatus) > statusRank(existingLocal.status)) {
                this.db.updateStudyItemRecord({
                  id: existingLocal.id,
                  status: remoteStatus,
                  ...(remoteStatus === "done" ? { progressPct: 100 } : {}),
                });
              }
            }
          }
        }
      }
    }
  }

  private async uploadOriginal(entry: LibraryEntry, catalog?: Row[]): Promise<void> {
    this.checkArticleScope();
    const key = "original:" + entry.id;
    const digest = catalog ? contentDigest(entry) : (entry.blobSha256 ?? fingerprint(entry.body));
    const saved = this.previous(key);
    const matches =
      catalog?.filter((source) => {
        if (sourceDigest(source) !== digest) return false;
        if (entry.blobSha256) return true;
        const meta = asRow(source.wagent);
        return (
          entry.kind === meta.kind &&
          editionKey(entry.kind, digest, entry.url, entry.id) ===
            editionKey(entry.kind, digest, text(meta.url), sourceEntryId(meta))
        );
      }) ?? [];
    if (matches.length > 1) throw new RelayError("有多个相同的原件，已暂停自动关联");
    if (saved.digest === digest && (!catalog || (matches[0] && saved.sourceId === matches[0].id))) return;
    const title = entry.title.slice(0, 200);
    let result: Row;
    let fileParams: Row | undefined;
    if (entry.blobSha256 && !matches.length) {
      const epub = entry.kind === "epub";
      const resolve = epub ? resolveEpubBlobPath : resolveBlobPath;
      const file = resolve(path.join(path.dirname(this.db.dbPath), "blobs"), entry.blobSha256);
      if (!file || !fs.existsSync(file)) throw new RelayError("缺少原件，请重新导入");
      const bytes = await fs.promises.readFile(file);
      this.checkArticleScope();
      if (createHash("sha256").update(bytes).digest("hex") !== entry.blobSha256) {
        throw new RelayError("原件校验失败");
      }
      const filename = title.replace(/[\\/\r\n]/gu, "-") + (epub ? ".epub" : ".pdf");
      const mime = epub ? "application/epub+zip" : "application/pdf";
      let upload: Row;
      if (this.client.chunkBytes && bytes.length > this.client.chunkBytes) {
        upload = await this.client.sendParts(bytes, digest, epub ? "epub" : "pdf");
      } else {
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
        upload = asRow(
          await this.client.json("uploads", form, Math.max(120_000, Math.ceil(bytes.length / 32768) * 1000)),
        );
      }
      if (upload.blob_sha256 !== digest || upload.size !== bytes.byteLength) {
        throw new RelayError("服务端原件校验失败");
      }
      fileParams = {
        blob_sha256: digest,
        filename,
        size: bytes.byteLength,
        mime,
        title,
        kind: epub ? "book" : "paper",
      };
    }
    if (catalog) {
      const url = normalizeLookupUrl(entry.url);
      const bundleKey =
        text(this.previous("entry-key:" + entry.id).key) || (url ? "url:" + url : "entry:" + entry.id);
      const source = asRow(
        await this.client.json(
          "hub/mac/sync-source",
          {
            entry_id: entry.id,
            kind: entry.kind,
            title: entry.title,
            tags: entry.tags,
            blob_sha256: digest,
            size: entry.blobBytes || Buffer.byteLength(entry.body),
            text: entry.blobSha256 ? undefined : entry.body,
            url: url || null,
            bundle_key: bundleKey,
          },
          180_000,
        ),
      );
      if (
        !text(source.id) ||
        !text(asRow(source.version).id) ||
        sourceDigest(source) !== digest ||
        !fileDigestMatches(source, digest) ||
        asRow(source.wagent).kind !== entry.kind
      )
        throw new RelayError("原件登记确认与本机资料不匹配");
      const old = catalog.findIndex((item) => item.id === source.id);
      if (old < 0) catalog.push(source);
      else catalog[old] = source;
      result = { source_id: source.id, version_id: asRow(source.version).id };
    } else if (fileParams) {
      result = await this.client.action("library.add_file", fileParams, digest);
    } else {
      result = await this.client.action(
        "library.add_text",
        {
          text: entry.body,
          title,
          kind: "article",
        },
        digest,
      );
    }
    const sourceId = text(result.source_id);
    if (!sourceId) throw new RelayError("缺少已导入的资料编号");
    this.remember("source:" + sourceId, {
      entryId: entry.id,
      version: result.version_id,
      blob: entry.blobSha256,
    });
    this.remember(key, { sourceId, digest });
    this.counts.originalsPushed += 1;
  }

  private async resolveSource(
    source: Row,
    stubs: ReadonlyMap<string, string | null>,
  ): Promise<LibraryEntry | null> {
    const sourceId = text(source.id);
    const key = "source:" + sourceId;
    const last = this.previous(key);
    const endpoint = "sources/" + encodeURIComponent(sourceId);
    const canonicalUrl = this.config.vpsUrl + "/api/v1/" + endpoint + "/file";
    const version = text(asRow(source.version).id);
    const meta = asRow(source.wagent);
    const digest = sourceDigest(source);
    const kind = source.view === "pdf" ? "pdf" : source.view === "epub" ? "epub" : "file";
    const originalKind = text(meta.kind) || kind;
    const url = libraryLink(normalizeLookupUrl(text(meta.url) || text(asRow(source.version).final_url)));
    const publicLink = libraryLink(canonicalUrl);
    const filePath = "/api/v1/" + endpoint + "/file";
    const marker = "- 来源：VPS 书库同步（\x60" + sourceId + "\x60）";
    const canonical = URL.parse(canonicalUrl);
    const sequence = Number(asRow(source.version).seq);
    const stubId = stubs.get(filePath);
    const possible =
      stubId &&
      canonical?.protocol === "https:" &&
      canonical.pathname.endsWith(filePath) &&
      Number.isSafeInteger(sequence) &&
      sequence >= 1
        ? this.db.getEntry(stubId)
        : null;
    const legacy = possible?.body.split(/\r?\n/u).includes(marker) ? possible : null;
    const identicalId =
      digest && this.byDigest.get(editionKey(originalKind, digest, url, sourceEntryId(meta)));
    const identical = identicalId ? this.db.getEntry(identicalId) : null;
    const boundEntry = text(last.entryId) ? this.db.getEntry(text(last.entryId)) : null;
    const existing =
      identical ||
      boundEntry ||
      (publicLink && this.db.findEntryByUrl(publicLink)) ||
      legacy ||
      (url ? this.db.findEntryByUrl(url) : null);
    const hydrate =
      existing &&
      kind !== "file" &&
      !existing.pageCount &&
      !existing.blobSha256 &&
      existing.tags.includes("vps-book") &&
      existing.tags.includes("vps-sync") &&
      (existing.kind === kind ||
        (legacy?.id === existing.id && kind === "epub" && existing.kind === "pdf" && sequence >= 2))
        ? existing
        : null;
    const bound =
      existing &&
      last.entryId === existing.id &&
      last.version === version &&
      (!last.blob || last.blob === existing.blobSha256);
    if (existing && !hydrate && !existing.blobMissing && (bound || identical?.id === existing.id)) {
      if (existing.blobSha256 && !fileDigestMatches(source, existing.blobSha256))
        throw new RelayError("书库原件摘要与已保存的版本不符");
      if (!bound) this.remember(key, { entryId: existing.id, version, blob: existing.blobSha256 });
      return existing;
    }
    // A push-only device must never attach private notes based on a URL.
    if (!this.allowPull) return null;
    const title = (text(meta.title) || text(source.title)).slice(0, 300);
    const tags = [
      ...new Set(["vps-sync", "vps-book", ...strings(meta.tags).filter((tag) => !tag.startsWith("vps-"))]),
    ].slice(0, 32);
    // An upload may appear in the directory before the indexing job publishes its text.
    // Leave it pending so a transient empty response cannot become the permanent local copy.
    if (kind === "file" && version && !source.parse) return null;
    // Store a new version separately if replacing it would discard local edits, pages or highlights.
    const targetUrl =
      existing && version ? libraryLink(canonicalUrl + "?v=" + encodeURIComponent(version)) : publicLink;
    const byLink = hydrate || !targetUrl ? null : this.db.findEntryByUrl(targetUrl);
    // The link may already belong to a local document. For files, only
    // matching bytes may establish the source binding, even for a version URL.
    let entry: LibraryEntry | null = null;
    const packetKey = text(meta.bundle_key);
    const priorBundle = packetKey && this.previous("bundle:" + packetKey);
    const oldId = priorBundle && text(priorBundle.entryId);
    const placeholder = oldId ? this.db.getEntry(oldId) : null;
    const identity = placeholder ? this.previous("entry-key:" + placeholder.id) : {};
    const upgrade =
      placeholder?.tags.includes("vps-bilingual") &&
      !placeholder.blobSha256 &&
      identity.key === packetKey &&
      (!identity.originId || identity.originId === meta.entry_id) &&
      (!identity.sourceId || identity.sourceId === sourceId)
        ? placeholder
        : null;
    if (upgrade && identity.projection && identity.projection !== contentDigest(upgrade))
      throw new RelayError("旧双语副本的正文已在本机修改，已保留原文与笔记");
    const stalledKey = "migration:" + sourceId;
    const stalled = upgrade ? this.previous(stalledKey) : {};
    if (
      upgrade &&
      stalled.entryId === upgrade.id &&
      stalled.revision === upgrade.revision &&
      stalled.version === version &&
      Number(stalled.until) > Date.now()
    )
      throw new RelayError("旧双语副本含无法准确定位的个人内容，已保留原文与笔记");
    const preferredUrl = upgrade?.url ?? (url && !this.db.findEntryByUrl(url) ? url : null);
    const saveSource = (doc: SaveLibraryEntryInput) => {
      if (!upgrade) return this.db.saveEntry(doc);
      const projected: LibraryEntry = {
        ...upgrade,
        ...doc,
        body: doc.body ?? "",
        url: doc.url ?? null,
        tags: doc.tags ?? [],
        blobSha256: doc.blobSha256 ?? null,
        blobBytes: doc.blobBytes ?? null,
        pageCount: doc.pageCount ?? 0,
      };
      const blocks = splitEntryIntoParagraphBlocks(projected, doc.pages ?? []);
      const previousBlocks = splitEntryIntoParagraphBlocks(upgrade, this.db.getEntryPages(upgrade.id));
      const localTags = upgrade.tags.filter((tag) => !tag.startsWith("vps-"));
      const preserved = {
        ...doc,
        title: upgrade.title,
        tags: [...new Set(["vps-sync", "vps-book", ...localTags, ...(doc.tags ?? [])])].slice(0, 32),
      };
      let result: LibraryEntry;
      try {
        result = this.db.promoteBilingualCopy(preserved, {
          id: upgrade.id,
          expectedRevision: upgrade.revision,
          blocks,
          previousBlocks,
        });
      } catch (error) {
        if (!(error instanceof LibraryValidationError)) throw error;
        this.remember(stalledKey, {
          entryId: upgrade.id,
          revision: upgrade.revision,
          version,
          until: Date.now() + 3_600_000,
        });
        throw new RelayError("旧双语副本含无法准确定位的个人内容，已保留原文与笔记");
      }
      const prior = this.previous("bundle:" + packetKey);
      this.remember("bundle:" + packetKey, { ...prior, updatedAt: null, missingBlocks: true });
      return result;
    };
    if (kind === "file" && this.client.versioned && meta.kind) {
      const textKind = meta.kind;
      if (
        textKind !== "web" &&
        textKind !== "wechat" &&
        textKind !== "note" &&
        textKind !== "file" &&
        textKind !== "video"
      )
        throw new RelayError("原件类型不一致");
      const bytes = Number(asRow(source.version).size);
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > LIBRARY_MAX_BODY_CHARS * 4)
        throw new RelayError("原始正文长度不正确");
      const response = await this.client.request(endpoint + "/file", undefined, 75_000);
      if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length !== bytes || !digest || createHash("sha256").update(data).digest("hex") !== digest)
        throw new RelayError("原始正文校验失败");
      this.client.signal.throwIfAborted();
      const body = data.toString("utf8");
      if (!Buffer.from(body).equals(data)) throw new RelayError("原始正文编码无效");
      const localUrl = preferredUrl ?? targetUrl;
      entry = saveSource({
        kind: !localUrl && (textKind === "web" || textKind === "wechat") ? "file" : textKind,
        title,
        tags,
        url: localUrl,
        body,
      });
    }
    if (!entry && kind !== "file" && (source.version || source.parse)) {
      const blobsDir = path.join(path.dirname(this.db.dbPath), "blobs");
      const stage = kind === "pdf" ? stagePdfBlobFromStream : stageEpubBlobFromStream;
      const publish = kind === "pdf" ? publishStagedPdfBlob : publishStagedEpubBlob;
      const maxBytes = kind === "epub" ? MAX_EPUB_BYTES : MAX_PDF_BYTES;
      const staged = await stage({
        blobsDir,
        isWindows: process.platform === "win32",
        maxBytes,
        signal: this.client.signal,
        chunks: bookChunks({
          signal: this.client.signal,
          maxBytes,
          size: Number(asRow(source.version).size),
          onProgress: (read, size) => this.client.showBytes("download", read, size),
          request: (range) => this.client.request(endpoint + "/file", undefined, 150_000, range),
        }),
      });
      try {
        // This worker may be seeing an already imported book for the first
        // time. Identical bytes for this source must not fork a second book.
        if (!fileDigestMatches(source, staged.sha256)) throw new RelayError("书库原件校验失败");
        const duplicate = [
          existing,
          byLink,
          ...(!digest
            ? this.allEntries()
                .filter((x) => x.kind === kind)
                .map((x) => this.db.getEntry(x.id))
            : []),
        ].find((row) => row?.kind === kind && row.blobSha256 === staged.sha256);
        if (duplicate && !hydrate) {
          this.client.signal.throwIfAborted();
          await publish({ blobsDir, staged, isWindows: process.platform === "win32" });
          this.remember(key, { entryId: duplicate.id, version, blob: duplicate.blobSha256 });
          return duplicate;
        }
        const extracted =
          kind === "pdf"
            ? await extractPdfPagesFromFile(staged.tmpPath, { maxDurationMs: 15_000 })
            : await extractEpubFromFile(staged.tmpPath);
        this.client.signal.throwIfAborted();
        const blob = await publish({ blobsDir, staged, isWindows: process.platform === "win32" });
        this.client.signal.throwIfAborted();
        const document = { ...extracted, blobSha256: blob.sha256, blobBytes: blob.bytes };
        entry = hydrate
          ? this.db.hydrateSyncedBook({
              ...document,
              kind,
              id: hydrate.id,
              expectedRevision: hydrate.revision,
              source:
                legacy?.id === hydrate.id && (publicLink || legacy.url)
                  ? { id: sourceId, version: sequence, url: (publicLink || legacy.url)!, title }
                  : undefined,
            })
          : saveSource({
              ...document,
              kind,
              title,
              tags,
              url: preferredUrl ?? (byLink ? null : targetUrl),
            });
      } finally {
        await cleanupStagedBlob(staged.tmpPath);
      }
    }
    if (!entry && hydrate) return null;
    if (!entry) {
      const pages = new Map<number, string[]>();
      if (source.parse) {
        const document = asRow(await this.client.json(endpoint + "/text"));
        for (const raw of Array.isArray(document.blocks) ? document.blocks : []) {
          const block = asRow(raw);
          const content = text(block.text);
          if (!content) continue;
          const page = Number.isSafeInteger(block.page) && Number(block.page) >= 1 ? Number(block.page) : 1;
          const lines = pages.get(page) ?? [];
          lines.push(block.kind === "heading" ? "## " + content : content);
          pages.set(page, lines);
        }
        if (!pages.size && version) return null;
      }
      const pageList = Array.from(pages, ([physicalPage, lines]) => ({
        physicalPage,
        text: lines.join("\n\n"),
        extractionStatus: "ok" as const,
      }));
      entry = this.db.saveEntry({
        kind,
        title,
        tags,
        url: targetUrl,
        body: pageList
          .map((page) => page.text)
          .join("\n\n")
          .slice(0, LIBRARY_MAX_BODY_CHARS),
        pages: pageList,
      });
    }
    this.remember(key, { entryId: entry.id, version, blob: entry.blobSha256 });
    this.counts.libraryPulled += 1;
    return entry;
  }

  private async publishReadingPoint(entry: LibraryEntry, source: Row, book?: SharedBook) {
    const sourceId = text(source.id);
    const version = text(asRow(source.version).id);
    const etag = text(source.position_etag);
    if (!/^"zx-pos-[a-f\d]{64}"$/u.test(etag) || !version || !sourceDigest(source)) return;
    const local = this.db.getReadingPosition(entry.id);
    if (!local) return;
    const key = "position:" + sourceId;
    const prior = this.previous(key);
    const digest = fingerprint(local);
    if (prior.entryId === entry.id && prior.restored === digest) return;
    const remoteAt = bookmarkTime(text(source.last_read_at));
    const localAt = bookmarkTime(local.updatedAt);
    // A page turn during a slow PUT predates the server's acknowledgement.
    // Its local revision still wins while that exact remote ETag is current.
    const localTurn =
      prior.entryId === entry.id && !!prior.restored && prior.etag === etag && prior.restored !== digest;
    if (!localAt || (!localTurn && source.position && (!remoteAt || remoteAt >= localAt))) return;
    // A missing or unrecognised remote timestamp is not permission to replace a bookmark.
    if (source.position && asRow(source.position).source_id !== sourceId) return;
    const location = parseRecord(local.locationJson);
    const pct = typeof location.progressPct === "number" ? location.progressPct : NaN;
    // Legacy readers recorded a rounded percentage just by opening a book.
    // Do not erase a more precise phone CFI on the first automatic sync.
    if (
      !prior.etag &&
      source.position &&
      typeof source.progress === "number" &&
      Math.abs(source.progress * 100 - pct) < 1
    ) {
      this.remember(key, {
        ...prior,
        entryId: entry.id,
        restored: digest,
        updated: source.last_read_at,
        acceptedAt: remoteAt,
        progress: source.progress,
        etag: source.position_etag,
      });
      return;
    }
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return;
    let payload: { progress: number; locator: Row; label: string } | undefined;
    if (book) {
      payload = deliveryPayload(this.db, entry.id, book, pct);
    } else if (asRow(source.wagent).kind === entry.kind && !entry.blobSha256 && local.physicalPage === 1) {
      payload = { progress: pct / 100, locator: { page: 1, progression: pct / 100 }, label: "" };
    }
    if (!payload) return;
    const anchor = text(location.anchor);
    if (/^p[1-9]\d*-\d+-[a-f0-9]{10}$/u.test(anchor) && anchor.startsWith("p" + local.physicalPage + "-"))
      payload.locator.wagent_anchor = anchor;
    const result = await this.client.request(
      "sources/" + encodeURIComponent(sourceId) + "/position",
      payload,
      35000,
      undefined,
      "PUT",
      etag,
    );
    if (result.status === 412) throw new RelayError("另一台设备刚更新进度，将重新核对");
    if (!result.ok) throw new RelayError(`HTTP ${result.status}`);
    const accepted = asRow(await result.json());
    if (
      accepted.source_id !== sourceId ||
      accepted.progress !== payload.progress ||
      result.headers.get("x-zhaoxi-source-version") !== version ||
      !bookmarkTime(text(accepted.updated_at))
    )
      throw new RelayError("未收到有效的进度确认");
    source.progress = accepted.progress;
    source.last_read_at = accepted.updated_at;
    source.position = accepted;
    source.position_etag = result.headers.get("etag");
    this.remember(key, {
      entryId: entry.id,
      restored: digest,
      updated: accepted.updated_at,
      progress: accepted.progress,
      acceptedAt: bookmarkTime(text(accepted.updated_at)),
      etag: source.position_etag,
    });
    this.counts.positionsPushed++;
    this.books.delete(entry.id);
  }

  private async restoreReadingPoint(entry: LibraryEntry, source: Row) {
    const id = text(source.id);
    const key = "position:" + id;
    const updated = text(source.last_read_at);
    const prior = this.previous(key);
    const sameEntry = prior.entryId === entry.id;
    const listedAt = bookmarkTime(updated);
    // A phone can turn the page between the directory and detail requests.
    // Keep the newest timestamp actually accepted, independently of the list
    // revision used for cache hits. An older snapshot must never roll it back.
    const seenAt = sameEntry ? Math.max(bookmarkTime(text(prior.updated)), Number(prior.acceptedAt) || 0) : 0;
    // The PUT acknowledgement can include +00:00 while SQLite returns the
    // same server instant without a zone in the next directory response.
    const sameRevision =
      updated === prior.updated || (listedAt > 0 && listedAt === bookmarkTime(text(prior.updated)));
    const unchanged =
      sameEntry &&
      sameRevision &&
      prior.progress === source.progress &&
      (!source.position_etag || prior.etag === source.position_etag);
    const reuseChoice = () => {
      const saved = asRow(prior.choice);
      const page = Number(saved.physicalPage);
      const progress = Number(saved.progressPct);
      if (
        text(saved.localAt) &&
        Number.isInteger(page) &&
        page >= 1 &&
        page <= Math.max(1, entry.pageCount) &&
        Number.isFinite(progress) &&
        progress >= 0 &&
        progress <= 100
      ) {
        this.choices.set(entry.id, {
          localAt: text(saved.localAt),
          physicalPage: page,
          anchor: text(saved.anchor) || null,
          progressPct: progress,
        });
      }
    };
    if (
      (unchanged && (!prior.retryAfter || Number(prior.retryAfter) > Date.now())) ||
      (listedAt && listedAt < seenAt)
    ) {
      reuseChoice();
      return;
    }

    // We own only the exact bookmark written by this source on the last
    // successful pull. An older, unmarked bookmark may be a manual edit.
    const local = this.db.getReadingPosition(entry.id);
    const manual = local && (!sameEntry || prior.restored !== fingerprint(local));
    if (manual && listedAt && listedAt <= bookmarkTime(local.updatedAt)) return;
    const checkpoint = {
      entryId: entry.id,
      updated,
      progress: source.progress,
      etag: source.position_etag,
    };
    const restored = local && !manual ? fingerprint(local) : null;
    const defer = () => {
      // Indexing and position publication are independent. Cache misses only
      // briefly, with no timer of our own. Fresh metadata bypasses this delay.
      const retryMs = unchanged ? Math.min(300_000, (Number(prior.retryMs) || 15_000) * 2) : 30_000;
      const choice = sameEntry ? prior.choice : undefined;
      this.remember(key, {
        ...checkpoint,
        acceptedAt: seenAt,
        restored,
        choice,
        retryMs,
        retryAfter: Date.now() + retryMs,
      });
      if (choice) reuseChoice();
    };
    let position: Row;
    if (this.client.versioned && source.position) {
      position = asRow(source.position);
    } else {
      const response = await this.client.request("sources/" + encodeURIComponent(id) + "/position");
      if (response.status === 404 || response.status === 204) {
        defer();
        return;
      }
      if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
      position = asRow(await response.json());
    }
    if (text(position.source_id) && position.source_id !== id) throw new RelayError("书签与当前文献不匹配");
    const positionTime = bookmarkTime(text(position.updated_at));
    const readAt = positionTime || listedAt;
    if (readAt < seenAt || (positionTime && positionTime < listedAt)) {
      reuseChoice();
      return;
    }
    const progress = typeof position.progress === "number" ? position.progress : Number(source.progress);
    if (!Number.isFinite(progress) || progress < 0 || progress > 1) return defer();
    const locator = asRow(position.locator);
    let page: number | undefined;
    let anchor: string | null = null;
    if (entry.kind === "epub") {
      const chapters = this.db.getEntryChapters(entry.id);
      const href = text(locator.href).split("#")[0]?.replace(/^\.\//u, "");
      const cfi = /^epubcfi\(\/6\/(\d+)(?:\[.*?\])?!/u.exec(text(locator.cfi))?.[1];
      const matches = chapters.filter((chapter) => {
        const path = chapter.href.split("#")[0]?.replace(/^\.\//u, "");
        if (href && path && (path === href || path.endsWith("/" + href) || href.endsWith("/" + path)))
          return true;
        return cfi && chapter.cfi.startsWith("epubcfi(/6/" + cfi + "!");
      });
      if (matches.length === 1) page = matches[0]!.chapterIndex;
      const fraction = locator.progression;
      if (page && typeof fraction === "number" && fraction > 0 && fraction <= 1) {
        const rows = splitEntryIntoParagraphBlocks(entry, this.db.getEntryPages(entry.id)).filter(
          (p) => p.physicalPage === page,
        );
        const offset = rows.reduce((n, p) => n + p.text.length, 0) * fraction;
        let seen = 0;
        anchor = rows.find((p) => (seen += p.text.length) >= offset)?.anchor ?? null;
      }
    } else {
      const candidate = Number(locator.physical_page ?? locator.page ?? (entry.pageCount ? undefined : 1));
      if (Number.isSafeInteger(candidate) && candidate >= 1 && candidate <= Math.max(1, entry.pageCount))
        page = candidate;
    }
    // A foreign CFI can identify a spine chapter even when its character offset
    // cannot be mapped. Never guess a chapter from a book-wide percentage.
    if (!page) return defer();
    if (text(locator.wagent_anchor) || (!entry.pageCount && progress > 0)) {
      const rows = splitEntryIntoParagraphBlocks(entry, this.db.getEntryPages(entry.id)).filter(
        (p) => p.physicalPage === page,
      );
      const direct = rows.find((p) => p.anchor === locator.wagent_anchor);
      if (direct) anchor = direct.anchor;
      else if (!entry.pageCount)
        anchor = rows[Math.min(rows.length - 1, Math.floor(progress * rows.length))]?.anchor ?? null;
    }
    const accepted = { ...checkpoint, acceptedAt: readAt };
    this.client.signal.throwIfAborted();
    // A newer position on another device can be opened explicitly without
    // replacing the local bookmark. The reader saves only after movement.
    if (
      manual &&
      !(
        this.client.versioned &&
        this.config.syncProgress &&
        this.mayShare(entry) &&
        readAt > bookmarkTime(local.updatedAt)
      )
    ) {
      const samePlace =
        page === local.physicalPage && anchor === (text(parseRecord(local.locationJson).anchor) || null);
      if (samePlace || readAt <= bookmarkTime(local.updatedAt)) {
        this.remember(key, { ...accepted, restored: null });
        return;
      }
      const choice = {
        localAt: local.updatedAt,
        physicalPage: page,
        anchor,
        progressPct: Math.floor(progress * 100),
      };
      this.choices.set(entry.id, choice);
      this.remember(key, { ...accepted, restored: null, choice });
      return;
    }
    const written = this.db.restoreReadingPosition(entry.id, local, {
      physicalPage: page,
      locationJson: JSON.stringify({ anchor, progressPct: progress * 100 }),
      updatedAt: new Date(readAt || Date.now()).toISOString(),
    });
    if (!written) return; // A local page turn won the race.
    this.remember(key, { ...accepted, restored: fingerprint(written) });
    this.counts.positionsPulled += 1;
  }

  private async syncAnnotations(entry: LibraryEntry, source: Row): Promise<void> {
    const sourceId = text(source.id);
    const raw = this.client.versioned
      ? source.annotations
      : await this.client.json("sources/" + encodeURIComponent(sourceId) + "/annotations");
    if (!Array.isArray(raw)) throw new RelayError("批注列表格式不正确");
    const ledger = "seen-notes:" + sourceId;
    const prior = this.previous(ledger);
    const previousIds =
      prior.entryId === entry.id && prior.version === asRow(source.version).id ? strings(prior.ids) : [];
    const present = new Set(raw.map((row) => text(asRow(row).id)));
    if (
      present.has("") ||
      present.size !== raw.length ||
      raw.some((item) => asRow(item).source_id && asRow(item).source_id !== sourceId)
    )
      throw new RelayError("批注与当前原件不匹配");
    const latest = this.db.getEntry(entry.id);
    if (!latest) return;
    const canSend = this.allowPush && this.shareNotes && this.mayShare(latest);
    if (!raw.length && !previousIds.length && !canSend) return;
    const state = this.db.getReadingState(entry.id, { includePages: false });
    if (latest.tags.includes("intel") && !this.reasons) {
      this.reasons = new Map(
        this.allIntel().flatMap((item) =>
          item.savedEntryId && item.whyItMatters ? [[item.savedEntryId, item.whyItMatters] as const] : [],
        ),
      );
    }
    let reason = this.reasons?.get(entry.id);
    if (!reason && latest.tags.includes("intel")) {
      // Very old imports can have lost the news item but retained its original,
      // multi-paragraph explanation. Only trust the initial revision. Persist
      // its hash and length so later personal additions still sync normally.
      const key = "original-reason:" + entry.id;
      const saved = this.previous(key);
      for (const header of latest.note.matchAll(/(?:^|\n\n)(?:关注理由：|Why it matters:\n)/giu)) {
        const raw = latest.note.slice(header.index + header[0].length);
        if (!raw) continue;
        if (latest.revision === 1 && !saved.hash && header.index === 0) {
          this.remember(key, { size: raw.length, hash: fingerprint(raw) });
          reason = raw;
          break;
        } else if (typeof saved.size === "number") {
          const snippet = raw.slice(0, saved.size);
          if (fingerprint(snippet) === saved.hash) {
            reason = snippet;
            break;
          }
        }
      }
    }
    const partsFor = (doc: LibraryEntry) => documentParts(doc, state.paragraphs, reason);
    const parts = partsFor(latest);
    const reviseExcerpt = (old: SyncNote, next?: SyncNote) => {
      if (!old.anchor.startsWith("mobile-")) return;
      const latest = this.db.getEntry(entry.id);
      if (!latest) return;
      const copy = mobileExcerpt(old);
      const start = latest.note.indexOf(copy);
      const end = start + copy.length;
      if (
        start < 0 ||
        (start > 0 && latest.note.slice(start - 2, start) !== "\n\n") ||
        (end < latest.note.length && latest.note.slice(end, end + 2) !== "\n\n")
      )
        return;
      const before = latest.note.slice(0, start).trimEnd(),
        after = latest.note.slice(end).trimStart();
      const updated = [before, next ? mobileExcerpt(next) : "", after].filter(Boolean).join("\n\n");
      if (updated !== latest.note)
        this.db.updateEntry({ id: entry.id, expectedRevision: latest.revision, note: updated });
    };
    const send = async (p: SyncNote, id?: string, digest?: string) => {
      if (!canSend || p.hidden || p.mergedInto || !p.quote) return;
      const now = this.db.getEntry(entry.id);
      if (
        !now ||
        !this.mayShare(now) ||
        now.blobSha256 !== entry.blobSha256 ||
        now.body !== entry.body ||
        now.url !== entry.url
      )
        return;
      // A previous annotation can have awaited a network response. Re-read
      // before sending, including hidden/merged flags and post-snapshot edits.
      if (p.anchor === DOCUMENT_NOTE) {
        if (partsFor(now).note !== p.note) return;
      } else {
        const fresh = this.db
          .getReadingState(entry.id, { includePages: false })
          .paragraphs.find((q) => q.anchor === p.anchor);
        if (
          !fresh ||
          fresh.hidden ||
          fresh.mergedInto ||
          fresh.updatedAt !== p.updatedAt ||
          fingerprint(noteData(fresh)) !== fingerprint(noteData(p))
        )
          return;
      }
      const hints: { prefix?: string; suffix?: string; cfi?: string } = {};
      if (!id && this.client.versioned && p.anchor !== DOCUMENT_NOTE) {
        const rows = readBlocks();
        const idx = rows.findIndex((q) => q.anchor === p.anchor);
        if (idx !== -1) {
          hints.prefix = rows[idx - 1]?.text.slice(-80);
          hints.suffix = rows[idx + 1]?.text.slice(0, 80);
        }
        if (entry.kind === "epub")
          hints.cfi = this.db.getEntryChapters(entry.id).find((c) => c.chapterIndex === p.physicalPage)?.cfi;
      }
      const result = await this.sendAnnotation(source, p, id, digest, hints);
      if (result.deleted) present.delete(result.id);
      else present.add(result.id);
    };
    // Idle polling may see the same few highlights in a book with tens of
    // thousands of paragraphs. Resolve text only when a mapping changes.
    let blocks: ReturnType<typeof splitEntryIntoParagraphBlocks> | undefined;
    const readBlocks = () =>
      (blocks ??= splitEntryIntoParagraphBlocks(latest, this.db.getEntryPages(entry.id)));
    const annotations = new Map<string, SyncNote>(state.paragraphs.map((p) => [p.anchor, p]));
    // Notes appended by MCP are document-level. Keep them separate from paragraph highlights
    // and never reflect a mobile annotation or a conflict record back as another note.
    const document: SyncNote = {
      anchor: DOCUMENT_NOTE,
      physicalPage: 1,
      get quote() {
        return readBlocks()[0]?.text || latest.title;
      },
      note: parts.note,
      highlighted: false,
      marked: false,
      updatedAt: latest.updatedAt,
    };
    annotations.set(DOCUMENT_NOTE, document);
    const seen = new Set<string>();
    for (const item of raw) {
      const annotation = asRow(item);
      const id = text(annotation.id);
      const quote = text(annotation.quote);
      const note = text(annotation.note);
      if (!id || (!quote && !note)) continue;
      const locator = asRow(annotation.locator);
      const anchor = text(locator.wagent_anchor);
      const mappingKey = "annotation:" + sourceId + ":" + id;
      const last = this.previous(mappingKey);
      const incoming = {
        note,
        highlighted: annotation.highlight !== false,
        marked: annotation.question === true,
        ...(annotation.highlight !== false && text(locator.wagent_color)
          ? { highlightColor: text(locator.wagent_color) }
          : {}),
      };
      const remoteDigest = fingerprint(incoming);
      const mapped = text(last.anchor);
      if (mapped && last.digest === remoteDigest && annotations.has(mapped)) {
        const current = annotations.get(mapped)!;
        if (canSend && !seen.has(mapped) && fingerprint(noteData(current)) !== remoteDigest)
          await send(current, id, remoteDigest);
        seen.add(mapped);
        continue;
      }
      const isDocument = (last.anchor || anchor) === DOCUMENT_NOTE;
      if (!locator.page && entry.kind === "epub" && (locator.cfi || locator.href)) {
        const step = /^epubcfi\(\/6\/(\d+)(?:\[.*?\])?!/u.exec(text(locator.cfi))?.[1];
        const rawHref = text(locator.href).split("#")[0]?.replace(/^\.\//u, "");
        const chapters = this.db
          .getEntryChapters(entry.id)
          .filter(
            (ch) =>
              (step && ch.cfi.startsWith("epubcfi(/6/" + step + "!")) ||
              (rawHref && (ch.href === rawHref || ch.href.endsWith("/" + rawHref))),
          );
        if (chapters.length === 1) locator.page = chapters[0]!.chapterIndex;
      }
      const block = isDocument
        ? undefined
        : matchAnnotation(
            readBlocks(),
            locator,
            quote,
            text(annotation.prefix),
            text(annotation.suffix),
            mapped || anchor,
          );
      const localAnchor = isDocument
        ? DOCUMENT_NOTE
        : block?.anchor || text(last.anchor) || "mobile-" + fingerprint([sourceId, id]);
      const current = annotations.get(localAnchor);
      if (!isDocument && this.allowPull) {
        const fresh = this.db
          .getReadingState(entry.id, { includePages: false })
          .paragraphs.find((p) => p.anchor === localAnchor);
        if (
          fresh?.updatedAt !== current?.updatedAt ||
          (fresh &&
            current &&
            (fresh.hidden !== current.hidden ||
              fresh.mergedInto !== current.mergedInto ||
              fingerprint(noteData(fresh)) !== fingerprint(noteData(current))))
        ) {
          seen.add(localAnchor);
          this.warnings.push("刚有一条本机批注发生变化，下一轮将重新核对");
          continue;
        }
      }
      const localDigest = current ? fingerprint(noteData(current)) : "";
      const alreadyMapped = seen.has(localAnchor);
      seen.add(localAnchor);
      if (current?.hidden || current?.mergedInto) continue;
      const collision = current && (current.note || current.highlighted || current.marked) && !last.digest;
      if (remoteDigest === localDigest) {
        if (last.digest !== localDigest)
          this.remember(mappingKey, { anchor: localAnchor, digest: localDigest });
        continue;
      }
      if (current && last.digest === remoteDigest) {
        if (this.allowPush && this.shareNotes) {
          await send(current, id, remoteDigest);
        }
        continue;
      }
      if (!this.allowPull) continue;
      if (alreadyMapped || collision || (current && last.digest && localDigest !== last.digest)) {
        // A phone and a computer edited the same note separately. Retain both until reconciled.
        const conflict = this.db.appendNoteIdempotent({
          entryId: entry.id,
          idempotencyKey: fingerprint([sourceId, id, remoteDigest, entry.id]),
          text: `[另一设备的批注] ${quote}${note ? "\n" + note : ""}`.replace(
            /\r?\n(?:[ \t]*\r?\n)+/gu,
            "\n",
          ),
        });
        if (!conflict.deduplicated) this.counts.notesPulled += 1;
        this.warnings.push("同一段有不同批注，已保留本地内容并将远端版本附到文献笔记");
        continue;
      }
      if (isDocument) {
        const currentEntry = this.db.getEntry(entry.id);
        if (!currentEntry || currentEntry.revision !== latest.revision) continue;
        const additional = parts.local;
        this.db.updateEntry({
          id: entry.id,
          expectedRevision: currentEntry.revision,
          note: [note, additional].filter(Boolean).join("\n\n"),
        });
        this.remember(mappingKey, { anchor: DOCUMENT_NOTE, digest: remoteDigest });
        this.counts.notesPulled += 1;
        continue;
      }
      const page = Number(locator.page);
      const saved = this.db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage:
          block?.physicalPage ?? current?.physicalPage ?? (Number.isSafeInteger(page) && page > 0 ? page : 1),
        anchor: localAnchor,
        quote: block?.text || quote || entry.title,
        highlightColor: text(locator.wagent_color),
        ...incoming,
      });
      if (current) reviseExcerpt(current, saved);
      if (!block && !last.digest) {
        this.db.appendNoteIdempotent({
          entryId: entry.id,
          idempotencyKey: fingerprint([sourceId, id, entry.id]),
          text: `[${incoming.marked ? "手机疑问" : "手机笔记"}] ${quote}${note ? "\n" + note : ""}`,
        });
      }
      annotations.set(localAnchor, saved);
      this.remember(mappingKey, { anchor: localAnchor, digest: remoteDigest });
      this.counts.notesPulled += 1;
    }

    // A complete list is authoritative for previously observed IDs, including
    // notes first made on a phone. Do not recreate them on a later opt-in.
    for (const id of previousIds) {
      if (present.has(id)) continue;
      const mapping = this.previous("annotation:" + sourceId + ":" + id);
      const anchor = text(mapping.anchor);
      if (!anchor || seen.has(anchor)) continue;
      seen.add(anchor);
      const local = annotations.get(anchor);
      if (!local || local.hidden || local.mergedInto) continue;
      const digest = fingerprint(noteData(local));
      this.remember("posted:" + sourceId + ":" + anchor, { digest });
      if (mapping.digest !== digest) {
        this.warnings.push("另一台设备删除了你刚编辑的批注。修改已保留在本机，继续编辑后可重新同步");
        continue;
      }
      if (!this.allowPull) continue;
      if (anchor === DOCUMENT_NOTE) {
        const current = this.db.getEntry(entry.id);
        if (!current || partsFor(current).note !== local.note) continue;
        this.db.updateEntry({
          id: entry.id,
          expectedRevision: current.revision,
          note: partsFor(current).local,
        });
      } else {
        const fresh = this.db
          .getReadingState(entry.id, { includePages: false })
          .paragraphs.find((p) => p.anchor === anchor);
        if (!fresh || fingerprint(noteData(fresh)) !== digest) continue;
        reviseExcerpt(fresh);
        this.db.upsertReadingParagraph({
          entryId: entry.id,
          anchor,
          physicalPage: fresh.physicalPage,
          quote: fresh.quote,
          note: "",
          marked: false,
          highlighted: false,
          highlightColor: "",
        });
      }
      this.counts.notesPulled++;
    }
    if (canSend)
      for (const p of [...state.paragraphs, document]) {
        if (
          seen.has(p.anchor) ||
          p.hidden ||
          p.mergedInto ||
          p.anchor.startsWith("mobile-") ||
          !(p.note || p.highlighted || p.marked) ||
          !p.quote
        )
          continue;
        const digest = fingerprint(noteData(p));
        const posted = "posted:" + sourceId + ":" + p.anchor;
        if (this.previous(posted).digest === digest) continue;
        if (
          !prior.entryId &&
          latest.tags.includes("vps-sync") &&
          this.db.knownImportedMark(p.anchor, digest)
        ) {
          this.remember(posted, { digest });
          continue;
        }
        await send(p);
      }
    const ids = [...present].sort();
    if (ids.length || previousIds.length) {
      const updated = { entryId: entry.id, version: asRow(source.version).id, ids };
      if (JSON.stringify(updated) !== JSON.stringify(prior)) this.remember(ledger, updated);
    }
  }

  private async sendAnnotation(
    source: Row,
    paragraph: SyncNote,
    annotationId?: string,
    previousDigest?: string,
    hints: { prefix?: string; suffix?: string; cfi?: string } = {},
  ) {
    const sourceId = text(source.id);
    const digest = fingerprint(noteData(paragraph));
    const key = fingerprint([sourceId, paragraph.anchor, digest, previousDigest, paragraph.updatedAt]);
    const { note, marked, highlighted } = paragraph;
    if (note.length > 20_000) throw new RelayError("批注超过服务端长度限制，已在本地完整保留");
    let id = annotationId;
    let deleted = false;
    if (this.client.versioned) {
      const tag = text(source.annotation_etag);
      if (!/^"zx-notes-[a-f\d]{64}"$/u.test(tag)) throw new RelayError("缺少批注版本，保留本机修改");
      const response = await this.client.request(
        "hub/mac/sync-annotation",
        {
          source_id: sourceId,
          version_id: asRow(source.version).id,
          annotation_id: id,
          note,
          question: marked,
          highlight: highlighted,
          prefix: hints.prefix,
          suffix: hints.suffix,
          quote: paragraph.quote.slice(0, 4000),
          locator: {
            page: paragraph.physicalPage,
            cfi: hints.cfi,
            wagent_anchor: paragraph.anchor,
            wagent_color: paragraph.highlightColor ?? "",
          },
        },
        35000,
        undefined,
        "PUT",
        tag,
      );
      if (response.status === 412) throw new RelayError("批注刚在另一台设备更新，本机内容已保留");
      if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
      const result = asRow(await response.json());
      id = text(result.annotation_id);
      if (!id || (annotationId && id !== annotationId) || !text(result.annotation_etag))
        throw new RelayError("未收到批注确认");
      deleted = result.deleted === true;
      source.annotation_etag = result.annotation_etag;
    } else if (!id) {
      const created = await this.client.action(
        "reading.highlight",
        {
          source_id: sourceId,
          note,
          question: marked,
          quote: paragraph.quote.slice(0, 4000),
          locator: {
            page: paragraph.physicalPage,
            wagent_anchor: paragraph.anchor,
            wagent_color: paragraph.highlightColor || undefined,
          },
        },
        key,
      );
      id = text(created.annotation_id);
      if (!id) throw new RelayError("服务端未返回新批注编号");
    }
    if (!this.client.versioned && (annotationId || !highlighted)) {
      await this.client.action(
        "reading.edit_annotation",
        {
          annotation_id: id,
          note,
          question: marked,
          highlight: highlighted,
        },
        key,
      );
    }
    this.remember("annotation:" + sourceId + ":" + id, { anchor: paragraph.anchor, digest });
    this.remember("posted:" + sourceId + ":" + paragraph.anchor, { digest });
    this.counts.notesPushed += 1;
    return { id, deleted };
  }

  private async syncBundles(): Promise<void> {
    const index = await this.client.bilingualIndex();
    const remoteKeys = new Map<string, Row>();
    const linked = this.allIntel();
    if (this.allowPush) this.indexArticleScope(linked);
    const intelByUrl = new Map(linked.filter((it) => it.url).map((it) => [normalizeLookupUrl(it.url), it]));
    const intelById = new Map(linked.filter((it) => it.savedEntryId).map((it) => [it.savedEntryId, it]));
    const blocked = new Set<string>();
    const verifiedLegacy = new Set<string>();
    const pendingAtStart = unconfirmed(this.db, this.permit).entries;
    const observed = new Map<string, string>();
    const receive = async (summary: Row, prefetched?: Row, requestedId?: string) => {
      const key = text(summary.bundle_key);
      if (!key || containsCredentialLink(key)) return;
      remoteKeys.set(key, summary);
      const fromIntel = Boolean(summary.intel_id) || summary.kind === "paper" || summary.kind === "blog";
      if (fromIntel ? !this.config.syncIntel : !this.config.syncLibrary) return;
      const previous = this.previous("bundle:" + key);
      const entryId = text(previous.entryId) || requestedId || "";
      // The Hub may have stored this exact version just before the queue's
      // completion acknowledgement was lost. Read it back once to clear a
      // matching hold without replaying the upload or charging another model.
      if (
        !prefetched &&
        (this.client.versioned || !this.allowPush) &&
        !pendingAtStart.has(entryId) &&
        !previous.missingBlocks &&
        previous.updatedAt &&
        previous.updatedAt === summary.updated_at
      )
        return;
      const url = normalizeLookupUrl(text(summary.url));
      if (this.blockedKeys.has(key)) {
        blocked.add(key);
        return;
      }
      const publicLink = libraryLink(url);
      const sourceId = text(summary.source_id);
      const mapped =
        sourceId && (this.currentSources.get(sourceId) ?? text(this.previous("source:" + sourceId).entryId));
      if (sourceId && this.config.syncLibrary && this.allowPull && !mapped) {
        // An original which failed verification is retried as a whole next time.
        blocked.add(key);
        return;
      }
      let entry =
        (mapped && this.db.getEntry(mapped)) ||
        (entryId && this.db.getEntry(entryId)) ||
        (publicLink && this.db.findEntryByUrl(publicLink)) ||
        null;
      if (
        entry &&
        fromIntel &&
        !this.config.syncLibrary &&
        !intelById.has(entry.id) &&
        !entry.tags.includes("intel")
      ) {
        blocked.add(key);
        return;
      }
      if (!this.allowPull && !entry) return;
      if (
        this.client.pageTranslations &&
        entry?.kind === "pdf" &&
        sourceId &&
        this.currentSources.get(sourceId) !== entry.id
      ) {
        blocked.add(key);
        return;
      }
      blocked.add(key);
      await this.attempt("拉取双语全文", async () => {
        const bundle = prefetched ?? asRow(await this.client.readBilingual(key));
        if (bundle.bundle_key !== undefined && text(bundle.bundle_key) !== key)
          throw new RelayError("远端双语包标识不符，已停止覆盖");
        if (!this.client.versioned) observed.set(key, fingerprint(bundle));
        if (!Array.isArray(bundle.paragraphs) || !bundle.paragraphs.length) {
          throw new RelayError("远端双语包缺少正文");
        }
        const starts: number[] = [];
        const paragraphs = unpackParagraphs(bundle.paragraphs, starts);
        if (!paragraphs.length) throw new RelayError("远端双语包正文无效");
        if (entry && verifiedOldProjection(previous, entry.id, key, bundle, paragraphs)) {
          // The other side still has our own unedited, pre-upgrade projection.
          // Importing it would attach repeated machine translations to clean text.
          verifiedLegacy.add(key);
          blocked.delete(key);
          this.remember("bundle:" + key, { ...previous, updatedAt: summary.updated_at });
          return;
        }
        if (!entry && this.allowPull) {
          const sections = Array.isArray(bundle.sections) ? bundle.sections.map(asRow) : [];
          // A relay section offset addresses packed groups, not individual
          // paragraphs. The paragraph's own section survives a truncated TOC.
          const headings = new Map<number, string>();
          for (const section of sections) {
            const start = starts[Number(section.start_paragraph)];
            if (start !== undefined) headings.set(start, text(section.title));
          }
          const pages = [];
          const legacyPages = paragraphs.every((item) => item.kind === "wagent-page");
          let page: string[] = [];
          let size = 0;
          for (const [index, p] of paragraphs.entries()) {
            if (legacyPages) {
              pages.push({ physicalPage: index + 1, text: p.original, extractionStatus: "ok" as const });
              continue;
            }
            const heading =
              headings.get(index) ||
              (p.section && p.section !== paragraphs[index - 1]?.section ? p.section : "");
            const content =
              p.kind === "heading"
                ? "## " + p.original
                : heading
                  ? "## " + heading + "\n\n" + p.original
                  : p.original;
            if (size + content.length > LIBRARY_MAX_BODY_CHARS && page.length) {
              pages.push({
                physicalPage: pages.length + 1,
                text: page.join("\n\n"),
                extractionStatus: "ok" as const,
              });
              page = [];
              size = 0;
            }
            page.push(content);
            size += content.length + 2;
          }
          if (page.length)
            pages.push({
              physicalPage: pages.length + 1,
              text: page.join("\n\n"),
              extractionStatus: "ok" as const,
            });
          entry = this.db.saveEntry({
            kind: bundle.kind === "note" || summary.kind === "note" ? "note" : publicLink ? "web" : "file",
            url: publicLink,
            title: (text(bundle.translated_title) || text(bundle.title) || "双语文献").slice(0, 300),
            body: pages[0]?.text ?? "",
            pages: pages.length > 1 ? pages : undefined,
            tags: [
              "vps-sync",
              "vps-bilingual",
              "vps-layout-2",
              ...([bundle.kind, summary.kind].some((kind) => kind === "paper" || kind === "pdf")
                ? ["vps-paper"]
                : []),
              ...(legacyPages ? ["vps-page-translations"] : []),
              ...(fromIntel ? ["intel"] : []),
            ],
          });
          const intel = intelByUrl.get(url);
          if (intel && !intel.savedEntryId)
            this.db.updateIntelItemState({ id: intel.id, savedEntryId: entry.id });
          this.counts.libraryPulled += 1;
        }
        if (!entry) return;
        const companion = intelByUrl.get(url);
        if (companion && !companion.savedEntryId) {
          this.db.updateIntelItemState({ id: companion.id, savedEntryId: entry.id });
          intelById.set(entry.id, companion);
        }
        const priorIdentity = this.previous("entry-key:" + entry.id);
        this.remember("entry-key:" + entry.id, {
          key,
          sourceId,
          projection: entry.tags.includes("vps-bilingual")
            ? (priorIdentity.projection ?? contentDigest(entry))
            : undefined,
          kind: bundle.kind || summary.kind,
          originId: bundle.entry_id ?? summary.entry_id,
          intelId: bundle.intel_id ?? summary.intel_id,
        });
        const verifiedPdf = !!(
          entry.kind === "pdf" &&
          entry.blobSha256 &&
          this.client.versioned &&
          sourceId &&
          bundle.source_id === sourceId &&
          this.currentSources.get(sourceId) === entry.id &&
          this.previous("binding:" + entry.id).digest === entry.blobSha256
        );
        const pending = unconfirmed(this.db, this.permit).entries.get(entry.id);
        const result = await this.mergeTranslations(
          entry,
          paragraphs,
          previous,
          verifiedPdf,
          Boolean(pending),
        );
        if (this.client.pageTranslations && bundle.legacy_pages && !result.conflict) {
          if (!verifiedPdf) throw new RelayError("旧版整页译文缺少原书校验，已暂停合并");
          const added = this.restorePageCopies(entry, bundle.legacy_pages);
          if (added) result.pulled = true;
        }
        if (result.pulled) this.counts.bilingualPulled += 1;
        if (result.conflict) {
          this.warnings.push("本地与远端译文有冲突，已保留两端版本并暂停覆盖该文献");
          return;
        }
        const local = await this.buildBundle(entry, key, intelById.get(entry.id) ?? intelByUrl.get(url));
        const sentPages = local?.legacy_pages?.pages.length ?? 0;
        const receivedPages = asRow(bundle.legacy_pages).pages;
        const extraPages = sentPages > (Array.isArray(receivedPages) ? receivedPages.length : 0);
        const synchronized = !result.hasLocalUpdates && !result.missingBlocks && !extraPages;
        this.remember("bundle:" + key, {
          format: 2,
          entryId: entry.id,
          updatedAt: summary.updated_at,
          digest: synchronized ? fingerprint(local) : previous.digest,
          baseline: result.baseline,
          missingBlocks: result.missingBlocks,
        });
        if (pending && synchronized && this.allowPull && paragraphs.some((p) => p.translation))
          confirmResult(this.db, pending);
        if (!result.missingBlocks) blocked.delete(key);
      });
    };
    for (const [offset, summary] of index.items.entries()) {
      this.client.transfer = { action: "translations", index: offset + 1, total: index.items.length };
      await receive(summary);
    }
    this.client.transfer = undefined;
    if (!this.allowPush && index.complete) return;
    const absent = new Set<string>();
    const probe = async (key: string, entryId: string) => {
      if (
        index.complete ||
        remoteKeys.has(key) ||
        absent.has(key) ||
        blocked.has(key) ||
        this.blockedKeys.has(key) ||
        containsCredentialLink(key)
      )
        return;
      // A GET still sends the document URL or local entry ID. A pull-only
      // device may revisit a key the same Hub previously acknowledged, but
      // must not disclose unseen local entries to fill a truncated index.
      if (!this.allowPush && this.previous("bundle:" + key).entryId !== entryId) return;
      let exact: Row;
      try {
        exact = asRow(await this.client.readBilingual(key));
      } catch (error) {
        this.client.signal.throwIfAborted();
        if (error instanceof MissingBilingual) {
          absent.add(key);
          return;
        }
        throw new RelayError("双语目录超出单页，按文献核对失败，已暂停上传");
      }
      if (text(exact.bundle_key) !== key) throw new RelayError("按文献核对时双语包标识不符，已暂停上传");
      await receive(exact, exact, entryId);
    };
    const pending: {
      key: string;
      entryId: string;
      digest: string;
      payload: NonNullable<Awaited<ReturnType<SyncRun["buildBundle"]>>>;
    }[] = [];
    const held = unconfirmed(this.db, this.permit);
    for (const summary of this.allEntries()) {
      if (
        this.restrictedArticle(summary) ||
        (index.complete && held.entries.has(summary.id)) ||
        !shareEntry(summary, this.shareNotes, this.db)
      )
        continue;
      const url = normalizeLookupUrl(summary.url);
      const intel =
        intelById.get(summary.id) ?? (summary.tags.includes("intel") ? intelByUrl.get(url) : undefined);
      if (intel || summary.tags.includes("intel") ? !this.config.syncIntel : !this.config.syncLibrary)
        continue;
      const remoteKey =
        text(this.previous("binding:" + summary.id).bundleKey) ||
        text(this.previous("entry-key:" + summary.id).key);
      let key = remoteKey || (url ? "url:" + url : "entry:" + summary.id);
      await probe(key, summary.id);
      const owningSource = text(remoteKeys.get(key)?.source_id);
      const linkedSource = text(this.previous("binding:" + summary.id).sourceId);
      if (
        owningSource &&
        (owningSource !== linkedSource ||
          (this.currentSources.size && this.currentSources.get(owningSource) !== summary.id))
      ) {
        if (!linkedSource || this.currentSources.get(linkedSource) !== summary.id) continue;
        key = "source:" + linkedSource;
      }
      const boundEntry = text(this.previous("bundle:" + key).entryId);
      if (boundEntry && boundEntry !== summary.id) {
        if (!linkedSource || this.currentSources.get(linkedSource) !== summary.id) continue;
        key = "source:" + linkedSource;
      }
      // A source collision can switch the destination from a URL or entry
      // key to a source key. Verify this second path before publishing too.
      await probe(key, summary.id);
      if (!this.allowPush || held.entries.has(summary.id) || blocked.has(key) || this.blockedKeys.has(key))
        continue;
      const destination = remoteKeys.get(key);
      const destinationSource = text(destination?.source_id);
      const destinationEntry = text(this.previous("bundle:" + key).entryId);
      if (
        (destinationSource && destinationSource !== linkedSource) ||
        (destinationEntry && destinationEntry !== summary.id)
      ) {
        this.warnings.push("目标双语包已关联其他资料，已保留两端内容");
        continue;
      }
      if (
        this.client.pageTranslations &&
        linkedSource &&
        summary.kind === "pdf" &&
        this.currentSources.get(linkedSource) !== summary.id
      )
        continue;
      const previous = this.previous("bundle:" + key);
      if (previous.missingBlocks || (remoteKeys.has(key) && !previous.entryId)) continue;
      const entry = this.db.getEntry(summary.id);
      if (!entry) continue;
      await this.attempt("准备双语全文", async () => {
        const payload = await this.buildBundle(entry, key, intel);
        if (!payload || containsCredentialLink(JSON.stringify(payload))) return;
        const digest = fingerprint(payload);
        // Old relays kept only 400 bundles. A prior receipt is not proof the
        // current server still has the document. Only repair absent records
        // with a complete index and a conditional create on the upgraded Hub.
        const restore = this.client.bundleRows > 300 && index.complete && !remoteKeys.has(key);
        if (!restore && previous.digest === digest) {
          if (remoteKeys.has(key)) this.confirmedBundles.add(entry.id);
          return;
        }
        // Before replacing a legacy projection, verify the complete remote version
        // including edit flags. Old per-paragraph digests did not cover those flags.
        if (previous.format !== 2 && previous.digest && remoteKeys.has(key) && !verifiedLegacy.has(key)) {
          const current = asRow(await this.client.readBilingual(key));
          if (
            !Array.isArray(current.paragraphs) ||
            !verifiedOldProjection(previous, entry.id, key, current, unpackParagraphs(current.paragraphs))
          ) {
            throw new RelayError("旧版正文在另一台设备上发生了变化，已暂停覆盖该文献");
          }
          if (!this.client.versioned) observed.set(key, fingerprint(current));
        }
        pending.push({ key, entryId: summary.id, digest, payload });
      });
    }

    // The relay limits each request to 40 bundles. Bound JSON bytes too so a
    // group of mid-size PDFs fits through a reverse proxy with a 1 MiB limit.
    // A single document is atomic. Its identity must never be split across calls.
    for (let i = 0; i < pending.length; ) {
      let batch: typeof pending = [];
      let bytes = 0;
      while (i < pending.length && batch.length < 40) {
        const record = pending[i]!;
        const cost = Buffer.byteLength(JSON.stringify(record.payload)) + 1;
        if (batch.length && bytes + cost > 800 * 1024) break;
        batch.push(record);
        bytes += cost;
        i++;
      }
      // A short or fully paged list can still miss a just-created bundle.
      // Legacy servers have no conditional write. Probe every destination,
      // including new keys, after preparing the batch and before posting it.
      if (!this.client.versioned) {
        const verified: typeof pending = [];
        for (const record of batch) {
          const { key, entryId } = record;
          const previous = remoteKeys.get(key);
          let latest: Row;
          try {
            latest = asRow(await this.client.readBilingual(key));
          } catch (error) {
            this.client.signal.throwIfAborted();
            if (!previous && error instanceof MissingBilingual) {
              verified.push(record);
              continue;
            }
            throw new RelayError("双语包存在状态未获确认，本批未上传");
          }
          if (!previous) {
            if (text(latest.bundle_key) !== key || !Array.isArray(latest.paragraphs))
              throw new RelayError("服务端未确认目标双语包，本批未上传");
            const before = this.warnings.length;
            await receive(latest, latest, entryId);
            if (before === this.warnings.length)
              this.warnings.push("另一台设备刚上传同一份译文，已停止覆盖，请重新同步");
            continue;
          }
          if (
            (latest.bundle_key !== undefined && text(latest.bundle_key) !== key) ||
            !observed.has(key) ||
            observed.get(key) !== fingerprint(latest)
          )
            throw new RelayError("另一台设备刚更新了译文，已暂停覆盖，请重新同步");
          verified.push(record);
        }
        batch = verified;
        if (!batch.length) continue;
      }
      this.checkArticleScope();
      const confirmed = asRow(
        await this.client.json(
          "hub/mac/sync-bilingual",
          {
            worker_id: this.config.workerId,
            bundles: batch.map(({ key, payload }) =>
              this.client.versioned
                ? { ...payload, expected_updated_at: text(remoteKeys.get(key)?.updated_at) }
                : payload,
            ),
          },
          60_000,
        ),
      );
      if (Number(confirmed.synced_count) !== batch.length) throw new RelayError("双语包未获完整确认，请重试");
      for (const { key, entryId, digest, payload } of batch) {
        this.confirmedBundles.add(entryId);
        const baseline = unpackParagraphs(payload.paragraphs).map((p) =>
          fingerprint([p.original, p.translation]),
        );
        this.remember("bundle:" + key, {
          format: 2,
          entryId,
          digest,
          baseline,
          updatedAt: confirmed.updated_at,
        });
      }
      this.counts.bilingualPushed += batch.length;
    }
  }

  private async resolveBundle(entry: LibraryEntry, remote?: readonly BundleParagraph[], verifiedPdf = false) {
    // PDF geometry is the same bounded cache used by the interactive reader. Read
    // annotations after any async work and never send them for a superseded file.
    const geometry = entry.kind === "pdf" ? await this.pdfPages?.(entry.id) : undefined;
    this.client.signal.throwIfAborted();
    if (entry.kind === "pdf") {
      const latest = this.db.getEntry(entry.id);
      if (!latest || latest.blobSha256 !== entry.blobSha256 || latest.revision !== entry.revision)
        throw new RelayError("文档刚更新，将在下次同步时重新读取");
    }
    const state = this.db.getReadingState(entry.id, { includePages: false });
    const pages = geometry ?? this.db.getEntryPages(entry.id);
    const { blocks, used } = resolveReadingBlocks(entry, pages, state.paragraphs);
    const translatedHeadings = new Set(
      remote?.filter((p) => p.kind === "heading").map((p) => cleanQuote(p.original)),
    );
    const content = blocks.filter((block) => {
      if (block.kind === "heading")
        return (
          translatedHeadings.has(cleanQuote(block.text)) ||
          !!extractStoredTranslation(block.stored?.analysisJson)
        );
      return !block.isAuthor || !!extractStoredTranslation(block.stored?.analysisJson);
    });
    const pageCopies =
      this.client.pageTranslations &&
      entry.kind === "pdf" &&
      entry.blobSha256 &&
      this.currentSources.get(text(this.previous("binding:" + entry.id).sourceId)) === entry.id
        ? legacyPageCopies(entry, this.db.getEntryPages(entry.id), state.paragraphs, used)
        : [];
    this.pageCopies.set(entry.id, pageCopies);
    const covered = new Set(pageCopies.map((c) => c.record));
    const unmatchedEdit = state.paragraphs.some(
      (p) =>
        !p.hidden &&
        !p.mergedInto &&
        !used.has(p) &&
        !covered.has(p) &&
        extractStoredTranslation(p.analysisJson)?.edited,
    );
    const pageCopy = entry.tags.includes("vps-page-translations");
    // For a legacy PDF that has *only* page translations, keep the complete
    // pages paired. Never attach a page translation to the first new segment.
    if (
      entry.kind === "pdf" &&
      (!remote || remote.every((p) => p.kind === "wagent-page")) &&
      !content.some((block) => extractStoredTranslation(block.stored?.analysisJson))
    ) {
      const oldPages = this.db.getEntryPages(entry.id);
      // Earlier PDF extractors flatten entire pages in a different text order.
      // A current SHA-256 binding plus a complete, sequential page list is the
      // only case where we accept a positional match without a matching quote.
      const importByPage =
        verifiedPdf &&
        remote?.length === entry.pageCount &&
        remote.length === oldPages.length &&
        remote.every(
          (item, i) =>
            item.kind === "wagent-page" &&
            item.section === `第 ${i + 1} 页` &&
            oldPages[i]?.physicalPage === i + 1 &&
            !!item.original.trim(),
        );
      if (remote && verifiedPdf && !importByPage)
        throw new RelayError("整页译文页序与当前 PDF 不符，已保留两端版本");
      const legacy = oldPages.map((page, index) => {
        const original = page.text.trim();
        const candidates = state.paragraphs.filter(
          (p) =>
            !p.hidden &&
            !p.mergedInto &&
            p.physicalPage === page.physicalPage &&
            (boundPageTranslation(entry, p) ||
              (p.quote.length >= Math.min(7000, original.length * 0.7) &&
                !!cleanQuote(p.quote) &&
                cleanQuote(original).startsWith(cleanQuote(p.quote)))) &&
            !!extractStoredTranslation(p.analysisJson),
        );
        const stored = candidates.length === 1 ? candidates[0] : undefined;
        const bound = stored && boundPageTranslation(entry, stored);
        const savedSource = bound
          ? text(parseRecord(stored.analysisJson).wholePageSource) || stored.quote
          : "";
        const incoming = importByPage && !stored && !candidates.length ? remote![index]?.original : "";
        if (
          incoming &&
          state.paragraphs.some(
            (p) =>
              p.anchor === "wagent-legacy-page-" + page.physicalPage && p.physicalPage === page.physicalPage,
          )
        )
          throw new RelayError("原有整页译文需要核对，已保留本机版本");
        return {
          text: savedSource || incoming || original,
          physicalPage: page.physicalPage,
          kind: "wagent-page",
          section: `第 ${page.physicalPage} 页`,
          stored,
          anchor: stored?.anchor ?? (incoming ? "wagent-legacy-page-" : "legacy-page-") + page.physicalPage,
        };
      });
      if ((importByPage || legacy.some((b) => b.stored)) && legacy.every((b) => b.text)) {
        const bound = new Set(legacy.map((b) => b.stored));
        if (
          state.paragraphs.some(
            (p) =>
              !p.hidden && !p.mergedInto && !bound.has(p) && extractStoredTranslation(p.analysisJson)?.edited,
          )
        )
          throw new RelayError("无法安全匹配旧版手工译文，已保留本机和服务器版本");
        return legacy;
      }
    }
    if (unmatchedEdit) throw new RelayError("有未能对应到正文的手工译文，已保留本机和服务器版本");
    return content.map((b) => ({ ...b, kind: pageCopy ? "wagent-page" : b.kind }));
  }

  // A mixed PDF has both current segments and a read-only archive of earlier
  // whole-page translations. Never insert these pages into the main text flow.
  private restorePageCopies(entry: LibraryEntry, value: unknown): boolean {
    const archive = asRow(value);
    const binding = this.previous("binding:" + entry.id);
    if (
      !entry.blobSha256 ||
      archive.blob_sha256 !== entry.blobSha256 ||
      archive.version_id !== binding.version ||
      archive.page_count !== entry.pageCount ||
      !Array.isArray(archive.pages) ||
      !archive.pages.length ||
      archive.pages.length > 300
    )
      throw new RelayError("旧版整页译文与原书不匹配，已保留两端版本");
    const records = this.db.getReadingState(entry.id, { includePages: false }).paragraphs;
    const existing = this.pageCopies.get(entry.id) ?? [];
    let lastPage = 0;
    const pending = [];
    for (const raw of archive.pages) {
      const page = asRow(raw);
      const n = page.page;
      const original = text(page.original),
        translation = text(page.translation);
      if (
        typeof n !== "number" ||
        !Number.isSafeInteger(n) ||
        n <= lastPage ||
        n > entry.pageCount ||
        !original ||
        !translation ||
        original.length > 12000 ||
        translation.length > 12000
      )
        throw new RelayError("整页译文页序或内容无效");
      lastPage = n;
      const saved = existing.filter((p) => p.record.physicalPage === n);
      if (
        saved.length === 1 &&
        saved[0]!.translation === translation &&
        saved[0]!.original === original &&
        saved[0]!.edited === (page.edited === true)
      )
        continue;
      const anchor = "wagent-legacy-page-" + n;
      if (saved.length || records.some((p) => p.physicalPage === n && p.anchor === anchor))
        throw new RelayError("整页译文有差异，已保留本机和服务器版本");
      pending.push({
        entryId: entry.id,
        physicalPage: n,
        anchor,
        quote: original,
        analysisPatch: { wholePageSource: original, translation, edited: page.edited === true },
      });
    }
    if (!pending.length) return false;
    if (!this.allowPull) throw new RelayError("有其他设备的旧版整页译文，请先拉取");
    this.client.signal.throwIfAborted();
    for (const item of pending) this.db.upsertReadingParagraph(item);
    return true;
  }

  private async mergeTranslations(
    entry: LibraryEntry,
    remote: BundleParagraph[],
    previous: Row,
    verifiedPdf = false,
    pendingLease = false,
  ) {
    const blocks = await this.resolveBundle(entry, remote, verifiedPdf);
    const occupied = new Set<number>();
    const match = new Map<number, number>();
    // Reserve every position where the full source still matches before trying
    // to relocate moved text. Repeated quotes are never assigned to the first hit.
    const positions = new Map<string, number[]>();
    for (const [i, b] of blocks.entries()) {
      const key = cleanQuote(b.text);
      if (remote[i] && cleanQuote(remote[i]!.original) === key) {
        match.set(i, i);
        occupied.add(i);
      } else {
        const ids = positions.get(key) ?? [];
        ids.push(i);
        positions.set(key, ids);
      }
    }
    const oldBaseline = Array.isArray(previous.baseline) ? previous.baseline : [];
    const baseline: string[] = [];
    let conflict = false;
    let pulled = false;
    let missingBlocks = false;
    let hasLocalUpdates = blocks.length > remote.length;
    for (const [index, incoming] of remote.entries()) {
      const quote = cleanQuote(incoming.original);
      let target = match.get(index);
      if (target === undefined) {
        const candidates = (positions.get(quote) ?? []).filter((i) => !occupied.has(i));
        const sameSection = candidates.filter(
          (i) => incoming.section && blocks[i]!.section === incoming.section,
        );
        if (sameSection.length === 1) target = sameSection[0];
        else if (candidates.length === 1) target = candidates[0];
        if (target !== undefined) occupied.add(target);
      }
      const block = target === undefined ? undefined : blocks[target];
      const digest = fingerprint([incoming.original, incoming.translation]);
      baseline.push(digest);
      if (!block) {
        if (incoming.edited) this.warnings.push("远端有无法定位的手改译文，已保留两端内容");
        missingBlocks = true;
        continue;
      }
      const record = block.stored;
      const local = extractStoredTranslation(record?.analysisJson);
      if (!local && !incoming.translation) continue;
      if (local && local.translation === incoming.translation && local.edited === incoming.edited) continue;
      const localDigest = fingerprint([incoming.original, local?.translation ?? ""]);
      const remoteChanged = oldBaseline[index] !== digest;
      const localChanged = oldBaseline[index] !== localDigest;
      if (
        local?.edited &&
        incoming.edited &&
        local.translation !== incoming.translation &&
        localChanged &&
        remoteChanged
      ) {
        if (this.allowPull) {
          this.db.appendNoteIdempotent({
            entryId: entry.id,
            idempotencyKey: fingerprint([entry.id, block.anchor, digest]),
            text: `[另一设备的手改译文 · 第 ${block.physicalPage} 页]\n${incoming.translation}`.replace(
              /\r?\n(?:[ \t]*\r?\n)+/gu,
              "\n",
            ),
          });
        }
        conflict = true;
        continue;
      }
      if (
        !incoming.translation ||
        (local?.edited && (!incoming.edited || !remoteChanged)) ||
        (local && !incoming.edited && localChanged && !pendingLease)
      ) {
        hasLocalUpdates = true;
        continue;
      }
      if (!this.allowPull) {
        missingBlocks = true;
        continue;
      }
      this.db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: record?.physicalPage ?? block.physicalPage,
        anchor: record?.anchor ?? block.anchor,
        quote: block.text,
        analysisPatch: {
          ...(block.anchor === "wagent-legacy-page-" + block.physicalPage
            ? { wholePageSource: block.text }
            : {}),
          translation: incoming.translation,
          edited: incoming.edited,
          sourceHash: null,
        },
      });
      pulled = true;
    }
    return { conflict, pulled, missingBlocks, hasLocalUpdates, baseline };
  }

  private async buildBundle(entry: LibraryEntry, key: string, intel?: IntelItemRecord) {
    if (!shareEntry(entry, this.shareNotes, this.db)) return null;
    if (
      !intel &&
      entry.kind === "epub" &&
      !this.db
        .getReadingState(entry.id, { includePages: false })
        .paragraphs.some((p) => extractStoredTranslation(p.analysisJson))
    )
      return null;
    const blocks = await this.resolveBundle(entry);
    const paragraphs: BundleParagraph[] = [];
    const identity = this.previous("entry-key:" + entry.id);
    const binding = this.previous("binding:" + entry.id);
    const sourceId =
      text(binding.sourceId) ||
      text(identity.sourceId) ||
      text(this.previous("original:" + entry.id).sourceId);
    if (this.client.versioned && sourceId && binding.digest && binding.digest !== contentDigest(entry))
      throw new RelayError("原文已修改，需要先同步新版本，已保留服务器的旧版译文");
    const locate = this.client.versioned && sourceId && binding.digest === contentDigest(entry);
    const copies = this.pageCopies.get(entry.id) ?? [];
    const pages = copies
      .map(({ record, original, translation, edited }) => ({
        page: record.physicalPage,
        original,
        translation,
        edited,
      }))
      .sort((a, b) => a.page - b.page);
    const mixed = locate && pages.length > 0 && blocks.some((p) => p.kind !== "wagent-page");
    if (
      mixed &&
      (pages.length > 300 ||
        pages.some(
          (p, i) =>
            p.page < 1 ||
            p.page > entry.pageCount ||
            pages[i - 1]?.page === p.page ||
            !p.original ||
            p.original.length > 12000 ||
            p.translation.length > 12000,
        ))
    )
      throw new RelayError("旧版整页译文不完整或同页有多份译文，请核对后再同步");
    const legacy_pages = mixed
      ? {
          version_id: text(binding.version),
          blob_sha256: entry.blobSha256,
          page_count: entry.pageCount,
          pages,
        }
      : undefined;
    const chapters = new Map(
      locate && entry.kind === "epub"
        ? this.db.getEntryChapters(entry.id).map((c) => [c.chapterIndex, c.cfi] as const)
        : [],
    );
    const lengths = new Map<number, number>();
    const offsets = new Map<number, number>();
    if (locate)
      for (const p of blocks) lengths.set(p.physicalPage, (lengths.get(p.physicalPage) ?? 0) + p.text.length);
    for (const block of blocks) {
      const record = block.stored;
      const translation = extractStoredTranslation(record?.analysisJson);
      const page = block.physicalPage;
      const cfi = chapters.get(page);
      const before = offsets.get(page) ?? 0;
      offsets.set(page, before + block.text.length);
      const progression = before > 0 ? (before + 0.5) / Math.max(1, lengths.get(page) ?? 0) : 0;
      const position =
        locate && /^p\d+-\d+-[a-f0-9]+$/u.test(block.anchor) && (entry.kind !== "epub" || cfi)
          ? { wagent_anchor: block.anchor, page, cfi, progression }
          : undefined;
      paragraphs.push({
        ...(position ? { locations: [position] } : {}),
        index: paragraphs.length,
        section: block.section,
        kind: block.kind,
        original: block.text,
        translation: translation?.translation ?? "",
        edited: translation?.edited ?? false,
      });
    }
    if (!paragraphs.length || (!intel && !paragraphs.some((p) => p.translation))) return null;
    // Keep the old wire layout where it fits, so upgrading the server does
    // not republish every unchanged book or invalidate existing positions.
    const packed = packParagraphs(paragraphs, 300) ??
      (this.client.bundleRows > 300 ? packParagraphs(paragraphs, this.client.bundleRows) : null);
    if (!packed) {
      this.oversize.add(entry.id);
      return null;
    }
    const sections = packed.flatMap((p, index) =>
      p.section && p.section !== packed[index - 1]?.section
        ? [{ title: p.section, start_paragraph: index }]
        : [],
    );
    const content = paragraphs
      .map((p) => p.original)
      .join("\n")
      .toLowerCase();
    const glossary = parseGlossaryText(this.db.getReadingPreference("translationGlossary"))
      .filter((term) => content.includes(term.source.toLowerCase()))
      .map((term) => (this.shareNotes ? term : { source: term.source, target: term.target }));
    const translatedTitle = [intel?.title, entry.title].find(
      (title) => title && /[\u4e00-\u9fff]/u.test(title),
    );
    return {
      bundle_key: key,
      url: key.startsWith("url:") ? key.slice(4) : null,
      entry_id: text(identity.originId) || entry.id,
      source_id: sourceId || null,
      intel_id: text(identity.intelId) || intel?.id || null,
      kind: privateNote(entry, this.db) ? "note" : text(identity.kind) || intel?.category || entry.kind,
      title: entry.title,
      translated_title: translatedTitle ?? null,
      sections: sections.map((section, index) => ({ ...section, index })),
      paragraphs: packed,
      ...(legacy_pages ? { legacy_pages } : {}),
      glossary,
    };
  }
}

function verifiedOldProjection(
  previous: Row,
  entryId: string,
  key: string,
  remote: Row,
  paragraphs: BundleParagraph[],
) {
  const baseline = previous.baseline;
  return (
    previous.format !== 2 &&
    !!previous.digest &&
    previous.entryId === entryId &&
    remote.entry_id === entryId &&
    remote.bundle_key === key &&
    Array.isArray(baseline) &&
    baseline.length > 0 &&
    baseline.length === paragraphs.length &&
    paragraphs.every((p, i) => !p.edited && fingerprint([p.original, p.translation]) === baseline[i])
  );
}

type AnnotationBlock = { anchor: string; physicalPage: number; text: string };
function matchAnnotation<T extends AnnotationBlock>(
  blocks: readonly T[],
  locator: Row,
  quote: string,
  prefix: string,
  suffix: string,
  anchor: string,
): T | undefined {
  const exact = anchor && blocks.find((p) => p.anchor === anchor);
  if (exact) return exact;
  const needle = cleanQuote(quote);
  if (!needle) return;
  const page = Number(locator.physical_page ?? locator.page);
  const candidates = blocks.filter((p) => !Number.isSafeInteger(page) || page < 1 || p.physicalPage === page);
  const matches = candidates.filter((p) => cleanQuote(p.text).includes(needle));
  if (matches.length === 1) return matches[0];
  if (matches.length < 2) return;
  const before = cleanQuote(prefix).slice(-48);
  const after = cleanQuote(suffix).slice(0, 48);
  if (before || after) {
    const contextual = matches.filter((p) => {
      const index = blocks.indexOf(p);
      const value = cleanQuote(p.text);
      const start = value.indexOf(needle);
      const leading = cleanQuote((blocks[index - 1]?.text ?? "") + " " + value.slice(0, start));
      const trailing = cleanQuote(value.slice(start + needle.length) + " " + (blocks[index + 1]?.text ?? ""));
      return (!before || leading.endsWith(before)) && (!after || trailing.startsWith(after));
    });
    if (contextual.length === 1) return contextual[0];
  }
  // Even a complete sentence can occur in several paragraphs. Without a
  // unique hit keep it as a detached excerpt, never guess the first match.
  return;
}

function mobileExcerpt(p: SyncNote) {
  return `[${p.marked ? "手机疑问" : "手机笔记"}] ${p.quote}${p.note ? "\n" + p.note : ""}`;
}

function documentParts(
  entry: Pick<LibraryEntry, "note" | "tags">,
  paragraphs: readonly SyncNote[],
  reason?: string,
) {
  const personal: string[] = [];
  const local: string[] = [];
  // A phone's quote can contain blank lines. Remove an exact generated copy
  // before splitting paragraphs, keeping real notes appended afterwards.
  let rest = entry.note;
  if (reason) {
    for (const prefix of ["关注理由：", "Why it matters:\n"]) {
      const auto = prefix + reason;
      const at = rest.indexOf(auto);
      const end = at + auto.length;
      if (
        at < 0 ||
        (at && rest.slice(at - 2, at) !== "\n\n") ||
        (end !== rest.length && rest.slice(end, end + 2) !== "\n\n")
      )
        continue;
      rest = (rest.slice(0, at) + rest.slice(end)).replace(/\n{3,}/gu, "\n\n").trim();
      local.push(auto);
      break;
    }
  }
  for (const p of paragraphs) {
    if (!p.anchor.startsWith("mobile-")) continue;
    const copy = mobileExcerpt(p);
    const start = rest.indexOf(copy);
    if (start < 0 || (start !== 0 && rest.slice(start - 2, start) !== "\n\n")) continue;
    const end = start + copy.length;
    if (end !== rest.length && rest.slice(end, end + 2) !== "\n\n") continue;
    rest = (rest.slice(0, start) + rest.slice(end)).replace(/\n{3,}/gu, "\n\n").trim();
    local.push(copy);
  }
  for (const paragraph of rest.split(/\r?\n\r?\n/u)) {
    const added = /^\[(?:手机笔记|手机疑问|另一设备的批注|另一设备的手改译文)/u.test(paragraph);
    const generated = entry.tags.includes("intel") && /^(?:关注理由：|Why it matters:\s*)/iu.test(paragraph);
    (added || generated ? local : personal).push(paragraph);
  }
  return { note: personal.join("\n\n").trim(), local: local.join("\n\n").trim() };
}

const DOCUMENT_NOTE = "wagent-document-note";
type SyncNote = Pick<
  LibraryReadingParagraph,
  "anchor" | "physicalPage" | "quote" | "note" | "marked" | "highlighted" | "updatedAt"
> & { readonly hidden?: boolean; readonly mergedInto?: string | null; readonly highlightColor?: string };

function noteData(p: SyncNote) {
  return {
    note: p.note,
    highlighted: p.highlighted,
    marked: p.marked,
    ...(p.highlighted && p.highlightColor ? { highlightColor: p.highlightColor } : {}),
  };
}

// Group adjacent short
// paragraphs with a Unicode paragraph separator so other desktops can unpack them.
function packParagraphs(paragraphs: BundleParagraph[], limit: number): BundleParagraph[] | null {
  if (paragraphs.some((item) => item.original.length > 12_000 || item.translation.length > 12_000))
    return null;
  if (paragraphs.length <= limit) return paragraphs;
  // A partial translation can have many short runs on either side of the
  // translated text. Retry with larger runs instead of rejecting a document
  // that would fit. Never mix edits, section boundaries or empty translations.
  function pack(groupSize: number) {
    const result: BundleParagraph[] = [];
    let count = 0;
    for (const item of paragraphs) {
      const previous = result.at(-1);
      if (
        previous &&
        count < groupSize &&
        previous.kind !== "heading" &&
        item.kind !== "heading" &&
        previous.section === item.section &&
        previous.edited === item.edited &&
        Boolean(previous.translation) === Boolean(item.translation) &&
        previous.original.length + item.original.length < 12_000 &&
        previous.translation.length + item.translation.length < 12_000 &&
        !item.original.includes("\u2029") &&
        !item.translation.includes("\u2029") &&
        (count > 1 || (!previous.original.includes("\u2029") && !previous.translation.includes("\u2029")))
      ) {
        if (previous.locations && item.locations)
          previous.locations = [...previous.locations, ...item.locations];
        else delete previous.locations;
        previous.kind = "wagent-group";
        previous.original += "\u2029" + item.original;
        if (item.translation) previous.translation += "\u2029" + item.translation;
        count++;
      } else {
        if (result.length === limit) return null;
        result.push({ ...item, index: result.length });
        count = 1;
      }
    }
    return result;
  }
  let lo = Math.ceil(paragraphs.length / limit);
  let result = pack(lo);
  if (result) return result;
  let hi = paragraphs.length;
  result = pack(hi);
  if (!result) return null;
  // Use the smallest feasible runs so the phone still shows short paragraphs.
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    const candidate = pack(mid);
    if (candidate) {
      result = candidate;
      hi = mid;
    } else lo = mid;
  }
  return result;
}

function unpackParagraphs(rows: unknown[], starts?: number[]): BundleParagraph[] {
  const result: BundleParagraph[] = [];
  for (const raw of rows) {
    starts?.push(result.length);
    const item = asRow(raw);
    const kind = text(item.kind) || "paragraph";
    const originals = kind === "wagent-group" ? text(item.original).split("\u2029") : [text(item.original)];
    const translations =
      kind === "wagent-group" ? text(item.translation).split("\u2029") : [text(item.translation)];
    if (
      (text(item.translation) && originals.length !== translations.length) ||
      originals.some((original) => !original.trim())
    ) {
      throw new RelayError("远端原文和译文的段落数不符，已保留本地及服务端版本");
    }
    for (const [index, original] of originals.entries()) {
      result.push({
        index: result.length,
        section: text(item.section) || null,
        kind,
        original,
        translation: translations[index] ?? "",
        edited: item.edited === true,
      });
    }
  }
  return result;
}

type Receipt = { entryId: string; signal: AbortSignal; confirmed: boolean; permit: Hold };

export class VpsSyncEngine {
  private readonly db: LibraryDatabase;
  private readonly configPath: string;
  private readonly fetchFn: FetchLike;
  private readonly pdfPages?: PdfPages;
  private readonly onPreferencesChanged?: () => void;
  private readonly onIntelImported?: () => void;
  private config: VpsSyncConfig;
  private controller = new AbortController();
  private connected = false;
  private activeClient?: RelayClient;
  private unchanged?: { remote: string; local: string; expires: number };
  private deviceRole: VpsDeviceRole | null = null;
  private phase: SyncPhase | null = null;
  private lastSuccessAt: string | null = null;
  private lastLibraryChangeAt: string | null = null;
  private choices = new Map<string, ResumeChoice>();
  private books = new Map<string, SharedBook | null>();
  private deliverySession = randomUUID();
  private readonly sending = new Set<string>();
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private counts = emptyCounts();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<VpsSyncRunResult> | null = null;
  private bundlesOnly = false;
  private coordinator?: DesktopCoordinator;

  constructor(options: {
    readonly db: LibraryDatabase;
    readonly configPath?: string;
    readonly fetchFn?: FetchLike;
    readonly pdfPages?: PdfPages;
    readonly onPreferencesChanged?: () => void;
    readonly onIntelImported?: () => void;
  }) {
    this.db = options.db;
    this.configPath = options.configPath ?? path.join(os.homedir(), ".wagent", "vps-sync.json");
    this.fetchFn = options.fetchFn ?? proxyAwareFetch;
    this.pdfPages = options.pdfPages;
    this.onPreferencesChanged = options.onPreferencesChanged;
    this.onIntelImported = options.onIntelImported;
    this.config = loadConfigFile(this.configPath);
  }

  enableCoordinationSupport(engines: CoordinationEngines) {
    this.coordinator?.reset();
    this.coordinator = new DesktopCoordinator(this.db, engines, async (entryId, signal, permit) => {
      if (this.running) await this.running;
      signal.throwIfAborted();
      if (this.running || !canCoordinate(this.config)) throw Error("同步中");
      const receipt: Receipt = { entryId, signal, confirmed: false, permit };
      const result = await this.startRun(false, false, undefined, receipt);
      if (!result.ok || !receipt.confirmed) throw Error("未核对到双语全文");
    });
  }

  pauseCoordination(paused: boolean) {
    this.coordinator?.pause(paused);
  }

  delegatedPortals() {
    return this.coordinator?.managed(this.config);
  }

  resumeChoice(entryId: string, lastReadAt: string | null | undefined) {
    if (
      !this.connected ||
      !this.config.enabled ||
      !this.config.syncLibrary ||
      this.config.syncMode === "push_only"
    )
      return undefined;
    const choice = this.choices.get(entryId);
    // A local turn invalidates a previously advertised choice immediately.
    return choice && choice.localAt === lastReadAt ? choice : undefined;
  }

  phoneOption(entryId: string) {
    if (
      !this.connected ||
      this.deviceRole !== "desktop" ||
      !this.config.enabled ||
      !this.config.syncLibrary ||
      this.config.syncMode !== "push_and_pull"
    )
      return;
    const book = this.books.get(entryId);
    if (!book) return;
    return deliveryOption(this.db, entryId, book, this.deliverySession, new URL(this.config.vpsUrl).host);
  }

  /** Explicit handoff works independently of the opt-in progress setting. */
  async sendPositionToPhone(entryId: string, confirmation: string) {
    const book = this.books.get(entryId);
    const stale = "书目、权限或进度有变化，请重新同步书库后再试。";
    if (!book || !confirmation || this.phoneOption(entryId)?.confirmation !== confirmation) {
      throw new Error(stale);
    }
    if (this.sending.has(entryId)) throw new Error("这本书的进度正在发送。");
    const client = this.client();
    this.sending.add(entryId);
    try {
      if ((await client.role()) !== "desktop") throw new RelayError("请使用已配对的电脑令牌");
      const endpoint = "sources/" + encodeURIComponent(book.sourceId);
      const current = asRow(await client.json(endpoint));
      if (!sameRemoteBook(book, current)) throw new RelayError(stale);
      // A short range verifies the actual blob even on older relays whose
      // directory contains a size but no hash. Never upload the local file.
      const probe = await client.request(endpoint + "/file", undefined, 35_000, "bytes=0-0");
      try {
        const digest = /^"([0-9a-f]{64})"$/iu.exec(probe.headers.get("etag") ?? "")?.[1];
        if (
          !probe.ok ||
          digest?.toLowerCase() !== book.blob ||
          (probe.status === 206 && probe.headers.get("content-range") !== `bytes 0-0/${book.bytes}`)
        )
          throw new RelayError("未能核对原件，已保留手机进度");
      } finally {
        await probe.body?.cancel().catch(() => {});
      }
      const detail = await client.request(endpoint + "/position");
      const empty = detail.status === 404 || detail.status === 204;
      if (!detail.ok && !empty) throw new RelayError(stale);
      const edition = detail.headers.get("x-zhaoxi-source-version");
      if (edition && edition !== book.version) throw new RelayError(stale);
      const raw: unknown = empty ? null : await detail.json();
      const remote = asRow(raw);
      if (
        raw === null
          ? book.progress !== 0 || !!book.remoteAt
          : remote.source_id !== book.sourceId ||
            remote.progress !== book.progress ||
            !bookmarkTime(book.remoteAt) ||
            bookmarkTime(text(remote.updated_at)) !== bookmarkTime(book.remoteAt)
      )
        throw new RelayError(stale);

      const option = this.phoneOption(entryId);
      if (!option || option.confirmation !== confirmation) throw new RelayError(stale);
      const payload = deliveryPayload(this.db, entryId, book, option.progressPct);
      if (!payload) throw new RelayError("未能确认原书和阅读位置，请重新同步书库");
      if (raw !== null && !advancesLocation(this.db, entryId, book, asRow(remote.locator), payload.locator))
        throw new RelayError("手机已读至同一位置或更后面，已保留手机进度");
      // New relays reject stale snapshots inside the position write transaction.
      const tag = detail.headers.get("etag") ?? "";
      const match = /^"zx-pos-[a-f0-9]{64}"$/u.test(tag) ? tag : undefined;
      if (!match && (edition !== null || tag.includes("zx-pos-"))) {
        throw new RelayError("未能验证服务器的阅读位置版本，已停止发送");
      }
      client.signal.throwIfAborted();
      const response = await client.request(endpoint + "/position", payload, 35_000, undefined, "PUT", match);
      if (response.status === 412) throw new RelayError(stale);
      if (!response.ok) throw new RelayError(`HTTP ${response.status}`);
      const result = asRow(await response.json());
      client.signal.throwIfAborted();
      if (
        result.source_id !== book.sourceId ||
        result.progress !== payload.progress ||
        !bookmarkTime(text(result.updated_at))
      )
        throw new RelayError("未收到有效的进度确认，请同步后查看");
      // Keep local ownership. The next pull must not echo our bookmark back as
      // a second choice or move the desktop reader while the book is open.
      const scope = syncScope(this.config);
      const key = "sync:" + fingerprint([scope, "position:" + book.sourceId]);
      this.db.setReadingPreference(
        key,
        JSON.stringify({
          entryId,
          updated: result.updated_at,
          acceptedAt: bookmarkTime(text(result.updated_at)),
          progress: payload.progress,
          restored: null,
        }),
      );
      this.books.delete(entryId);
      this.choices.delete(entryId);
      this.lastLibraryChangeAt = new Date().toISOString();
      return { ok: true };
    } catch (error) {
      throw new Error(`发送进度失败（${diagnostic(error)}）`);
    } finally {
      this.sending.delete(entryId);
    }
  }

  getSharedFocus() {
    if (
      !this.config.enabled ||
      !this.config.deviceToken ||
      !this.config.syncIntel ||
      this.config.syncMode === "push_only"
    )
      return null;
    const scope = syncScope(this.config);
    const row = parseRecord(
      this.db.getReadingPreference("sync:" + fingerprint([scope, focusCache(this.config)])),
    );
    const parsed = sharedFocus.safeParse(row.value);
    return parsed.success ? parsed.data : null;
  }

  private focusConflict(): FocusConflict | undefined {
    if (
      !this.connected ||
      this.deviceRole !== "desktop" ||
      this.config.syncMode !== "push_and_pull" ||
      !this.config.enabled ||
      !this.config.syncIntel
    )
      return;
    const scope = syncScope(this.config);
    const row = parseRecord(
      this.db.getReadingPreference("sync:" + fingerprint([scope, focusCache(this.config)])),
    );
    const incoming = sharedFocus.safeParse(row.value);
    if (!incoming.success || typeof row.revision !== "number") return;
    const profile = this.db.getIntelProfile();
    const current = localFocus(profile, incoming.data);
    if (
      !current ||
      fingerprint(current) === fingerprint(incoming.data) ||
      row.agreed === fingerprint(incoming.data)
    )
      return;
    return {
      current,
      incoming: incoming.data,
      merged: mergeFocus(current, incoming.data),
      firstContact: !row.agreed,
      confirmation: focusConfirmation(this.config, current, profile.revision, incoming.data, row.revision),
    };
  }

  async publishSharedFocus(
    confirmation: string,
    choice: Resolution["choice"] = "local",
  ): Promise<VpsSyncStatus> {
    if (this.running) await this.running;
    if (!confirmation || this.running || this.focusConflict()?.confirmation !== confirmation)
      throw new Error("关注规则或同步状态已变化，请重新检查");
    const result = await this.startRun(false, false, { confirmation, choice });
    if (!result.ok) throw new Error(result.warnings[0] || "未收到云端确认");
    return this.getStatus();
  }

  getStatus(): VpsSyncStatus {
    const { deviceToken, ...publicConfig } = this.config;
    return {
      config: {
        ...publicConfig,
        hasDeviceToken: Boolean(deviceToken),
        enabled: publicConfig.enabled && Boolean(publicConfig.vpsUrl && deviceToken),
      },
      connected: this.connected,
      pairing: this.currentPairing(),
      transfer: this.activeClient?.transfer,
      focusConflict: this.focusConflict(),
      coordination: canCoordinate(this.config) ? this.coordinator?.status() : undefined,
      phase: this.phase,
      lastSuccessAt: this.lastSuccessAt,
      deviceRole: this.deviceRole,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      lastIntelPushed: this.counts.intelPushed,
      lastIntelPulled: this.counts.intelPulled,
      lastLibraryPulled: this.counts.libraryPulled,
      lastLibraryChangeAt: this.lastLibraryChangeAt,
      lastNotesPulled: this.counts.notesPulled,
      lastBilingualPushed: this.counts.bilingualPushed,
    };
  }

  updateConfig(input: Partial<VpsSyncConfig> & { readonly clearDeviceToken?: boolean }): VpsSyncStatus {
    const vpsUrl = input.vpsUrl === undefined ? this.config.vpsUrl : normalizeUrl(input.vpsUrl);
    const wkbMcpUrl = input.wkbMcpUrl === undefined ? this.config.wkbMcpUrl : normalizeUrl(input.wkbMcpUrl);
    if ((input.vpsUrl?.trim() && !vpsUrl) || (input.wkbMcpUrl?.trim() && !wkbMcpUrl)) {
      throw new Error("请输入有效的 HTTP 或 HTTPS 地址，地址中请勿包含凭据、查询参数或片段。");
    }
    if (input.connectionId !== undefined && input.connectionId !== this.config.connectionId)
      throw new Error("同步连接已更换，请重新打开设备同步并核对范围。");
    const previousToken = vpsUrl === this.config.vpsUrl ? this.config.deviceToken : "";
    const deviceToken = input.clearDeviceToken ? "" : text(input.deviceToken) || previousToken;
    // Settings forms post the entire draft, including the old user's upload
    // switches. Save only the new connection on the first request. A later
    // request must select a direction and scope for this destination.
    const changed = this.config.vpsUrl !== vpsUrl || this.config.deviceToken !== deviceToken;
    const replacement =
      changed &&
      Boolean(
        this.config.deviceToken ||
          (this.config.vpsUrl && this.config.vpsUrl !== vpsUrl) ||
          this.config.connectionId !== initialConnection,
      );
    const mode = input.sourceMode ?? this.config.sourceMode;
    const direction = input.syncMode ?? this.config.syncMode;
    const next: VpsSyncConfig = {
      connectionId: replacement ? randomUUID() : this.config.connectionId,
      enabled: !replacement && (input.enabled ?? this.config.enabled) && Boolean(vpsUrl && deviceToken),
      vpsUrl,
      deviceToken,
      wkbMcpUrl,
      workerId: (text(input.workerId) || this.config.workerId).slice(0, 120),
      syncMode: replacement ? "pull_only" : (input.syncMode ?? this.config.syncMode),
      syncIntel: !replacement && (input.syncIntel ?? this.config.syncIntel),
      sourceMode:
        !replacement &&
        (input.enabled ?? this.config.enabled) &&
        (input.syncIntel ?? this.config.syncIntel) &&
        ((mode === "publish" && direction !== "pull_only") ||
          (mode === "follow" && direction !== "push_only"))
          ? mode
          : "local",
      // Pairing, changing credentials or leaving bidirectional sync never grants
      // permission to start the local model on behalf of another destination.
      coordinateIntel: !!(
        (input.coordinateIntel ?? this.config.coordinateIntel) &&
        (input.enabled ?? this.config.enabled) &&
        (input.syncIntel ?? this.config.syncIntel) &&
        (input.syncMode ?? this.config.syncMode) === "push_and_pull" &&
        vpsUrl.startsWith("https://") &&
        vpsUrl === this.config.vpsUrl &&
        deviceToken &&
        deviceToken === this.config.deviceToken
      ),
      coordinationLimit: dailyClaims(input.coordinationLimit ?? this.config.coordinationLimit),
      syncLibrary: !replacement && (input.syncLibrary ?? this.config.syncLibrary),
      syncOriginals: !replacement && (input.syncOriginals ?? this.config.syncOriginals),
      syncNotes: !replacement && (input.syncNotes ?? this.config.syncNotes),
      syncProgress: !replacement && (input.syncProgress ?? this.config.syncProgress),
      pollIntervalMs: pollDelay(input.pollIntervalMs ?? this.config.pollIntervalMs),
    };
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true, mode: 0o700 });
    const temp = this.configPath + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.configPath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    const wasPolling = !!this.pollTimer;
    this.stopBackgroundPolling();
    if (changed) {
      this.connected = false;
      this.deviceRole = null;
      this.lastSyncAt = null;
      this.lastSuccessAt = null;
      this.lastLibraryChangeAt = null;
      this.counts = emptyCounts();
    }
    if (
      this.config.workerId !== next.workerId ||
      this.config.deviceToken !== next.deviceToken ||
      this.config.vpsUrl !== next.vpsUrl ||
      !next.enabled ||
      !next.syncLibrary ||
      next.syncMode === "push_only"
    ) {
      if (this.choices.size) this.lastLibraryChangeAt = new Date().toISOString();
      this.choices.clear();
    }
    if (this.books.size) this.lastLibraryChangeAt = new Date().toISOString();
    this.books.clear();
    this.deliverySession = randomUUID();
    this.pendingComputer = undefined;
    this.config = next;
    this.lastError = null;
    if (wasPolling) this.startBackgroundPolling();
    return this.getStatus();
  }

  private pendingComputer?: {
    request: DesktopPairing;
    serverId: string;
    token: string;
    expires: number;
  };
  private requestingComputer = false;

  private currentPairing() {
    if (this.pendingComputer && Date.now() >= this.pendingComputer.expires) this.pendingComputer = undefined;
    return this.pendingComputer?.request;
  }

  async requestComputer(vpsUrl: string, name: string): Promise<DesktopPairing> {
    const url = normalizeUrl(vpsUrl);
    if (!url.startsWith("https://"))
      throw new RelayError("请填写有效的 HTTPS 服务地址，保留地址中的服务路径");
    if (this.config.deviceToken)
      throw new RelayError("已保存此设备的连接。重新配对前，请先清除旧令牌并保存设置");
    if (this.requestingComputer) throw new RelayError("正在申请配对，请稍候");
    const label = (text(name) || "zhaoxi").slice(0, 40);
    const previous = this.currentPairing();
    if (previous?.vpsUrl === url && previous.workerId === label) return previous;
    this.requestingComputer = true;
    const client = this.client({ ...this.config, vpsUrl: url, deviceToken: "" });
    try {
      const r = await client.request("devices/pair", { name: label, role: "desktop" });
      if (!r.ok)
        throw new RelayError(
          r.status === 429 ? "配对申请过于频繁，请稍后再试" : "无法申请配对，请检查服务地址",
        );
      const d = asRow(await r.json());
      client.signal.throwIfAborted();
      const cookies = r.headers.getSetCookie?.() ?? [r.headers.get("set-cookie") ?? ""];
      const matches = cookies.flatMap((cookie) => {
        const secret = /^zx_device=([A-Za-z0-9_-]{32,128})(?:;|$)/u.exec(cookie.trim());
        return secret?.[1] ? [secret[1]] : [];
      });
      if (
        matches.length !== 1 ||
        d.status !== "pending" ||
        d.role !== "desktop" ||
        !text(d.id) ||
        !/^\d{6}$/u.test(text(d.code))
      )
        throw new RelayError("配对信息不完整，请确认服务地址与版本");
      const request = { session: randomUUID(), vpsUrl: url, workerId: label, code: text(d.code) };
      // The cookie stays in the local service and is never returned to the UI.
      // Approval on the original computer is checked again before it is saved.
      this.pendingComputer = {
        request,
        serverId: text(d.id),
        token: matches[0]!,
        expires: Date.now() + 15 * 60_000,
      };
      return request;
    } catch (error) {
      throw new RelayError(
        error instanceof RelayError ? error.message : "暂时无法连接配对服务，请检查网络和地址",
      );
    } finally {
      this.requestingComputer = false;
    }
  }

  async finishComputer(session: string): Promise<VpsSyncStatus> {
    const request = this.currentPairing();
    const pending = this.pendingComputer;
    if (!pending || !request || request.session !== session || this.config.deviceToken)
      throw new RelayError("本次配对已失效，请重新申请");
    const client = this.client({ ...this.config, vpsUrl: request.vpsUrl, deviceToken: pending.token });
    try {
      const device = asRow(await client.json("devices/me"));
      client.signal.throwIfAborted();
      if (this.currentPairing() !== request || this.pendingComputer !== pending)
        throw new RelayError("配对申请已变更");
      if (device.id === pending.serverId && device.status === "pending")
        throw new RelayError("还在等待批准。请先在已连接的电脑上核对六位码并批准本机");
      if (device.id !== pending.serverId || device.status !== "active" || device.role !== "desktop") {
        this.pendingComputer = undefined;
        throw new RelayError("这台电脑尚未获准连接，请检查设备权限后重新申请");
      }
      const result = this.updateConfig({
        vpsUrl: request.vpsUrl,
        workerId: request.workerId,
        deviceToken: pending.token,
        enabled: false,
      });
      this.deviceRole = "desktop";
      this.connected = true;
      return { ...result, connected: true, deviceRole: "desktop" };
    } catch (error) {
      throw new RelayError(error instanceof RelayError ? error.message : "未能确认配对，请检查连接后重试");
    }
  }

  private client(config = this.config): RelayClient {
    return new RelayClient(config, this.fetchFn, this.controller.signal);
  }

  async testConnection(
    input: {
      readonly vpsUrl?: string;
      readonly deviceToken?: string;
    } = {},
  ): Promise<VpsSyncTestResult> {
    const vpsUrl = input.vpsUrl === undefined ? this.config.vpsUrl : normalizeUrl(input.vpsUrl);
    const deviceToken =
      text(input.deviceToken) || (vpsUrl === this.config.vpsUrl ? this.config.deviceToken : "");
    const client = this.client({ ...this.config, vpsUrl, deviceToken });
    const saved = vpsUrl === this.config.vpsUrl && deviceToken === this.config.deviceToken;
    let reachable = false;
    let role: VpsDeviceRole | null = null;
    try {
      const health = await client.request("health");
      reachable = true;
      if (health.status >= 500) throw new RelayError(`HTTP ${health.status}`);
      role = await client.role();
      const intel = this.config.syncIntel ? await client.intel() : { items: [] };
      const sources = this.config.syncLibrary ? await client.json("sources") : [];
      if (!Array.isArray(sources)) throw new RelayError("书库目录格式不正确");
      const itemCount = (intel.items as unknown[]).length;
      if (saved && !client.signal.aborted) {
        this.connected = true;
        this.deviceRole = role;
        this.lastError = null;
      }
      return {
        ok: true,
        reachable,
        authenticated: true,
        deviceRole: role,
        remoteIntelItemCount: itemCount,
        remoteSourceCount: sources.length,
        message: `已连接，${role === "desktop" ? "电脑" : "手机"}权限，资讯 ${itemCount} 条，书库 ${sources.length} 本。`,
      };
    } catch (error) {
      const message = diagnostic(error);
      if (saved && !client.signal.aborted) {
        this.connected = false;
        this.deviceRole = null;
        this.lastError = message;
      }
      return {
        ok: false,
        reachable,
        authenticated: Boolean(role),
        deviceRole: role,
        remoteIntelItemCount: 0,
        remoteSourceCount: 0,
        message,
      };
    }
  }

  async listDevices(): Promise<VpsSyncDevice[]> {
    if (!this.config.vpsUrl || !this.config.deviceToken) return [];
    try {
      const devices = await this.client().json("devices");
      if (!Array.isArray(devices)) throw new RelayError("设备列表格式不正确");
      return devices.map(parseDevice).filter((d): d is VpsSyncDevice => d !== null);
    } catch (error) {
      throw new Error(`拉取设备列表失败（${diagnostic(error)}）`);
    }
  }

  async manageDevice(input: {
    readonly deviceId: string;
    readonly action: "approve" | "deny" | "revoke";
    readonly role?: VpsDeviceRole;
  }): Promise<VpsSyncDevice> {
    const { deviceId, action, role } = input;
    if (
      !deviceId.trim() ||
      !["approve", "deny", "revoke"].includes(action) ||
      (role !== undefined && role !== "desktop" && role !== "mobile")
    ) {
      throw new Error("设备编号、操作或权限无效");
    }
    try {
      const client = this.client();
      if ((await client.role()) !== "desktop") throw new RelayError("请使用电脑端令牌审批设备");
      const revoke = action === "revoke";
      const endpoint = `devices/${encodeURIComponent(deviceId)}/${revoke ? "revoke" : "decide"}`;
      const body = revoke
        ? {}
        : { approve: action === "approve", role: action === "approve" ? (role ?? "mobile") : undefined };
      const device = parseDevice(await client.json(endpoint, body));
      const targetStatus = { approve: "active", deny: "denied", revoke: "revoked" }[action];
      if (device?.id !== deviceId || device.status !== targetStatus) throw new RelayError("设备状态尚未确认");
      return device;
    } catch (error) {
      throw new Error(`设备操作失败（${diagnostic(error)}）`);
    }
  }

  async pushBilingualBundles(): Promise<{ readonly ok: boolean; readonly pushedCount: number }> {
    if (
      !this.getStatus().config.enabled ||
      this.config.syncMode === "pull_only" ||
      (!this.config.syncIntel && !this.config.syncLibrary)
    )
      return { ok: true, pushedCount: 0 };
    // The reading engine coalesces multiple completed waves before requesting a push.
    if (this.running) return { ok: true, pushedCount: 0 };
    const result = await this.startRun(true);
    return { ok: result.ok, pushedCount: result.bilingualPushed };
  }

  async syncNow(background = false): Promise<VpsSyncRunResult> {
    if (this.running && this.bundlesOnly) {
      const original = this.controller;
      const result = await this.running;
      if (original.signal.aborted) return result;
    }
    return this.running ?? this.startRun(false, background);
  }

  private startRun(
    bundlesOnly: boolean,
    background = false,
    publish?: Resolution,
    receipt?: Receipt,
  ): Promise<VpsSyncRunResult> {
    const client = receipt
      ? new RelayClient(this.config, this.fetchFn, AbortSignal.any([receipt.signal, this.controller.signal]))
      : this.client();
    this.bundlesOnly = bundlesOnly;
    this.activeClient = client;
    const task = this.run(client, bundlesOnly, background, publish, receipt)
      .then((result) => {
        if (result.ok && !bundlesOnly && !publish && !receipt && !client.signal.aborted)
          void this.coordinator?.poll(client, this.deviceRole, !background);
        return result;
      })
      .finally(() => {
        if (this.running === task) {
          this.running = null;
          this.activeClient = undefined;
          this.phase = null;
        }
      });
    this.running = task;
    return task;
  }

  private async run(
    client: RelayClient,
    bundlesOnly: boolean,
    background: boolean,
    publish?: Resolution,
    receipt?: Receipt,
  ): Promise<VpsSyncRunResult> {
    const config = client.config;
    if (
      !config.enabled ||
      !config.deviceToken ||
      !config.vpsUrl ||
      (!config.syncIntel && !config.syncLibrary)
    ) {
      return {
        ...emptyCounts(),
        ok: false,
        warnings: ["请先启用同步，填写地址和令牌并选择同步内容"],
        status: this.getStatus(),
      };
    }
    const warnings: string[] = [];
    let counts = emptyCounts();
    let choicesChanged = false;
    try {
      this.phase = "connecting";
      const role = await client.role();
      client.signal.throwIfAborted();
      this.deviceRole = role;
      this.connected = true;
      const localRevision = this.db.syncRevision();
      // Authentication is always checked. Polling may skip a full catalogue
      // read only after a quiescent pass, with a periodic full reconciliation.
      // Manual sync and all older or unversioned servers always do full reads.
      if (
        background &&
        this.unchanged &&
        this.unchanged.expires > Date.now() &&
        client.revision &&
        this.unchanged.remote === client.revision &&
        this.unchanged.local === localRevision
      ) {
        this.phase = null;
        this.lastSyncAt = this.lastSuccessAt = new Date().toISOString();
        this.lastError = null;
        return { ...emptyCounts(), ok: true, warnings: [], status: this.getStatus() };
      }
      this.unchanged = undefined;
      const execution = new SyncRun(
        this.db,
        client,
        role,
        (phase) => {
          client.signal.throwIfAborted();
          this.phase = phase;
        },
        this.pdfPages,
        receipt?.permit,
        this.onPreferencesChanged,
      );
      await execution.sync(bundlesOnly, publish);
      client.signal.throwIfAborted();
      counts = execution.counts;
      if (counts.intelPulled) this.onIntelImported?.();
      if (receipt) receipt.confirmed = execution.confirmedBundles.has(receipt.entryId);
      if (!bundlesOnly && !publish) {
        choicesChanged =
          this.choices.size !== execution.choices.size ||
          [...this.choices].some(([id, position]) => {
            const next = execution.choices.get(id);
            return (
              !next ||
              position.localAt !== next.localAt ||
              position.physicalPage !== next.physicalPage ||
              position.anchor !== next.anchor ||
              position.progressPct !== next.progressPct
            );
          });
        if (
          this.books.size !== execution.books.size ||
          (this.books.size && fingerprint([...this.books]) !== fingerprint([...execution.books]))
        )
          choicesChanged = true;
        this.books = execution.books;
        this.choices = execution.choices;
      }
      warnings.push(...execution.warnings);
      client.transfer = undefined;
      if (
        !bundlesOnly &&
        !publish &&
        client.revision &&
        !warnings.length &&
        this.db.syncRevision() === localRevision &&
        Object.values(counts).every((value) => value === 0)
      ) {
        this.unchanged = { remote: client.revision, local: localRevision, expires: Date.now() + 180_000 };
      }
      this.connected = true;
    } catch (error) {
      if (client.signal.aborted) {
        return { ...emptyCounts(), ok: false, warnings: ["同步已取消"], status: this.getStatus() };
      }
      this.unchanged = undefined;
      this.connected = false;
      this.deviceRole = null;
      choicesChanged = this.choices.size > 0 || this.books.size > 0;
      this.books.clear();
      this.choices.clear();
      warnings.push(diagnostic(error));
    }
    this.phase = null;
    this.lastSyncAt = new Date().toISOString();
    if (!warnings.length) this.lastSuccessAt = this.lastSyncAt;
    if (
      choicesChanged ||
      counts.libraryPulled ||
      counts.positionsPulled ||
      counts.notesPulled ||
      counts.bilingualPulled
    ) {
      this.lastLibraryChangeAt = this.lastSyncAt;
    }
    this.lastError = warnings.length ? [...new Set(warnings)].join("；").slice(0, 500) : null;
    this.counts = counts;
    return { ok: warnings.length === 0, ...counts, warnings, status: this.getStatus() };
  }

  startBackgroundPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.getStatus().config.enabled && !this.running) void this.syncNow(true);
    }, this.config.pollIntervalMs);
    this.pollTimer.unref();
  }

  stopBackgroundPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.coordinator?.reset();
    this.activeClient = undefined;
    this.unchanged = undefined;
    this.controller.abort();
    this.controller = new AbortController();
    this.phase = null;
    this.running = null;
  }
}

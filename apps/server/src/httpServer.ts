import { dailyAction, dailyControls, localDaily, recordDaily } from "./intel/dailyEdition.ts";
import { isPaperItem } from "../../../packages/research-library/src/paperDigest.ts";
import { downloadPaperPdf } from "./intel/paperReview.ts";
import { resolveArxivPdfUrl } from "./intel/paperLinks.ts";
import { containsCredentialLink } from "./sync/publicLinks.ts";
import { ParagraphChangedError } from "./reading/readingEngine.ts";
import {
  applyEntryRole,
  isContentRole,
  retainStructuralTags,
  type LibraryContentRole,
} from "../../../packages/research-library/src/entryTags.ts";
import { manageBackups } from "./maintenance/backups.ts";
import { mcpAccess, saveMcpAccess } from "./mcp/access.ts";
import { knowledgeRoute } from "./knowledge/routes.ts";
import { importMaterial, paginatedText } from "./materials/importMaterial.ts";
import { localPresentation } from "./materials/presentation.ts";
import { resourcePath, sendResource } from "./materials/storage.ts";
import { transcriptText } from "./materials/text.ts";
import { projectedFocus } from "../../../packages/research-library/src/intake.ts";
import { localPdfForView, openLocalPdf, setLocalPdf } from "./intel/localPdf.ts";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ChatMessage } from "@wagent/model-router";
import type {
  IntelCategory,
  IntelProfilePatchRecord,
  UpsertIntelPortalRecordInput,
} from "@wagent/research-library";
import {
  LibraryEditConflictError,
  LibraryNotFoundError,
  LibraryValidationError,
  LibraryUploadTooLargeError,
  LibraryPdfExtractionError,
} from "@wagent/research-library";
import {
  readEpubCover,
  readEpubImage,
  readEpubLinks,
  resolveEpubBlobPath,
} from "@wagent/research-library/server";
import { MAX_EPUB_BYTES, MAX_PDF_BYTES } from "./reading/uploadLimits.ts";
import { z, ZodError } from "zod";
import { modelPreferences, providerId, saveModelPreferences } from "./preferences.ts";
import { updateStudy } from "./study.ts";

import { dispatchCodingHandoff, discoverCodingHarnesses, openDraftProject } from "./handoff.ts";
import { createWagentMcpServer } from "./mcp/createWagentMcpServer.ts";
import {
  quoteKey,
  resolveReadingBlocks,
  extractStoredTranslation,
  type GlossaryTerm,
} from "./reading/readingEngine.ts";
import type { WagentRuntime } from "./runtime.ts";
import type { VpsDeviceRole, VpsSyncMode } from "./sync/vpsSyncEngine.ts";

export interface WagentHttpServer {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly mcpUrl: string;
  readonly close: () => Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function resolveDefaultWebDistDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "../../web/dist");
  return fs.existsSync(path.join(candidate, "index.html")) ? candidate : null;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new LibraryUploadTooLargeError(maxBytes, total);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

function isLocalRequest(req: IncomingMessage, port: number): boolean {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host ?? "")) return false;
  const origin = req.headers.origin;
  if (origin && !hosts.some((host) => origin === "http://" + host)) return false;
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && req.method !== "DELETE") {
    const mime = req.headers["content-type"]?.split(";")[0]?.trim();
    if (mime === "multipart/form-data" && req.method === "POST" && req.url === "/api/library/materials")
      return !!origin && hosts.some((host) => origin === "http://" + host);
    if (
      !["application/json", "application/pdf", "application/epub+zip", "application/octet-stream"].includes(
        mime ?? "",
      )
    ) {
      return false;
    }
  }
  return true;
}

function tryServeStaticWeb(webDistDir: string | null, pathname: string, res: ServerResponse): boolean {
  if (!webDistDir) return false;
  const cleanPath = pathname === "/" ? "/index.html" : pathname;
  const resolved = path.resolve(webDistDir, `.${cleanPath}`);
  if (!resolved.startsWith(webDistDir + path.sep)) return false;

  const target =
    fs.existsSync(resolved) && fs.statSync(resolved).isFile()
      ? resolved
      : !pathname.startsWith("/api/") && !pathname.startsWith("/mcp")
        ? path.join(webDistDir, "index.html")
        : null;
  if (!target || !fs.existsSync(target)) return false;

  const ext = path.extname(target).toLowerCase();
  res.statusCode = 200;
  res.setHeader("content-type", MIME_BY_EXT[ext] ?? "application/octet-stream");
  if (ext === ".html") res.setHeader("cache-control", "no-store");
  const stream = fs.createReadStream(target);
  stream.on("error", () => res.destroy()).pipe(res);
  res.on("close", () => stream.destroy());
  return true;
}

export async function startWagentHttpServer(
  runtime: WagentRuntime,
  options: {
    readonly host?: string;
    readonly port?: number;
    readonly webDistDir?: string | null;
  } = {},
): Promise<WagentHttpServer> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("zhaoxi 的研究库与 MCP 服务只允许本机访问。");
  }
  const requestedPort = options.port ?? 4789;
  const webDistDir = options.webDistDir !== undefined ? options.webDistDir : resolveDefaultWebDistDir();

  function intelForFeed(item: Parameters<typeof localPdfForView>[1]) {
    const result = localPdfForView(runtime.db, item);
    const entryId = "localPdf" in result ? result.localPdf.id : item.savedEntryId;
    return { ...result, translationProgress: runtime.reading.intelTranslation(entryId) };
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    );
    if (!isLocalRequest(req, (server.address() as AddressInfo).port)) {
      sendJson(res, 403, { error: "仅接受来自 zhaoxi 本机页面和本机客户端的请求。" });
      return;
    }
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    try {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      // ---- Standard Streamable HTTP MCP endpoint ----
      if (pathname === "/mcp") {
        if (mcpAccess(runtime.db).http === "off") {
          sendJson(res, 403, { error: "本机已关闭 HTTP MCP。" });
          return;
        }
        const mcpServer = createWagentMcpServer(runtime, "http");
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        res.on("close", () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        const body = req.method === "POST" ? await readJsonBody(req) : undefined;
        await transport.handleRequest(req, res, body);
        return;
      }

      // ---- System & Providers ----
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "wagent-server",
          version: "0.7.3",
          libraryDir: runtime.libraryDir,
          ftsEnabled: runtime.db.ftsEnabled,
          mcpPath: "/mcp",
        });
        return;
      }

      if (pathname === "/api/library/backups" && (req.method === "GET" || req.method === "POST")) {
        sendJson(
          res,
          200,
          await manageBackups(
            runtime.db,
            runtime.libraryDir,
            req.method === "POST" ? await readJsonBody(req, 2048) : undefined,
          ),
        );
        return;
      }
      if (pathname === "/api/preferences/mcp" && (req.method === "GET" || req.method === "PUT")) {
        const value =
          req.method === "GET"
            ? mcpAccess(runtime.db)
            : saveMcpAccess(runtime.db, await readJsonBody(req, 2048));
        sendJson(res, 200, value);
        return;
      }
      if (req.method === "GET" && pathname === "/api/mcp/stdio-command") {
        // Return separate fields so spaces, localized paths and shell punctuation
        // never have to be interpreted as command syntax.
        const filename = fileURLToPath(new URL("./mcp.mjs", import.meta.url));
        const packaged = process.env.WAGENT_DESKTOP === "1" && fs.existsSync(filename);
        sendJson(
          res,
          200,
          packaged ? { command: process.execPath, script: filename } : { command: "", script: "" },
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/providers") {
        sendJson(res, 200, {
          providers: runtime.modelRouter.discoverProviders(),
        });
        return;
      }

      if (pathname === "/api/preferences/models" && req.method === "GET") {
        sendJson(res, 200, modelPreferences(runtime.configPath, runtime.modelRouter));
        return;
      }
      if (pathname === "/api/preferences/models" && req.method === "PUT") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        sendJson(res, 200, saveModelPreferences(runtime.configPath, runtime.modelRouter, body));
        return;
      }
      if (pathname === "/api/jobs" && (req.method === "GET" || req.method === "PATCH")) {
        if (req.method === "PATCH") {
          const review = runtime.updateJobs(
            (await readJsonBody(req)) as Parameters<typeof runtime.updateJobs>[0],
          );
          if (typeof review === "number") {
            sendJson(res, 200, { ...runtime.getJobs(), queuedReviewed: review });
            return;
          }
          if (review) {
            sendJson(res, 200, { ...runtime.getJobs(), review });
            return;
          }
        }
        sendJson(res, 200, runtime.getJobs());
        return;
      }
      if (pathname === "/api/study" && req.method === "GET") {
        sendJson(res, 200, runtime.db.listStudyTree());
        return;
      }
      if (pathname === "/api/study" && req.method === "POST") {
        sendJson(res, 200, { result: updateStudy(runtime.db, await readJsonBody(req)) });
        return;
      }

      // ---- Coding Harness Handoff (T3 Code / Orca / CLI) ----
      if (req.method === "GET" && pathname === "/api/handoff/targets") {
        sendJson(res, 200, {
          targets: discoverCodingHarnesses(),
          httpAccess: mcpAccess(runtime.db).http,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/handoff/open-project") {
        const body = z
          .object({
            target: z.literal("t3code"),
            workdir: z.string().trim().min(1).max(4096),
            openProject: z.literal(true),
          })
          .strict()
          .parse(await readJsonBody(req, 16384));
        const controller = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        sendJson(res, 200, await openDraftProject(body.workdir, controller.signal));
        return;
      }

      if (req.method === "POST" && pathname === "/api/handoff/send") {
        const body = z
          .object({
            target: z.enum(["t3code", "orca", "claude", "codex", "agy"]),
            title: z.string().max(1000).default("zhaoxi Handoff"),
            prompt: z.string().min(1).max(240000),
            localPdf: z
              .object({ itemId: z.string().min(1).max(256), version: z.string().uuid() })
              .strict()
              .optional(),
            entryId: z.string().min(1).max(256).optional(),
            workdir: z.string().max(4096).optional(),
            dryRun: z.boolean(),
          })
          .strict()
          .parse(await readJsonBody(req));
        if (!body.dryRun && (!body.workdir?.trim() || !body.prompt.trim())) {
          throw new LibraryValidationError("handoff", "请明确目标助手、任务内容与项目目录。");
        }
        const controller = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const access = mcpAccess(runtime.db).http;
        if (body.entryId && access === "off")
          throw new LibraryValidationError(
            "entryId",
            "HTTP 助手接口已关闭。请取消附带资料，或在偏好设置中调整权限。",
          );
        if (body.entryId && !runtime.db.getEntry(body.entryId))
          throw new LibraryValidationError("entryId", "书库资料已移除，请重新选择。");
        if (body.localPdf) {
          const item = runtime.db.getIntelItem(body.localPdf.itemId);
          const view = item && localPdfForView(runtime.db, item);
          if (
            !item ||
            !view ||
            !("localPdf" in view) ||
            view.localPdf.version !== body.localPdf.version ||
            !body.entryId ||
            openLocalPdf(runtime.db, runtime.reading, item)?.id !== body.entryId
          )
            throw new LibraryValidationError("entryId", "本机 PDF 关联已变更，请刷新资讯并重新选择。");
        }
        const result = await dispatchCodingHandoff({
          mcpMode: access === "write" ? "write" : "read",
          signal: controller.signal,
          target: body.target,
          title: body.title,
          prompt: body.prompt,
          entryId: body.entryId,
          workdir: body.workdir,
          mcpUrl: `http://${host}:${(server.address() as AddressInfo).port}/mcp`,
          dryRun: body.dryRun === true,
        });
        if (!res.destroyed) sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      // ---- Timely Intel APIs ----
      if (pathname === "/api/intel/daily" && req.method === "GET") {
        const edition = localDaily(runtime.db, () => runtime.intel.listDistinctItems({ limit: Infinity, offset: 0 }));
        sendJson(res, 200, {edition, controls: dailyControls(runtime.db)});
        return;
      }
      if (pathname === "/api/intel/daily/feedback" && req.method === "POST") {
        const input = dailyAction.parse(await readJsonBody(req, 2048));
        sendJson(res, 200, recordDaily(runtime.db, input));
        return;
      }

      if (req.method === "GET" && pathname === "/api/intel/bootstrap") {
        const rawCat = parsedUrl.searchParams.get("category");
        const category =
          rawCat === "x" ||
          rawCat === "paper" ||
          rawCat === "hf" ||
          rawCat === "blog" ||
          rawCat === "custom"
            ? rawCat
            : undefined;
        const state = runtime.intel.getBootstrap({ category });
        const offset = Number(parsedUrl.searchParams.get("offset"));
        if (!Number.isSafeInteger(offset) || offset < 0)
          throw new LibraryValidationError("offset", "无效的起始位置。");
        const items = runtime.db.listIntelItems({ category, limit: 180, offset, includeDismissed: true });
        const itemsForView = [];
        let start = performance.now();
        for (const item of items) {
          itemsForView.push(intelForFeed(projectedFocus(item, state.profile)));
          if (performance.now() - start > 12) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (res.destroyed) return;
            start = performance.now();
          }
        }
        sendJson(res, 200, {
          ...state,
          cloudFocus: runtime.vpsSync.getSharedFocus(),
          items: itemsForView,
          more: items.length === 180,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/intel/refresh") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const rawCat = typeof body.category === "string" ? body.category : undefined;
        const category =
          rawCat === "x" ||
          rawCat === "paper" ||
          rawCat === "hf" ||
          rawCat === "blog" ||
          rawCat === "custom"
            ? (rawCat as IntelCategory)
            : undefined;
        const result = await runtime.intel.refresh({
          category,
          portalId:
            body.portalId === undefined ? undefined : z.string().trim().min(1).max(128).parse(body.portalId),
          provider: providerId(body.provider),
          model: typeof body.model === "string" ? body.model : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/intel/director") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const message = String(body.message ?? "").trim();
        if (!message) {
          sendJson(res, 400, { error: "message is required" });
          return;
        }
        const out = await runtime.intel.sendDirectorMessage({
          message,
          provider: providerId(body.provider),
          model: typeof body.model === "string" ? body.model : undefined,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && pathname === "/api/intel/profile/apply") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const out = runtime.intel.applyProfilePatch({
          baseRevision: Number(body.baseRevision ?? 1),
          patch: body.patch as IntelProfilePatchRecord,
          messageId: typeof body.messageId === "string" ? body.messageId : undefined,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && pathname === "/api/intel/profile/ignore") {
        const body = (await readJsonBody(req)) as { messageId: string };
        sendJson(res, 200, { message: runtime.db.ignoreIntelDirectorProposal(body.messageId) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/intel/profile/rollback") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const out = runtime.intel.rollbackProfile(Number(body.targetRevision ?? 1));
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && pathname === "/api/intel/portals") {
        const body = (await readJsonBody(req)) as UpsertIntelPortalRecordInput;
        const portal = runtime.intel.upsertPortal(body);
        sendJson(res, 200, { portal });
        return;
      }

      const portalToggleMatch = /^\/api\/intel\/portals\/([^/]+)\/toggle$/u.exec(pathname);
      if (req.method === "POST" && portalToggleMatch?.[1]) {
        const body = (await readJsonBody(req)) as { enabled?: boolean };
        if (typeof body?.enabled !== "boolean")
          throw new LibraryValidationError("enabled", "请选择启用或暂停信息源。");
        const portal = runtime.intel.togglePortal(decodeURIComponent(portalToggleMatch[1]), body.enabled);
        sendJson(res, 200, { portal });
        return;
      }

      const portalRestore = /^\/api\/intel\/portals\/([^/]+)\/restore$/u.exec(pathname);
      if (req.method === "POST" && portalRestore?.[1]) {
        const portal = runtime.db.restoreIntelPortal(decodeURIComponent(portalRestore[1]));
        sendJson(res, 200, { portal });
        return;
      }

      const portalDeleteMatch = /^\/api\/intel\/portals\/([^/]+)$/u.exec(pathname);
      if (req.method === "DELETE" && portalDeleteMatch?.[1]) {
        const deleted = runtime.intel.deletePortal(decodeURIComponent(portalDeleteMatch[1]));
        sendJson(res, 200, { deleted });
        return;
      }

      const translateItem = /^\/api\/intel\/items\/([^/]+)\/translate$/u.exec(pathname);
      if (req.method === "POST" && translateItem?.[1]) {
        runtime.intel.enqueueItem(decodeURIComponent(translateItem[1]), parsedUrl.searchParams.get("review") === "regenerate");
        sendJson(res, 202, runtime.getJobs());
        return;
      }

      const paperMatch = /^\/api\/intel\/items\/([^/]+)\/paper-pdf$/u.exec(pathname);
      if (req.method === "GET" && paperMatch?.[1]) {
        const item = runtime.db.getIntelItem(decodeURIComponent(paperMatch[1]));
        if (!item || !isPaperItem(item)) {
          sendJson(res, 404, { error: "找不到论文。" });
          return;
        }
        const linked = openLocalPdf(runtime.db, runtime.reading, item);
        const entryId = linked?.id ?? item.savedEntryId;
        if (entryId && runtime.reading.getPdfFilePath(entryId)) {
          res.writeHead(307, {
            location: "/api/library/entries/" + encodeURIComponent(entryId) + "/pdf",
            "cache-control": "no-store",
          });
          res.end();
          return;
        }
        const pdf = item.url && resolveArxivPdfUrl(item.url);
        if (!pdf || containsCredentialLink(item.url ?? "")) {
          sendJson(res, 404, { error: "该来源没有公开 PDF。" });
          return;
        }
        const controller = new AbortController();
        res.once("close", () => controller.abort());
        try {
          const bytes = await downloadPaperPdf(pdf, {}, controller.signal);
          res.writeHead(200, {
            "content-type": "application/pdf",
            "content-length": bytes.length,
            "cache-control": "private, no-store",
            "content-disposition": "attachment",
          });
          res.end(bytes);
        } catch {
          if (!controller.signal.aborted) sendJson(res, 502, { error: "原件暂不可用。" });
        }
        return;
      }
      const pdfLink = /^\/api\/intel\/items\/([^/]+)\/local-pdf$/u.exec(pathname);
      if (req.method === "POST" && pdfLink?.[1]) {
        const item = setLocalPdf(
          runtime.db,
          runtime.reading,
          decodeURIComponent(pdfLink[1]),
          await readJsonBody(req, 16384),
        );
        sendJson(res, 200, { item });
        return;
      }

      const studyArticle = /^\/api\/intel\/items\/([^/]+)\/study-entry$/u.exec(pathname);
      if (req.method === "POST" && studyArticle?.[1]) {
        const material = await runtime.reading.prepareStudyMaterial(decodeURIComponent(studyArticle[1]));
        sendJson(res, 200, {
          entry: { id: material.entry.id, title: material.entry.title },
          localPdf: "localPdf" in material && material.localPdf,
        });
        return;
      }
      const intelOpenMatch = /^\/api\/intel\/items\/([^/]+)\/open$/u.exec(pathname);
      if (req.method === "POST" && intelOpenMatch?.[1]) {
        const opened = await runtime.reading.openIntelInDeepRead(decodeURIComponent(intelOpenMatch[1]));
        sendJson(res, 200, opened);
        return;
      }

      const intelStateMatch = /^\/api\/intel\/items\/([^/]+)$/u.exec(pathname);
      if (req.method === "PATCH" && intelStateMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const item = runtime.intel.updateItemState({
          id: decodeURIComponent(intelStateMatch[1]),
          dismissed: typeof body.dismissed === "boolean" ? body.dismissed : undefined,
          markOpened: body.markOpened === true,
          markUnread: body.markUnread === true,
          markSentToT3: body.markSentToT3 === true,
        });
        sendJson(res, 200, {
          item: intelForFeed(projectedFocus(item, runtime.db.getIntelProfile())),
        });
        return;
      }

      if (req.method === "POST" && pathname.startsWith("/api/knowledge/")) {
        await knowledgeRoute(
          runtime,
          pathname,
          await readJsonBody(req, pathname === "/api/knowledge/note" ? 2 * 1024 * 1024 : 128 * 1024),
          res,
          sendJson,
        );
        return;
      }

      // ---- Research Library & DeepRead APIs ----
      if (req.method === "POST" && pathname === "/api/library/materials") {
        if (!req.headers["content-type"]?.startsWith("multipart/form-data;"))
          throw new LibraryValidationError("file", "请选择本地文件。");
        const entry = await importMaterial(runtime.db, runtime.libraryDir, req);
        sendJson(res, 201, { entry: { id: entry.id, title: entry.title } });
        return;
      }
      const resourceMatch = /^\/api\/library\/entries\/([^/]+)\/resources\/([a-f0-9]{64})$/u.exec(pathname);
      if (req.method === "GET" && resourceMatch?.[1] && resourceMatch[2]) {
        sendResource(
          runtime.db,
          runtime.libraryDir,
          decodeURIComponent(resourceMatch[1]),
          resourceMatch[2],
          req,
          res,
        );
        return;
      }
      if (req.method === "GET" && pathname === "/api/library/entries") {
        const query = parsedUrl.searchParams.get("query") ?? undefined;
        const tag = parsedUrl.searchParams.get("tag") ?? undefined;
        const limit = Number.parseInt(parsedUrl.searchParams.get("limit") ?? "40", 10);
        const offset = Number.parseInt(parsedUrl.searchParams.get("offset") ?? "0", 10);
        const listed = runtime.db.listEntries({
          query,
          tag,
          limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, limit)) : 40,
          offset: Number.isFinite(offset) ? Math.max(0, offset) : 0,
        });
        const items = listed.items.map((item) => {
          const choice = runtime.vpsSync.resumeChoice(item.id, item.lastReadAt);
          const sendToPhone = item.lastReadAt ? runtime.vpsSync.phoneOption(item.id) : undefined;
          return {
            ...item,
            syncResume: choice
              ? { physicalPage: choice.physicalPage, progressPct: choice.progressPct }
              : undefined,
            sendToPhone,
          };
        });
        sendJson(res, 200, { ...listed, items });
        return;
      }

      const ocrMatch = /^\/api\/library\/entries\/([^/]+)\/ocr$/u.exec(pathname);
      if (req.method === "POST" && ocrMatch?.[1]) {
        const { page } = z
          .object({ page: z.number().int().positive().optional() })
          .strict()
          .parse(await readJsonBody(req, 2048));
        const controller = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const view = await runtime.reading.ocrPdf(decodeURIComponent(ocrMatch[1]), page, controller.signal);
        sendJson(res, 200, view);
        return;
      }

      const entryViewMatch = /^\/api\/library\/entries\/([^/]+)\/view$/u.exec(pathname);
      if (req.method === "GET" && entryViewMatch?.[1]) {
        const entryId = decodeURIComponent(entryViewMatch[1]);
        await runtime.reading.ensureGeometricPdfPages(entryId);
        const view = runtime.reading.getDocumentView(entryId);
        if (!view) {
          sendJson(res, 404, { error: "Entry not found" });
          return;
        }
        const current = runtime.db.getEntry(entryId);
        const local = localPresentation(runtime.db, view);
        const result = {
          ...view,
          ...local,
          entry: { ...(local.entry ?? view.entry), revision: current?.revision },
        };
        if (parsedUrl.searchParams.get("resume") === "sync") {
          const choice = runtime.vpsSync.resumeChoice(
            entryId,
            runtime.db.getReadingPosition(entryId)?.updatedAt,
          );
          if (!choice || choice.physicalPage > view.totalPages) {
            sendJson(res, 409, { error: "同步位置已变化，请返回书库重新选择。" });
            return;
          }
          sendJson(res, 200, {
            ...result,
            physicalPage: choice.physicalPage,
            locationJson: JSON.stringify({ anchor: choice.anchor, progressPct: choice.progressPct }),
          });
        } else sendJson(res, 200, result);
        return;
      }

      const imagePath = /^\/api\/library\/entries\/([^/]+)\/epub-(image|cover|links)$/u.exec(pathname);
      if (req.method === "GET" && imagePath?.[1]) {
        const id = decodeURIComponent(imagePath[1]);
        const entry = runtime.db.getDocumentBlob(id, "epub");
        const archivePath = parsedUrl.searchParams.get("path") ?? "";
        const file = entry?.blobSha256
          ? resolveEpubBlobPath(path.join(runtime.libraryDir, "blobs"), entry.blobSha256)
          : null;
        if (imagePath[2] === "links") {
          const value = parsedUrl.searchParams.get("page") ?? "";
          const page = Number(value);
          if (!file || !entry || !fs.existsSync(file)) {
            sendJson(res, 404, { error: "这本书没有可读取的本地文件。" });
          } else if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(page) || page > entry.pageCount) {
            sendJson(res, 400, { error: "请选择目录中存在的章节。" });
          } else {
            const links = await readEpubLinks(file, runtime.db.getChapterLocations(id), page);
            sendJson(res, 200, { links });
          }
          return;
        }
        const cover = imagePath[2] === "cover";
        const image =
          !file || !fs.existsSync(file)
            ? null
            : cover
              ? await readEpubCover(file)
              : archivePath && archivePath.length <= 4096
                ? await readEpubImage(file, archivePath)
                : null;
        if (!image) {
          if (cover) {
            res.writeHead(204, { "cache-control": "private, max-age=300" });
            res.end();
            return;
          }
          sendJson(res, 404, { error: "找不到这张插图。" });
          return;
        }
        res.writeHead(200, {
          "content-type": image.mime,
          "content-length": image.bytes.byteLength,
          "cache-control": "private, max-age=3600",
          "x-content-type-options": "nosniff",
        });
        res.end(image.bytes);
        return;
      }

      const entryPdfMatch = /^\/api\/library\/entries\/([^/]+)\/pdf$/u.exec(pathname);
      if ((req.method === "GET" || req.method === "HEAD") && entryPdfMatch?.[1]) {
        const pdfPath = runtime.reading.getPdfFilePath(decodeURIComponent(entryPdfMatch[1]));
        if (!pdfPath) {
          sendJson(res, 404, { error: "PDF blob not found" });
          return;
        }
        const size = fs.statSync(pdfPath).size;
        const range = req.headers.range;
        let start = 0;
        let end = size - 1;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
          start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2] || 0));
          if (match?.[1] && match[2]) end = Math.min(end, Number(match[2]));
          if (!match || start > end || start >= size) {
            res.writeHead(416, { "content-range": `bytes */${size}` });
            res.end();
            return;
          }
          res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
        }
        res.statusCode = range ? 206 : 200;
        res.setHeader("content-type", "application/pdf");
        res.setHeader("content-length", String(end - start + 1));
        res.setHeader("accept-ranges", "bytes");
        res.setHeader("cache-control", "private, max-age=3600");
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = fs.createReadStream(pdfPath, { start, end });
        stream.on("error", () => res.destroy()).pipe(res);
        res.on("close", () => stream.destroy());
        return;
      }

      const entryPdfHighlightsMatch = /^\/api\/library\/entries\/([^/]+)\/pdf-highlights$/u.exec(pathname);
      if (entryPdfHighlightsMatch?.[1]) {
        const entryId = decodeURIComponent(entryPdfHighlightsMatch[1]);
        const entry = runtime.db.getEntry(entryId);
        if (!entry) {
          sendJson(res, 404, { error: "Library entry not found" });
          return;
        }
        const prefKey = `pdf-highlights:${entryId}`;
        if (req.method === "GET") {
          let highlights: unknown[] = [];
          try {
            const parsed: unknown = JSON.parse(runtime.db.getReadingPreference(prefKey) ?? "[]");
            if (Array.isArray(parsed)) highlights = parsed;
          } catch {
            highlights = [];
          }
          sendJson(res, 200, { highlights });
          return;
        }
        if (req.method === "PUT") {
          const body = (await readJsonBody(req, 512 * 1024)) as { highlights?: unknown };
          if (!Array.isArray(body?.highlights)) {
            sendJson(res, 400, { error: "highlights must be an array" });
            return;
          }
          const serialized = JSON.stringify(body.highlights.slice(0, 1000));
          if (Buffer.byteLength(serialized) > 512 * 1024) {
            sendJson(res, 413, { error: "PDF highlights payload too large" });
            return;
          }
          runtime.db.setReadingPreference(prefKey, serialized);
          sendJson(res, 200, { ok: true, count: body.highlights.length });
          return;
        }
      }

      if (
        req.method === "POST" &&
        ["/api/library/upload-pdf", "/api/library/upload-epub"].includes(pathname)
      ) {
        const epub = pathname.endsWith("-epub");
        const limit = epub ? MAX_EPUB_BYTES : MAX_PDF_BYTES;
        const contentType = String(req.headers["content-type"] ?? "");
        const json = contentType.includes("application/json");
        const maxBody = json ? Math.ceil((limit * 4) / 3) + 4096 : limit;
        if (Number(req.headers["content-length"]) > maxBody)
          throw new LibraryUploadTooLargeError(limit, Number(req.headers["content-length"]));
        let title = parsedUrl.searchParams.get("title") ?? undefined;
        let filename = parsedUrl.searchParams.get("filename") ?? (epub ? "book.epub" : "paper.pdf");
        const rawQueryRole = parsedUrl.searchParams.get("role");
        let role: LibraryContentRole | undefined;
        if (rawQueryRole && rawQueryRole !== "auto") {
          if (!isContentRole(rawQueryRole))
            throw new LibraryValidationError("role", "无效的资料类型定义。");
          role = rawQueryRole;
        }
        const queryTags = parsedUrl.searchParams
          .getAll("tag")
          .flatMap((v) => v.split(/[,，]/u))
          .map((v) => v.trim())
          .filter(Boolean);
        let tags: string[] | undefined = queryTags.length ? queryTags : undefined;
        let chunks: AsyncIterable<Uint8Array> = req;
        if (json) {
          const body = (await readJsonBody(req, maxBody)) as Record<string, unknown>;
          const data = Buffer.from(String(body.base64 ?? ""), "base64");
          if (typeof body.title === "string") title = body.title;
          if (typeof body.filename === "string") filename = body.filename;
          if (Array.isArray(body.tags)) tags = body.tags.map(String);
          if (body.role !== undefined && body.role !== "auto" && body.role !== null) {
            if (!isContentRole(body.role))
              throw new LibraryValidationError("role", "无效的资料类型定义。");
            role = body.role;
          }
          chunks = (async function* () {
            yield data;
          })();
        }
        const entry = await runtime.reading.ingestDocumentStream(epub ? "epub" : "pdf", {
          chunks,
          autoPretranslate: runtime.getJobs().translateFiles,
          title,
          filename,
          tags,
          role,
        });
        sendJson(res, 201, { entry });
        return;
      }

      const entryDeepReadMatch = /^\/api\/library\/entries\/([^/]+)\/deepread$/u.exec(pathname);
      if (req.method === "POST" && entryDeepReadMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await runtime.reading.analyzeDeepRead(decodeURIComponent(entryDeepReadMatch[1]), {
          maxParagraphs: typeof body.maxParagraphs === "number" ? body.maxParagraphs : undefined,
          provider: providerId(body.provider),
          model: typeof body.model === "string" ? body.model : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      const sendPosition = /^\/api\/library\/entries\/([^/]+)\/send-position$/u.exec(pathname);
      if (req.method === "POST" && sendPosition?.[1]) {
        const body = (await readJsonBody(req, 2048)) as { confirmation?: unknown };
        if (typeof body?.confirmation !== "string" || !/^[a-f0-9]{64}$/u.test(body.confirmation)) {
          sendJson(res, 400, { error: "请在书库中确认要发送的进度。" });
          return;
        }
        try {
          sendJson(
            res,
            200,
            await runtime.vpsSync.sendPositionToPhone(
              decodeURIComponent(sendPosition[1]),
              body.confirmation,
            ),
          );
        } catch (error) {
          sendJson(res, 409, { error: error instanceof Error ? error.message : "未能发送进度。" });
        }
        return;
      }

      const entryPositionMatch = /^\/api\/library\/entries\/([^/]+)\/position$/u.exec(pathname);
      if (req.method === "POST" && entryPositionMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const page = runtime.db.setReadingPosition(
          decodeURIComponent(entryPositionMatch[1]),
          Math.max(1, Number(body.physicalPage ?? 1)),
          typeof body.locationJson === "string" ? body.locationJson : null,
        );
        sendJson(res, 200, { physicalPage: page });
        return;
      }

      const entryPretranslateMatch = /^\/api\/library\/entries\/([^/]+)\/pretranslate$/u.exec(pathname);
      if (req.method === "POST" && entryPretranslateMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await runtime.reading.pretranslateEntry(
          decodeURIComponent(entryPretranslateMatch[1]),
          {
            maxParagraphs: typeof body.maxParagraphs === "number" ? body.maxParagraphs : undefined,
            provider: providerId(body.provider),
            model: typeof body.model === "string" ? body.model : undefined,
          },
        );
        sendJson(res, 200, result);
        return;
      }

      const entryParaMatch = /^\/api\/library\/entries\/([^/]+)\/paragraph$/u.exec(pathname);
      if (req.method === "POST" && entryParaMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const saved = runtime.reading.saveManualTranslation({
          entryId: decodeURIComponent(entryParaMatch[1]),
          expectedRevision: z.number().int().positive().optional().parse(body.expectedRevision),
          physicalPage: Number(body.physicalPage ?? 1),
          anchor: String(body.anchor ?? ""),
          quote: String(body.quote ?? ""),
          translation: typeof body.translation === "string" ? body.translation : undefined,
          note: typeof body.note === "string" ? body.note : undefined,
          highlighted: typeof body.highlighted === "boolean" ? body.highlighted : undefined,
          highlightColor: typeof body.highlightColor === "string" ? body.highlightColor : undefined,
          marked: typeof body.marked === "boolean" ? body.marked : undefined,
        });
        sendJson(res, 200, { paragraph: saved });
        return;
      }

      const entryAskStreamMatch = /^\/api\/library\/entries\/([^/]+)\/ask-stream$/u.exec(pathname);
      if (req.method === "POST" && entryAskStreamMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const question = String(body.question ?? "").trim();
        if (!question) {
          sendJson(res, 400, { error: "question is required" });
          return;
        }
        if (
          body.chapterPage !== undefined &&
          (typeof body.chapterPage !== "number" ||
            !Number.isSafeInteger(body.chapterPage) ||
            body.chapterPage < 1)
        ) {
          sendJson(res, 400, { error: "请选择这本书中的章节。" });
          return;
        }
        const currentPage =
          typeof body.currentPage === "number" &&
          Number.isSafeInteger(body.currentPage) &&
          body.currentPage >= 1
            ? body.currentPage
            : undefined;
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.setHeader("cache-control", "no-cache");
        res.setHeader("connection", "keep-alive");

        const controller = new AbortController();
        res.once("close", () => controller.abort());
        const sendEvent = (event: string, data: unknown) => {
          if (res.destroyed) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        try {
          const result = await runtime.reading.streamPaperQuestion({
            entryId: decodeURIComponent(entryAskStreamMatch[1]),
            question,
            selectedQuote: typeof body.selectedQuote === "string" ? body.selectedQuote : undefined,
            chapterPage: body.chapterPage,
            currentPage,
            history: Array.isArray(body.history) ? (body.history as ChatMessage[]) : undefined,
            provider: providerId(body.provider),
            model: typeof body.model === "string" ? body.model : undefined,
            signal: controller.signal,
            onDelta: (delta) => sendEvent("delta", { delta }),
          });
          sendEvent("done", {
            provider: result.provider,
            model: result.model,
            durationMs: result.durationMs,
            text: result.text,
            sources: result.sources,
          });
        } catch (err) {
          sendEvent("error", { message: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      const entryMatch = /^\/api\/library\/entries\/([^/]+)$/u.exec(pathname);
      if (req.method === "GET" && entryMatch?.[1]) {
        const id = decodeURIComponent(entryMatch[1]);
        const entry = runtime.db.getEntry(id);
        if (!entry) {
          sendJson(res, 404, { error: "Entry not found" });
          return;
        }
        if (parsedUrl.searchParams.get("meta") === "1") {
          sendJson(res, 200, {
            entry: {
              id: entry.id,
              kind: entry.kind,
              title: entry.title,
              url: entry.url,
              note: entry.note,
              tags: entry.tags,
              pageCount: entry.pageCount,
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
              revision: entry.revision,
            },
          });
          return;
        }
        const reading = runtime.db.getReadingState(id, { includePages: true });
        sendJson(res, 200, { entry, reading });
        return;
      }

      if (req.method === "PATCH" && entryMatch?.[1]) {
        const id = decodeURIComponent(entryMatch[1]);
        const body = (await readJsonBody(req, 32 * 1024 * 1024)) as Record<string, unknown>;
        const existing = runtime.db.getEntry(id);
        if (!existing) throw new LibraryNotFoundError(id);
        const transcript =
          existing.kind === "video" &&
          typeof body.transcript === "string" &&
          runtime.db.resources.list(id).some((asset) => asset.role === "media");
        const editableSource =
          existing.tags.includes("markdown") &&
          (existing.kind === "note" ||
            (existing.kind === "file" &&
              runtime.db.resources
                .list(id)
                .some((asset) => asset.role === "source" && /\.(?:md|markdown)$/iu.test(asset.name))));
        let textPages: ReturnType<typeof paginatedText>["pages"] | undefined;
        if (transcript) {
          if (
            body.body !== undefined ||
            typeof body.bodyText !== "string" ||
            !["srt", "vtt", "txt"].includes(String(body.transcript))
          )
            throw new LibraryValidationError("transcript", "请选择字幕或文稿。");
          if (Buffer.byteLength(body.bodyText) > 8 * 1024 * 1024)
            throw new LibraryUploadTooLargeError(8 * 1024 * 1024, Buffer.byteLength(body.bodyText));
          const parsed = paginatedText(
            body.transcript === "txt" ? body.bodyText : transcriptText(body.bodyText),
          );
          body.body = parsed.body;
          textPages = parsed.pages;
        } else if (editableSource && typeof body.body === "string") {
          const parsed = paginatedText(body.body, true);
          body.body = parsed.body;
          if (existing.pageCount || parsed.pages.length) textPages = parsed.pages;
        }
        if (
          body.body !== undefined &&
          ((!transcript && !editableSource && existing.kind !== "note") ||
            typeof body.body !== "string" ||
            !body.body.trim() ||
            !Number.isSafeInteger(body.expectedRevision))
        ) {
          throw new LibraryValidationError("body", "仅允许保存有版本号的非空笔记正文。");
        }
        if (typeof body.body === "string") {
          if (existing.revision !== body.expectedRevision) {
            sendJson(res, 409, { error: "书库版本已变化。草稿已保留，请另存副本或重新打开后再编辑。" });
            return;
          }
          const state = runtime.db.getReadingState(id, { includePages: true });
          if (
            (state.pages.length && !textPages) ||
            existing.tags.some((tag) => ["vps-layout-2", "vps-sync", "vps-bilingual"].includes(tag))
          ) {
            throw new LibraryValidationError("body", "同步版式不能直接覆盖，请另存副本。");
          }
          const before = resolveReadingBlocks(existing, state.pages, state.paragraphs);
          const after = resolveReadingBlocks(
            { ...existing, body: body.body },
            textPages ?? [],
            state.paragraphs,
          );
          const citations = new Set<string>();
          for (const question of state.questions) {
            if (question.anchor) citations.add(question.anchor);
            try {
              const refs: unknown = JSON.parse(question.sourcesJson);
              if (Array.isArray(refs))
                for (const ref of refs) {
                  if (typeof ref?.anchor === "string") citations.add(ref.anchor);
                }
            } catch {
              /* Older answers can be plain text without structured citations. */
            }
          }
          const occurrences = (blocks: typeof before.blocks) => {
            const seen = new Map<string, number>();
            const positions = new Map<
              string,
              { index: number; section: string | null; prior?: string; next?: string }
            >();
            for (const [i, block] of blocks.entries()) {
              const key = quoteKey(block.physicalPage, block.text);
              const index = seen.get(key) ?? 0;
              positions.set(block.anchor, {
                index,
                section: block.section,
                prior: blocks[i - 1]?.text,
                next: blocks[i + 1]?.text,
              });
              seen.set(key, index + 1);
            }
            return { seen, positions };
          };
          const prior = occurrences(before.blocks),
            next = occurrences(after.blocks);
          const ambiguous = before.blocks.some((block) => {
            if (!block.stored && !citations.has(block.anchor)) return false;
            const key = quoteKey(block.physicalPage, block.text);
            const oldCount = prior.seen.get(key) ?? 0,
              newCount = next.seen.get(key) ?? 0;
            if (oldCount < 2 && newCount < 2) return false;
            const target = next.positions.get(block.anchor);
            const initial = prior.positions.get(block.anchor);
            return (
              oldCount !== newCount ||
              target?.section !== block.section ||
              initial?.prior !== target?.prior ||
              initial?.next !== target?.next ||
              initial?.index !== target?.index
            );
          });
          if (ambiguous) {
            sendJson(res, 409, { error: "有重复段落，修改后不能确认原有批注或引用的位置。请另存副本。" });
            return;
          }
          const mapped = new Map(after.blocks.map((block) => [block.anchor, block.text]));
          if (
            before.blocks.some(
              (block) => citations.has(block.anchor) && mapped.get(block.anchor) !== block.text,
            )
          ) {
            sendJson(res, 409, { error: "修改会使已有问答引用无法定位。请保留引用段落或另存副本。" });
            return;
          }
          if (
            [...before.used].some(
              (row) =>
                !after.used.has(row) &&
                (row.note ||
                  row.marked ||
                  row.highlighted ||
                  row.wkbKind ||
                  extractStoredTranslation(row.analysisJson)?.edited),
            )
          ) {
            sendJson(res, 409, { error: "修改会使已有批注或改译失去原文位置。请保留对应段落或另存副本。" });
            return;
          }
        }
        let roleOverride: LibraryContentRole | "auto" | undefined;
        if (body.role !== undefined) {
          if (body.role === "auto" || body.role === null) roleOverride = "auto";
          else if (isContentRole(body.role)) roleOverride = body.role;
          else throw new LibraryValidationError("role", "无效的资料类型定义。");
        }
        let nextTags = Array.isArray(body.tags)
          ? retainStructuralTags(existing.tags, body.tags.map(String))
          : roleOverride !== undefined
            ? [...existing.tags]
            : undefined;
        if (roleOverride !== undefined && nextTags) {
          nextTags = applyEntryRole(nextTags, roleOverride);
        }
        const entry = runtime.db.updateEntry({
          id,
          body: typeof body.body === "string" ? body.body : undefined,
          textPages,
          expectedRevision: Number(body.expectedRevision ?? existing.revision),
          title: typeof body.title === "string" ? body.title : undefined,
          note: typeof body.note === "string" ? body.note : undefined,
          tags: nextTags,
        });
        sendJson(res, 200, { entry });
        return;
      }

      if (req.method === "DELETE" && entryMatch?.[1]) {
        const id = decodeURIComponent(entryMatch[1]);
        const existing = runtime.db.getEntry(id);
        if (!existing) {
          sendJson(res, 404, { error: "Entry not found" });
          return;
        }
        const assets = runtime.db.resources.list(id);
        const deleted = runtime.db.deleteEntry({
          id,
          expectedRevision: Number(parsedUrl.searchParams.get("revision") ?? existing.revision),
        });
        for (const { digest } of assets) {
          if (!runtime.db.resources.has(digest)) {
            // Do not schedule an unlink that could run after the same file is imported again.
            try {
              fs.rmSync(resourcePath(runtime.libraryDir, digest), { force: true });
            } catch {
              /* A player may still have it open. Leave the orphan for recovery. */
            }
          }
        }
        sendJson(res, 200, deleted);
        return;
      }

      if (req.method === "POST" && pathname === "/api/library/import-markdown") {
        const body = (await readJsonBody(req, 32 * 1024 * 1024)) as Record<string, unknown>;
        const copyOf =
          typeof body.copyOf === "string" ? z.string().min(1).max(160).parse(body.copyOf) : undefined;
        const original = copyOf ? runtime.db.getEntry(copyOf) : null;
        const text = String(body.body ?? "");
        let role: LibraryContentRole | undefined;
        if (body.role !== undefined && body.role !== "auto" && body.role !== null) {
          if (!isContentRole(body.role)) throw new LibraryValidationError("role", "无效的资料类型定义。");
          role = body.role;
        }
        const baseTags = original?.tags.includes("知识笔记")
          ? ["知识笔记", "markdown"]
          : Array.isArray(body.tags)
            ? body.tags.map(String)
            : ["note"];
        const entry = runtime.db.saveWithResources(
          {
            kind: "note",
            title: String(body.title ?? "Untitled Note"),
            ...(copyOf ? paginatedText(text, true) : { body: text }),
            note: String(body.note ?? ""),
            tags: role ? applyEntryRole(baseTags, role) : baseTags,
            url: typeof body.url === "string" ? body.url : null,
          },
          { copyOf, assets: [] },
        );
        sendJson(res, 201, { entry });
        return;
      }

      if (req.method === "POST" && pathname === "/api/library/save-url") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const rawUrl = String(body.url ?? "").trim();
        if (!rawUrl) {
          sendJson(res, 400, { error: "url is required" });
          return;
        }
        let role: LibraryContentRole | undefined;
        if (body.role !== undefined && body.role !== "auto" && body.role !== null) {
          if (!isContentRole(body.role)) throw new LibraryValidationError("role", "无效的资料类型定义。");
          role = body.role;
        }
        const result = await runtime.reading.saveUrl({
          url: rawUrl,
          autoPretranslate: false,
          title: typeof body.title === "string" ? body.title : undefined,
          note: typeof body.note === "string" ? body.note : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          role,
        });
        sendJson(res, result.deduplicated ? 200 : 201, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/reading/glossary") {
        sendJson(res, 200, { terms: runtime.reading.getGlossary() });
        return;
      }

      if (req.method === "PUT" && pathname === "/api/reading/glossary") {
        const body = (await readJsonBody(req)) as { terms?: GlossaryTerm[] };
        const terms = runtime.reading.saveGlossary(Array.isArray(body.terms) ? body.terms : []);
        sendJson(res, 200, { terms });
        return;
      }

      // ---- VPS Sync & Mobile Pairing Approvals ----
      if (req.method === "GET" && pathname === "/api/vps/status") {
        const status = runtime.vpsSync.getStatus();
        res.setHeader("Cache-Control","private, no-store");
        sendJson(res, 200, { ...status, viaSsh: runtime.usesSsh(status.config.vpsUrl) });
        return;
      }

      if (req.method === "PUT" && pathname === "/api/vps/config") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const status = runtime.vpsSync.updateConfig({
          connectionId: typeof body.connectionId === "string" ? body.connectionId : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          vpsUrl: typeof body.vpsUrl === "string" ? body.vpsUrl : undefined,
          deviceToken: typeof body.deviceToken === "string" ? body.deviceToken : undefined,
          clearDeviceToken: body.clearDeviceToken === true,
          workerId: typeof body.workerId === "string" ? body.workerId : undefined,
          syncMode:
            body.syncMode === "push_and_pull" ||
            body.syncMode === "pull_only" ||
            body.syncMode === "push_only"
              ? (body.syncMode as VpsSyncMode)
              : undefined,
          sourceMode:
            body.sourceMode === "local" || body.sourceMode === "publish" || body.sourceMode === "follow"
              ? body.sourceMode
              : undefined,
          syncIntel: typeof body.syncIntel === "boolean" ? body.syncIntel : undefined,
          coordinateIntel: typeof body.coordinateIntel === "boolean" ? body.coordinateIntel : undefined,
          coordinationLimit: typeof body.coordinationLimit === "number" ? body.coordinationLimit : undefined,
          syncProgress: typeof body.syncProgress === "boolean" ? body.syncProgress : undefined,
          syncNotes: typeof body.syncNotes === "boolean" ? body.syncNotes : undefined,
          syncOriginals: typeof body.syncOriginals === "boolean" ? body.syncOriginals : undefined,
          pollIntervalMs: typeof body.pollIntervalMs === "number" ? body.pollIntervalMs : undefined,
          syncLibrary: typeof body.syncLibrary === "boolean" ? body.syncLibrary : undefined,
          wkbMcpUrl: typeof body.wkbMcpUrl === "string" ? body.wkbMcpUrl : undefined,
        });
        sendJson(res, 200, { ...status, viaSsh: runtime.usesSsh(status.config.vpsUrl) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/vps/pair-computer") {
        res.setHeader("Cache-Control","private, no-store");
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if(typeof body.session==="string"){
          const status=await runtime.vpsSync.finishComputer(body.session);
          sendJson(res,200,{...status,viaSsh:runtime.usesSsh(status.config.vpsUrl)});
        }else{
          sendJson(res,200,await runtime.vpsSync.requestComputer(String(body.vpsUrl??""), String(body.workerId??"")));
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/vps/test") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await runtime.vpsSync.testConnection({
          vpsUrl: typeof body.vpsUrl === "string" ? body.vpsUrl : undefined,
          deviceToken: typeof body.deviceToken === "string" ? body.deviceToken : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/vps/publish-focus") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const choice = body?.choice ?? "local";
        if (choice !== "local" && choice !== "cloud" && choice !== "merge") {
          sendJson(res, 400, { error: "请选择要采用的关注规则" });
          return;
        }
        const status = await runtime.vpsSync.publishSharedFocus(String(body?.confirmation ?? ""), choice);
        res.setHeader("Cache-Control", "private, no-store");
        sendJson(res, 200, { ...status, viaSsh: runtime.usesSsh(status.config.vpsUrl) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/vps/sync-now") {
        const result = await runtime.vpsSync.syncNow();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/vps/devices") {
        const devices = await runtime.vpsSync.listDevices();
        sendJson(res, 200, { devices });
        return;
      }

      const vpsDeviceMatch = /^\/api\/vps\/devices\/([^/]+)\/manage$/u.exec(pathname);
      if (req.method === "POST" && vpsDeviceMatch?.[1]) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const action = body.action;
        if (action !== "approve" && action !== "deny" && action !== "revoke") {
          sendJson(res, 400, { error: "设备操作无效。" });
          return;
        }
        const role =
          body.role === "desktop" || body.role === "mobile" ? (body.role as VpsDeviceRole) : undefined;
        const device = await runtime.vpsSync.manageDevice({
          deviceId: decodeURIComponent(vpsDeviceMatch[1]),
          action,
          role,
        });
        sendJson(res, 200, { device });
        return;
      }

      // ---- Static Web UI fallback (when apps/web is built) ----
      if (req.method === "GET" && tryServeStaticWeb(webDistDir, pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof LibraryUploadTooLargeError) {
          const limit =
            err.maxBytes >= 1048576
              ? Math.ceil(err.maxBytes / 1048576) + " MB"
              : Math.ceil(err.maxBytes / 1024) + " KB";
          sendJson(res, 413, { error: `提交内容超过 ${limit} 限制。` });
          return;
        }
        if (err instanceof LibraryPdfExtractionError) {
          sendJson(res, 422, { error: "无法读取文档，请检查文件格式或密码保护。" });
          return;
        }
        if (err instanceof ParagraphChangedError) {
          sendJson(res, 409, { error: err.message });
          return;
        }
        if (err instanceof LibraryEditConflictError) {
          sendJson(res, 409, { error: "这份资料刚被更新了，请重新打开后再编辑。" });
          return;
        }
        const invalid =
          err instanceof LibraryValidationError ||
          err instanceof ZodError ||
          err instanceof SyntaxError ||
          err instanceof URIError;
        sendJson(res, err instanceof LibraryNotFoundError ? 404 : invalid ? 400 : 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  // Large local PDF uploads and concurrent byte-range requests need
  // keep-alive longer than Chromium's pool and no fixed upload deadline.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://${host}:${addr.port}`;
  return {
    server,
    host,
    port: addr.port,
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

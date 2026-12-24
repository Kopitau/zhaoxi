// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Pure non-Effect SSRF-protected fetcher requires node:dns, node:http, node:https, node:net, node:tls, node:child_process, and hard deadline timers for DNS-pinned sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as NodeZlib from "node:zlib";

import { LibrarySsrfRejectedError, LibraryValidationError } from "../errors.ts";
import {
  LIBRARY_MAX_BODY_CHARS,
  LIBRARY_MAX_TITLE_CHARS,
  type LibraryEntryKind,
} from "../types.ts";
import { normalizeLibraryUrl } from "../validation.ts";
import { replaceMathMlInHtml } from "./mathmlToLatex.ts";

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

// Clash / Mihomo / Surge / sing-box TUN Fake-IP pool (RFC 2544 benchmarking range).
// Rejected for literal IPs and local hostnames, permitted only when a public FQDN
// resolves through the local OS TUN DNS proxy.
const tunFakeIpV4 = new NodeNet.BlockList();
tunFakeIpV4.addSubnet("198.18.0.0", 15, "ipv4");

const NON_PUBLIC_HOSTNAME_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".lan",
  ".home.arpa",
  ".localdomain",
  ".arpa",
  ".invalid",
  ".test",
] as const;

function isLikelyPublicHostname(host: string): boolean {
  if (!host || host === "localhost" || !host.includes(".")) return false;
  if (NodeNet.isIP(host) !== 0) return false;
  const trimmed = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!trimmed.includes(".")) return false;
  return !NON_PUBLIC_HOSTNAME_SUFFIXES.some((suffix) => trimmed.endsWith(suffix));
}

function isTunFakeIpAddress(address: string): boolean {
  return NodeNet.isIP(address) === 4 && tunFakeIpV4.check(address, "ipv4");
}

// IANA special-purpose IPv4 & IPv6 non-globally-routable ranges.
// Intentionally does NOT inherit any webhook test allowlist.
const notGlobalV4 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  notGlobalV4.addSubnet(network, prefix, "ipv4");
}

const globalUnicastV6 = new NodeNet.BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

const notGlobalV6 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notGlobalV6.addSubnet(network, prefix, "ipv6");
}

export function isGloballyRoutableAddress(address: string): boolean {
  const family = NodeNet.isIP(address);
  if (family === 4) {
    return !notGlobalV4.check(address, "ipv4");
  }
  return (
    family === 6 && globalUnicastV6.check(address, "ipv6") && !notGlobalV6.check(address, "ipv6")
  );
}

function normalizedHostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/u, "$1").toLowerCase();
}

export function inferWebEntryKind(urlString: string): Extract<LibraryEntryKind, "web" | "wechat"> {
  try {
    const parsed = new URL(urlString);
    return parsed.hostname.toLowerCase() === "mp.weixin.qq.com" ? "wechat" : "web";
  } catch {
    return "web";
  }
}

export interface DnsLookupEntry {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<ReadonlyArray<DnsLookupEntry>>;

export const defaultDnsResolver: DnsResolver = (hostname) =>
  new Promise((resolve, reject) => {
    NodeDns.lookup(hostname, { all: true }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(
        addresses.map((entry) => ({
          address: entry.address,
          family: entry.family === 6 ? 6 : 4,
        })),
      );
    });
  });

export interface FetchWebArticleOptions {
  readonly accept?: "pdf" | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRedirects?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Test seam only: inject DNS resolution without modifying production allowlists. */
  readonly dnsResolver?: DnsResolver | undefined;
  /** Test seam only: override raw hop transport for unit tests without real external network calls. */
  readonly requestHop?:
    | ((input: {
        readonly url: URL;
        readonly pinnedAddress: DnsLookupEntry;
        readonly accept?: "pdf" | undefined;
        readonly timeoutMs: number;
        readonly maxBytes: number;
        readonly signal?: AbortSignal | undefined;
      }) => Promise<RawHttpHopResponse>)
    | undefined;
}

export interface RawHttpHopResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
  readonly body: Buffer;
}

export interface FetchedWebArticle {
  readonly finalUrl: string;
  readonly kind: Extract<LibraryEntryKind, "web" | "wechat">;
  readonly title: string;
  readonly body: string;
}

export interface FetchedPublicDocument {
  readonly finalUrl: string;
  readonly contentType: string;
  readonly body: Buffer;
}

export interface FetchedPublicTextDocument {
  readonly finalUrl: string;
  readonly contentType: string;
  readonly text: string;
}

export async function resolveAndPinPublicAddress(
  url: URL,
  dnsResolver: DnsResolver,
): Promise<DnsLookupEntry> {
  const host = normalizedHostOf(url);
  const literalFamily = NodeNet.isIP(host);
  if (literalFamily !== 0) {
    if (!isGloballyRoutableAddress(host)) {
      throw new LibrarySsrfRejectedError(host, `${host} is not a globally routable IP address.`);
    }
    return { address: host, family: literalFamily === 6 ? 6 : 4 };
  }

  let resolved: ReadonlyArray<DnsLookupEntry>;
  try {
    resolved = await dnsResolver(host);
  } catch {
    throw new LibrarySsrfRejectedError(host, `${host} could not be resolved.`);
  }
  const allowTunFakeIp = isLikelyPublicHostname(host);
  if (
    resolved.length === 0 ||
    !resolved.every(
      (entry) =>
        isGloballyRoutableAddress(entry.address) ||
        (allowTunFakeIp && isTunFakeIpAddress(entry.address)),
    )
  ) {
    throw new LibrarySsrfRejectedError(host, `${host} resolved to a non-public address.`);
  }
  return resolved[0]!;
}

// A paper download must negotiate the file itself. An HTML-first Accept
// header can select the publication landing page even for a PDF URL.
function publicRequestHeaders(accept?: "pdf") {
  if (accept === "pdf")
    return {
      "user-agent": "zhaoxi (+https://github.com/Kopitau/zhaoxi)",
      accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.1",
      "accept-encoding": "gzip, deflate, br",
    };
  return {
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    "accept-encoding": "gzip, deflate, br",
  };
}

function performPinnedHttpHop(input: {
  readonly url: URL;
  readonly pinnedAddress: DnsLookupEntry;
  readonly accept?: "pdf" | undefined;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<RawHttpHopResponse> {
  return new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new Error("Web fetch aborted."));
      return;
    }
    let settled = false;
    const isHttps = input.url.protocol === "https:";
    const transport = isHttps ? NodeHttps : NodeHttp;
    const pinnedLookup: NodeNet.LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) {
        callback(null, [
          { address: input.pinnedAddress.address, family: input.pinnedAddress.family },
        ]);
        return;
      }
      callback(null, input.pinnedAddress.address, input.pinnedAddress.family);
    };

    const cleanup = () => {
      clearTimeout(hardDeadlineTimer);
      input.signal?.removeEventListener("abort", onAbort);
    };

    const settleResolve = (value: RawHttpHopResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(
      input.url,
      {
        method: "GET",
        lookup: pinnedLookup,
        timeout: input.timeoutMs,
        headers: publicRequestHeaders(input.accept),
        ...(isHttps ? { servername: normalizedHostOf(input.url) } : {}),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
          const redirectHeaders = { ...res.headers };
          res.destroy();
          settleResolve({
            statusCode,
            headers: redirectHeaders,
            body: Buffer.alloc(0),
          });
          return;
        }

        const encoding = String(res.headers["content-encoding"] ?? "")
          .trim()
          .toLowerCase();
        const stream: NodeJS.ReadableStream =
          encoding === "gzip"
            ? res.pipe(NodeZlib.createGunzip())
            : encoding === "deflate"
              ? res.pipe(NodeZlib.createInflate())
              : encoding === "br"
                ? res.pipe(NodeZlib.createBrotliDecompress())
                : res;

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        const fail = (err: Error) => {
          req.destroy();
          settleReject(err);
        };

        stream.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > input.maxBytes) {
            fail(new Error(`Response exceeded ${input.maxBytes} bytes.`));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", (err) => fail(err));
        stream.on("end", () => {
          settleResolve({
            statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );

    const hardDeadlineTimer = setTimeout(() => {
      const err = new Error(`Web fetch timed out after ${input.timeoutMs}ms.`);
      req.destroy(err);
      settleReject(err);
    }, input.timeoutMs);
    hardDeadlineTimer.unref?.();

    const onAbort = () => {
      const err = new Error("Web fetch aborted.");
      req.destroy(err);
      settleReject(err);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      const err = new Error(`Web fetch timed out after ${input.timeoutMs}ms.`);
      req.destroy(err);
      settleReject(err);
    });
    req.on("error", (err) => {
      settleReject(err);
    });
    req.on("close", () => {
      cleanup();
    });
    req.end();
  });
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  mdash: String.fromCodePoint(0x2014),
  ndash: String.fromCodePoint(0x2013),
  hellip: "…",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  minus: "−",
  plusmn: "±",
};

function decodeHtmlEntities(text: string): string {
  const decodeOnce = (input: string) =>
    input
      .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      })
      .replace(/&#(\d+);/gu, (_, dec: string) => {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      })
      .replace(/&([a-z]+);/giu, (full, name: string) => {
        const mapped = NAMED_HTML_ENTITIES[name.toLowerCase()];
        return mapped ?? full;
      });
  // Second pass handles double-encoded feed entities such as `&amp;ldquo;`.
  return decodeOnce(decodeOnce(text));
}

function extractBalancedElementInnerHtml(html: string, idValue: string): string | null {
  const openPattern = new RegExp(
    `<([a-z0-9]+)\\b[^>]*\\bid\\s*=\\s*["']${idValue}["'][^>]*>`,
    "iu",
  );
  const match = openPattern.exec(html);
  if (!match || match.index === undefined) return null;
  const tagName = match[1]!.toLowerCase();
  const start = match.index + match[0].length;
  const tagPattern = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, "giu");
  tagPattern.lastIndex = start;
  let depth = 1;
  for (let next = tagPattern.exec(html); next !== null; next = tagPattern.exec(html)) {
    if (next[1] === "/") {
      depth -= 1;
      if (depth === 0) {
        return html.slice(start, next.index);
      }
    } else if (!next[0].endsWith("/>")) {
      depth += 1;
    }
  }
  return html.slice(start);
}

interface ResolvedHttpProxy {
  readonly host: string;
  readonly port: number;
}

interface CachedMacOsProxy {
  readonly checkedAt: number;
  readonly httpProxy: ResolvedHttpProxy | null;
  readonly httpsProxy: ResolvedHttpProxy | null;
  readonly exceptions: ReadonlyArray<string>;
}

let cachedMacOsProxy: CachedMacOsProxy | null = null;
const MACOS_PROXY_CACHE_TTL_MS = 30_000;

function parseProxyUrl(raw: string | undefined): ResolvedHttpProxy | null {
  if (!raw?.trim()) return null;
  try {
    const normalized = /^https?:\/\//iu.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`;
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (!parsed.hostname || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { host: parsed.hostname, port };
  } catch {
    return null;
  }
}

function hostMatchesProxyException(host: string, exceptions: ReadonlyArray<string>): boolean {
  const lower = host.toLowerCase();
  for (const rawRule of exceptions) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*" || rule === lower) return true;
    if (rule.startsWith("*.") && (lower.endsWith(rule.slice(1)) || lower === rule.slice(2))) {
      return true;
    }
    if (rule.startsWith(".") && lower.endsWith(rule)) return true;
  }
  return false;
}

function readMacOsSystemProxy(): CachedMacOsProxy {
  const now = performance.now();
  if (cachedMacOsProxy && now - cachedMacOsProxy.checkedAt < MACOS_PROXY_CACHE_TTL_MS) {
    return cachedMacOsProxy;
  }
  let httpProxy: ResolvedHttpProxy | null = null;
  let httpsProxy: ResolvedHttpProxy | null = null;
  const exceptions: string[] = [];
  try {
    const output = NodeChildProcess.execFileSync("scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const readField = (key: string): string | null => {
      const match = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "mu").exec(output);
      return match?.[1]?.trim() ?? null;
    };
    if (readField("HTTPEnable") === "1") {
      const host = readField("HTTPProxy");
      const port = Number.parseInt(readField("HTTPPort") ?? "", 10);
      if (host && Number.isFinite(port) && port > 0 && port <= 65535) {
        httpProxy = { host, port };
      }
    }
    if (readField("HTTPSEnable") === "1") {
      const host = readField("HTTPSProxy");
      const port = Number.parseInt(readField("HTTPSPort") ?? "", 10);
      if (host && Number.isFinite(port) && port > 0 && port <= 65535) {
        httpsProxy = { host, port };
      }
    }
    const excBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/u.exec(output)?.[1];
    if (excBlock) {
      for (const match of excBlock.matchAll(/^\s*\d+\s*:\s*(.+)$/gmu)) {
        if (match[1]?.trim()) exceptions.push(match[1].trim());
      }
    }
  } catch {
    // Non-macOS or scutil unavailable: fall back to direct connections.
  }
  cachedMacOsProxy = { checkedAt: now, httpProxy, httpsProxy, exceptions };
  return cachedMacOsProxy;
}

function resolveConfiguredHttpProxy(url: URL): ResolvedHttpProxy | null {
  const host = normalizedHostOf(url);
  if (!isLikelyPublicHostname(host)) return null;

  const noProxyEnv = (process.env.NO_PROXY ?? process.env.no_proxy ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (noProxyEnv.length > 0 && hostMatchesProxyException(host, noProxyEnv)) {
    return null;
  }

  const envProxy =
    url.protocol === "https:"
      ? (parseProxyUrl(process.env.HTTPS_PROXY ?? process.env.https_proxy) ??
        parseProxyUrl(process.env.HTTP_PROXY ?? process.env.http_proxy))
      : parseProxyUrl(process.env.HTTP_PROXY ?? process.env.http_proxy);
  if (envProxy) return envProxy;

  const mac = readMacOsSystemProxy();
  if (hostMatchesProxyException(host, mac.exceptions)) return null;
  return url.protocol === "https:" ? (mac.httpsProxy ?? mac.httpProxy) : mac.httpProxy;
}

function performProxiedHttpHop(input: {
  readonly url: URL;
  readonly pinnedAddress: DnsLookupEntry;
  readonly accept?: "pdf" | undefined;
  readonly proxy: ResolvedHttpProxy;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<RawHttpHopResponse> {
  return new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new Error("Web fetch aborted."));
      return;
    }
    let settled = false;
    let activeReq: NodeHttp.ClientRequest | null = null;
    let activeTunnelSocket: NodeNet.Socket | null = null;
    const isHttps = input.url.protocol === "https:";
    const targetHost = normalizedHostOf(input.url);
    // Forward the validated address to the proxy, preserving Host and TLS SNI.
    // A local TUN's synthetic address is only meaningful to its own DNS resolver.
    const pinnedHost = isTunFakeIpAddress(input.pinnedAddress.address)
      ? targetHost
      : input.pinnedAddress.family === 6 ? "[" + input.pinnedAddress.address + "]" : input.pinnedAddress.address;
    const targetPort = input.url.port ? Number.parseInt(input.url.port, 10) : isHttps ? 443 : 80;

    const cleanup = () => {
      clearTimeout(hardDeadlineTimer);
      input.signal?.removeEventListener("abort", onAbort);
    };
    const settleResolve = (value: RawHttpHopResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      activeReq?.destroy();
      activeTunnelSocket?.destroy();
      reject(err);
    };

    const hardDeadlineTimer = setTimeout(() => {
      settleReject(new Error(`Web fetch timed out after ${input.timeoutMs}ms.`));
    }, input.timeoutMs);
    hardDeadlineTimer.unref?.();

    const onAbort = () => {
      settleReject(new Error("Web fetch aborted."));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const requestHeaders = { host: input.url.host, ...publicRequestHeaders(input.accept) };

    const handleHttpResponse = (res: NodeHttp.IncomingMessage) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        const redirectHeaders = { ...res.headers };
        res.destroy();
        settleResolve({ statusCode, headers: redirectHeaders, body: Buffer.alloc(0) });
        return;
      }
      const encoding = String(res.headers["content-encoding"] ?? "")
        .trim()
        .toLowerCase();
      const stream: NodeJS.ReadableStream =
        encoding === "gzip"
          ? res.pipe(NodeZlib.createGunzip())
          : encoding === "deflate"
            ? res.pipe(NodeZlib.createInflate())
            : encoding === "br"
              ? res.pipe(NodeZlib.createBrotliDecompress())
              : res;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      stream.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > input.maxBytes) {
          settleReject(new Error(`Response exceeded ${input.maxBytes} bytes.`));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", (err) => settleReject(err));
      stream.on("end", () => {
        settleResolve({
          statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    };

    if (!isHttps) {
      const req = NodeHttp.request(
        {
          host: input.proxy.host,
          port: input.proxy.port,
          method: "GET",
          path: "http://" + pinnedHost + input.url.pathname + input.url.search,
          headers: requestHeaders,
          timeout: input.timeoutMs,
        },
        handleHttpResponse,
      );
      activeReq = req;
      req.on("error", (err) => settleReject(err));
      req.on("timeout", () =>
        settleReject(new Error(`Web fetch timed out after ${input.timeoutMs}ms.`)),
      );
      req.end();
      return;
    }

    const authority = pinnedHost + ":" + targetPort;
    const connectReq = NodeHttp.request({
      host: input.proxy.host,
      port: input.proxy.port,
      method: "CONNECT",
      path: authority,
      headers: { host: authority },
      timeout: input.timeoutMs,
    });
    activeReq = connectReq;
    connectReq.on("connect", (connectRes, tunnelSocket) => {
      activeTunnelSocket = tunnelSocket;
      if (connectRes.statusCode !== 200) {
        settleReject(
          new Error(`HTTP proxy CONNECT failed with status ${String(connectRes.statusCode)}.`),
        );
        return;
      }
      const tlsSocket = NodeTls.connect({
        socket: tunnelSocket,
        servername: targetHost,
        ALPNProtocols: ["http/1.1"],
      });
      tlsSocket.on("error", (err) => settleReject(err));
      const req = NodeHttps.request(
        {
          hostname: targetHost,
          port: targetPort,
          path: `${input.url.pathname}${input.url.search}`,
          method: "GET",
          createConnection: () => tlsSocket,
          headers: requestHeaders,
          timeout: input.timeoutMs,
        },
        handleHttpResponse,
      );
      activeReq = req;
      req.on("error", (err) => settleReject(err));
      req.on("timeout", () =>
        settleReject(new Error(`Web fetch timed out after ${input.timeoutMs}ms.`)),
      );
      req.end();
    });
    connectReq.on("error", (err) => settleReject(err));
    connectReq.on("timeout", () =>
      settleReject(new Error(`Web fetch timed out after ${input.timeoutMs}ms.`)),
    );
    connectReq.end();
  });
}

function extractAllBalancedTagContents(html: string, tagName: string): ReadonlyArray<string> {
  const results: string[] = [];
  const pattern = new RegExp(`<(\\/?)${tagName}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, "giu");
  let depth = 0;
  let contentStart = -1;
  for (let match = pattern.exec(html); match !== null; match = pattern.exec(html)) {
    const isClose = match[1] === "/";
    const isSelfClosing = !isClose && match[0].endsWith("/>");
    if (isSelfClosing) continue;
    if (!isClose) {
      if (depth === 0) {
        contentStart = match.index + match[0].length;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && contentStart >= 0) {
        results.push(html.slice(contentStart, match.index));
        contentStart = -1;
      }
    }
  }
  return results;
}

function extractTagContent(html: string, tagName: string): string | null {
  const all = extractAllBalancedTagContents(html, tagName);
  if (all.length > 0) return all[0]!;
  const match = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "iu").exec(html);
  return match?.[1] ?? null;
}

function extractMetaContent(html: string, attrValue: string): string | null {
  const p1 = new RegExp(
    `<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*["']${attrValue}["'][^>]*\\bcontent\\s*=\\s*["']([^"']+)["']`,
    "iu",
  );
  const p2 = new RegExp(
    `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*\\b(?:property|name)\\s*=\\s*["']${attrValue}["']`,
    "iu",
  );
  return p1.exec(html)?.[1] ?? p2.exec(html)?.[1] ?? null;
}

function htmlFragmentToCleanText(fragment: string): string {
  const withoutComments = fragment.replace(/<!--[\s\S]*?-->/gu, " ");
  // Convert LaTeXML / MathML formulas (both TeX annotations and pure Presentation MathML) into LaTeX so DeepRead renders clean math.
  const withMath = replaceMathMlInHtml(withoutComments, ({ latex, display }) => {
    const cleaned = latex.replace(/\s+/gu, " ").trim();
    if (!cleaned) return " ";
    const escaped = cleaned.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
    return display ? `\n\n$$${escaped}$$\n\n` : ` $${escaped}$ `;
  });
  const stripped = withMath
    .replace(
      /<(script|style|noscript|svg|iframe|template|nav|header|footer|aside|form)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1>/giu,
      " ",
    )
    // Strip SvelteKit / SPA hydration blobs embedded in `data-props="..."` attributes before tag stripping.
    .replace(/\s+data-props\s*=\s*(?:"[^"]*"|'[^']*')/giu, "")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<h([1-2])\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu, "\n\n## ")
    .replace(/<h3\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu, "\n\n### ")
    .replace(/<\/(p|div|section|article|h[1-6]|li|blockquote|pre|tr)>/giu, "\n\n")
    .replace(/<(li)\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu, "- ")
    // Quote-aware tag stripping so `>` inside attribute values never leaks raw JSON/HTML attributes into body text.
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/gu, " ");
  const decoded = decodeHtmlEntities(stripped);
  const normalizedLines = decoded
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/gu, " ").trim())
    .map((line) => (line === "##" || line === "###" ? "" : line));

  const paragraphs: string[] = [];
  let blankPending = false;
  for (const line of normalizedLines) {
    if (line.length === 0) {
      if (paragraphs.length > 0) blankPending = true;
      continue;
    }
    if (blankPending) {
      paragraphs.push("");
      blankPending = false;
    }
    paragraphs.push(line);
  }
  return paragraphs.join("\n").trim();
}

export function extractArticleFromHtml(
  html: string,
  urlString: string,
): { readonly title: string; readonly body: string; readonly wechatBlocked: boolean } {
  const isWeChat = inferWebEntryKind(urlString) === "wechat";
  const wechatBlocked =
    isWeChat &&
    (/wappoc_appmsgcaptcha|secitptpage\/verify/iu.test(html) ||
      (/环境异常/u.test(html) && !/id\s*=\s*["']js_content["']/iu.test(html)));

  const wechatTitleVar = isWeChat
    ? (/\bvar\s+msg_title\s*=\s*['"]([^'"]+)['"]/u.exec(html)?.[1] ?? null)
    : null;
  const rawTitle =
    (isWeChat ? extractBalancedElementInnerHtml(html, "activity-name") : null) ??
    wechatTitleVar ??
    extractMetaContent(html, "og:title") ??
    extractTagContent(html, "title") ??
    urlString;
  const title = decodeHtmlEntities(rawTitle.replace(/<[^>]+>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, LIBRARY_MAX_TITLE_CHARS);

  if (isWeChat) {
    const wechatFragment =
      extractBalancedElementInnerHtml(html, "js_content") ??
      extractTagContent(html, "article") ??
      extractTagContent(html, "main") ??
      extractTagContent(html, "body") ??
      html;
    return {
      title: title || urlString.slice(0, LIBRARY_MAX_TITLE_CHARS),
      body: htmlFragmentToCleanText(wechatFragment).slice(0, LIBRARY_MAX_BODY_CHARS),
      wechatBlocked,
    };
  }

  // Pages like Google DeepMind Blog place small related-post cards in `<article>` while the real
  // article prose lives in `<main>`. Evaluate all `<article>` blocks alongside `<main>` and `<body>`
  // so teaser cards never shadow the actual article body.
  const articleBodies = extractAllBalancedTagContents(html, "article")
    .map((fragment) => htmlFragmentToCleanText(fragment))
    .filter((text) => text.length > 0);
  const longestArticle = articleBodies.reduce(
    (best, cur) => (cur.length > best.length ? cur : best),
    "",
  );

  const mainFragment = extractTagContent(html, "main");
  const mainBody = mainFragment ? htmlFragmentToCleanText(mainFragment) : "";

  const bodyFragment = extractTagContent(html, "body");
  const pageBody = bodyFragment
    ? htmlFragmentToCleanText(bodyFragment)
    : htmlFragmentToCleanText(html);

  let chosenBody = longestArticle;
  if (
    mainBody.length > 0 &&
    (chosenBody.length < 600 ||
      (mainBody.length >= 400 && chosenBody.length < mainBody.length * 0.45))
  ) {
    chosenBody = mainBody;
  }
  if (chosenBody.length < 250 && pageBody.length > chosenBody.length) {
    chosenBody = pageBody;
  }

  return {
    title: title || urlString.slice(0, LIBRARY_MAX_TITLE_CHARS),
    body: chosenBody.slice(0, LIBRARY_MAX_BODY_CHARS),
    wechatBlocked,
  };
}

/**
 * Fetches a web or WeChat article with strict hop-by-hop DNS resolution & pinned IP sockets.
 * Throws `LibraryValidationError` for malformed/disallowed URLs and `LibrarySsrfRejectedError`
 * for any private/loopback/link-local/unresolvable host (including redirect targets).
 */
function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /socket disconnected before secure TLS|ECONNRESET|ETIMEDOUT|socket hang up/iu.test(msg);
}

const arxivPaperUrl =
  /^https?:\/\/(?:www\.)?arxiv\.org\/(abs|html)\/(\d{4}\.\d{4,5}(?:v\d+)?)\/?(?:[?#]|$)/iu;
const missingPaper = "暂未取得论文全文，请稍后重试或导入 PDF。";

function rejectConferenceSession(url: string): void {
  if (/^https?:\/\/(?:www\.)?iclr\.cc\/virtual\/\d{4}\//iu.test(url)) {
    throw new Error("ICLR 会议介绍页仅提供论文信息。" + missingPaper);
  }
}

async function fetchArxivFullHtmlPaper(
  arxivId: string,
  originalUrl: string,
  options: FetchWebArticleOptions,
): Promise<FetchedWebArticle | null> {
  try {
    const htmlDoc = await fetchPublicTextDocument(
      `https://arxiv.org/html/${encodeURIComponent(arxivId)}`,
      {
        ...options,
        maxBytes: Math.max(options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES, 8 * 1024 * 1024),
      },
    );
    if (!htmlDoc.contentType.includes("text/html")) return null;
    // arXiv may redirect an unavailable HTML version to a long abstract page.
    const paper = arxivPaperUrl.exec(htmlDoc.finalUrl);
    if (paper?.[1] !== "html" || !paper[2]) return null;
    if (paper[2] !== arxivId && paper[2].replace(/v\d+$/u, "") !== arxivId) return null;
    if (!/<section\b[^>]*class\s*=\s*["'][^"']*\bltx_section\b/iu.test(htmlDoc.text)) return null;
    // Strip the bibliography section so the full paper prose + math fits cleanly within LIBRARY_MAX_BODY_CHARS.
    const withoutBib = htmlDoc.text
      .replace(
        /<section\b[^>]*class\s*=\s*["'][^"']*ltx_bibliography[^"']*["'][^>]*>[\s\S]*?<\/section>/giu,
        "",
      )
      .replace(
        /<div\b[^>]*class\s*=\s*["'][^"']*ltx_page_navbar[^"']*["'][^>]*>[\s\S]*?<\/div>/giu,
        "",
      );
    const extracted = extractArticleFromHtml(withoutBib, htmlDoc.finalUrl);
    if (extracted.body.length < 1_200) return null;
    const cleanTitle = extracted.title.replace(/^\[[\d.v]+\]\s*/u, "").trim();
    return {
      finalUrl: arxivPaperUrl.test(originalUrl) ? htmlDoc.finalUrl : originalUrl,
      kind: "web",
      title: cleanTitle || `arXiv:${arxivId}`,
      body: extracted.body,
    };
  } catch {
    return null;
  }
}

async function fetchHuggingFacePaperClean(
  paperId: string,
  originalUrl: string,
  options: FetchWebArticleOptions,
): Promise<FetchedWebArticle | null> {
  const fullPaper = await fetchArxivFullHtmlPaper(paperId, originalUrl, options);
  if (fullPaper) {
    return fullPaper;
  }
  try {
    const apiDoc = await fetchPublicTextDocument(
      `https://huggingface.co/api/papers/${encodeURIComponent(paperId)}`,
      options,
    );
    const parsed = JSON.parse(apiDoc.text) as {
      title?: unknown;
      summary?: unknown;
      ai_summary?: unknown;
      ai_keywords?: unknown;
      authors?: unknown;
      publishedAt?: unknown;
      githubRepo?: unknown;
      projectPage?: unknown;
    };
    const title =
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim().slice(0, LIBRARY_MAX_TITLE_CHARS)
        : `Paper ${paperId}`;
    const authors = Array.isArray(parsed.authors)
      ? parsed.authors
          .map((a) =>
            a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string"
              ? (a as { name: string }).name.trim()
              : "",
          )
          .filter(Boolean)
      : [];
    const keywords = Array.isArray(parsed.ai_keywords)
      ? parsed.ai_keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      : [];
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const aiSummary = typeof parsed.ai_summary === "string" ? parsed.ai_summary.trim() : "";

    const blocks: string[] = [];
    if (authors.length > 0) {
      blocks.push(`Authors: ${authors.slice(0, 20).join(", ")}`);
    }
    if (aiSummary) {
      blocks.push("## Key Takeaway", aiSummary);
    }
    if (summary) {
      blocks.push("## Abstract", summary);
    }
    if (keywords.length > 0) {
      blocks.push(`Keywords: ${keywords.join(", ")}`);
    }
    const links: string[] = [`arXiv: https://arxiv.org/abs/${paperId}`];
    if (typeof parsed.githubRepo === "string" && parsed.githubRepo.trim()) {
      links.push(`GitHub: ${parsed.githubRepo.trim()}`);
    }
    if (typeof parsed.projectPage === "string" && parsed.projectPage.trim()) {
      links.push(`Project: ${parsed.projectPage.trim()}`);
    }
    blocks.push("## Links", ...links);

    const body = blocks.join("\n\n").trim().slice(0, LIBRARY_MAX_BODY_CHARS);
    if (body.length < 60) return null;
    return {
      finalUrl: originalUrl,
      kind: "web",
      title,
      body,
    };
  } catch {
    return null;
  }
}

export async function fetchPublicDocument(
  rawUrl: string,
  options: FetchWebArticleOptions = {},
): Promise<FetchedPublicDocument> {
  const normalizedUrl = normalizeLibraryUrl(rawUrl);
  if (normalizedUrl === null) {
    throw new LibraryValidationError("url", "A valid http or https URL is required.");
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const dnsResolver = options.dnsResolver ?? defaultDnsResolver;
  const requestHop = options.requestHop ?? performPinnedHttpHop;
  const deadlineAt = performance.now() + timeoutMs;

  let currentUrl = new URL(normalizedUrl);
  const useCustomTransport = options.requestHop !== undefined || options.dnsResolver !== undefined;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remainingBeforeDns = Math.ceil(deadlineAt - performance.now());
    if (remainingBeforeDns <= 0) {
      throw new Error(`Web fetch timed out after ${timeoutMs}ms.`);
    }
    const configuredProxy = useCustomTransport ? null : resolveConfiguredHttpProxy(currentUrl);
    const executeHop = async (hopTimeoutMs: number): Promise<RawHttpHopResponse> => {
      options.signal?.throwIfAborted();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS 查询超时。")), hopTimeoutMs);
        timer.unref();
      });
      const pinnedAddress = await Promise.race([
        resolveAndPinPublicAddress(currentUrl, dnsResolver),
        timeout,
      ]).finally(() => clearTimeout(timer));
      options.signal?.throwIfAborted();
      const remainingMs = Math.ceil(deadlineAt - performance.now());
      if (remainingMs <= 0) throw new Error("下载超时。");
      if (configuredProxy) {
        return performProxiedHttpHop({
          url: currentUrl,
          accept: options.accept,
          pinnedAddress,
          proxy: configuredProxy,
          timeoutMs: remainingMs,
          maxBytes,
          signal: options.signal,
        });
      }
      return requestHop({
        url: currentUrl,
        accept: options.accept,
        pinnedAddress,
        timeoutMs: remainingMs,
        maxBytes,
        signal: options.signal,
      });
    };

    let response: RawHttpHopResponse;
    try {
      response = await executeHop(remainingBeforeDns);
    } catch (firstErr) {
      const retryRemainingMs = Math.ceil(deadlineAt - performance.now());
      if (
        !options.requestHop &&
        isTransientNetworkError(firstErr) &&
        retryRemainingMs > 2_000 &&
        !options.signal?.aborted
      ) {
        await new Promise((r) => setTimeout(r, 350));
        response = await executeHop(Math.max(1_000, Math.ceil(deadlineAt - performance.now())));
      } else {
        throw firstErr;
      }
    }

    if (response.statusCode >= 300 && response.statusCode < 400) {
      const locationHeader = response.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if (!location) {
        throw new Error(`HTTP ${response.statusCode} redirect missing Location header.`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect limit (${maxRedirects}).`);
      }
      const resolvedNext = new URL(location, currentUrl).toString();
      const validatedNext = normalizeLibraryUrl(resolvedNext);
      if (validatedNext === null) {
        throw new LibraryValidationError("url", "Redirect target URL is not allowed.");
      }
      currentUrl = new URL(validatedNext);
      continue;
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`Remote server returned HTTP ${response.statusCode}.`);
    }

    const contentTypeHeader = response.headers["content-type"];
    const contentType = (
      Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : (contentTypeHeader ?? "")
    ).toLowerCase();

    return {
      finalUrl: currentUrl.toString(),
      contentType,
      body: response.body,
    };
  }

  throw new Error("Redirect loop aborted.");
}

export async function fetchPublicTextDocument(
  rawUrl: string,
  options: FetchWebArticleOptions = {},
): Promise<FetchedPublicTextDocument> {
  const { finalUrl, contentType, body } = await fetchPublicDocument(rawUrl, options);
  return { finalUrl, contentType, text: body.toString("utf8") };
}

export async function fetchWebArticle(
  rawUrl: string,
  options: FetchWebArticleOptions = {},
): Promise<FetchedWebArticle> {
  const trimmedUrl = rawUrl.trim();
  const hfPaperMatch =
    /^https?:\/\/huggingface\.co\/papers\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/iu.exec(trimmedUrl);
  if (hfPaperMatch?.[1] && !options.requestHop) {
    const cleanPaper = await fetchHuggingFacePaperClean(hfPaperMatch[1], trimmedUrl, options);
    if (cleanPaper) {
      return cleanPaper;
    }
  }
  // Qwen's RSS description ends mid-sentence. The public blog shell loads its
  // body separately. Use the same pinned transport and verify the returned slug.
  const blog = URL.parse(trimmedUrl);
  const slug = blog?.searchParams.get("id");
  if (blog?.origin === "https://qwen.ai" && blog.pathname === "/blog" && !blog.username && !blog.password &&
      slug && /^[a-z0-9._-]{1,160}$/iu.test(slug)) {
    const endpoint = "https://qwen.ai/api/v2/article/?language=en-US&path=" + encodeURIComponent(slug) + "&type=qwen_ai";
    const doc = await fetchPublicTextDocument(endpoint, options);
    const data = JSON.parse(doc.text)?.data;
    if (new URL(doc.finalUrl).origin !== blog.origin || data?.path !== slug || data.type !== "qwen_ai" ||
        typeof data.content !== "string" || !data.content.trim()) throw Error("未取得匹配的 Qwen 文章正文。");
    const extracted = extractArticleFromHtml(data.content, trimmedUrl);
    if (!extracted.body.trim()) throw Error("Qwen 文章正文为空。");
    return { finalUrl: trimmedUrl, kind: inferWebEntryKind(trimmedUrl),
      title: typeof data.title === "string" ? data.title.slice(0, LIBRARY_MAX_TITLE_CHARS) : extracted.title,
      body: extracted.body };
  }
  const normalized = normalizeLibraryUrl(trimmedUrl) ?? trimmedUrl;
  rejectConferenceSession(normalized);
  const arxivId = arxivPaperUrl.exec(normalized)?.[2];
  if (arxivId) {
    const fullArxiv = await fetchArxivFullHtmlPaper(arxivId, normalized, options);
    if (fullArxiv) return fullArxiv;
    throw new Error(missingPaper);
  }

  const { finalUrl, contentType, text } = await fetchPublicTextDocument(rawUrl, options);
  rejectConferenceSession(finalUrl);
  if (arxivPaperUrl.exec(finalUrl)?.[1] === "abs") throw new Error(missingPaper);
  const currentUrl = new URL(finalUrl);

  const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
  const isPlainText =
    contentType.includes("text/plain") ||
    contentType.includes("text/markdown") ||
    contentType === "";
  if (!isHtml && !isPlainText) {
    throw new Error(`Unsupported content type for web article fetch: ${contentType || "unknown"}`);
  }

  const kind = inferWebEntryKind(finalUrl);

  if (isPlainText && !isHtml) {
    return {
      finalUrl,
      kind,
      title: currentUrl.hostname,
      body: text
        .replace(/\u0000/gu, "")
        .trim()
        .slice(0, LIBRARY_MAX_BODY_CHARS),
    };
  }

  const extracted = extractArticleFromHtml(text, finalUrl);
  if (extracted.wechatBlocked) {
    throw new Error("WeChat article requires interactive verification; saved link only.");
  }
  if (extracted.body.length === 0) {
    throw new Error("Could not extract readable text from page.");
  }
  return {
    finalUrl,
    kind,
    title: extracted.title,
    body: extracted.body,
  };
}

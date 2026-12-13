import { execFileSync } from "node:child_process";
import { ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

interface CachedMacProxy {
  readonly checkedAt: number;
  readonly httpProxy: string | null;
  readonly httpsProxy: string | null;
  readonly exceptions: readonly string[];
}

const CACHE_TTL_MS = 15_000;
let cachedMacProxy: CachedMacProxy | null = null;
const agentCache = new Map<string, ProxyAgent>();

function hostMatchesException(host: string, exceptions: readonly string[]): boolean {
  const lower = host.toLowerCase();
  for (const rawRule of exceptions) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*" || rule === lower) return true;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(1);
      if (lower.endsWith(suffix) || lower === rule.slice(2)) return true;
    } else if (rule.startsWith(".") && lower.endsWith(rule)) {
      return true;
    }
  }
  return false;
}

function readMacOsProxy(): CachedMacProxy {
  const now = performance.now();
  if (cachedMacProxy && now - cachedMacProxy.checkedAt < CACHE_TTL_MS) {
    return cachedMacProxy;
  }
  let httpProxy: string | null = null;
  let httpsProxy: string | null = null;
  const exceptions: string[] = [];
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("scutil", ["--proxy"], {
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const field = (key: string): string | null =>
        new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "mu").exec(out)?.[1]?.trim() ?? null;
      if (field("HTTPEnable") === "1") {
        const host = field("HTTPProxy");
        const port = Number.parseInt(field("HTTPPort") ?? "", 10);
        if (host && Number.isFinite(port) && port > 0 && port <= 65535) {
          httpProxy = `http://${host}:${port}`;
        }
      }
      if (field("HTTPSEnable") === "1") {
        const host = field("HTTPSProxy");
        const port = Number.parseInt(field("HTTPSPort") ?? "", 10);
        if (host && Number.isFinite(port) && port > 0 && port <= 65535) {
          httpsProxy = `http://${host}:${port}`;
        }
      }
      const excBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/u.exec(out)?.[1];
      if (excBlock) {
        for (const match of excBlock.matchAll(/^\s*\d+\s*:\s*(.+)$/gmu)) {
          if (match[1]?.trim()) exceptions.push(match[1].trim());
        }
      }
    } catch {
      // Non-macOS or scutil unavailable
    }
  }
  cachedMacProxy = { checkedAt: now, httpProxy, httpsProxy, exceptions };
  return cachedMacProxy;
}

export function resolveProxyUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return null;

  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (noProxy.length > 0 && hostMatchesException(host, noProxy)) return null;

  const envProxy = (
    parsed.protocol === "https:"
      ? (process.env.HTTPS_PROXY ??
        process.env.https_proxy ??
        process.env.HTTP_PROXY ??
        process.env.http_proxy)
      : (process.env.HTTP_PROXY ?? process.env.http_proxy)
  )?.trim();
  if (envProxy) {
    return envProxy.includes("://") ? envProxy : `http://${envProxy}`;
  }

  const mac = readMacOsProxy();
  if (hostMatchesException(host, mac.exceptions)) return null;
  return parsed.protocol === "https:" ? (mac.httpsProxy ?? mac.httpProxy) : mac.httpProxy;
}

export async function proxyAwareFetch(url: string, init?: RequestInit): Promise<Response> {
  const proxyUrl = resolveProxyUrl(url);
  if (!proxyUrl) {
    return (await undiciFetch(url, init as UndiciRequestInit | undefined)) as unknown as Response;
  }
  // Retrying a failed proxied POST directly could send a private request twice.
  let agent = agentCache.get(proxyUrl);
  if (!agent) {
    agent = new ProxyAgent(proxyUrl);
    agentCache.set(proxyUrl, agent);
  }
  return (await undiciFetch(url, {
    ...(init as UndiciRequestInit | undefined),
    dispatcher: agent,
  })) as unknown as Response;
}

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_FAILOVER_ORDER,
  loadUserModelRouterConfig,
  type ApiProviderId,
  type ModelRouter,
  type ProviderId,
} from "@wagent/model-router";
import { LibraryValidationError } from "@wagent/research-library";

const apiIds = new Set(["openai", "anthropic", "google", "deepseek", "openai-compatible"]);

export function providerId(value: unknown): ProviderId | undefined {
  if (value == null || value === "") return undefined;
  if (!DEFAULT_FAILOVER_ORDER.includes(value as ProviderId)) {
    throw new LibraryValidationError("model", "请选择可用的模型服务。");
  }
  return value as ProviderId;
}

export function modelPreferences(configPath: string, router: ModelRouter) {
  const config = loadUserModelRouterConfig(configPath);
  return {
    providers: router.discoverProviders(),
    defaultProvider: config.defaultProvider ?? "",
    defaultModel: config.defaultModel ?? "",
    failoverOrder: config.failoverOrder ?? DEFAULT_FAILOVER_ORDER,
    api: Object.fromEntries(
      Object.entries(config.api ?? {}).map(([id, value]) => [
        id,
        {
          hasKey: Boolean(value.apiKey),
          defaultModel: value.defaultModel ?? "",
          baseUrl: publicEndpoint(value.baseUrl),
        },
      ]),
    ),
  };
}

function publicEndpoint(raw?: string) {
  if (!raw) return "";
  const url = URL.parse(raw);
  return url && !url.username && !url.password && !url.search && !url.hash ? raw : "";
}

function safeEndpoint(value: string) {
  if (!value) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  ) {
    throw new LibraryValidationError("model", "服务地址须使用 HTTPS 或本机 HTTP，不能包含密码或查询参数。");
  }
  return url.toString().replace(/\/+$/, "");
}

export function saveModelPreferences(
  configPath: string,
  router: ModelRouter,
  body: Record<string, unknown>,
) {
  const existing = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
  const current = loadUserModelRouterConfig(configPath);
  const next = { ...current };
  if ("defaultProvider" in body) {
    const id = providerId(body.defaultProvider);
    next.defaultProvider = id;
    next.defaultModel = id
      ? String(body.defaultModel ?? "")
          .trim()
          .slice(0, 180) || undefined
      : undefined;
  }
  if (Array.isArray(body.failoverOrder)) {
    next.failoverOrder = [
      ...new Set(body.failoverOrder.map(providerId).filter((id): id is ProviderId => Boolean(id))),
    ];
    if (!next.defaultProvider && !next.failoverOrder.length) {
      throw new LibraryValidationError("model", "请指定主模型或至少保留一个可用的候选服务。");
    }
  }
  if (body.apiProvider) {
    const id = String(body.apiProvider) as ApiProviderId;
    if (!apiIds.has(id)) throw new LibraryValidationError("model", "不支持此 API。");
    const previous = current.api?.[id];
    const baseUrl = safeEndpoint(String(body.baseUrl ?? "").trim());
    const key = String(body.apiKey ?? "").trim();
    if (baseUrl !== previous?.baseUrl && !key && body.clearKey !== true) {
      throw new LibraryValidationError("model", "更换接口地址时需重新填写密钥，避免将旧密钥发送给新地址。");
    }
    next.api = {
      ...current.api,
      [id]: {
        baseUrl,
        defaultModel:
          String(body.apiModel ?? "")
            .trim()
            .slice(0, 180) || undefined,
        apiKey: body.clearKey === true ? "" : key || previous?.apiKey,
      },
    };
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = configPath + "." + randomUUID();
  try {
    const record = existing.modelRouter ? { ...existing, modelRouter: next } : next;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, configPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  router.setConfig(next);
  return modelPreferences(configPath, router);
}

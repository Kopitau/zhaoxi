import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { probeApiProviders, runApiProvider, type FetchLike } from "./apiAdapters.ts";
import { defaultBinaryLocator, defaultCliSpawner, probeCliProviders, runCliProvider } from "./cliAdapters.ts";
import type {
  ApiProviderId,
  BinaryLocator,
  ChatMessage,
  CliProviderId,
  CliSpawner,
  GenerateJsonRequest,
  GenerateJsonResult,
  GenerateTextRequest,
  GenerateTextResult,
  ModelAttemptError,
  ModelRouterConfig,
  ProviderId,
  ProviderInfo,
  StreamChatRequest,
} from "./types.ts";

export class ModelUnavailableError extends Error {}
export class ModelResponseFormatError extends Error {}

export const DEFAULT_FAILOVER_ORDER: readonly ProviderId[] = [
  "agy",
  "codex",
  "claude",
  "gemini",
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "openai-compatible",
];

function isCliProvider(id: ProviderId): id is CliProviderId {
  return id === "agy" || id === "codex" || id === "claude" || id === "gemini";
}

export function extractJsonFromModelOutput(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty model response when expecting JSON");
  }
  const candidates: string[] = [trimmed];
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenceMatch?.[1]) {
    candidates.unshift(fenceMatch[1].trim());
  }
  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    candidates.push(trimmed.slice(firstObj, lastObj + 1));
  }
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    candidates.push(trimmed.slice(firstArr, lastArr + 1));
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try next slice
    }
  }
  throw new Error("模型未返回有效的 JSON，请稍后重试。");
}

export function loadUserModelRouterConfig(
  configPath: string = path.join(os.homedir(), ".wagent", "config.json"),
): ModelRouterConfig {
  try {
    if (!fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const modelSection =
      parsed.modelRouter && typeof parsed.modelRouter === "object"
        ? (parsed.modelRouter as ModelRouterConfig)
        : (parsed as ModelRouterConfig);
    return modelSection;
  } catch {
    // A malformed allow-list must not silently enable every available provider.
    return { failoverOrder: [] };
  }
}

export interface ModelRouterOptions {
  readonly config?: ModelRouterConfig;
  readonly spawner?: CliSpawner;
  readonly binaryLocator?: BinaryLocator;
  readonly fetchFn?: FetchLike;
  readonly env?: Record<string, string | undefined>;
}

export class ModelRouter {
  private config: ModelRouterConfig;
  private readonly spawner: CliSpawner;
  private readonly binaryLocator: BinaryLocator;
  private readonly fetchFn?: FetchLike;
  private readonly env: Record<string, string | undefined>;

  constructor(options: ModelRouterOptions = {}) {
    this.config = options.config ?? loadUserModelRouterConfig();
    this.spawner = options.spawner ?? defaultCliSpawner;
    this.binaryLocator = options.binaryLocator ?? defaultBinaryLocator;
    this.fetchFn = options.fetchFn;
    this.env = options.env ?? process.env;
  }

  setConfig(config: ModelRouterConfig): void {
    this.config = config;
  }

  discoverProviders(): ProviderInfo[] {
    const cli = probeCliProviders(this.binaryLocator, this.config.cliPaths);
    const api = probeApiProviders(this.config.api, this.env);
    return [...cli, ...api];
  }

  /** An external client may only select a provider in the user's configured
   * chain and a model the provider advertises or the user set explicitly. */
  permitsExternalModel(provider?: ProviderId, model?: string): boolean {
    if (!provider && !model) return true;
    const allowed = new Set(this.config.failoverOrder ?? DEFAULT_FAILOVER_ORDER);
    if (this.config.defaultProvider) allowed.add(this.config.defaultProvider);
    const selected = provider ?? this.config.defaultProvider;
    if (!selected || !allowed.has(selected)) return false;
    if (!model?.trim()) return true;
    const info = this.discoverProviders().find((p) => p.id === selected);
    return (
      !!info &&
      (info.defaultModel === model ||
        info.models.includes(model) ||
        (this.config.defaultProvider === selected && this.config.defaultModel === model))
    );
  }

  private buildCandidateChain(
    requestedProvider?: ProviderId,
    requestedModel?: string,
    allowFailover = true,
  ): Array<{ readonly info: ProviderInfo; readonly model: string }> {
    const all = this.discoverProviders();
    const byId = new Map<ProviderId, ProviderInfo>(all.map((p) => [p.id, p]));
    const orderedIds: ProviderId[] = [];
    const pushUnique = (id?: ProviderId) => {
      if (id && !orderedIds.includes(id)) orderedIds.push(id);
    };

    const order = this.config.failoverOrder ?? DEFAULT_FAILOVER_ORDER;
    pushUnique(requestedProvider ?? this.config.defaultProvider);
    if (allowFailover) {
      pushUnique(this.config.defaultProvider);
      for (const id of order) pushUnique(id);
    } else if (orderedIds.length === 0) {
      pushUnique(order.find((id) => byId.get(id)?.available));
    }

    const candidates: Array<{ readonly info: ProviderInfo; readonly model: string }> = [];
    const modelProvider =
      requestedProvider ?? this.config.defaultProvider ?? orderedIds.find((id) => byId.get(id)?.available);
    for (const id of orderedIds) {
      const info = byId.get(id);
      if (!info || !info.available) continue;
      const useRequestedModel = requestedModel?.trim() && id === modelProvider;
      const model =
        (useRequestedModel ? requestedModel?.trim() : undefined) ||
        (id === this.config.defaultProvider ? this.config.defaultModel?.trim() : undefined) ||
        info.defaultModel;
      candidates.push({ info, model });
    }
    return candidates;
  }

  async generateText(req: GenerateTextRequest): Promise<GenerateTextResult> {
    req.signal?.throwIfAborted();
    const api = this.config.api;
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? 90_000;
    const candidates = this.buildCandidateChain(req.provider, req.model, req.allowFailover !== false);
    if (candidates.length === 0) {
      throw new ModelUnavailableError("没有可用的模型，请在设置中选择已登录的 CLI 或配置 API 密钥。");
    }

    const attempts: ModelAttemptError[] = [];
    for (const { info, model } of candidates) {
      req.signal?.throwIfAborted();
      req.beforeAttempt?.();
      try {
        const text = isCliProvider(info.id)
          ? await runCliProvider({
              provider: info.id,
              binaryPath: info.binaryPath!,
              model,
              prompt: req.prompt,
              system: req.system,
              timeoutMs,
              signal: req.signal,
              spawner: this.spawner,
            })
          : await runApiProvider({
              provider: info.id as ApiProviderId,
              model,
              messages: [
                ...(req.system?.trim() ? [{ role: "system" as const, content: req.system.trim() }] : []),
                { role: "user" as const, content: req.prompt },
              ],
              timeoutMs,
              signal: req.signal,
              overrides: api,
              env: this.env,
              fetchFn: this.fetchFn,
            });
        req.signal?.throwIfAborted();
        return {
          text,
          provider: info.id,
          model,
          durationMs: Math.round(performance.now() - started),
          attempts,
        };
      } catch (err) {
        req.signal?.throwIfAborted();
        attempts.push({
          provider: info.id,
          model,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const summary = attempts.map((a) => `${a.provider}/${a.model}: ${a.message}`).join(" | ");
    throw new ModelUnavailableError("模型服务暂不可用：" + summary);
  }

  async generateJson<T = unknown>(req: GenerateJsonRequest<T>): Promise<GenerateJsonResult<T>> {
    req.signal?.throwIfAborted();
    const api = this.config.api;
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? 120_000;
    const candidates = this.buildCandidateChain(req.provider, req.model, req.allowFailover !== false).filter(
      ({ info }) => !req.images?.length || !["deepseek", "claude", "gemini"].includes(info.id),
    );
    if (candidates.length === 0) {
      throw new ModelUnavailableError("没有可用的模型，请在设置中选择已登录的 CLI 或配置 API 密钥。");
    }

    let receivedResponse = false;
    const jsonSystem = [
      req.system?.trim(),
      "Return ONLY valid JSON without markdown explanation or extra prose.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const attempts: ModelAttemptError[] = [];
    for (const { info, model } of candidates) {
      req.signal?.throwIfAborted();
      req.beforeAttempt?.();
      try {
        const rawText = isCliProvider(info.id)
          ? await runCliProvider({
              provider: info.id,
              binaryPath: info.binaryPath!,
              model,
              prompt: req.prompt,
              system: jsonSystem,
              jsonSchema: req.jsonSchema,
              images: req.images,
              timeoutMs,
              signal: req.signal,
              spawner: this.spawner,
            })
          : await runApiProvider({
              provider: info.id as ApiProviderId,
              model,
              messages: [
                { role: "system", content: jsonSystem },
                { role: "user", content: req.prompt },
              ],
              expectJson: true,
              images: req.images,
              timeoutMs,
              signal: req.signal,
              overrides: api,
              env: this.env,
              fetchFn: this.fetchFn,
            });

        req.signal?.throwIfAborted();
        receivedResponse = true;
        const parsed = extractJsonFromModelOutput(rawText);
        if (req.validate && !req.validate(parsed)) {
          throw new ModelResponseFormatError("模型输出缺少所需字段。");
        }
        return {
          data: parsed as T,
          rawText,
          provider: info.id,
          model,
          durationMs: Math.round(performance.now() - started),
          attempts,
        };
      } catch (err) {
        req.signal?.throwIfAborted();
        attempts.push({
          provider: info.id,
          model,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const summary = attempts.map((a) => `${a.provider}/${a.model}: ${a.message}`).join(" | ");
    if (receivedResponse || /empty (?:output|content)|模型返回的数据格式错误/iu.test(summary)) {
      throw new ModelResponseFormatError("模型未返回有效的结构化结果。");
    }
    throw new ModelUnavailableError("模型服务暂不可用：" + summary);
  }

  async streamChat(req: StreamChatRequest): Promise<GenerateTextResult> {
    req.signal?.throwIfAborted();
    const api = this.config.api;
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? 120_000;
    const candidates = this.buildCandidateChain(req.provider, req.model, req.allowFailover !== false).filter(
      ({ info }) => !req.images?.length || !["deepseek", "claude", "gemini"].includes(info.id),
    );
    if (candidates.length === 0) {
      throw new ModelUnavailableError(
        req.images?.length
          ? "当前已配置的模型不支持图像输入。"
          : "没有可用的模型，请在设置中选择已登录的 CLI 或配置 API 密钥。",
      );
    }

    const systemMsg = req.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const transcript = req.messages
      .filter((m) => m.role !== "system")
      .map((m: ChatMessage) => `${m.role === "assistant" ? "Assistant" : "User"}:\n${m.content}`)
      .join("\n\n");

    const attempts: ModelAttemptError[] = [];
    for (const { info, model } of candidates) {
      req.signal?.throwIfAborted();
      req.beforeAttempt?.(info.id, model);
      let emittedAny = false;
      let leadingSpace = "";
      const safeOnDelta = req.onDelta
        ? (chunk: string) => {
            if (req.signal?.aborted || !chunk) return;
            if (!emittedAny && !chunk.trim()) {
              // Leading whitespace alone is not a partial answer. Keep it
              // with this provider so indentation survives a valid reply.
              leadingSpace += chunk;
              return;
            }
            emittedAny = true;
            req.onDelta?.(leadingSpace + chunk);
            leadingSpace = "";
          }
        : undefined;
      try {
        const text = isCliProvider(info.id)
          ? await runCliProvider({
              provider: info.id,
              binaryPath: info.binaryPath!,
              model,
              prompt: transcript,
              system: systemMsg || undefined,
              images: req.images,
              timeoutMs,
              signal: req.signal,
              spawner: this.spawner,
              onDelta: safeOnDelta,
            })
          : await runApiProvider({
              provider: info.id as ApiProviderId,
              model,
              messages: req.messages,
              images: req.images,
              timeoutMs,
              signal: req.signal,
              overrides: api,
              env: this.env,
              fetchFn: this.fetchFn,
              onDelta: safeOnDelta,
            });
        req.signal?.throwIfAborted();
        if (!emittedAny && text) safeOnDelta?.(text);
        return {
          text,
          provider: info.id,
          model,
          durationMs: Math.round(performance.now() - started),
          attempts,
        };
      } catch (err) {
        req.signal?.throwIfAborted();
        attempts.push({
          provider: info.id,
          model,
          message: err instanceof Error ? err.message : String(err),
        });
        if (emittedAny) {
          throw err;
        }
      }
    }

    const summary = attempts.map((a) => `${a.provider}/${a.model}: ${a.message}`).join(" | ");
    throw new Error(`All model providers failed streaming chat (${attempts.length}): ${summary}`);
  }
}

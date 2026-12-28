import { proxyAwareFetch } from "./proxyFetch.ts";
import type { ApiProviderConfig, ApiProviderId, ChatMessage, ProviderInfo } from "./types.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface ResolvedApiConfig {
  readonly id: ApiProviderId;
  readonly label: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
}

function resolveApiConfig(
  id: ApiProviderId,
  overrides?: Partial<Record<ApiProviderId, ApiProviderConfig>>,
  env: Record<string, string | undefined> = process.env,
): ResolvedApiConfig {
  const ov = overrides?.[id];
  switch (id) {
    case "deepseek":
      return {
        id,
        label: "DeepSeek Direct API",
        apiKey: (ov?.apiKey ?? env.DEEPSEEK_API_KEY ?? "").trim(),
        baseUrl: (ov?.baseUrl ?? env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/+$/u, ""),
        defaultModel: ov?.defaultModel?.trim() || "deepseek-chat",
        models: ["deepseek-chat", "deepseek-reasoner"],
      };
    case "openai":
      return {
        id,
        label: "OpenAI Direct API",
        apiKey: (ov?.apiKey ?? env.OPENAI_API_KEY ?? "").trim(),
        baseUrl: (ov?.baseUrl ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/u, ""),
        defaultModel: ov?.defaultModel?.trim() || "gpt-4.1-mini",
        models: ["gpt-4.1-mini", "gpt-4.1", "o4-mini"],
      };
    case "anthropic":
      return {
        id,
        label: "Anthropic Direct API",
        apiKey: (ov?.apiKey ?? env.ANTHROPIC_API_KEY ?? "").trim(),
        baseUrl: (ov?.baseUrl ?? env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/+$/u, ""),
        defaultModel: ov?.defaultModel?.trim() || "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
      };
    case "google":
      return {
        id,
        label: "Google Gemini Direct API",
        apiKey: (ov?.apiKey ?? env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? "").trim(),
        baseUrl: (
          ov?.baseUrl ??
          env.GEMINI_BASE_URL ??
          "https://generativelanguage.googleapis.com/v1beta"
        ).replace(/\/+$/u, ""),
        defaultModel: ov?.defaultModel?.trim() || "gemini-2.5-flash",
        models: ["gemini-2.5-flash", "gemini-2.5-pro"],
      };
    case "openai-compatible":
      return {
        id,
        label: "OpenAI-Compatible Endpoint",
        apiKey: (ov?.apiKey ?? env.WAGENT_OPENAI_COMPAT_KEY ?? "").trim(),
        baseUrl: (ov?.baseUrl ?? env.WAGENT_OPENAI_COMPAT_URL ?? "").replace(/\/+$/u, ""),
        defaultModel: ov?.defaultModel?.trim() || env.WAGENT_OPENAI_COMPAT_MODEL?.trim() || "default",
        models: [ov?.defaultModel?.trim() || env.WAGENT_OPENAI_COMPAT_MODEL?.trim() || "default"],
      };
  }
}

const API_PROVIDER_IDS: readonly ApiProviderId[] = [
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "openai-compatible",
];

function isSafeApiEndpoint(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.search || url.hash || url.username || url.password) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  );
}

export function probeApiProviders(
  overrides?: Partial<Record<ApiProviderId, ApiProviderConfig>>,
  env: Record<string, string | undefined> = process.env,
): ProviderInfo[] {
  return API_PROVIDER_IDS.map((id) => {
    const cfg = resolveApiConfig(id, overrides, env);
    const supported = isSafeApiEndpoint(cfg.baseUrl);
    const available = Boolean(cfg.apiKey && supported);
    return {
      id: cfg.id,
      kind: "api",
      label: cfg.label,
      available,
      defaultModel: cfg.defaultModel,
      models: cfg.models,
      endpoint: supported ? cfg.baseUrl : undefined,
      ...(available ? {} : { reason: "API key or base URL not configured" }),
    };
  });
}

async function consumeOpenAiSse(response: Response, onDelta?: (chunk: string) => void): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";

  const parseLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return false;
    const data = trimmed.slice(5).trim();
    if (data === "[DONE]") return true;
    if (!data) return false;
    const parsed = JSON.parse(data) as {
      error?: unknown;
      choices?: Array<{ delta?: { content?: string } }>;
    };
    if (parsed.error) throw new Error("模型在回答过程中返回错误，请重试。");
    const delta = parsed.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta.length > 0) {
      fullText += delta;
      onDelta?.(delta);
    }
    return false;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/u);
      buffer = done ? "" : (lines.pop() ?? "");
      if (lines.some(parseLine) || done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return fullText;
}

export async function runApiProvider(input: {
  readonly provider: ApiProviderId;
  readonly model?: string;
  readonly messages: readonly ChatMessage[];
  readonly expectJson?: boolean;
  readonly images?: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly overrides?: Partial<Record<ApiProviderId, ApiProviderConfig>>;
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: FetchLike;
  readonly onDelta?: (chunk: string) => void;
}): Promise<string> {
  const cfg = resolveApiConfig(input.provider, input.overrides, input.env);
  if (!cfg.apiKey || !cfg.baseUrl) {
    throw new Error(`${cfg.label} is not configured`);
  }
  if (!isSafeApiEndpoint(cfg.baseUrl)) {
    throw new Error("请为模型配置有效的 HTTPS 或本机服务地址。");
  }
  const model = input.model?.trim() || cfg.defaultModel;
  const fetchFn = input.fetchFn ?? proxyAwareFetch;
  input.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;

  try {
    if (input.provider === "anthropic") {
      const systemText = input.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const nonSystemMessages = input.messages.filter((m) => m.role !== "system");
      const lastUserIdx = nonSystemMessages.reduce(
        (last, msg, idx) => (msg.role === "user" ? idx : last),
        -1,
      );
      const nonSystem = nonSystemMessages.map((m, idx) => ({
        role: m.role,
        content:
          m.role === "user" && idx === lastUserIdx && input.images?.length
            ? [
                ...input.images.map((data) => ({
                  type: "image",
                  source: { type: "base64", media_type: "image/jpeg", data },
                })),
                { type: "text", text: m.content },
              ]
            : m.content,
      }));
      const res = await fetchFn(`${cfg.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": cfg.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          ...(systemText ? { system: systemText } : {}),
          messages: nonSystem,
        }),
        signal,
        redirect: "error",
      });
      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(`Anthropic HTTP ${res.status}`);
      }
      const parsed = JSON.parse(bodyText) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const out = (parsed.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text!)
        .join("")
        .trim();
      if (!out) throw new Error("Anthropic returned empty content");
      input.onDelta?.(out);
      return out;
    }

    if (input.provider === "google") {
      const systemText = input.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const nonSystemMessages = input.messages.filter((m) => m.role !== "system");
      const lastUserIdx = nonSystemMessages.reduce(
        (last, msg, idx) => (msg.role === "user" ? idx : last),
        -1,
      );
      const contents = nonSystemMessages.map((m, idx) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [
          { text: m.content },
          ...(m.role === "user" && idx === lastUserIdx ? (input.images ?? []) : []).map((data) => ({
            inlineData: { mimeType: "image/jpeg", data },
          })),
        ],
      }));
      const endpoint = `${cfg.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": cfg.apiKey },
        body: JSON.stringify({
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          ...(input.expectJson ? { generationConfig: { responseMimeType: "application/json" } } : {}),
        }),
        signal,
        redirect: "error",
      });
      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(`Gemini API HTTP ${res.status}`);
      }
      const parsed = JSON.parse(bodyText) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const out = (parsed.candidates?.[0]?.content?.parts ?? [])
        .map((p) => p.text ?? "")
        .join("")
        .trim();
      if (!out) throw new Error("Gemini API returned empty content");
      input.onDelta?.(out);
      return out;
    }

    // OpenAI / DeepSeek / OpenAI-compatible chat completions
    const stream = Boolean(input.onDelta) && !input.expectJson;
    const lastUserIdx = input.messages.reduce(
      (last, msg, idx) => (msg.role === "user" ? idx : last),
      -1,
    );
    const res = await fetchFn(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: input.messages.map((m, idx) => ({
          role: m.role,
          content:
            m.role === "user" && idx === lastUserIdx && input.images?.length
              ? [
                  { type: "text", text: m.content },
                  ...input.images.map((data) => ({
                    type: "image_url",
                    image_url: { url: "data:image/jpeg;base64," + data },
                  })),
                ]
              : m.content,
        })),
        ...(input.expectJson ? { response_format: { type: "json_object" } } : {}),
        ...(stream ? { stream: true } : {}),
      }),
      signal,
      redirect: "error",
    });

    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`${cfg.label} HTTP ${res.status}`);
    }

    if (stream && !res.headers.get("content-type")?.includes("application/json")) {
      const streamed = await consumeOpenAiSse(res, input.onDelta);
      if (!streamed.trim()) throw new Error(`${cfg.label} stream returned empty content`);
      return streamed.trim();
    }

    const bodyText = await res.text();
    const parsed = JSON.parse(bodyText) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const out = parsed.choices?.[0]?.message?.content?.trim() ?? "";
    if (!out) throw new Error(`${cfg.label} returned empty content`);
    input.onDelta?.(out);
    return out;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SyntaxError) throw new Error("模型返回的数据格式错误。");
    throw error;
  }
}

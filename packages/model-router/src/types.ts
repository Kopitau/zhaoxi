export type CliProviderId = "agy" | "codex" | "claude" | "gemini";
export type ApiProviderId = "deepseek" | "openai" | "anthropic" | "google" | "openai-compatible";
export type ProviderId = CliProviderId | ApiProviderId;

export interface ProviderInfo {
  readonly id: ProviderId;
  readonly kind: "cli" | "api";
  readonly label: string;
  readonly available: boolean;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly binaryPath?: string;
  readonly endpoint?: string;
  readonly reason?: string;
}

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface GenerateTextRequest {
  /** Runs immediately before each provider attempt. Throw to stop the chain. */
  readonly beforeAttempt?: () => void;
  readonly prompt: string;
  readonly system?: string;
  readonly provider?: ProviderId;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly allowFailover?: boolean;
}

export interface GenerateJsonRequest<T = unknown> extends GenerateTextRequest {
  /** JPEG images encoded as base64, in prompt order. */
  readonly images?: readonly string[];
  readonly jsonSchema?: Record<string, unknown>;
  readonly validate?: (value: unknown) => value is T;
}

export interface StreamChatRequest {
  /** Re-check live permissions before sending content, including on failover. */
  readonly beforeAttempt?: (provider: ProviderId, model: string) => void;
  readonly messages: readonly ChatMessage[];
  /** JPEG images encoded as base64, attached to the latest user message. */
  readonly images?: readonly string[];
  readonly provider?: ProviderId;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly allowFailover?: boolean;
  readonly onDelta?: (delta: string) => void;
}

export interface ModelAttemptError {
  readonly provider: ProviderId;
  readonly model: string;
  readonly message: string;
}

export interface GenerateTextResult {
  readonly text: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly durationMs: number;
  readonly attempts: readonly ModelAttemptError[];
}

export interface GenerateJsonResult<T = unknown> {
  readonly data: T;
  readonly rawText: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly durationMs: number;
  readonly attempts: readonly ModelAttemptError[];
}

export interface ApiProviderConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly defaultModel?: string;
}

export interface ModelRouterConfig {
  readonly defaultProvider?: ProviderId;
  readonly defaultModel?: string;
  readonly failoverOrder?: readonly ProviderId[];
  readonly cliPaths?: Partial<Record<CliProviderId, string>>;
  readonly api?: Partial<Record<ApiProviderId, ApiProviderConfig>>;
}

export interface SpawnCliInput {
  readonly command: string;
  readonly args: readonly string[];
  /** A single non-interactive AGY turn, encoded as one stdin event at launch. */
  readonly protocol?: "agy-print";
  readonly agyVision?: { model: string; images: readonly string[] };
  readonly stdinText?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly env?: Record<string, string | undefined>;
  /** Raw bytes from generic tools are never a trusted model response. */
  readonly onStdoutChunk?: (chunk: string) => void;
  /** Only assistant deltas decoded from a structured response protocol. */
  readonly onAssistantChunk?: (chunk: string) => void;
}

export interface SpawnCliOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliSpawner = (input: SpawnCliInput) => Promise<SpawnCliOutput>;
export type BinaryLocator = (binaryName: string, overridePath?: string) => string | null;

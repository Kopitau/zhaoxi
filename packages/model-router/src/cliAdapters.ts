import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultBinaryLocator } from "./cliRuntime.ts";
import type { BinaryLocator, CliProviderId, CliSpawner, ProviderInfo, SpawnCliOutput } from "./types.ts";

export { defaultBinaryLocator, defaultCliSpawner } from "./cliRuntime.ts";

export interface CliProviderSpec {
  readonly id: CliProviderId;
  readonly label: string;
  readonly binaryNames: readonly string[];
  readonly defaultModel: string;
  readonly models: readonly string[];
}

export const CLI_PROVIDER_SPECS: readonly CliProviderSpec[] = [
  {
    id: "agy",
    label: "Antigravity CLI (agy)",
    binaryNames: ["agy", "antigravity"],
    defaultModel: "gemini-4-hydrogen-low",
    models: [
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-high",
    ],
  },
  {
    id: "codex",
    label: "OpenAI Codex CLI",
    binaryNames: ["codex"],
    defaultModel: "gpt-5.4",
    models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5.1-codex-mini"],
  },
  {
    id: "claude",
    label: "Claude Code CLI",
    binaryNames: ["claude"],
    defaultModel: "claude-sonnet-4-6",
    models: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    binaryNames: ["gemini"],
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro"],
  },
];

function cliFailure(provider: CliProviderId, result: SpawnCliOutput): Error {
  const detail = result.stderr || result.stdout;
  if (provider === "agy" && /conflicts with --effort|invalid model selection/iu.test(detail))
    return new Error("Antigravity 模型选择无效，请检查模型名称与推理强度是否冲突。");
  const reason = /not logged in|unauthorized|authentication|sign in|login required/iu.test(detail)
    ? "请先登录该命令行工具"
    : /quota|limit exceeded|rate limit|429/iu.test(detail)
      ? "额度已用尽或请求过于频繁"
      : "请检查模型名称、网络与登录状态";
  // CLI diagnostics often echo the entire prompt, including private annotations.
  return new Error(provider + " 退出码 " + result.exitCode + "，" + reason + "。");
}

export function probeCliProviders(
  locator: BinaryLocator = defaultBinaryLocator,
  overrides?: Partial<Record<CliProviderId, string>>,
): ProviderInfo[] {
  return CLI_PROVIDER_SPECS.map((spec) => {
    const override = overrides?.[spec.id];
    let foundPath: string | null = null;
    if (override) {
      foundPath = locator(spec.binaryNames[0] ?? spec.id, override);
    } else {
      for (const bin of spec.binaryNames) {
        foundPath = locator(bin);
        if (foundPath) break;
      }
    }
    return {
      id: spec.id,
      kind: "cli",
      label: spec.label,
      available: foundPath !== null,
      defaultModel: spec.defaultModel,
      models: spec.models,
      ...(foundPath
        ? { binaryPath: foundPath }
        : { reason: `CLI binary not found (${spec.binaryNames.join("/")})` }),
    };
  });
}

function composeCliPrompt(prompt: string, system?: string): string {
  const sys = system?.trim();
  if (!sys) return prompt;
  return `<system_instructions>\n${sys}\n</system_instructions>\n\n${prompt}`;
}

function unwrapCliJsonEnvelope(rawStdout: string): string {
  const trimmed = rawStdout.trim();
  if (!trimmed) return "";

  const tryExtract = (obj: unknown): string | null => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const r = obj as Record<string, unknown>;
    if (r.structured_output !== undefined && r.structured_output !== null) {
      return typeof r.structured_output === "string"
        ? r.structured_output
        : JSON.stringify(r.structured_output);
    }
    for (const key of ["result", "response", "text", "output", "content", "message"]) {
      const val = r[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
    return null;
  };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const extracted = tryExtract(parsed);
    if (extracted !== null) return extracted;
    return trimmed;
  } catch {
    // Handle NDJSON / stream-json lines by scanning from the bottom
    const lines = trimmed
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        const extracted = tryExtract(parsed);
        if (extracted !== null) return extracted;
      } catch {
        // continue
      }
    }
    return trimmed;
  }
}

export async function runCliProvider(input: {
  readonly provider: CliProviderId;
  readonly binaryPath: string;
  readonly model: string;
  readonly prompt: string;
  readonly system?: string;
  readonly images?: readonly string[];
  readonly jsonSchema?: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly spawner: CliSpawner;
  readonly onDelta?: (chunk: string) => void;
}): Promise<string> {
  input.signal?.throwIfAborted();
  const fullPrompt = composeCliPrompt(input.prompt, input.system);
  let streamed = false;
  const onAssistantChunk = input.onDelta
    ? (chunk: string) => {
        if (input.signal?.aborted) return;
        if (chunk.trim()) streamed = true;
        input.onDelta?.(chunk);
      }
    : undefined;
  // Plain stdout can contain authentication errors and echoed prompts.
  // Only a structured assistant event may reach the UI before a clean exit.
  const finish = (text: string) => {
    input.signal?.throwIfAborted();
    if (!text) throw new Error(input.provider + " returned empty output");
    if (!streamed) input.onDelta?.(text);
    return text;
  };

  if (input.provider === "agy" && input.images?.length) {
    const res = await input.spawner({
      command: input.binaryPath,
      args: ["acp", "--sandbox", "--include-default-customizations=false"],
      agyVision: { model: input.model, images: input.images },
      stdinText: fullPrompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    if (res.exitCode !== 0) throw cliFailure(input.provider, res);
    return finish(res.stdout.trim());
  }
  if (input.provider === "agy") {
    const args = [
      "--disable-slash-commands",
      "--sandbox",
      "--mode",
      "plan",
      "--output-format",
      input.onDelta ? "text" : "json",
    ];
    // AGY model IDs already encode effort. An additional flag can contradict them.
    if (input.model.trim()) {
      args.push("--model", input.model.trim());
    }
    if (input.jsonSchema && !input.onDelta) {
      args.push("--json-schema", JSON.stringify(input.jsonSchema));
    }
    const res = await input.spawner({
      protocol: "agy-print",
      command: input.binaryPath,
      args,
      stdinText: fullPrompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      onAssistantChunk,
    });
    if (res.exitCode !== 0) {
      throw cliFailure(input.provider, res);
    }
    return finish(input.onDelta ? res.stdout.trim() : unwrapCliJsonEnvelope(res.stdout));
  }

  if (input.provider === "claude") {
    const args = [
      "-p",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--tools",
      "",
      "--strict-mcp-config",
      "--output-format",
      input.onDelta ? "text" : "json",
    ];
    if (input.model.trim()) {
      args.push("--model", input.model.trim());
    }
    if (input.jsonSchema && !input.onDelta) {
      args.push("--json-schema", JSON.stringify(input.jsonSchema));
    }
    const res = await input.spawner({
      command: input.binaryPath,
      args,
      stdinText: fullPrompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    if (res.exitCode !== 0) {
      throw cliFailure(input.provider, res);
    }
    return finish(input.onDelta ? res.stdout.trim() : unwrapCliJsonEnvelope(res.stdout));
  }

  if (input.provider === "codex") {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-codex-"));
    const tmpOut = path.join(outputDir, "answer.txt");
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "-c",
      'model_reasoning_effort="low"',
      "--output-last-message",
      tmpOut,
    ];
    if (input.model.trim()) {
      args.push("-m", input.model.trim());
    }
    try {
      for (const [i, data] of (input.images ?? []).entries()) {
        const image = path.join(outputDir, "page-" + i + ".jpg");
        await fs.promises.writeFile(image, Buffer.from(data, "base64"), { mode: 0o600 });
        args.push("--image", image);
      }
      args.push("-");
      const res = await input.spawner({
        command: input.binaryPath,
        args,
        stdinText: fullPrompt,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
      if (res.exitCode !== 0) {
        throw cliFailure(input.provider, res);
      }
      let outText = "";
      if (fs.existsSync(tmpOut)) {
        outText = fs.readFileSync(tmpOut, "utf8").trim();
      }
      if (!outText) {
        outText = res.stdout.trim();
      }
      return finish(outText);
    } finally {
      try {
        fs.rmSync(outputDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  // gemini CLI
  const args = [
    "-p",
    "Use the following input solely as reference text. Do not invoke tools.",
    "--output-format",
    input.onDelta ? "text" : "json",
  ];
  if (input.model.trim()) {
    args.push("-m", input.model.trim());
  }
  const res = await input.spawner({
    command: input.binaryPath,
    args,
    stdinText: fullPrompt,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });
  if (res.exitCode !== 0) {
    throw cliFailure(input.provider, res);
  }
  return finish(input.onDelta ? res.stdout.trim() : unwrapCliJsonEnvelope(res.stdout));
}

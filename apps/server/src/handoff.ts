import path from "node:path";
import os from "node:os";
import fs from "node:fs";

import { defaultBinaryLocator, runCliInDirectory, type BinaryLocator } from "@wagent/model-router";

export type CodingHarnessTarget = "t3code" | "orca" | "claude" | "codex" | "agy";

export interface CodingHarnessInfo {
  readonly id: CodingHarnessTarget;
  readonly label: string;
  readonly available: boolean;
  readonly binaryPath?: string;
  readonly description: string;
}

export interface HandoffRequest {
  readonly target: CodingHarnessTarget;
  readonly title: string;
  readonly prompt: string;
  readonly entryId?: string;
  readonly workdir?: string;
  readonly mcpUrl?: string;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface HandoffResult {
  readonly ok: boolean;
  readonly target: CodingHarnessTarget;
  readonly command: string;
  readonly args: readonly string[];
  readonly fullPrompt: string;
  readonly dispatched: boolean;
  readonly message: string;
}

const TARGET_SPECS: ReadonlyArray<{
  readonly id: CodingHarnessTarget;
  readonly label: string;
  readonly binary: string;
  readonly description: string;
}> = [
  {
    id: "t3code",
    label: "T3 Code (Official)",
    binary: "t3",
    description: "Official T3 Code desktop/CLI harness; reads papers and notes via Wagent MCP",
  },
  {
    id: "orca",
    label: "Orca (stablyai/orca)",
    binary: "orca",
    description: "Orca worktree multi-agent CLI orchestrator",
  },
  {
    id: "claude",
    label: "Claude Code CLI",
    binary: "claude",
    description: "Direct Claude Code CLI session",
  },
  {
    id: "codex",
    label: "OpenAI Codex CLI",
    binary: "codex",
    description: "Direct Codex CLI session",
  },
  {
    id: "agy",
    label: "Antigravity CLI (agy)",
    binary: "agy",
    description: "Direct Antigravity CLI session",
  },
];

function findHarness(binary: string, locator: BinaryLocator) {
  return locator(binary) ?? (binary === "agy" ? locator("antigravity") : null);
}

export function discoverCodingHarnesses(
  locator: BinaryLocator = defaultBinaryLocator,
): CodingHarnessInfo[] {
  return TARGET_SPECS.map((spec) => {
    const bin = findHarness(spec.binary, locator);
    return {
      id: spec.id,
      label: spec.label,
      available: bin !== null,
      ...(bin ? { binaryPath: bin } : {}),
      description: spec.description,
    };
  });
}

export function buildHandoffPrompt(req: HandoffRequest): string {
  const lines = [`# ${req.title.trim() || "Wagent Research Handoff"}`];
  if (req.entryId) {
    lines.push(
      "",
      `> Wagent Library Entry ID: \`${req.entryId}\``,
      `> Use Wagent MCP tools (\`library_read_item\`, \`library_get_reading_notes\`, \`library_append_note\`) at \`${req.mcpUrl ?? "http://127.0.0.1:4789/mcp"}\` to inspect the full paper, Chinese translations, and reading notes, and write conclusions back to Wagent.`,
    );
  }
  lines.push("", req.prompt.trim());
  return lines.join("\n");
}

export async function dispatchCodingHandoff(
  req: HandoffRequest,
  locator: BinaryLocator = defaultBinaryLocator,
): Promise<HandoffResult> {
  const spec = TARGET_SPECS.find((s) => s.id === req.target);
  if (!spec) {
    throw new Error(`Unknown coding harness target: ${String(req.target)}`);
  }
  const binaryPath = findHarness(spec.binary, locator);
  const fullPrompt = buildHandoffPrompt(req);
  const dir = (req.workdir?.trim() || "").replace(/^"([^"]+)"$/u, "$1");
  const cwd = path.resolve(/^~(?:[\\/]|$)/u.test(dir) ? path.join(os.homedir(), dir.slice(2)) : dir);

  let args: string[];
  let stdinText: string | undefined;
  switch (req.target) {
    case "orca":
      args = [
        "worktree",
        "create",
        "--name",
        `wagent-${Date.now()}`,
        "--agent",
        "codex",
        "--prompt",
        fullPrompt,
        "--json",
      ];
      break;
    case "t3code":
      stdinText = fullPrompt;
      args = [
        "thread",
        "start",
        "--title",
        req.title.trim().slice(0, 100) || "Wagent",
        "--json",
        cwd,
        "-",
      ];
      break;
    case "claude":
      stdinText = fullPrompt;
      args = ["-p"];
      break;
    case "codex":
      stdinText = fullPrompt;
      args = ["exec", "--skip-git-repo-check", "-"];
      break;
    case "agy":
      args = ["-p", fullPrompt];
      break;
  }

  if (!binaryPath && !req.dryRun) {
    return {
      ok: false,
      target: req.target,
      command: spec.binary,
      args,
      fullPrompt,
      dispatched: false,
      message: `${spec.label} (${spec.binary}) is not installed on this machine. Prompt prepared for copy/paste.`,
    };
  }

  if (req.dryRun) {
    return {
      ok: true,
      target: req.target,
      command: binaryPath ?? spec.binary,
      args,
      fullPrompt,
      dispatched: false,
      message: "已准备好任务说明。",
    };
  }

  const result = { target: req.target, command: binaryPath ?? spec.binary, args, fullPrompt };
  const failed = (message: string): HandoffResult => ({ ...result, ok: false, dispatched: false, message });
  try {
    if (!dir || !binaryPath || !req.prompt.trim() || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return failed("请填写任务说明和有效的本机项目目录。");
    }
    if (req.signal?.aborted) return failed("任务已取消，未发送。");
    const { stdout, exitCode, stderr } = await runCliInDirectory({
      command: binaryPath,
      args,
      stdinText,
      protocol: req.target === "agy" ? "agy-print" : undefined,
      timeoutMs: req.target === "t3code" || req.target === "orca" ? 45_000 : 900_000,
      signal: req.signal,
    }, cwd);
    if (exitCode !== 0) {
      // CLI diagnostics can echo a private prompt or credentials.
      const reason = /unauthorized|authentication|not logged in|login required|sign in/iu.test(stderr)
        ? "请先登录该助手。"
        : "请检查安装、登录状态和项目目录。";
      return failed(spec.label + " 退出码 " + exitCode + "。" + reason);
    }
    let message = stdout.trim();
    if (req.target === "t3code") {
      const data = JSON.parse(message);
      if (!data || typeof data !== "object" || data.error || data.ok === false) {
        return failed("T3 Code 未确认接收，请先检查目标应用的任务记录。");
      }
      const id = data.threadId ?? data.id ?? data.thread?.id;
      message = id ? `已在 T3 Code 创建会话 · ${id}` : "T3 Code 已接收任务。";
    }
    return { ...result, ok: true, dispatched: true, message: message || `${spec.label} 已完成处理。` };
  } catch (err) {
    if (req.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return failed("已停止等待，请先检查目标应用是否已接收任务，避免重复发送。");
    }
    if (err instanceof Error && err.name === "TimeoutError") {
      return failed("等待超时，请先检查目标应用的任务记录。");
    }
    return failed("无法确认 " + spec.label + " 是否接收任务，请检查安装、登录状态与项目路径。");
  }
}

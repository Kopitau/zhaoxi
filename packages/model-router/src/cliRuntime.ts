import { agyVision } from "./agyVision.ts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BinaryLocator, CliSpawner, SpawnCliInput, SpawnCliOutput } from "./types.ts";

// Inject a filesystem view for testing Windows discovery without modifying PATH
// or launching anything installed on the machine running the tests.
export interface CliHost {
  readonly windows: boolean;
  readonly home: string;
  readonly node: string;
  readonly env: NodeJS.ProcessEnv;
  readonly isFile: (name: string) => boolean;
  readonly readShim: (name: string) => string | null;
}

const host: CliHost = {
  windows: process.platform === "win32",
  home: os.homedir(),
  node: process.execPath,
  env: process.env,
  isFile(name) {
    try {
      if (!fs.statSync(name, { throwIfNoEntry: false })?.isFile()) return false;
      if (process.platform !== "win32") fs.accessSync(name, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  readShim(name) {
    try {
      if (fs.statSync(name).size > 64 * 1024) return null;
      return fs.readFileSync(name, "utf8");
    } catch {
      return null;
    }
  },
};

const nodeScript = /\.(?:[cm]?js)$/iu;
const nativeProgram = /\.(?:exe|com)$/iu;
const batchFile = /\.(?:cmd|bat)$/iu;

// npm and pnpm write a shell script, a PowerShell script and a .cmd shim.
// Resolve the quoted script/program forwarded to %* without executing shell
// syntax. Reject wrappers with dynamic, ambiguous or out-of-tree targets.
function npmTarget(file: string, system: CliHost): string | null {
  const contents = system.readShim(file);
  if (!contents) return null;
  const dir = path.win32.dirname(file);
  const root = path.win32.basename(dir).toLowerCase() === ".bin" ? path.win32.dirname(dir) : dir;
  let entry: string | undefined;
  const pattern = /"(?:%~dp0|%dp0%)[\\/]?([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/gimu;
  for (const match of contents.matchAll(pattern)) {
    const relative = match[1]!;
    if (path.win32.isAbsolute(relative) || relative.includes(":")) return null;
    const candidate = path.win32.resolve(dir, relative);
    const subpath = path.win32.relative(root, candidate);
    if (/^\.\.(?:\\|$)/u.test(subpath) || path.win32.isAbsolute(subpath)) return null;
    if (!nodeScript.test(candidate) && !nativeProgram.test(candidate)) return null;
    if (entry && candidate.toLowerCase() !== entry.toLowerCase()) return null;
    entry = candidate;
  }
  return entry && system.isFile(entry) ? entry : null;
}

function unquote(value: string): string {
  return value.trim().replace(/^"([^"]+)"$/u, "$1");
}

export function createBinaryLocator(system: CliHost): BinaryLocator {
  const paths = system.windows ? path.win32 : path.posix;
  return (name, override) => {
    const env = system.windows
      ? Object.fromEntries(Object.entries(system.env).map(([key, value]) => [key.toUpperCase(), value]))
      : system.env;
    const expand = (value: string) => {
      const raw = unquote(value).replace(/^~(?=[\\/]|$)/u, () => system.home);
      return system.windows ? raw.replace(/%([^%]+)%/gu, (key, id: string) => env[id.toUpperCase()] ?? key) : raw;
    };
    const check = (file: string) => {
      if (!system.isFile(file)) return null;
      if (!system.windows) return file;
      if (batchFile.test(file)) return npmTarget(file, system);
      return nativeProgram.test(file) || nodeScript.test(file) ? file : null;
    };
    const locate = (base: string) => {
      if (!system.windows || paths.extname(base)) return check(base);
      // Prefer native executables over shims in the same directory. In
      // particular never select the adjacent extensionless POSIX shell script.
      for (const ext of [".exe", ".com", ".cmd", ".bat"]) {
        const file = check(base + ext);
        if (file) return file;
      }
      return null;
    };
    if (override?.trim()) {
      const explicit = expand(override);
      if (system.windows && !paths.isAbsolute(explicit)) return null;
      return locate(paths.resolve(explicit));
    }
    if (!name || /[\\/\0:]/u.test(name)) return null;
    const home = system.home;
    const local = env.LOCALAPPDATA || paths.join(home, "AppData", "Local");
    const extra = system.windows
      ? [
          paths.join(home, ".local", "bin"),
          paths.join(env.APPDATA || paths.join(home, "AppData", "Roaming"), "npm"),
          env.PNPM_HOME, paths.join(local, "pnpm"), env.NVM_SYMLINK,
          paths.join(env.VOLTA_HOME || paths.join(local, "Volta"), "bin"),
          paths.join(env.BUN_INSTALL || paths.join(home, ".bun"), "bin"),
          paths.join(home, "scoop", "shims"),
          paths.join(local, "Microsoft", "WinGet", "Links"),
          paths.join(local, "Microsoft", "WindowsApps"),
          paths.join(local, "Programs", "nodejs"),
          paths.join(env.PROGRAMFILES || "C:\\Program Files", "nodejs"),
        ]
      : [
          paths.join(home, ".local", "bin"),
          paths.join(home, ".local", "share", "vite-plus", "bin"),
          paths.join(home, ".nvm", "current", "bin"),
          paths.join(home, ".bun", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ];
    const seen = new Set<string>();
    for (const item of [...(env.PATH ?? "").split(paths.delimiter), ...extra]) {
      if (!item) continue;
      const dir = expand(item);
      // Do not silently probe the project or a network share on GUI startup.
      if (!dir || (system.windows && !/^[a-z]:[\\/]/iu.test(dir))) continue;
      const key = system.windows ? dir.toLowerCase() : dir;
      if (seen.has(key)) continue;
      seen.add(key);
      const candidate = locate(paths.resolve(dir, name));
      if (candidate) return candidate;
    }
    return null;
  };
}

export const defaultBinaryLocator = createBinaryLocator(host);

export function prepareCliLaunch(input: SpawnCliInput, system: CliHost = host) {
  const args = [...input.args];
  let command = input.command;
  let stdin = input.stdinText ?? "";
  let agyFormat: "json" | "text" | undefined;
  if (input.protocol === "agy-print") {
    // argv is visible in process monitors on every desktop. Convert older
    // handoff callers' "-p prompt" as well as model calls using stdinText.
    const flag = args.at(-2);
    if (flag === "--print" || flag === "-p") {
      stdin = args.at(-1)!;
      args.splice(-2);
    } else if (input.stdinText === undefined) {
      throw new Error("Antigravity 的输入格式无效。");
    }
    const format = args.indexOf("--output-format");
    agyFormat = format >= 0 && args[format + 1] === "json" ? "json" : "text";
    if (format >= 0) args.splice(format, 2);
    args.push("--input-format", "stream-json", "--output-format", "stream-json");
    stdin = JSON.stringify({ event: "user", message: { content: stdin } }) + "\n";
  }
  if (system.windows) {
    if (batchFile.test(command)) {
      const target = npmTarget(command, system);
      if (!target) throw new Error("无法识别 Windows 命令入口，请指定原生程序或 npm 入口。");
      command = target;
    }
    if (!nativeProgram.test(command) && !nodeScript.test(command)) {
      throw new Error("Windows 需要可执行程序或 Node.js 入口文件。");
    }
    if (nodeScript.test(command)) {
      args.unshift("--", command);
      command = system.node;
    }
    if (args.reduce((size, arg) => size + arg.length + 1, command.length) >= 32_767) {
      throw new Error("命令参数超出 Windows 长度限制，请缩短任务说明。");
    }
  }
  return { command, args, stdin, agyFormat };
}

// AGY streams diagnostics, tool calls and response deltas over the same
// channel. Only assistant text and the final response may reach the caller.
class AgyEvents {
  private pending = "";
  private emitted = "";
  private result?: string;
  constructor(
    private readonly format: "json" | "text",
    private readonly onChunk?: (value: string) => void,
  ) {}

  push(chunk: string) {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (!value || typeof value !== "object") continue;
      const { event, result, step_update: step } = value as {
        event?: string;
        result?: { status?: string; response?: string; structured_output?: unknown };
        step_update?: { step_type?: string; state?: string; text_delta?: string };
      };
      if (event === "result") {
        if (result?.status !== "SUCCESS") {
          this.result = undefined;
          continue;
        }
        const response = typeof result.response === "string" && result.response.trim()
          ? result.response
          : undefined;
        const structured = result.structured_output;
        const hasStructured = typeof structured === "string" ? !!structured.trim() : structured != null;
        this.result = this.format === "json" && (response || hasStructured)
          ? JSON.stringify({ response, structured_output: hasStructured ? structured : undefined })
          : response;
      } else if (
        event === "step_update" &&
        step?.step_type === "agent_response" &&
        !/^(?:error|fail(?:ed|ure)?|cancel(?:led|ed)|aborted)$/iu.test(step.state ?? "") &&
        typeof step.text_delta === "string" &&
        this.onChunk
      ) {
        let delta = step.text_delta;
        if (step.state === "DONE" && delta.startsWith(this.emitted)) delta = delta.slice(this.emitted.length);
        if (delta) {
          this.emitted += delta;
          this.onChunk(delta);
        }
      }
    }
  }

  finish() {
    this.push("\n");
    if (!this.result) throw new Error("未收到 Antigravity 的有效回复，请检查版本和登录状态。");
    if (this.onChunk && this.result.startsWith(this.emitted) && this.result.length > this.emitted.length) {
      this.onChunk(this.result.slice(this.emitted.length));
    }
    return this.result;
  }
}

function launchError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return new Error("未找到命令行程序或工作目录。");
  if (code === "EACCES" || code === "EPERM") return new Error("无权启动命令行程序，请检查文件权限。");
  if (code === "E2BIG" || code === "ENAMETOOLONG") return new Error("命令参数过长，请缩短输入。");
  return new Error("无法启动命令行程序，请检查安装位置和运行环境。");
}

export async function runCliInDirectory(
  input: SpawnCliInput,
  cwd: string,
  system: CliHost = host,
): Promise<SpawnCliOutput> {
  input.signal?.throwIfAborted();
  const launch = prepareCliLaunch(input, system);
  const listener = launch.agyFormat
    ? input.onAssistantChunk ?? input.onStdoutChunk
    : input.onStdoutChunk;
  const onChunk = listener
    ? (chunk: string) => { if (!input.signal?.aborted) listener(chunk); }
    : undefined;
  const events = launch.agyFormat && new AgyEvents(launch.agyFormat, onChunk);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(launch.command, launch.args, {
        cwd, shell: false, windowsHide: true, detached: !system.windows,
        stdio: ["pipe", "pipe", "pipe"], env: { ...system.env, ...input.env },
      });
    } catch (error) {
      reject(launchError(error));
      return;
    }
    const proc = child;
    let visionResult: string | undefined;
    let stdout = "";
    let outputLength = 0;
    let stderr = "";
    let failure: Error | undefined;
    let hardStop: NodeJS.Timeout | undefined;
    const terminate = (signal: NodeJS.Signals) => {
      try {
        if (!system.windows && proc.pid) process.kill(-proc.pid, signal);
        else if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
      } catch {
        // The process may have already exited.
      }
    };
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      if (system.windows && proc.pid && proc.exitCode === null && proc.signalCode === null) {
        // Node shims often launch another native program. Stop the process
        // tree before killing the wrapper, otherwise its child keeps running.
        const root = system.env.SystemRoot || system.env.SYSTEMROOT || "C:\\Windows";
        const fallback = () => terminate("SIGKILL");
        try {
          const killer = spawn(path.win32.join(root, "System32", "taskkill.exe"), ["/pid", String(proc.pid), "/t", "/f"], {
            shell: false, windowsHide: true, stdio: "ignore", timeout: 1200,
          });
          killer.once("error", fallback);
          killer.once("exit", (code) => { if (code !== 0) fallback(); });
          killer.unref();
        } catch {
          fallback();
        }
      } else terminate("SIGTERM");
      hardStop = setTimeout(() => {
        terminate("SIGKILL");
        proc.stdin.destroy();
        proc.stdout.destroy();
        proc.stderr.destroy();
      }, 1500);
      hardStop.unref();
    };
    const abort = () => stop(new DOMException("命令已取消。", "AbortError"));
    const timer = setTimeout(() => stop(new DOMException("命令执行超时。", "TimeoutError")), input.timeoutMs);
    const vision = input.agyVision && agyVision(cwd,input.agyVision.model,launch.stdin,input.agyVision.images,
      line => proc.stdin.write(line,"utf8"), result => {
        visionResult=result;
        proc.stdin.end();
        terminate("SIGTERM");
      });
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (failure) return;
      outputLength += chunk.length;
      if (outputLength > 4_000_000) return stop(new Error("命令输出超出限制，请缩短输入。"));
      try {
        if (vision) vision.push(chunk);
        else if (events) events.push(chunk);
        else {
          stdout += chunk;
          onChunk?.(chunk);
        }
      } catch {
        stop(new Error("处理命令输出失败。"));
      }
    });
    proc.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
    proc.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") stop(new Error("向命令行程序传递输入失败。"));
    });
    proc.once("error", (error) => { failure ??= launchError(error); });
    proc.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(hardStop);
      input.signal?.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      try {
        if(vision){
          if(!visionResult)return reject(Error("图像会话未返回完整结果。"));
          return resolve({exitCode:0,stdout:visionResult,stderr:""});
        }
        resolve({ exitCode: code ?? 1, stdout: events && code === 0 ? events.finish() : stdout, stderr });
      } catch (error) {
        reject(error);
      }
    });
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    if (vision && !failure) vision.start();
    else proc.stdin.end(failure ? "" : launch.stdin, "utf8");
  });
}

export const defaultCliSpawner: CliSpawner = async (input) => {
  input.signal?.throwIfAborted();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-model-"));
  try {
    return await runCliInDirectory(input, dir);
  } finally {
    // A scanner may briefly lock a CLI file on Windows. Cleanup must not turn
    // a successful completion into an automatic retry on another provider.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }).catch(() => {});
  }
};

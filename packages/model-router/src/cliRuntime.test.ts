import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnOptions } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runCliProvider } from "./cliAdapters.ts";
import { createBinaryLocator, defaultCliSpawner, prepareCliLaunch, runCliInDirectory, type CliHost } from "./cliRuntime.ts";

const launches = vi.hoisted(() => [] as {
  command: string; args: readonly string[]; windowsHide?: boolean; shell?: boolean | string; detached?: boolean;
}[]);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn(command: string, args: readonly string[], options: SpawnOptions) {
      launches.push({ command, args, windowsHide: options.windowsHide, shell: options.shell, detached: options.detached });
      // Never address a real taskkill executable. Its failure also verifies
      // the direct fallback against our own disposable child.
      if (command.endsWith("taskkill.exe")) {
        return actual.spawn(process.execPath, ["-e", "process.exit(1)"], { stdio: "ignore", windowsHide: true });
      }
      return actual.spawn(command, args, options);
    },
  };
});

const dirs: string[] = [];
function fixture(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent CLI 测试 & "));
  dirs.push(dir);
  const command = path.join(dir, "fake runtime.mjs");
  fs.writeFileSync(command, body);
  return { command, dir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  launches.length = 0;
});

function windows(files: Record<string, string> = {}, env: NodeJS.ProcessEnv = {}): CliHost {
  const table = new Map(Object.entries(files).map(([file, body]) => [file.toLowerCase(), body]));
  return {
    windows: true, home: "C:\\Users\\测试 User", node: process.execPath, env,
    isFile: (file) => table.has(file.toLowerCase()),
    readShim: (file) => table.get(file.toLowerCase()) ?? null,
  };
}

const npmShim = [
  "@ECHO off", "SET dp0=%~dp0", 'SET "_prog=node"',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@org\\cli\\bin\\cli.mjs" %*',
].join("\r\n") + "\r\n";

describe("Windows CLI discovery and launch", () => {
  it("uses native binaries first and unpacks npm and pnpm shims without a shell", () => {
    const bin = "C:\\Users\\测试 User\\AppData\\Roaming\\npm";
    const js = bin + "\\node_modules\\@org\\cli\\bin\\cli.mjs";
    const native = "D:\\Programs & Tools\\agy.exe";
    const system = windows({
      [bin + "\\codex"]: "#!/bin/sh",
      [bin + "\\codex.CMD"]: npmShim,
      [js]: "node script",
      [native]: "native",
      ["D:\\Programs & Tools\\agy.cmd"]: npmShim,
      ["C:\\App\\node_modules\\.bin\\gemini.cmd"]: '"%~dp0\\node.exe" "%~dp0\\..\\pkg\\entry.js" %*\r\n',
      ["C:\\App\\node_modules\\pkg\\entry.js"]: "node script",
      [bin + "\\t3.cmd"]: '"%dp0%\\node_modules\\t3\\bin\\t3.exe" %*',
      [bin + "\\node_modules\\t3\\bin\\t3.exe"]: "native",
    }, { Path: ';"D:\\Programs & Tools";C:\\App\\node_modules\\.bin;.;;', AppData: path.win32.dirname(bin) });
    const locate = createBinaryLocator(system);
    expect(locate("agy")).toBe(native);
    expect(locate("codex")).toBe(js);
    expect(locate("gemini")).toBe("C:\\App\\node_modules\\pkg\\entry.js");
    expect(locate("t3")).toBe(bin + "\\node_modules\\t3\\bin\\t3.exe");
    expect(locate("codex", '"%APPDATA%\\npm\\codex.cmd"')).toBe(js);
    expect(locate("codex", "C:\\missing\\codex")).toBeNull();
    const plan = prepareCliLaunch({ command: bin + "\\codex.cmd", args: ["exec", "-"], timeoutMs: 100 }, system);
    expect(plan).toMatchObject({ command: process.execPath, args: ["--", js, "exec", "-"] });
    expect(launches).toHaveLength(0);
  });

  it("skips untrusted path entries, dynamic wrappers, dangling targets and batch escape paths", () => {
    const wrappers = [
      "echo %*",
      'node "%dp0%\\%TARGET%\\cli.js" %*',
      'node "%~dp0\\..\\outside.js" %*',
      'node "%dp0%\\entry.js" %* && echo chained',
      'node "%dp0%\\missing.js" %*',
      'node "%dp0%\\entry.js" %*\r\nnode "%dp0%\\other.js" %*',
    ];
    for (const body of wrappers) {
      const system = windows({
        "C:\\Tools\\agy.cmd": body,
        "C:\\Tools\\entry.js": "present",
        "C:\\Tools\\other.js": "present",
        "C:\\outside.js": "present",
        "C:\\Tools\\agy.ps1": "not a native executable",
        "C:\\Tools\\agy": "#!/bin/sh",
        "\\\\example.invalid\\share\\agy.exe": "remote",
      }, { Path: ".;\\\\example.invalid\\share;C:\\Tools" });
      expect(createBinaryLocator(system)("agy")).toBeNull();
      expect(() => prepareCliLaunch({ command: "C:\\Tools\\agy.cmd", args: [], timeoutMs: 100 }, system))
        .toThrow("Windows");
    }
    expect(launches).toHaveLength(0);
  });

  it("preserves literal Unicode, shell characters and long stdin in a real mock process", async () => {
    const { command, dir } = fixture([
      'let data = ""; process.stdin.setEncoding("utf8");',
      'for await (const chunk of process.stdin) data += chunk;',
      'console.log(JSON.stringify([process.argv.slice(2), data]));',
    ].join("\n"));
    const args = ['quotes " & | > < %USERPROFILE% ^! $`', "中文 🧪", ""];
    const stdinText = ('多行 "quoted" & %path%\r\nnext\n').repeat(5000);
    const result = await runCliInDirectory({ command, args, stdinText, timeoutMs: 5_000 }, dir, windows());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([args, stdinText]);
    expect(launches).toEqual([{
      command: process.execPath, args: ["--", command, ...args], windowsHide: true, shell: false, detached: false,
    }]);
  });

  it("uses one stdin turn for AGY and only streams the agent response", async () => {
    const { command, dir } = fixture([
      'let body = ""; process.stdin.setEncoding("utf8");',
      'for await (const chunk of process.stdin) body += chunk;',
      'const request = JSON.parse(body);',
      'if (request.event !== "user" || !request.message.content.endsWith("END") || request.message.content.length < 40_000) process.exit(2);',
      'const emit = (value) => console.log(JSON.stringify(value));',
      'emit({event:"step_update",step_update:{step_type:"tool",text_delta:"internal"}});',
      'emit({event:"step_update",step_update:{step_type:"agent_response",state:"ACTIVE",text_delta:"测试"}});',
      'emit({event:"step_update",step_update:{step_type:"agent_response",state:"DONE",text_delta:"测试通过"}});',
      'process.stdout.write(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"测试通过"}}));',
    ].join("\n"));
    const chunks: string[] = [];
    const answer = await runCliProvider({
      provider: "agy", binaryPath: command, model: "model", timeoutMs: 5_000,
      prompt: "private\n".repeat(6000) + "END", onDelta: (chunk) => chunks.push(chunk),
      spawner: (req) => runCliInDirectory(req, dir, windows()),
    });
    expect(answer).toBe("测试通过");
    expect(chunks.join("")).toBe(answer);
    expect(launches[0]?.args).toContain("--input-format");
    expect(launches[0]?.args.join(" ")).not.toContain("private");
  });

  it("reads structured AGY results without returning private diagnostic events on failure", async () => {
    const { command, dir } = fixture([
      'let body = ""; process.stdin.setEncoding("utf8");',
      'for await (const chunk of process.stdin) body += chunk;',
      'const ok = JSON.parse(body).message.content === "test";',
      'console.log(JSON.stringify({event:"result",result:ok ?',
      '  {status:"SUCCESS",structured_output:{title:"中文标题"}} :',
      '  {status:"ERROR",response:"private prompt echoed"}}));',
    ].join("\n"));
    const request = (prompt: string) => runCliProvider({
      provider: "agy", binaryPath: command, model: "mock", timeoutMs: 5_000, prompt,
      jsonSchema: { type: "object" }, spawner: (req) => runCliInDirectory(req, dir, windows()),
    });
    expect(JSON.parse(await request("test"))).toEqual({ title: "中文标题" });
    await expect(request("private")).rejects.toThrow("有效回复");
    expect(launches).toHaveLength(2);
  });

  it("stops the child tree on abort or timeout and never launches cancelled work", async () => {
    const { dir, command } = fixture('process.stdout.write("ready"); setInterval(() => {}, 1000);');
    const input = { command, args: [], timeoutMs: 5_000 };
    const controller = new AbortController();
    const system = windows({}, { SystemRoot: "C:\\Windows" });
    await expect(runCliInDirectory({
      ...input, signal: controller.signal, onStdoutChunk: () => controller.abort(),
    }, dir, system)).rejects.toMatchObject({ name: "AbortError" });
    expect(launches[1]).toMatchObject({
      command: "C:\\Windows\\System32\\taskkill.exe",
      args: ["/pid", expect.stringMatching(/^\d+$/u), "/t", "/f"], windowsHide: true, shell: false,
    });
    await expect(runCliInDirectory({ ...input, signal: controller.signal }, dir, system))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(launches).toHaveLength(2);
    await expect(runCliInDirectory({ ...input, timeoutMs: 50 }, dir, system))
      .rejects.toMatchObject({ name: "TimeoutError" });
    expect(launches).toHaveLength(4);
  });
});

describe("desktop CLI compatibility", () => {
  it.each([false, true])("keeps the AGY prompt on stdin and filters real subprocess events (Windows=%s)", async (win) => {
    const { command, dir } = fixture([
      'let body = ""; process.stdin.setEncoding("utf8");',
      'for await (const part of process.stdin) body += part;',
      'const request = JSON.parse(body);',
      'const args = process.argv.slice(2);',
      'if (body.trim().includes("\\n") || request.event !== "user" ||',
      '    !request.message.content.endsWith("PRIVATE_QUESTION\\n第二行 🧪") ||',
      '    !request.message.content.includes("PRIVATE_RULE") ||',
      '    args.some((a) => /PRIVATE_|--print/.test(a))) process.exit(2);',
      'const emit = (value) => console.log(JSON.stringify(value));',
      'console.log("diagnostic PRIVATE_CONTEXT");',
      'emit({event:"user",message:request.message});',
      'emit({event:"step_update",step_update:{step_type:"agent_response",state:"ERROR",text_delta:"PRIVATE_ERROR"}});',
      'emit({event:"step_update",step_update:{step_type:"tool",text_delta:"PRIVATE_TOOL"}});',
      'emit({event:"step_update",step_update:{step_type:"agent_response",state:"ACTIVE",text_delta:"首句"}});',
      'process.stdout.write(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"首句和末句"}}));',
    ].join("\n"));
    const deltas: string[] = [];
    const system = { ...windows(), windows: win };
    const result = await runCliProvider({
      provider: "agy",
      binaryPath: command,
      model: "gemini-4-hydrogen-low",
      prompt: "PRIVATE_QUESTION\n第二行 🧪",
      system: "PRIVATE_RULE",
      timeoutMs: 5_000,
      onDelta: (chunk) => deltas.push(chunk),
      spawner: (input) => runCliInDirectory(
        win ? input : { ...input, command: process.execPath, args: [command, ...input.args] },
        dir,
        system,
      ),
    });
    expect(result).toBe("首句和末句");
    expect(deltas).toEqual(["首句", "和末句"]);
    expect(launches).toHaveLength(1);
    const args = launches[0]!.args;
    expect(args).toContain("--sandbox");
    expect(args).toContain("gemini-4-hydrogen-low");
    expect(args.slice(-4)).toEqual(["--input-format", "stream-json", "--output-format", "stream-json"]);
    expect(args.join(" ")).not.toContain("PRIVATE_");
  });

  it("never falls back to putting the prompt in process arguments after an AGY protocol error", async () => {
    const { command, dir } = fixture([
      'for await (const _ of process.stdin) {}',
      'console.log("PRIVATE_DIAGNOSTIC");',
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"   "}}));',
    ].join("\n"));
    const deltas: string[] = [];
    await expect(runCliProvider({
      provider: "agy",
      binaryPath: command,
      model: "test",
      prompt: "PRIVATE_QUESTION",
      timeoutMs: 5_000,
      onDelta: (chunk) => deltas.push(chunk),
      spawner: (input) => runCliInDirectory(input, dir, windows()),
    })).rejects.toThrow("有效回复");
    expect(deltas).toEqual([]);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.args.join(" ")).not.toContain("PRIVATE_");
  });

  it("keeps POSIX path priority, explicit overrides, Homebrew and local GUI fallbacks", () => {
    const files = new Set([
      "/opt/homebrew/bin/codex", "/usr/local/bin/claude", "/workspace/cli/codex",
      "/Users/Tester/.local/bin/agy", "/Users/Tester/Custom Directory/codex",
    ]);
    const locate = createBinaryLocator({
      ...windows(), windows: false, home: "/Users/Tester",
      env: { PATH: "/workspace/cli:/usr/bin" }, isFile: (name) => files.has(name),
    });
    expect(locate("agy")).toBe("/Users/Tester/.local/bin/agy");
    expect(locate("codex")).toBe("/workspace/cli/codex");
    expect(locate("claude")).toBe("/usr/local/bin/claude");
    expect(locate("codex", "~/Custom Directory/codex")).toBe("/Users/Tester/Custom Directory/codex");
    expect(locate("codex", "/missing")).toBeNull();
    files.delete("/workspace/cli/codex");
    expect(locate("codex")).toBe("/opt/homebrew/bin/codex");
  });

  it("isolates real model subprocesses and cleans their working directories", async () => {
    const result = await defaultCliSpawner({
      command: process.execPath, args: ["-e", "console.log(process.cwd())"], timeoutMs: 5_000,
    });
    const cwd = result.stdout.trim();
    expect(result.exitCode).toBe(0);
    expect(path.basename(cwd)).toMatch(/^wagent-model-/u);
    expect(fs.existsSync(cwd)).toBe(false);
    expect(launches[0]).toMatchObject({ windowsHide: true, shell: false });
    await expect(defaultCliSpawner({
      command: path.join(cwd, "missing-private-program.exe"), args: ["private prompt"], timeoutMs: 5_000,
    })).rejects.toThrow("未找到命令行程序");
  });
});

describe("Antigravity model selection", () => {
  it.each(["low", "medium", "high", "xhigh"])("preserves the selected %s effort", async (level) => {
    const model = "gemini-4-hydrogen-" + level;
    await runCliProvider({
      provider: "agy", binaryPath: "agy", model, prompt: "test", timeoutMs: 1000,
      spawner: async (input) => {
        const { args } = prepareCliLaunch(input);
        expect(args).toContain("--model");
        expect(args[args.indexOf("--model") + 1]).toBe(model);
        expect(args.some((arg) => arg.startsWith("--effort"))).toBe(false);
        return { exitCode: 0, stdout: '{"result":"ok"}', stderr: "" };
      },
    });
  });

  it("reports a model conflict without echoing private diagnostics", async () => {
    await expect(runCliProvider({
      provider: "agy", binaryPath: "agy", model: "gemini-4-hydrogen-high", prompt: "test", timeoutMs: 1000,
      spawner: async () => ({ exitCode: 1, stdout: "", stderr: "private text conflicts with --effort=low" }),
    })).rejects.toThrow(/^Antigravity 模型选择无效，请检查模型名称与推理强度是否冲突。$/u);
  });
});

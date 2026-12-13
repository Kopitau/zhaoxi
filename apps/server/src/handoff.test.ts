import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverCodingHarnesses, dispatchCodingHandoff, type HandoffRequest } from "./handoff.ts";

let dir: string;
let cli: string;
let log: string;
const request: HandoffRequest = {
  target: "t3code",
  title: '研究项目 "多行" & 计划',
  prompt: '保留 "原文" & | %PATH% > ^! $HOME ;\n不要展开任何变量。\n中文 🧪',
  entryId: "sample-entry",
};

function installFake(body: string) {
  fs.writeFileSync(cli, [
    "#!/usr/bin/env node",
    'import fs from "node:fs";',
    'let stdin = ""; process.stdin.setEncoding("utf8");',
    "for await (const chunk of process.stdin) stdin += chunk;",
    "const args = process.argv.slice(2);",
    'fs.appendFileSync("received.jsonl", JSON.stringify({args, stdin})+"\\n");',
    body,
  ].join("\n"), { mode: 0o700 });
}

function received(): { args: string[]; stdin: string }[] {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "Wagent 模拟项目 & "));
  cli = path.join(dir, "fake-cli.mjs");
  log = path.join(dir, "received.jsonl");
  installFake('console.log(JSON.stringify({threadId:"test-thread"}));');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("local assistant handoff", () => {
  it("passes T3, Claude and Codex their exact task on stdin in a quoted project path", async () => {
    const long = request.prompt.repeat(1500);
    for (const target of ["t3code", "claude", "codex"] as const) {
      const result = await dispatchCodingHandoff({
        ...request, target, prompt: long, workdir: '"' + dir + '"',
      }, () => cli);
      expect(result.dispatched).toBe(true);
      const invocation = received().at(-1)!;
      expect(invocation.stdin).toEqual(result.fullPrompt);
      expect(invocation.stdin).toContain(long);
      expect(invocation.args).not.toContain(result.fullPrompt);
      if (target === "t3code") {
        expect(invocation.args).toEqual(["thread", "start", "--title", request.title, "--json", dir, "-"]);
        expect(result.message).toContain("test-thread");
      } else if (target === "claude") expect(invocation.args).toEqual(["-p"]);
      else expect(invocation.args).toEqual(["exec", "--skip-git-repo-check", "-"]);
    }
    expect(received()).toHaveLength(3);
  });

  it("keeps the literal Orca --prompt argument and discovers the Antigravity alias", async () => {
    const orca = await dispatchCodingHandoff({ ...request, target: "orca", workdir: dir }, () => cli);
    expect(orca.dispatched).toBe(true);
    const options = received()[0]!.args;
    expect(options[options.indexOf("--prompt") + 1]).toBe(orca.fullPrompt);
    const alias = (name: string) => name === "antigravity" ? cli : null;
    expect(discoverCodingHarnesses(alias).find((item) => item.id === "agy"))
      .toMatchObject({ binaryPath: cli, available: true });
    installFake('console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"ok"}}));');
    const agy = await dispatchCodingHandoff({ ...request, target: "agy", workdir: dir }, alias);
    expect(agy.dispatched).toBe(true);
    const call = received()[1]!;
    expect(JSON.parse(call.stdin).message.content).toBe(agy.fullPrompt);
    expect(call.args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json"]);
    expect(received()).toHaveLength(2);
  });

  it("never sends previews, invalid requests or pre-cancelled work", async () => {
    const run = (input: Partial<HandoffRequest>) =>
      dispatchCodingHandoff({ ...request, workdir: dir, ...input }, () => cli);
    expect((await run({ dryRun: true })).ok).toBe(true);
    for (const input of [
      { workdir: "" }, { workdir: cli }, { prompt: "   " }, { signal: AbortSignal.abort() },
    ]) expect((await run(input)).dispatched).toBe(false);
    expect(received()).toHaveLength(0);
  });

  it("cancels in-flight processes once and sanitizes errors that echo user input", async () => {
    installFake("setInterval(() => {}, 1000);");
    const controller = new AbortController();
    const running = dispatchCodingHandoff({ ...request, workdir: dir, signal: controller.signal }, () => cli);
    try {
      await vi.waitFor(() => expect(received()).toHaveLength(1), { timeout: 3_000 });
    } finally {
      controller.abort();
    }
    expect(await running).toMatchObject({ ok: false, dispatched: false, message: expect.stringContaining("停止") });
    installFake('console.error("authentication failed API_KEY=MOCK", stdin); process.exitCode=3;');
    const rejected = await dispatchCodingHandoff({ ...request, workdir: dir }, () => cli);
    expect(rejected.dispatched).toBe(false);
    expect(rejected.message).toContain("登录");
    expect(rejected.message).not.toMatch(/API_KEY|MOCK|研究项目|不要展开/u);
    installFake('console.log(JSON.stringify({ok:false,error:"PRIVATE"}));');
    const invalid = await dispatchCodingHandoff({ ...request, workdir: dir }, () => cli);
    expect(invalid.dispatched).toBe(false);
    expect(invalid.message).not.toContain("PRIVATE");
    expect(received()).toHaveLength(3);
  });
});

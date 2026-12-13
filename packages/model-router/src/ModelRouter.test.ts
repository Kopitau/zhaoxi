import { describe, expect, it } from "vitest";

import { extractJsonFromModelOutput, ModelRouter } from "./ModelRouter.ts";
import type { SpawnCliInput } from "./types.ts";

describe("ModelRouter (BYOS CLI + Direct API)", () => {
  it("extracts JSON cleanly from raw output or markdown fences", () => {
    expect(extractJsonFromModelOutput('{"ok":true,"items":[1,2]}')).toEqual({
      ok: true,
      items: [1, 2],
    });
    expect(extractJsonFromModelOutput('Here is your result:\n```json\n{"title":"中文标题"}\n```')).toEqual({
      title: "中文标题",
    });
  });

  it("discovers available CLIs and direct APIs and fails over automatically on CLI failure", async () => {
    const seenCommands: SpawnCliInput[] = [];
    const router = new ModelRouter({
      config: {
        failoverOrder: ["codex", "agy", "deepseek"],
        api: {
          deepseek: { apiKey: "test-ds-key" },
        },
      },
      env: {},
      binaryLocator: (bin) =>
        bin === "codex" ? "/usr/local/bin/codex" : bin === "agy" ? "/usr/local/bin/agy" : null,
      spawner: async (input) => {
        seenCommands.push(input);
        if (input.command.endsWith("codex")) {
          return { exitCode: 1, stdout: "", stderr: "quota exceeded" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ result: '{"translated":"基于代理的研究工作台"}' }),
          stderr: "",
        };
      },
    });

    const providers = router.discoverProviders();
    expect(providers.find((p) => p.id === "codex")?.available).toBe(true);
    expect(providers.find((p) => p.id === "agy")?.available).toBe(true);
    expect(providers.find((p) => p.id === "claude")?.available).toBe(false);
    expect(providers.find((p) => p.id === "deepseek")?.available).toBe(true);

    const res = await router.generateJson<{ translated: string }>({
      prompt: "Translate this title into Chinese",
      validate: (v): v is { translated: string } =>
        Boolean(
          v && typeof v === "object" && typeof (v as Record<string, unknown>).translated === "string",
        ),
    });

    expect(res.provider).toBe("agy");
    expect(res.data.translated).toBe("基于代理的研究工作台");
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0]?.provider).toBe("codex");
    expect(seenCommands).toHaveLength(2);
    const agyArgs = seenCommands[1]?.args ?? [];
    expect(agyArgs).not.toContain("--print");
    expect(agyArgs.join("\n")).not.toContain("Translate this title into Chinese");
    expect(seenCommands[1]?.stdinText).toContain("Translate this title into Chinese");
  });

  it("fails over from failing CLIs to Direct API with streaming support", async () => {
    const deltas: string[] = [];
    const router = new ModelRouter({
      config: {
        failoverOrder: ["claude", "deepseek"],
        api: { deepseek: { apiKey: "test-ds-key" } },
      },
      env: {},
      binaryLocator: (bin) => (bin === "claude" ? "/usr/local/bin/claude" : null),
      spawner: async () => ({ exitCode: 1, stdout: "", stderr: "not logged in" }),
      fetchFn: async () => {
        const sse = [
          'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"论文核心结论如下"}}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const res = await router.streamChat({
      messages: [{ role: "user", content: "总结这篇论文" }],
      onDelta: (d) => deltas.push(d),
    });

    expect(res.provider).toBe("deepseek");
    expect(res.text).toBe("你好，论文核心结论如下");
    expect(deltas).toEqual(["你好，", "论文核心结论如下"]);
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0]?.provider).toBe("claude");
  });

  it("honors an explicit failover list, does not send cancelled work to other providers, and updates defaults live", async () => {
    const seen: string[] = [];
    const controller = new AbortController();
    const router = new ModelRouter({
      env: {},
      config: { defaultProvider: "agy", failoverOrder: [] },
      binaryLocator: (bin) => "/mock/" + bin,
      spawner: async (input) => {
        seen.push(input.command);
        if (input.command.includes("claude")) controller.abort();
        return { stdout: "", stderr: "unavailable", exitCode: 1 };
      },
    });
    await expect(router.generateText({ prompt: "Only agy" })).rejects.toThrow();
    expect(seen).toEqual(["/mock/agy"]);
    router.setConfig({ defaultProvider: "claude", failoverOrder: ["codex", "agy"] });
    await expect(
      router.generateJson({ prompt: "Cancelled request", signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual(["/mock/agy", "/mock/claude"]);
  });

  it("decodes the last SSE fragment without a newline and never retries after a partial response", async () => {
    let fail = false;
    const seen: string[] = [];
    const router = new ModelRouter({
      env: {},
      binaryLocator: () => null,
      config: {
        api: { deepseek: { apiKey: "test" }, openai: { apiKey: "test" } },
        failoverOrder: ["deepseek", "openai"],
      },
      fetchFn: async (url) => {
        seen.push(url);
        return new Response(
          'data: {"choices":[{"delta":{"content":"局部"}}]}\n\n' +
            (fail
              ? 'data: {"error":{"message":"provider failed"}}'
              : 'data: {"choices":[{"delta":{"content":"文本"}}]}'),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const request = { messages: [{ role: "user" as const, content: "Test" }], onDelta: () => {} };
    expect((await router.streamChat(request)).text).toBe("局部文本");
    fail = true;
    await expect(router.streamChat(request)).rejects.toThrow("回答过程中");
    expect(seen).toHaveLength(2);
    expect(seen.every((url) => url.startsWith("https://api.deepseek.com/"))).toBe(true);
  });

  it.each(["agy", "claude", "gemini"] as const)(
    "keeps failed %s output private and uses the selected fallback exactly once",
    async (primary) => {
      const calls: SpawnCliInput[] = [];
      const deltas: string[] = [];
      const router = new ModelRouter({
        config: { defaultProvider: primary, defaultModel: "selected-model", failoverOrder: ["codex"] },
        env: {},
        binaryLocator: (name) => "/mock/" + name,
        spawner: async (input) => {
          calls.push(input);
          if (input.command === "/mock/codex") {
            return { stdout: "第二个服务的回答", stderr: "", exitCode: 0 };
          }
          input.onStdoutChunk?.("Login failed. PRIVATE_NOTES");
          input.onAssistantChunk?.(" \r\n");
          return { stdout: "PRIVATE_NOTES", stderr: "authentication failed", exitCode: 1 };
        },
      });
      const result = await router.streamChat({
        messages: [
          { role: "system", content: "PRIVATE_RULE" },
          { role: "user", content: "PRIVATE_NOTES" },
        ],
        onDelta: (chunk) => deltas.push(chunk),
      });
      expect(calls.map((c) => c.command)).toEqual(["/mock/" + primary, "/mock/codex"]);
      expect(calls[0]?.args).toContain("selected-model");
      expect(calls[1]?.args).toContain("gpt-5.4");
      for (const call of calls) {
        expect(call.args.join(" ")).not.toContain("PRIVATE_");
        expect(call.stdinText).toContain("PRIVATE_NOTES");
        expect(call.stdinText).toContain("PRIVATE_RULE");
      }
      expect(result.provider).toBe("codex");
      expect(result.attempts).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_");
      expect(deltas).toEqual(["第二个服务的回答"]);
    },
  );

  it.each(["claude", "gemini", "codex"] as const)(
    "publishes only the successful final answer from %s",
    async (provider) => {
      const deltas: string[] = [];
      const router = new ModelRouter({
        config: { defaultProvider: provider, failoverOrder: [] },
        env: {},
        binaryLocator: (name) => "/mock/" + name,
        spawner: async (input) => {
          input.onStdoutChunk?.("private preamble");
          expect(input.args.join(" ")).not.toContain("private");
          expect(input.stdinText).toContain("private question");
          return { stdout: "完整回答", stderr: "private stderr", exitCode: 0 };
        },
      });
      const result = await router.streamChat({
        messages: [{ role: "user", content: "private question" }],
        onDelta: (chunk) => deltas.push(chunk),
      });
      expect(result.provider).toBe(provider);
      expect(result.text).toBe("完整回答");
      expect(deltas).toEqual(["完整回答"]);
    },
  );

  it("never mixes a partial assistant response with a fallback, even after leading whitespace", async () => {
    const calls: string[] = [];
    const deltas: string[] = [];
    const router = new ModelRouter({
      config: { defaultProvider: "agy", failoverOrder: ["claude"] },
      env: {},
      binaryLocator: (name) => "/mock/" + name,
      spawner: async (input) => {
        calls.push(input.command);
        input.onAssistantChunk?.("  ");
        input.onAssistantChunk?.("部分回答");
        input.onAssistantChunk?.("\n");
        return { stdout: "PRIVATE_ERROR", stderr: "", exitCode: 1 };
      },
    });
    await expect(router.streamChat({
      messages: [{ role: "user", content: "question" }],
      onDelta: (chunk) => deltas.push(chunk),
    })).rejects.not.toThrow("PRIVATE_ERROR");
    expect(calls).toEqual(["/mock/agy"]);
    expect(deltas.join("")).toBe("  部分回答\n");
  });

  it("keeps an explicit provider selection and never calls a disabled fallback after failure", async () => {
    const calls: string[] = [];
    const router = new ModelRouter({
      config: { defaultProvider: "claude", failoverOrder: [] },
      env: {},
      binaryLocator: (name) => "/mock/" + name,
      spawner: async (input) => {
        calls.push(input.command);
        input.onStdoutChunk?.("untrusted");
        return { stdout: "untrusted", stderr: "", exitCode: 1 };
      },
    });
    const messages = [{ role: "user" as const, content: "test" }];
    await expect(router.streamChat({ messages })).rejects.toThrow();
    await expect(router.streamChat({ messages, provider: "agy", allowFailover: false })).rejects.toThrow();
    expect(calls).toEqual(["/mock/claude", "/mock/agy"]);
  });

  it("does not surface provider credentials, private prompts or unsafe API endpoints", async () => {
    const router = new ModelRouter({
      config: {
        defaultProvider: "agy",
        failoverOrder: [],
        api: {
          openai: { apiKey: "private", baseUrl: "https://example.org/api?token=private" },
        },
      },
      env: {},
      binaryLocator: () => "/mock/agy",
      spawner: async () => ({ exitCode: 1, stdout: "", stderr: "secret prompt and secret token" }),
    });
    const info = router.discoverProviders().find((p) => p.id === "openai")!;
    expect(info.available).toBe(false);
    expect(info.endpoint).toBeUndefined();
    await expect(router.generateText({ prompt: "secret prompt" })).rejects.not.toThrow("secret");
  });
});

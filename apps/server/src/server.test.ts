import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ModelRouter } from "@wagent/model-router";
import { afterEach, describe, expect, it } from "vitest";

import { startWagentHttpServer, type WagentHttpServer } from "./httpServer.ts";
import { createWagentRuntime, type WagentRuntime } from "./runtime.ts";

describe("Wagent Standalone Server & Bidirectional MCP", () => {
  const cleanupDirs: string[] = [];
  let runningServer: WagentHttpServer | null = null;
  let runningRuntime: WagentRuntime | null = null;

  afterEach(async () => {
    if (runningServer) {
      await runningServer.close();
      runningServer = null;
    }
    if (runningRuntime) {
      runningRuntime.close();
      runningRuntime = null;
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports end-to-end bidirectional MCP read/write, Chinese translation access, Intel brief, and REST handoff", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-m1-test-"));
    cleanupDirs.push(tmpDir);

    const mockRouter = new ModelRouter({
      config: { failoverOrder: ["agy"] },
      env: {},
      binaryLocator: (bin) => (bin === "agy" ? "/mock/agy" : null),
      spawner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ result: "核心结论：该论文提出了分层评测方法。" }),
        stderr: "",
      }),
    });

    runningRuntime = createWagentRuntime({
      libraryDir: tmpDir,
      modelRouter: mockRouter,
    });
    runningServer = await startWagentHttpServer(runningRuntime, { host: "127.0.0.1", port: 0 });

    // 1. Verify REST health & providers & handoff dry-run
    const healthRes = await fetch(`${runningServer.baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; service: string };
    expect(health.ok).toBe(true);
    expect(health.service).toBe("wagent-server");

    // 2. Connect real MCP Client over Streamable HTTP
    const client = new Client({ name: "external-harness-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(runningServer.mcpUrl));
    await client.connect(transport);

    const toolsList = await client.listTools();
    const toolNames = toolsList.tools.map((t) => t.name);
    expect(toolNames).toContain("library_search");
    expect(toolNames).toContain("library_read_item");
    expect(toolNames).toContain("library_get_reading_notes");
    expect(toolNames).toContain("library_append_note");
    expect(toolNames).toContain("library_upsert_paragraph_note");
    expect(toolNames).toContain("library_import_markdown");
    expect(toolNames).toContain("library_ask_paper");
    expect(toolNames).toContain("intel_get_brief");
    expect(toolNames).toContain("intel_list_items");

    const callJson = async <T = Record<string, unknown>>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<T> => {
      const res = await client.callTool({ name, arguments: args });
      const textBlock = (res.content as Array<{ type: string; text?: string }>).find(
        (c) => c.type === "text",
      );
      expect(textBlock?.text).toBeTruthy();
      return JSON.parse(textBlock!.text!) as T;
    };

    // 3. External harness writes a paper/markdown note into Wagent
    const imported = await callJson<{ id: string; title: string }>("library_import_markdown", {
      title: "Agent Evaluation Harness Paper",
      body: "## Abstract\n\nAutonomous agents need reproducible benchmarks.",
      tags: ["paper", "eval"],
    });
    expect(imported.id).toBeTruthy();

    // 4. Write paragraph-level Chinese translation + DeepRead note via MCP
    await callJson("library_upsert_paragraph_note", {
      entryId: imported.id,
      physicalPage: 1,
      anchor: "p1",
      quote: "Autonomous agents need reproducible benchmarks.",
      note: "重点关注可复现性设计",
      highlighted: true,
      translation: "自主智能体需要可复现的基准测试。",
    });

    // 5. Append idempotent note from external harness
    const appended1 = await callJson<{ deduplicated: boolean }>("library_append_note", {
      id: imported.id,
      idempotencyKey: "repro-run-1",
      text: "已在本地 T3 Code 中复现核心实验，准确率 92.4%。",
    });
    expect(appended1.deduplicated).toBe(false);
    const appended2 = await callJson<{ deduplicated: boolean }>("library_append_note", {
      id: imported.id,
      idempotencyKey: "repro-run-1",
      text: "已在本地 T3 Code 中复现核心实验，准确率 92.4%。",
    });
    expect(appended2.deduplicated).toBe(true);

    // 6. External harness searches & reads back original + Chinese translation + notes
    const searched = await callJson<{ items: Array<{ id: string }> }>("library_search", {
      query: "reproducible benchmarks",
    });
    expect(searched.items.some((it) => it.id === imported.id)).toBe(true);

    const readItem = await callJson<{
      title: string;
      note: string;
      translatedParagraphCount: number;
      translatedParagraphs: Array<{ translation: string }>;
    }>("library_read_item", { id: imported.id, includeTranslations: true });
    expect(readItem.title).toBe("Agent Evaluation Harness Paper");
    expect(readItem.note).toContain("92.4%");
    expect(readItem.translatedParagraphCount).toBe(1);
    expect(readItem.translatedParagraphs[0]?.translation).toBe("自主智能体需要可复现的基准测试。");

    const notes = await callJson<{ items: Array<{ note?: string }> }>("library_get_reading_notes", {
      id: imported.id,
    });
    expect(notes.items.some((n) => n.note?.includes("重点关注可复现性设计"))).toBe(true);

    // 7. Grounded paper Q&A via Wagent's lightweight BYOS ModelRouter
    const qa = await callJson<{ provider: string; answer: string }>("library_ask_paper", {
      entryId: imported.id,
      question: "这篇论文的核心结论是什么？",
    });
    expect(qa.provider).toBe("agy");
    expect(qa.answer).toContain("分层评测方法");

    // 8. Timely Intel MCP read works cleanly
    const brief = await callJson<{ profileRevision: number }>("intel_get_brief", {});
    expect(brief.profileRevision).toBeGreaterThanOrEqual(1);

    // 9. Coding handoff dry-run works for both T3 Code and Orca
    const handoffRes = await fetch(`${runningServer.baseUrl}/api/handoff/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: "orca",
        title: "复现评测框架",
        prompt: "请读取该论文并实现评测脚本",
        entryId: imported.id,
        dryRun: true,
      }),
    });
    const handoff = (await handoffRes.json()) as { fullPrompt: string; target: string };
    expect(handoff.target).toBe("orca");
    expect(handoff.fullPrompt).toContain(imported.id);
    expect(handoff.fullPrompt).toContain("library_read_item");

    await client.close();
  });
});

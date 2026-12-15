import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ModelRouter } from "@wagent/model-router";
import { openLibraryDatabase } from "@wagent/research-library/server";
import { afterEach, describe, expect, it } from "vitest";

import { startWagentHttpServer, type WagentHttpServer } from "./httpServer.ts";
import { createWagentRuntime, type WagentRuntime } from "./runtime.ts";
import { VpsSyncEngine } from "./sync/vpsSyncEngine.ts";

describe("M2 Engines: Intel Director, DeepRead Pre-translation & Streaming Q&A, VPS Sync", () => {
  const tmpDirs: string[] = [];
  let server: WagentHttpServer | null = null;
  let runtime: WagentRuntime | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    if (runtime) {
      runtime.close();
      runtime = null;
    }
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("runs DeepRead pre-translation with glossary, manual edit, SSE streaming Q&A, and live Intel Director patching", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-m2-test-"));
    tmpDirs.push(dir);

    const mockRouter = new ModelRouter({
      config: { failoverOrder: ["agy"] },
      env: {},
      binaryLocator: (bin) => (bin === "agy" ? "/mock/agy" : null),
      spawner: async (input) => {
        const prompt = `${input.args.join("\n")}\n${input.stdinText ?? ""}`;
        if (prompt.includes("Intel Director")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: JSON.stringify({
                reply: "已新增 AI4Science 方向并提高权重。",
                patch: {
                  summary: "新增 AI4Science 关注领域",
                  addFocus: [{ id: "ai4science", label: "AI4Science", weight: 1.5 }],
                },
              }),
            }),
            stderr: "",
          };
        }
        if (prompt.includes("skim5")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: JSON.stringify({
                skim5: {
                  problem: "长程智能体任务中编排框架易退化。",
                  method: "提出多域稳定性评测协议。",
                  findings: "显式记忆与工具隔离显著降低失败率。",
                  evidence: "跨 4 个基准成功率提升 18%。",
                  limitations: "尚未覆盖多模态视频流。",
                },
                quiz5: [
                  {
                    question: "本文主要解决什么问题？",
                    answer: "解决长程推理中编排框架稳定性难以量化的问题。",
                    physicalPage: 1,
                    quote: "We evaluate the stability of the agent Harness",
                  },
                ],
              }),
            }),
            stderr: "",
          };
        }
        if (prompt.includes('"cards"')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: JSON.stringify({
                cards: [
                  {
                    idx: 0,
                    role: "contribution",
                    importance: 3,
                    summary: "提出跨多域的长程智能体编排框架稳定性评测。",
                    points: ["聚焦长程推理稳定性", "覆盖多领域基准"],
                    explanation: "这一段点明全文核心贡献，后续实验均围绕此基准展开。",
                    translation: "AI 新译文不应覆盖用户手改译文。",
                  },
                ],
              }),
            }),
            stderr: "",
          };
        }
        if (prompt.includes("translations")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: JSON.stringify({
                translations: [
                  {
                    idx: 0,
                    translation: "我们在长程推理任务上评估了编排框架的稳定性。",
                  },
                ],
              }),
            }),
            stderr: "",
          };
        }
        // Streaming Q&A
        input.onAssistantChunk?.("该论文的核心贡献是");
        input.onAssistantChunk?.("提出可复现的编排评测基准。");
        return {
          exitCode: 0,
          stdout: "该论文的核心贡献是提出可复现的编排评测基准。",
          stderr: "",
        };
      },
    });

    runtime = createWagentRuntime({
      libraryDir: dir,
      vpsConfigPath: path.join(dir, "vps-sync.json"),
      modelRouter: mockRouter,
    });
    server = await startWagentHttpServer(runtime, { host: "127.0.0.1", port: 0, webDistDir: null });

    // 1. Live Intel Director adjusts focus topics without rebuild
    const dirRes = await fetch(`${server.baseUrl}/api/intel/director`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "重点增加 AI4Science 方向", autoApply: true }),
    });
    expect(dirRes.status).toBe(200);
    // Even old clients setting autoApply=true cannot authorize a generated patch.
    const dirJson = (await dirRes.json()) as {
      appliedRevision: number | null;
      assistantMessage: { id: string; proposedPatch: unknown };
    };
    expect(dirJson.appliedRevision).toBeNull();
    expect(runtime.db.getIntelProfile().revision).toBe(1);
    const applied = await fetch(`${server.baseUrl}/api/intel/profile/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: 1,
        messageId: dirJson.assistantMessage.id,
        patch: dirJson.assistantMessage.proposedPatch,
      }),
    });
    expect(applied.ok).toBe(true);

    const boot = (await (await fetch(`${server.baseUrl}/api/intel/bootstrap`)).json()) as {
      profile: { currentFocus: Array<{ id: string }> };
    };
    expect(boot.profile.currentFocus.some((f) => f.id === "ai4science")).toBe(true);

    // 2. Save glossary + import English paper + pre-translate
    await fetch(`${server.baseUrl}/api/reading/glossary`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ terms: [{ source: "Harness", target: "编排框架" }] }),
    });

    const impRes = await fetch(`${server.baseUrl}/api/library/import-markdown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Harness Stability Study",
        body: "## 1. Introduction\n\nWe evaluate the stability of the agent Harness on long-horizon reasoning benchmarks across multiple domains.",
      }),
    });
    const impJson = (await impRes.json()) as { entry: { id: string } };
    const entryId = impJson.entry.id;

    const preRes = await fetch(`${server.baseUrl}/api/library/entries/${entryId}/pretranslate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(preRes.status).toBe(200);
    const preJson = (await preRes.json()) as { translatedCount: number };
    expect(preJson.translatedCount).toBe(1);

    const view = (await (await fetch(`${server.baseUrl}/api/library/entries/${entryId}/view`)).json()) as {
      paragraphs: Array<{ kind: string; translation: string; anchor: string; original: string }>;
      glossary: Array<{ source: string; target: string }>;
    };
    const para = view.paragraphs.find((p) => p.kind === "paragraph");
    expect(para?.translation).toContain("编排框架");
    expect(view.glossary).toHaveLength(1);

    // 3. Manual translation edit persists with edited=true
    await fetch(`${server.baseUrl}/api/library/entries/${entryId}/paragraph`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        physicalPage: 1,
        anchor: para!.anchor,
        quote: para!.original,
        translation: "手工润色：我们系统评估了智能体编排框架在长程推理中的稳定性。",
        note: "关键实验结论",
      }),
    });
    const editedView = (await (await fetch(`${server.baseUrl}/api/library/entries/${entryId}/view`)).json()) as {
      paragraphs: Array<{ kind: string; translation: string; edited: boolean; note: string }>;
    };
    const editedPara = editedView.paragraphs.find((p) => p.kind === "paragraph");
    expect(editedPara?.edited).toBe(true);
    expect(editedPara?.translation).toContain("手工润色");
    expect(editedPara?.note).toBe("关键实验结论");

    // 4. DeepRead AI analysis generates skim5, quiz5, colored margin cards, while preserving manual translation
    const drRes = await fetch(`${server.baseUrl}/api/library/entries/${entryId}/deepread`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(drRes.status).toBe(200);
    const drView = (await (await fetch(`${server.baseUrl}/api/library/entries/${entryId}/view`)).json()) as {
      insights: { skim5: { problem: string } | null; quiz5: Array<{ question: string }> };
      paragraphs: Array<{ kind: string; role: string; importance: number; summary: string; translation: string; edited: boolean }>;
    };
    expect(drView.insights.skim5?.problem).toContain("编排框架");
    expect(drView.insights.quiz5).toHaveLength(1);
    const analyzedPara = drView.paragraphs.find((p) => p.kind === "paragraph");
    expect(analyzedPara?.role).toBe("contribution");
    expect(analyzedPara?.importance).toBe(3);
    expect(analyzedPara?.summary).toContain("长程智能体");
    expect(analyzedPara?.translation).toContain("手工润色");
    expect(analyzedPara?.edited).toBe(true);

    // 5. Streaming SSE Q&A works
    const askRes = await fetch(`${server.baseUrl}/api/library/entries/${entryId}/ask-stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "核心贡献是什么？" }),
    });
    expect(askRes.status).toBe(200);
    const sseBody = await askRes.text();
    expect(sseBody).toContain("event: delta");
    expect(sseBody).toContain("可复现的编排评测基准");
    expect(sseBody).toContain("event: done");
  });

  it("pushes bilingual bundles, approves mobile pairing codes, and pulls mobile Torto notes via VPS sync", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-m2-vps-"));
    tmpDirs.push(dir);
    const db = openLibraryDatabase({ dbPath: path.join(dir, "library.sqlite") });
    const entry = db.saveEntry({
      kind: "web",
      title: "Bilingual Paper",
      url: "https://arxiv.org/abs/2612.11111",
      body: "## Intro\n\nAutonomous agents benefit from structured memory graphs.",
      tags: ["paper"],
    });
    db.upsertReadingParagraph({
      entryId: entry.id,
      physicalPage: 1,
      anchor: "p1",
      quote: "Autonomous agents benefit from structured memory graphs.",
      analysisJson: JSON.stringify({ translation: "自主智能体受益于结构化记忆图谱。", edited: false }),
    });

    const pushedBundles: unknown[] = [];
    const vps = new VpsSyncEngine({
      db,
      configPath: path.join(dir, "vps-sync.json"),
      fetchFn: async (url, init) => {
        const u = new URL(url);
        const apiPath = u.pathname.replace(/^\/zhaoxi/u, "");
        if (apiPath === "/api/v1/health") {
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        }
        if (apiPath === "/api/v1/devices/me") {
          return new Response(JSON.stringify({ role: "desktop" }), { status: 200 });
        }
        if (apiPath === "/api/v1/devices") {
          return new Response(
            JSON.stringify([
              { id: "dev_mob", name: "vivo Torto", code: "123456", status: "pending", role: "mobile" },
            ]),
            { status: 200 },
          );
        }
        if (apiPath === "/api/v1/devices/dev_mob/decide") {
          return new Response(
            JSON.stringify({ id: "dev_mob", name: "vivo Torto", code: "", status: "active", role: "mobile" }),
            { status: 200 },
          );
        }
        if (apiPath === "/api/v1/hub/bilingual" && u.searchParams.has("key")) {
          return Response.json({ status: 404, code: "not_found" }, { status: 404 });
        }
        if (apiPath === "/api/v1/hub/mac/sync-bilingual") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { bundles?: unknown[] };
          pushedBundles.push(...(body.bundles ?? []));
          return new Response(JSON.stringify({ synced_count: pushedBundles.length }), { status: 200 });
        }
        if (apiPath === "/api/v1/sources") {
          return new Response(
            JSON.stringify([{ id: "src_1", title: "Reinforcement Learning Book", view: "epub" }]),
            { status: 200 },
          );
        }
        if (apiPath === "/api/v1/sources/src_1/annotations") {
          return new Response(
            JSON.stringify([{ id: "ann_1", quote: "Bellman equation", note: "手机端标注重点", updated_at: "2026-12-10" }]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
      },
    });

    vps.updateConfig({
      enabled: true,
      vpsUrl: "https://sync.example.test/zhaoxi",
      deviceToken: "desktop-tok",
      workerId: "mac-standalone",
      syncMode: "push_and_pull",
    });

    const tested = await vps.testConnection();
    expect(tested.ok).toBe(true);
    expect(tested.deviceRole).toBe("desktop");

    const devices = await vps.listDevices();
    expect(devices[0]?.code).toBe("123456");
    const approved = await vps.manageDevice({ deviceId: "dev_mob", action: "approve", role: "mobile" });
    expect(approved.status).toBe("active");

    const run = await vps.syncNow();
    expect(run.ok).toBe(true);
    expect(run.bilingualPushed).toBe(1);
    expect(run.libraryPulled).toBe(1);
    expect(run.notesPulled).toBe(1);
    expect(pushedBundles).toHaveLength(1);

    db.close();
  });
});

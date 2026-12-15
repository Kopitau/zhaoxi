import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createWagentMcpServer } from "./createWagentMcpServer.ts";
import { mcpAccess, saveMcpAccess } from "./access.ts";
import { createWagentRuntime } from "../runtime.ts";
import { startWagentHttpServer } from "../httpServer.ts";

it("enforces channel isolation, rechecks permissions on connected clients and restricts external model choices", async () => {
  const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-permissions-"));
  const calls = vi.fn(async () => ({ exitCode: 0, stdout: '{"result":"未授权调用"}', stderr: "" }));
  const runtime = createWagentRuntime({
    libraryDir,
    modelRouterOptions: {
      config: { defaultProvider: "agy", failoverOrder: [] },
      env: {},
      binaryLocator: (name) => "/mock/" + name,
      spawner: calls,
    },
  });
  const server = await startWagentHttpServer(runtime, { port: 0, webDistDir: null });
  const client = new Client({ name: "policy-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = createWagentMcpServer(runtime, "stdio");
  try {
    await mcp.connect(a);
    await client.connect(b);
    const entry = runtime.db.saveEntry({ kind: "note", title: "本机测试", body: "Local sample." });
    const ask = (args: object) =>
      client.callTool({
        name: "library_ask_paper",
        arguments: { entryId: entry.id, question: "Explain?", ...args },
      });
    expect((await ask({ provider: "claude" })).isError).toBe(true);
    expect((await ask({ provider: "agy", model: "not-configured" })).isError).toBe(true);
    const update = (body: unknown) =>
      fetch(server.baseUrl + "/api/preferences/mcp", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const strict = { http: "off", stdio: "read", models: false };
    expect((await update(strict)).status).toBe(200);
    expect((await fetch(server.baseUrl + "/mcp")).status).toBe(403);
    expect(
      (await client.callTool({ name: "library_read_item", arguments: { id: entry.id } })).isError,
    ).not.toBe(true);
    const write = (pretranslate: boolean) =>
      client.callTool({
        name: "library_import_markdown",
        arguments: { title: "entry", body: "Text", pretranslate },
      });
    expect((await write(false)).isError).toBe(true);
    expect((await ask({})).isError).toBe(true);
    expect((await update({ ...strict, models: "true" })).status).toBe(400);
    expect(mcpAccess(runtime.db)).toEqual(strict);
    saveMcpAccess(runtime.db, { ...strict, stdio: "write" });
    expect((await write(true)).isError).toBe(true);
    expect(runtime.db.listEntries().total).toBe(1);
    expect(calls).not.toHaveBeenCalled();
    expect((await write(false)).isError).not.toBe(true);
    runtime.db.setReadingPreference("local:mcpAccess", "{bad");
    expect(mcpAccess(runtime.db)).toEqual({ http: "off", stdio: "off", models: false });
    expect((await client.callTool({ name: "library_search", arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
    await mcp.close();
    await server.close();
    runtime.close();
    fs.rmSync(libraryDir, { recursive: true, force: true });
  }
});

it("rechecks live policy after asynchronous imports and before a second model attempt", async () => {
  const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-permissions-"));
  const revoke = () => saveMcpAccess(runtime.db, { http: "off", stdio: "read", models: false });
  const calls = vi.fn(async () => {
    revoke();
    return { exitCode: 1, stdout: "", stderr: "test provider unavailable" };
  });
  const runtime = createWagentRuntime({
    libraryDir,
    modelRouterOptions: {
      config: { defaultProvider: "agy", failoverOrder: ["claude"] },
      env: {},
      binaryLocator: (name) => "/mock/" + name,
      spawner: calls,
    },
  });
  const client = new Client({ name: "revocation-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = createWagentMcpServer(runtime, "stdio");
  try {
    await mcp.connect(a);
    await client.connect(b);
    const entry = runtime.db.saveEntry({
      kind: "note",
      title: "来源",
      body: "Personal reading material for testing.",
    });
    const enqueue = vi.spyOn(runtime.reading, "requestPretranslation");
    vi.spyOn(runtime.reading, "saveUrl").mockImplementation(async (input) => {
      revoke();
      expect(() => input.authorizeWrite?.()).toThrow(/只读|仅允许读取/);
      return { entry, deduplicated: true };
    });
    const result = await client.callTool({
      name: "library_save_url",
      arguments: { url: "https://example.invalid", pretranslate: true },
    });
    expect(result.isError).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    saveMcpAccess(runtime.db, { http: "off", stdio: "write", models: true });
    expect(
      (
        await client.callTool({
          name: "library_ask_paper",
          arguments: { entryId: entry.id, question: "What?" },
        })
      ).isError,
    ).toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
    await mcp.close();
    runtime.close();
    fs.rmSync(libraryDir, { recursive: true, force: true });
  }
});

it("refreshes the configured service on a long-lived connection and rechecks queued requests after restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zx-permissions-"));
  const calls = vi.fn(async () => ({ exitCode: 0, stdout: '{"result":"test model"}', stderr: "" }));
  const open = () =>
    createWagentRuntime({
      libraryDir: dir,
      modelRouterOptions: {
        env: {},
        binaryLocator: (name) => "/mock/" + name,
        spawner: calls,
      },
    });
  const setDefault = (defaultProvider: string) =>
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ modelRouter: { defaultProvider, failoverOrder: [] } }),
    );
  setDefault("agy");
  const assistant = open();
  let desktop = open();
  const client = new Client({ name: "connected-stdio", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = createWagentMcpServer(assistant, "stdio");
  try {
    await mcp.connect(a);
    await client.connect(b);
    const paper = assistant.db.saveEntry({
      kind: "note",
      title: "资料",
      body: "This paper discusses grounded text generation.",
    });
    setDefault("claude");
    const ask = (provider: string) =>
      client.callTool({
        name: "library_ask_paper",
        arguments: { entryId: paper.id, question: "What is the main claim?", provider },
      });
    expect((await ask("agy")).isError).toBe(true);
    expect(calls).not.toHaveBeenCalled();
    expect((await ask("claude")).isError).not.toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockClear();
    desktop.updateJobs({ paused: true });
    const imported = await client.callTool({
      name: "library_import_markdown",
      arguments: {
        title: "新资料",
        body: "An unpublished research report requiring a translation.",
        pretranslate: true,
      },
    });
    expect(imported.isError).not.toBe(true);
    expect(desktop.db.jobs.restore("entry")[0]?.mcp_channel).toBe("stdio");
    desktop.close();
    desktop = open();
    desktop.startBackgroundWork();
    expect(desktop.reading.getBackgroundStatus().queued).toBe(1);
    saveMcpAccess(desktop.db, { http: "write", stdio: "read", models: true });
    desktop.updateJobs({ paused: false });
    await vi.waitFor(() => expect(desktop.reading.getBackgroundStatus().failed).toBe(1));
    expect(calls).not.toHaveBeenCalled();
    expect(desktop.reading.getBackgroundStatus().lastError).toContain("模型调用权限");
  } finally {
    await client.close();
    await mcp.close();
    assistant.close();
    desktop.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

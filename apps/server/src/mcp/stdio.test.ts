import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";
import { ModelRouter, type CliSpawner } from "@wagent/model-router";
import { createWagentRuntime } from "../runtime.ts";
import { startWagentHttpServer } from "../httpServer.ts";
import { openLibraryDatabase } from "@wagent/research-library/server";

function stdioTransport(libraryDir: string) {
  fs.writeFileSync(path.join(libraryDir, "config.json"), JSON.stringify({ failoverOrder: [] }));
  return new StdioClientTransport({
    command: process.execPath,
    args: [
      "--import",
      createRequire(import.meta.url).resolve("tsx"),
      fileURLToPath(new URL("./stdio.ts", import.meta.url)),
    ],
    env: { WAGENT_LIBRARY_DIR: libraryDir, WAGENT_HOME: libraryDir, PATH: process.env.PATH ?? "" },
  });
}

function callTool(client: Client) {
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{ text: string }>;
    return JSON.parse(content[0]!.text);
  };
}

describe("Wagent stdio MCP client", () => {
  it("reads original and translated tails via cursors and safely shares writes with the running desktop database", async () => {
    const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-stdio-"));
    const db = openLibraryDatabase({ dbPath: path.join(libraryDir, "library.sqlite") });
    const client = new Client({ name: "local-reader-test", version: "1" });
    const transport = stdioTransport(libraryDir);
    const call = callTool(client);
    try {
      await client.connect(transport);
      const body = "An isolated test document. ".repeat(61) + "Last sentence.";
      const input = { title: "Markdown", body, idempotencyKey: "import-1" };
      const { id } = await call("library_import_markdown", input);
      expect((await call("library_import_markdown", input)).id).toBe(id);
      expect(db.listEntries().total).toBe(1);
      const conflict = await client.callTool({
        name: "library_import_markdown",
        arguments: { ...input, body: "Different" },
      });
      expect(conflict.isError).toBe(true);
      const { paragraphs } = await call("library_list_paragraphs", { id, limit: 1 });
      const { anchor, physicalPage, original } = paragraphs[0];
      db.upsertReadingParagraph({
        entryId: id,
        physicalPage,
        anchor,
        quote: original,
        analysisJson: JSON.stringify({ summary: "既有讲解", role: "method" }),
      });
      const translation = "可逐页取回的中文译文。".repeat(39);
      await call("library_upsert_paragraph_note", {
        entryId: id,
        physicalPage,
        anchor,
        translation,
        note: "人工批注",
      });
      const saved = db.getReadingState(id).paragraphs[0]!;
      expect(saved.quote).toBe(original);
      expect(JSON.parse(saved.analysisJson!)).toMatchObject({
        translation,
        edited: true,
        summary: "既有讲解",
        role: "method",
      });
      let cursor: number | null = 0;
      let translationCursor: number | null = 0;
      let text = "";
      let zh = "";
      for (let i = 0; i < 32 && (cursor !== null || translationCursor !== null); i++) {
        const chunk = await call("library_read_item", {
          id,
          cursor: cursor ?? 0,
          translationCursor: translationCursor ?? 0,
          maxChars: 256,
          includeTranslations: translationCursor !== null,
        });
        if (cursor !== null) {
          text += chunk.body;
          cursor = chunk.nextCursor;
        }
        if (translationCursor !== null) {
          zh += chunk.translatedParagraphs.map((p: { translation: string }) => p.translation).join("");
          translationCursor = chunk.nextTranslationCursor;
        }
      }
      expect(text).toBe(body);
      expect(zh).toBe(translation);
      const note = { id, text: "Experiment result", idempotencyKey: "append-1" };
      expect((await call("library_append_note", note)).deduplicated).toBe(false);
      expect((await call("library_append_note", note)).deduplicated).toBe(true);
      expect(db.getEntry(id)?.note).toBe("Experiment result");
      const listing = await call("library_search", { query: "Markdown" });
      expect(listing.items[0]).toMatchObject({
        id,
        hasLocalPdf: false,
        annotationCount: 2,
        lastReadPage: null,
        lastReadAt: null,
        readingProgress: null,
      });
      expect(JSON.stringify(listing)).not.toContain(libraryDir);
      expect(
        (
          await client.callTool({
            name: "library_append_note",
            arguments: { ...note, text: "Something else" },
          })
        ).isError,
      ).toBe(true);
    } finally {
      await client.close();
      db.close();
      fs.rmSync(libraryDir, { recursive: true, force: true });
    }
  });

  it("only queues explicit translation, leaving a durable unowned request even after the stdio client exits", async () => {
    const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-stdio-defer-"));
    const stdio = new Client({ name: "queue-before-startup", version: "1" });
    const tool = callTool(stdio);
    const spawner = vi.fn<CliSpawner>(async () => ({
      stdout: '{"translations":[{"idx":0,"translation":"测试复原的译文"}]}',
      stderr: "",
      exitCode: 0,
    }));
    const desktop = createWagentRuntime({
      libraryDir,
      modelRouter: new ModelRouter({
        config: { failoverOrder: ["agy"] },
        env: {},
        binaryLocator: (b) => (b === "agy" ? "/test/agy" : null),
        spawner,
      }),
    });
    try {
      await stdio.connect(stdioTransport(libraryDir));
      const source = {
        title: "Source",
        body: "A test sentence for a future translation.",
        url: "https://example.org/already-imported",
      };
      const { id } = await tool("library_import_markdown", source);
      await tool("library_save_url", { url: source.url, pretranslate: false });
      expect(desktop.db.jobs.restore("entry")).toHaveLength(0);
      const invalid = await stdio.callTool({
        name: "library_save_url",
        arguments: { url: source.url, pretranslate: "true" },
      });
      expect(invalid.isError).toBe(true);
      expect(desktop.db.jobs.restore("entry")).toHaveLength(0);
      expect(await tool("library_save_url", { url: source.url, pretranslate: true })).toMatchObject({
        deduplicated: true,
        pretranslation: "queued",
      });
      expect(desktop.db.jobs.restore("entry")).toMatchObject([
        { target_id: id, owner: null, pid: null, state: "pending" },
      ]);
      await stdio.close();
      desktop.updateJobs({ paused: true });
      desktop.startBackgroundWork();
      expect(desktop.reading.getBackgroundStatus().queued).toBe(1);
      expect(spawner).not.toHaveBeenCalled();
      desktop.updateJobs({ paused: false });
      await vi.waitFor(() => expect(desktop.reading.getBackgroundStatus().completed).toBe(1));
      expect(desktop.reading.getDocumentView(id)?.translatedCount).toBe(1);
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(desktop.db.jobs.restore("entry")).toHaveLength(0);
    } finally {
      await stdio.close();
      desktop.close();
      fs.rmSync(libraryDir, { recursive: true, force: true });
    }
  });

  it("lets exactly one running desktop translate a stdio import, even with simultaneous HTTP retries and annotations", async () => {
    const libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "wagent-stdio-running-"));
    const stdio = new Client({ name: "rolling-import", version: "1" });
    const http = new Client({ name: "rolling-preview", version: "1" });
    const importTool = callTool(stdio);
    const httpTool = callTool(http);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spawner = vi.fn<CliSpawner>(async () => {
      await gate;
      return { stdout: '{"translations":[{"idx":0,"translation":"中文译文"}]}', stderr: "", exitCode: 0 };
    });
    const desktopOptions = {
      libraryDir,
      modelRouter: new ModelRouter({
        config: { failoverOrder: ["agy"] },
        env: {},
        binaryLocator: (b) => (b === "agy" ? "/test/agy" : null),
        spawner,
      }),
    };
    const first = createWagentRuntime(desktopOptions);
    const second = createWagentRuntime(desktopOptions);
    const server = await startWagentHttpServer(first, { host: "127.0.0.1", port: 0 });
    try {
      await stdio.connect(stdioTransport(libraryDir));
      await http.connect(new StreamableHTTPClientTransport(new URL(server.mcpUrl)));
      first.startBackgroundWork();
      second.startBackgroundWork();
      const input = {
        title: "Shared paper",
        body: "The running desktop should translate this paragraph once.",
        idempotencyKey: "rolling-import",
        pretranslate: true,
      };
      const saved = await importTool("library_import_markdown", input);
      expect(saved.pretranslation).toBe("queued");
      await vi.waitFor(() => expect(spawner).toHaveBeenCalledTimes(1), { timeout: 4_000 });
      const { paragraphs } = await httpTool("library_list_paragraphs", { id: saved.id });
      const { anchor, physicalPage } = paragraphs[0];
      await Promise.all([
        importTool("library_upsert_paragraph_note", {
          entryId: saved.id,
          anchor,
          physicalPage,
          note: "保留我的批注",
          quote: input.body,
        }),
        httpTool("library_import_markdown", input),
        httpTool("library_list_paragraphs", { id: saved.id }),
      ]);
      expect(first.db.jobs.restore("entry")).toHaveLength(1);
      expect(spawner).toHaveBeenCalledTimes(1);
      release();
      await vi.waitFor(() => expect(first.db.jobs.restore("entry")).toHaveLength(0));
      const { paragraphs: translated } = await importTool("library_list_paragraphs", { id: saved.id });
      expect(translated).toMatchObject([{ translation: "中文译文", note: "保留我的批注" }]);
      expect(await httpTool("library_import_markdown", input)).toMatchObject({
        id: saved.id,
        pretranslation: "complete",
      });
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(first.db.listEntries().total).toBe(1);
    } finally {
      release();
      await stdio.close();
      await http.close();
      await server.close();
      first.close();
      second.close();
      fs.rmSync(libraryDir, { recursive: true, force: true });
    }
  }, 10_000);
});

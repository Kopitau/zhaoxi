import type { ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { WagentRuntime } from "../runtime.ts";
import { knowledge, searchSchema, askSchema, choiceSchema } from "./knowledge.ts";
import { exportFiles, writeExport } from "./export.ts";

const id = z.string().min(1).max(160);

export async function knowledgeRoute(
  runtime: WagentRuntime,
  pathName: string,
  body: unknown,
  res: ServerResponse,
  send: (res: ServerResponse, status: number, data: unknown) => void,
) {
  const index = knowledge(runtime);
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  switch (pathName) {
    case "/api/knowledge/search":
      send(res, 200, await index.search(searchSchema.parse(body), controller.signal));
      break;
    case "/api/knowledge/ask":
      send(res, 200, await index.ask(askSchema.parse(body), controller.signal));
      break;
    case "/api/knowledge/reference": {
      const input = z.object({ noteId: id, ordinal: z.number().int().positive() }).strict().parse(body);
      const source = runtime.db.resources.references(input.noteId).find((r) => r.ordinal === input.ordinal);
      if (!source) {
        send(res, 404, { error: "引用资料已从书库移除。" });
        break;
      }
      await runtime.reading.ensureGeometricPdfPages(source.id);
      const moved =
        source.revision !== source.currentRevision ||
        (source.key
          ? !index.hasPassage(source.id, source.key)
          : Boolean(
              source.anchor &&
                !runtime.reading
                  .getDocumentView(source.id)
                  ?.paragraphs.some((p) => p.physicalPage === source.page && p.anchor === source.anchor),
            ));
      send(res, 200, { ...source, moved });
      break;
    }
    case "/api/knowledge/locate": {
      const hit = index.choices({ query: "", question: "", choices: [choiceSchema.parse(body)] })[0]!;
      send(res, 200, { entryId: hit.entryId, page: hit.page, anchor: hit.anchor, seconds: hit.seconds });
      break;
    }
    case "/api/knowledge/note": {
      const input = z
        .object({
          title: z.string().trim().min(1).max(300),
          body: z.string().trim().min(1).max(220000),
          choices: z.array(choiceSchema).max(10).default([]),
        })
        .strict()
        .parse(body);
      const rows = index.choices({ query: "", question: "", choices: input.choices });
      const references = rows.map((p) => ({
        id: p.entryId,
        key: p.key,
        page: p.page,
        anchor: p.anchor,
        seconds: p.seconds,
        revision: runtime.db.getEntry(p.entryId)!.revision,
      }));
      const origins = rows.map((p, i) => {
        const location =
          p.seconds === undefined
            ? "第 " + p.page + (p.kind === "epub" ? " 节" : " 页")
            : [Math.floor(p.seconds / 3600), Math.floor(p.seconds / 60) % 60, Math.floor(p.seconds) % 60]
                .map((n) => String(n).padStart(2, "0"))
                .join(":");
        return (
          "- [" +
          (i + 1) +
          " · " +
          p.title.replace(/[\\\[\]\r\n]/gu, " ") +
          " · " +
          location +
          "](#source-" +
          (i + 1) +
          ")"
        );
      });
      const text = input.body + (origins.length ? "\n\n## 引用资料\n\n" + origins.join("\n") : "");
      const entry = runtime.db.saveWithResources(
        { title: input.title, kind: "note", body: text, tags: ["知识笔记", "markdown"] },
        { assets: [], references },
      );
      send(res, 201, { entryId: entry.id });
      break;
    }
    case "/api/knowledge/link": {
      const input = z
        .object({ leftId: id, rightId: id, note: z.string().trim().max(2000).nullable() })
        .strict()
        .parse(body);
      runtime.db.resources.link(input.leftId, input.rightId, input.note);
      send(res, 200, { links: runtime.db.resources.links() });
      break;
    }
    case "/api/knowledge/export": {
      const input = z
        .object({
          entries: z.array(id).min(1).max(100),
          format: z.enum(["markdown", "obsidian"]),
          attachments: z.boolean(),
          saveToDownloads: z.boolean().default(false),
        })
        .strict()
        .parse(body);
      const zip = input.format === "obsidian";
      for (const entryId of new Set(input.entries)) {
        controller.signal.throwIfAborted();
        await runtime.reading.ensureGeometricPdfPages(entryId);
      }
      const files = exportFiles(runtime, input.entries, zip && input.attachments, zip);
      const name =
        "zhaoxi-" +
        new Date().toISOString().slice(0, 10) +
        "-" +
        randomUUID().slice(0, 8) +
        (zip ? ".zip" : ".md");
      if (input.saveToDownloads && process.env.WAGENT_DESKTOP === "1") {
        const directory = path.join(os.homedir(), "Downloads");
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const dest = path.join(directory, name);
        const handle = await fs.promises.open(dest, "wx", 0o600);
        const out = handle.createWriteStream();
        out.on("error", () => {});
        try {
          await writeExport(files, zip, out);
        } catch (e) {
          out.destroy();
          await fs.promises.rm(dest, { force: true });
          throw e;
        }
        send(res, 200, { saved: dest });
      } else {
        res.setHeader("content-type", zip ? "application/zip" : "text/markdown; charset=utf-8");
        res.setHeader("content-disposition", 'attachment; filename="' + name + '"');
        res.setHeader("cache-control", "no-store");
        try {
          await writeExport(files, zip, res);
        } catch {
          res.destroy();
        }
      }
      break;
    }
    default:
      send(res, 404, { error: "没有这项知识库操作。" });
  }
}

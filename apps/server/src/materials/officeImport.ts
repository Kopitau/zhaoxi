import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { LibraryValidationError } from "@wagent/research-library";
import type { extractOffice } from "./office.ts";

type OfficeResult = Awaited<ReturnType<typeof extractOffice>>;
export async function importOffice(file: string, ext: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const built = new URL("./office-worker.mjs", import.meta.url);
  const worker = new Worker(fs.existsSync(built) ? built : new URL("./office-worker.ts", import.meta.url), {
    workerData: { file, ext },
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 320, maxYoungGenerationSizeMb: 48 },
  });
  return new Promise<OfficeResult>((resolve, reject) => {
    let finished = false;
    const fail = (message: string) => finish(new LibraryValidationError("file", message));
    const cancel = () => fail("已取消文件导入。");
    const timer = setTimeout(() => fail("Office 文档解析超时，请拆分文档或另存为新格式。"), 30000);
    function finish(result: OfficeResult | Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (result instanceof Error) reject(result);
      else resolve(result);
      void worker.terminate().catch(() => {});
    }
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", ({ result, error }: { result?: OfficeResult; error?: string }) => {
      if (result) finish(result);
      else fail(error?.slice(0, 300) ?? "文件格式不受支持。");
    });
    worker.once("error", () => fail("Office 文档解析失败，可能过大、加密或已损坏。"));
    worker.once("exit", () => fail("文档解析已停止，原件未被更改。"));
  });
}

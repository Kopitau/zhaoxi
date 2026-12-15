import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rm } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePdfjsAssetLocations } from "@wagent/research-library/server";

export interface RecognizedPage {
  page: number;
  text: string;
  confidence: number;
}

// One page at a time, a fresh timeout per page. Closing the window or cancelling
// a request terminates the renderer and its WASM worker together.
export function recognizeScans(file: string, pages: readonly number[], signal: AbortSignal) {
  signal.throwIfAborted();
  const assets = resolvePdfjsAssetLocations();
  return new Promise<RecognizedPage[]>((resolve, reject) => {
    const runner = fileURLToPath(new URL("./ocr-runner.cjs", import.meta.url));
    const child = spawn(process.execPath, [runner], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      env: Object.fromEntries(
        ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA"]
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]]),
      ),
    });
    // A cancelled worker cannot run its finally block. The parent owns the
    // development-only language directory until the child has released its files.
    let languageDir: string | undefined;
    if (!existsSync(path.join(path.dirname(runner), "ocr", "engine.cjs"))) {
      try {
        const temp = mkdtempSync(path.join(tmpdir(), "zhaoxi-ocr-"));
        languageDir = temp;
        child.once("close", () => rm(temp, { recursive: true, force: true, maxRetries: 3 }, () => {}));
      } catch {
        child.on("error", () => {});
        child.kill();
        return reject(new Error("无法准备本地文字识别，请检查临时目录。"));
      }
    }
    const result: RecognizedPage[] = [];
    let timer: ReturnType<typeof setTimeout>;
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(result);
    };
    const aborted = () => finish(new DOMException("已取消文字识别。", "AbortError"));
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error("本页文字识别超时，请单独重试。")), 120_000);
    };
    signal.addEventListener("abort", aborted, { once: true });
    reset();
    child.on("message", (data: RecognizedPage & { done?: boolean }) => {
      if (data.done && result.length === pages.length) return finish();
      if (data.page !== pages[result.length] || typeof data.text !== "string" || data.text.length > 150_000)
        return finish(new Error("页面识别结果异常，未更改原文。"));
      result.push(data);
      reset();
    });
    child.on("error", () => finish(new Error("无法启动本地识别引擎，请检查程序是否完整。")));
    child.on("exit", () => finish(new Error("本地识别未完成，请检查 PDF 页面和语言包。")));
    child.send({ file, pages, assets, languageDir });
  });
}

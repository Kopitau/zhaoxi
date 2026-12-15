import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { extractOffice } from "./office.ts";

// Parse one file in a disposable isolate. Do not pass any library connection,
// model settings or source credentials to third-party format parsers.
if (parentPort) {
  const { file, ext } = workerData as { file: string; ext: string };
  try {
    parentPort.postMessage({ result: await extractOffice(fs.readFileSync(file), ext) });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : "无法解析文件。" });
  }
}

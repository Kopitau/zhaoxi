import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolvePdfjsAssetLocations } from "@wagent/research-library/server";

export interface VisualPage {
  page: number;
  jpeg: string;
}

// Keep axes, legends, footnotes and neighbouring panels together. A caption
// may start at the beginning of a physical page or after a column break.
export function visualPages(pages: readonly string[]) {
  const candidates = pages.flatMap((text, i) =>
    /^(?:\s*#+\s*)?\s*(?:fig(?:ure)?\.?|tab(?:le)?\.?|图|表)\s*[a-z]?\d+(?:\.\d+)*[a-z]?\s*[:：.．](?!\d)/imu.test(
      text,
    ) || !text.trim()
      ? [i + 1]
      : [],
  );
  return candidates.length ? candidates : pages.map((_, index) => index + 1);
}

export async function renderVisualPages(file: string, pages: number[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (!pages.length) return [];
  const runner = fileURLToPath(new URL("./ocr-runner.cjs", import.meta.url));
  const assets = resolvePdfjsAssetLocations();
  return new Promise<VisualPage[]>((resolve, reject) => {
    const child = spawn(process.execPath, [runner], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      env: Object.fromEntries(
        ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA"]
          .filter((k) => process.env[k])
          .map((k) => [k, process.env[k]]),
      ),
    });
    const images: VisualPage[] = [];
    let ended = false,
      index = 0;
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      if (child.exitCode === null) child.kill();
      if (signal.aborted) reject(signal.reason);
      else resolve(images);
    };
    const timer = setTimeout(finish, 60000); // inactivity, not total document time
    signal.addEventListener("abort", finish, { once: true });
    child.once("exit", finish);
    child.on("error", finish);
    child.on("message", (msg: VisualPage & { done?: boolean }) => {
      if (ended || msg.done || msg.page !== pages[index++] || typeof msg.jpeg !== "string") return finish();
      timer.refresh();
      if (!msg.jpeg) return;
      images.push({ page: msg.page, jpeg: msg.jpeg });
    });
    child.send({ file, pages, visual: true, assets });
  });
}

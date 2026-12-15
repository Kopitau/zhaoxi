#!/usr/bin/env node
import { startWagentHttpServer } from "./httpServer.ts";
import { restoreOnStartup } from "./maintenance/backups.ts";
import { createWagentRuntime, resolveLibraryDir } from "./runtime.ts";

async function main() {
  process.umask(0o077);
  const host = process.env.WAGENT_HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.WAGENT_PORT ?? 4789);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("无效的本机端口");
  await restoreOnStartup(resolveLibraryDir(), () => console.log("[wagent-server] restoring library"));
  const runtime = createWagentRuntime({ enableBackgroundSync: true, enableScheduler: true });
  const httpServer = await startWagentHttpServer(runtime, {
    host,
    port,
    webDistDir: process.env.WAGENT_WEB_DIST || undefined,
  }).catch((error) => {
    runtime.close();
    throw error;
  });
  runtime.startBackgroundWork();
  console.log(`[wagent-server] listening on ${httpServer.baseUrl}`);
  console.log(`[wagent-server] Streamable HTTP MCP: ${httpServer.mcpUrl}`);
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    const pending = httpServer.close();
    httpServer.server.closeAllConnections();
    runtime.close();
    void pending.finally(() => process.exit(0));
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.env.WAGENT_DESKTOP === "1") {
    process.stdin.on("end", shutdown);
    process.stdin.resume();
  }
}

main().catch((err) => {
  console.error("[wagent-server] fatal:", err);
  process.exit(1);
});

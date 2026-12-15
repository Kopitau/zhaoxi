#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createWagentRuntime } from "../runtime.ts";
import { createWagentMcpServer } from "./createWagentMcpServer.ts";

async function main() {
  process.umask(0o077);
  const runtime = createWagentRuntime();
  const server = createWagentMcpServer(runtime, "stdio");
  const transport = new StdioServerTransport();

  const cleanup = () => {
    runtime.close();
  };
  server.server.onclose = cleanup;
  process.stdin.once("end", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  await server.connect(transport);
}

main().catch((err) => {
  console.error("[wagent-mcp] fatal:", err);
  process.exit(1);
});

// Run only on an explicitly configured single-user server. Never load desktop
// profiles, connectors, provider configuration or pairing tokens from HOME.
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { CollectionQueue, coordinationConfig } from "../apps/server/src/sync/coordination/collector.ts";
import { createCoordinationServer } from "../apps/server/src/sync/coordination/server.ts";

async function main() {
  const [configPath, command = "--serve", ...extra] = process.argv.slice(2);
  if (
    !configPath ||
    extra.length ||
    !["--serve", "--check", "--once", "--status", "--retry-failed"].includes(command)
  ) {
    throw Error(
      "用法：pnpm exec tsx scripts/intake-coordinator.mts 文件路径 [--check|--once|--status|--serve|--retry-failed]",
    );
  }
  process.umask(0o077);
  const config = coordinationConfig.parse(JSON.parse(fs.readFileSync(configPath, "utf8")));
  if (command === "--check") {
    console.log("配置已验证，公开来源 " + config.sources.length + " 个。");
    return;
  }
  const mode = command === "--status" ? "status" : command === "--retry-failed" ? "retry" : "collect";
  const store = new CollectionQueue(path.resolve(configPath) + ".sqlite", config, Date.now, mode);
  const closed = new AbortController();
  const stop = () => closed.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const report = () => {
    const { rows, next, ...health } = store.page();
    console.log(JSON.stringify(health));
  };
  try {
    if (command === "--retry-failed") {
      console.log("重新排队 " + store.retryFailed() + " 项。");
      return;
    }
    if (command === "--status") {
      report();
      return;
    }
    if (command === "--once") {
      await store.collect(closed.signal);
      report();
      return;
    }
    const listener = createCoordinationServer(store, config.hubUrl);
    listener.listen(config.port, "127.0.0.1");
    await once(listener, "listening");
    let collecting: Promise<void> | undefined;
    const tick = () => {
      if (collecting || closed.signal.aborted) return;
      collecting = store
        .collect(closed.signal)
        .catch(() => {
          if (!closed.signal.aborted) console.error("本轮采集未完成，请检查服务状态。");
        })
        .finally(() => {
          collecting = undefined;
        });
    };
    console.log("采集协调服务仅监听本机端口 " + config.port + "。");
    tick();
    const timer = setInterval(tick, 60_000);
    if (!closed.signal.aborted) await once(closed.signal, "abort");
    clearInterval(timer);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await collecting;
  } finally {
    store.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
main().catch((error) => {
  console.error(
    String(error.message).startsWith("用法") ? error.message : "启动失败，请检查配置、端口与数据库。",
  );
  process.exitCode = 1;
});

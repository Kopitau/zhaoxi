import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { connect, type TLSSocket } from "node:tls";
import { Agent, fetch as request, type RequestInit as UndiciInit } from "undici";
import { proxyAwareFetch, type FetchLike } from "@wagent/model-router";

export class RelayConfigurationError extends Error {
  constructor() {
    super("本机同步配置无效，请检查 vps-transport.json 的内容和权限。");
  }
}

interface RelayRoute {
  readonly origin: string;
  readonly sshHost: string;
}

// A local profile can bind one HTTPS origin to an existing, host-key-verified SSH
// alias. Neither the browser nor an imported sync configuration can choose an SSH host.
function readRoute(filename: string): RelayRoute | null {
  const file = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!file) return null;
  if (!file.isFile() || (process.platform !== "win32" && ((file.mode & 0o022) !== 0 || file.uid !== process.getuid?.()))) {
    throw new RelayConfigurationError();
  }
  const config = JSON.parse(fs.readFileSync(filename, "utf8")) as RelayRoute;
  const url = URL.parse(config.origin);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.origin !== config.origin ||
    typeof config.sshHost !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/u.test(config.sshHost)
  ) {
    throw new Error("本机同步连接配置无效。");
  }
  return config;
}

function sshDispatcher(route: RelayRoute, pending: Set<TLSSocket>) {
  return new Agent({
    connections: 1,
    pipelining: 1,
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 90_000,
    connect(options, done) {
      const origin = new URL(route.origin);
      if (
        options.protocol !== "https:" ||
        options.hostname !== origin.hostname ||
        (options.port && options.port !== "443")
      ) {
        done(new Error("同步服务器地址与本机配置不匹配。"), null);
        return;
      }
      // One stdio connection, no listening TCP port. The normal TLS chain and
      // hostname are verified before the HTTP client can send its bearer token.
      const child = spawn(
        process.platform==="win32" ? path.win32.join(process.env.SystemRoot??"C:\\Windows","System32","OpenSSH","ssh.exe") : "/usr/bin/ssh",
        [
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "ConnectTimeout=20",
          "-o",
          "ServerAliveInterval=15",
          "-o",
          "ServerAliveCountMax=2",
          "-W",
          "127.0.0.1:443",
          route.sshHost,
        ],
        { stdio: ["pipe", "pipe", "ignore"],windowsHide:true },
      );
      const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
      const socket = connect({
        socket: stream,
        servername: origin.hostname,
        rejectUnauthorized: true,
        ALPNProtocols: ["http/1.1"],
      });
      pending.add(socket);
      let settled = false;
      const timeout = setTimeout(() => socket.destroy(new Error("同步服务握手超时。")), 26_000);
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        done(error, null);
      };
      socket.once("secureConnect", () => {
        pending.delete(socket);
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        done(null, socket);
      });
      // A failed TLS handshake can cause the SSH pipe to emit a second
      // AbortError during teardown. Keep the listener for the lifetime of
      // this socket. The settled guard lets the dispatcher finish only once.
      socket.on("error", fail);
      stream.on("error", (error) => {
        if (!socket.destroyed) socket.destroy(error);
      });
      socket.once("close", () => {
        pending.delete(socket);
        fail(new Error("同步连接已断开。"));
        if (child.exitCode === null && !child.killed) child.kill();
        stream.destroy();
      });
      child.once("error", (error) => socket.destroy(error));
      child.once("close", () => {
        if (!socket.destroyed) socket.destroy();
      });
    },
  });
}

export function createRelayTransport(filename: string) {
  let route: RelayRoute | null;
  try {
    route = readRoute(filename);
  } catch {
    // Keep local reading available, but never fall back to an unintended route.
    const fetch: FetchLike = async () => {
      throw new RelayConfigurationError();
    };
    return { fetch, matches: (_url: string) => false, close: () => {} };
  }
  const pending = new Set<TLSSocket>();
  const agent = route ? sshDispatcher(route, pending) : null;
  const matches = (url: string) => Boolean(route && URL.parse(url)?.origin === route.origin);
  const fetch: FetchLike = async (url, init) => {
    if (!agent || !matches(url)) return proxyAwareFetch(url, init);
    return (await request(url, {
      ...(init as UndiciInit),
      dispatcher: agent,
      redirect: "error",
    })) as unknown as Response;
  };
  return {
    fetch,
    matches,
    close: () => {
      void agent?.destroy();
      // undici owns established sockets, but an active SSH handshake still
      // belongs to the connector. Cancel it on quit or configuration change.
      for (const socket of pending) socket.destroy(new Error("同步连接已关闭。"));
      pending.clear();
    },
  };
}

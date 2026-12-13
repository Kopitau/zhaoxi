import { EventEmitter } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRelayTransport } from "./relayTransport.ts";

// Exercise the actual undici Agent and HTTP parser. The sockets, SSH processes
// and local route profile all live in memory. Direct networking is disabled.
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  connect: vi.fn(),
  direct: vi.fn(() => {
    throw new Error("Unexpected direct request");
  }),
  profile: { origin: "https://relay.example.invalid", sshHost: "wagent-test" },
}));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:tls", () => ({ connect: mocks.connect }));
vi.mock("@wagent/model-router", () => ({ proxyAwareFetch: mocks.direct }));
vi.mock("node:fs", () => ({
  default: {
    lstatSync: () => ({ isFile: () => true, uid: process.getuid?.(), mode: 0o600 }),
    readFileSync: () => JSON.stringify(mocks.profile),
  },
}));

class FakeSsh extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  kill = vi.fn(() => {
    this.killed = true;
    this.emit("close", null, "SIGTERM");
    return true;
  });
}

class FakeTls extends Duplex {
  request = "";

  override _read() {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) {
    this.request += chunk.toString("latin1");
    done();
    if (this.request.endsWith("\r\n\r\n")) {
      queueMicrotask(() =>
        this.push(
          Buffer.from(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{"ok":true}',
          ),
        ),
      );
    }
  }
}

type Connection = { child: FakeSsh; pipe: Duplex; socket: FakeTls };
const transports: ReturnType<typeof createRelayTransport>[] = [];

function fixture(onFirst: (connection: Connection) => void) {
  const connections: Connection[] = [];
  mocks.spawn.mockImplementation(() => new FakeSsh());
  mocks.connect.mockImplementation(({ socket: pipe }: { socket: Duplex }) => {
    const child = mocks.spawn.mock.results.at(-1)!.value as FakeSsh;
    const socket = new FakeTls();
    const connection = { child, pipe, socket };
    const first = connections.length === 0;
    connections.push(connection);
    queueMicrotask(() => (first ? onFirst(connection) : socket.emit("secureConnect")));
    return socket;
  });
  const transport = createRelayTransport("memory-only.json");
  transports.push(transport);
  const request = () =>
    transport.fetch(mocks.profile.origin + "/api/v1/health", {
      headers: { authorization: "Bearer synthetic-token" },
    });
  return { connections, transport, request };
}

afterEach(async () => {
  for (const transport of transports.splice(0)) transport.close();
  await tick();
  vi.useRealTimers();
  expect(mocks.direct).not.toHaveBeenCalled();
  vi.clearAllMocks();
});

describe("SSH relay lifecycle", () => {
  it.each(["TLS", "pipe", "spawn", "exit"] as const)(
    "handles %s failure, late AbortErrors and a fresh request on the same dispatcher",
    async (failure) => {
      const cause = new Error("simulated disconnect");
      const { connections, request, transport } = fixture(({ socket, pipe, child }) => {
        if (failure === "TLS") socket.destroy(cause);
        if (failure === "pipe") pipe.destroy(cause);
        if (failure === "spawn") child.emit("error", cause);
        if (failure === "exit") {
          child.exitCode = 255;
          child.emit("close", 255);
        }
      });
      await expect(request()).rejects.toMatchObject({
        cause: { message: failure === "exit" ? "同步连接已断开。" : cause.message },
      });
      await tick();
      expect(connections).toHaveLength(1);
      const { child, pipe, socket } = connections[0]!;
      expect(socket.destroyed).toBe(true);
      expect(pipe.destroyed).toBe(true);
      expect(socket.request).toBe("");
      expect(child.kill).toHaveBeenCalledTimes(failure === "exit" ? 0 : 1);

      // Deliberately emit *after* close, without test listeners. A once-only
      // error handler would now throw and bring down the desktop process.
      const abort = new DOMException("The operation was aborted", "AbortError");
      expect(socket.emit("error", abort)).toBe(true);
      expect(pipe.emit("error", abort)).toBe(true);
      socket.emit("secureConnect");

      const response = await request();
      expect(await response.json()).toEqual({ ok: true });
      expect(connections).toHaveLength(2);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenLastCalledWith(
        process.platform==="win32"?expect.stringMatching(/\\System32\\OpenSSH\\ssh\.exe$/iu):"/usr/bin/ssh",
        expect.arrayContaining([
          "BatchMode=yes",
          "StrictHostKeyChecking=yes",
          "-W",
          "127.0.0.1:443",
          "wagent-test",
        ]),
        { stdio: ["pipe", "pipe", "ignore"],windowsHide:true },
      );
      expect(JSON.stringify(mocks.spawn.mock.calls)).not.toContain("synthetic-token");
      expect(mocks.connect).toHaveBeenLastCalledWith(
        expect.objectContaining({
          servername: "relay.example.invalid",
          rejectUnauthorized: true,
          ALPNProtocols: ["http/1.1"],
        }),
      );
      expect(connections[1]!.socket.request).toContain("authorization: Bearer synthetic-token");
      transport.close();
      await tick();
      expect(connections[1]!.child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledTimes(failure === "exit" ? 0 : 1);
    },
  );

  it("expires a stalled handshake, releases its pipe and can retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { connections, request } = fixture(() => {});
    const failed = expect(request()).rejects.toMatchObject({ cause: { message: "同步服务握手超时。" } });
    await vi.advanceTimersByTimeAsync(25_999);
    expect(connections[0]!.socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    await tick();
    expect(connections[0]!.child.kill).toHaveBeenCalledOnce();
    expect(connections[0]!.pipe.destroyed).toBe(true);
    expect((await request()).status).toBe(200);
  });

  it("reconnects when an established keep-alive tunnel drops", async () => {
    const { connections, request } = fixture(({ socket }) => socket.emit("secureConnect"));
    expect(await (await request()).json()).toEqual({ ok: true });
    const first = connections[0]!;
    first.pipe.destroy(new Error("simulated idle disconnect"));
    await tick();
    expect(first.socket.destroyed).toBe(true);
    expect(first.child.kill).toHaveBeenCalledOnce();
    const abort = new DOMException("cancelled after close", "AbortError");
    expect(first.socket.emit("error", abort)).toBe(true);
    expect(first.pipe.emit("error", abort)).toBe(true);
    expect(await (await request()).json()).toEqual({ ok: true });
    expect(connections).toHaveLength(2);
  });

  it("releases the SSH child when the transport closes during a handshake", async () => {
    const { connections, request, transport } = fixture(() => {});
    const pending = expect(request()).rejects.toThrow();
    await tick();
    const first = connections[0]!;
    try {
      transport.close();
      await tick();
      expect(first.socket.destroyed).toBe(true);
      expect(first.pipe.destroyed).toBe(true);
      expect(first.child.kill).toHaveBeenCalledOnce();
      expect(first.socket.request).toBe("");
    } finally {
      if (!first.socket.destroyed) first.socket.destroy(new Error("test cleanup"));
      await pending;
    }
  });
});

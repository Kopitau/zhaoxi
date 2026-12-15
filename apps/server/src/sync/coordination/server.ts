import { createServer, type IncomingMessage } from "node:http";
import type { FetchLike } from "@wagent/model-router";
import type { CollectionQueue } from "./collector.ts";
import { claimRequest, leaseRequest, queuePath } from "./protocol.ts";

async function readRequest(req: IncomingMessage) {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

const root = "/api/v1/" + queuePath + "/";
type AuthResult = { id: string } | { status: number };

async function authenticate(hub: string, bearer: string, request: FetchLike): Promise<AuthResult> {
  if (!/^Bearer [^\s,]{1,2048}$/u.test(bearer)) return { status: 401 };
  // The configured Hub is the sole identity authority. Recheck every lease
  // mutation to respect revocations and changes of a device's role.
  const response = await request(hub + "/api/v1/devices/me", {
    headers: { authorization: bearer, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status === 401 || response.status === 403 ? 403 : 503 };
  }
  const me = (await response.json()) as { id?: unknown; status?: string; role?: string };
  if (
    !me ||
    me.status !== "active" ||
    me.role !== "desktop" ||
    typeof me.id !== "string" ||
    !me.id.trim() ||
    me.id.length > 256
  )
    return { status: 403 };
  return { id: me.id };
}

export function createCoordinationServer(store: CollectionQueue, hub: string, request: FetchLike = fetch) {
  return createServer({ requestTimeout: 25_000, headersTimeout: 10_000 }, async (req, res) => {
    const send = (status: number, payload: object = { ok: false }) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store",
      });
      res.end(JSON.stringify(payload));
    };
    try {
      if (!req.url?.startsWith(root) || req.headers.origin) return send(404);
      const url = new URL(req.url, "http://127.0.0.1");
      const action = url.pathname.slice(root.length);
      const list = req.method === "GET" && action === "offers";
      const mutate =
        req.method === "POST" && ["claim", "renew", "complete", "fail", "release"].includes(action);
      if (!list && !mutate) return send(404);
      const device = await authenticate(hub, req.headers.authorization ?? "", request);
      if ("status" in device) return send(device.status);
      if (list) {
        const after = url.searchParams.get("after") ?? "0";
        if (!/^\d{1,15}$/u.test(after)) return send(400);
        return send(200, store.page(Number(after)));
      }
      const data = await readRequest(req);
      if (action === "claim") {
        const args = claimRequest.safeParse(data);
        if (!args.success) return send(400);
        return send(200, { lease: store.claim(device.id, args.data.id, args.data.source) });
      }
      const args = leaseRequest.safeParse(data);
      if (!args.success) return send(400);
      if (action === "renew" || action === "complete" || action === "release" || action === "fail") {
        return send(200, { ok: store.update(device.id, action, args.data) });
      }
      return send(404);
    } catch {
      // An exception may include a URL, header or raw transport error. Do not
      // echo request data or upstream responses to another device.
      if (!res.headersSent) send(503);
      else res.destroy();
    }
  });
}

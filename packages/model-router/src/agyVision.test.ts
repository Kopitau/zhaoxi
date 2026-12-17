import { expect, it } from "vitest";
import { agyVision } from "./agyVision.ts";
import { ModelRouter } from "./ModelRouter.ts";

it("sends images only after ACP confirms support and selects the configured model", () => {
  const sent: any[] = [];
  let text = "";
  const v = agyVision(
    "/tmp",
    "model",
    "read",
    ["picture"],
    (s) => sent.push(JSON.parse(s)),
    (s) => {
      text = s;
    },
  );
  const input = (data: unknown) => v.push(JSON.stringify(data) + "\n");
  v.start();
  input({ id: 1, result: { agentCapabilities: { promptCapabilities: { image: true } } } });
  input({ id: 2, result: { sessionId: "s" } });
  expect(sent[2].params.modelId).toBe("model");
  input({ id: 3, result: {} });
  expect(sent[3].params.prompt[1]).toEqual({ type: "image", mimeType: "image/jpeg", data: "picture" });
  input({ method: "session/request_permission", id: 100 });
  expect(sent.at(-1).error).toBeTruthy();
  for (const sessionId of ["other", "s"])
    input({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      },
    });
  input({ id: 4, result: { stopReason: "end_turn" } });
  expect(text).toBe("ok");
});

it("never sends a vision prompt to a text-only CLI or on the command line", async () => {
  const router = new ModelRouter({
    env: {},
    config: { failoverOrder: ["agy"] },
    binaryLocator: (bin) => (bin === "agy" ? "/mock/agy" : null),
    spawner: async (req) => {
      expect(req.args).toContain("acp");
      expect(req.args.join(" ")).not.toContain("secret");
      expect(req.agyVision?.images).toEqual(["secret"]);
      return { stdout: '{"ok":true}', stderr: "", exitCode: 0 };
    },
  });
  expect((await router.generateJson({ prompt: "read", images: ["secret"] })).data).toEqual({ ok: true });
  const v = agyVision(
    "/tmp",
    "model",
    "read",
    ["picture"],
    () => {},
    () => {},
  );
  v.start();
  expect(() => v.push('{"id":1,"result":{}}\n')).toThrow(/vision/);
});

// One sandboxed ACP session per request. Do not expose client files, tools,
// terminal capabilities or permission decisions to an untrusted document.
export function agyVision(
  cwd: string,
  model: string,
  prompt: string,
  images: readonly string[],
  write: (message: string) => void,
  finish: (result: string) => void,
) {
  let pending = "";
  let expected = 0;
  let sessionId = "";
  let response = "";
  let ended = false;
  function request(method: string, params: unknown) {
    write(JSON.stringify({ jsonrpc: "2.0", id: ++expected, method, params }) + "\n");
  }
  function receive(line: string) {
    const packet = JSON.parse(line);
    if (packet.method) {
      if (packet.id != null) {
        write(
          JSON.stringify({ jsonrpc: "2.0", id: packet.id, error: { code: -32601, message: "Disabled" } }) +
            "\n",
        );
        return;
      }
      if (packet.method !== "session/update" || packet.params?.sessionId !== sessionId) return;
      const update = packet.params.update;
      if (update?.sessionUpdate === "tool_call") throw Error("Unexpected tool");
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      )
        response += update.content.text;
      return;
    }
    if (packet.id !== expected || packet.error || !packet.result) throw Error("ACP request failed");
    const result = packet.result;
    if (expected === 1) {
      if (!result.agentCapabilities?.promptCapabilities?.image) throw Error("No vision support");
      request("session/new", { cwd, mcpServers: [] });
    } else if (expected === 2) {
      sessionId = result.sessionId;
      if (typeof sessionId !== "string" || !sessionId) throw Error("Missing session");
      request("session/set_model", { sessionId, modelId: model });
    } else if (expected === 3) {
      request("session/prompt", {
        sessionId,
        prompt: [
          { type: "text", text: prompt },
          ...images.map((data) => ({ type: "image", mimeType: "image/jpeg", data })),
        ],
      });
    } else {
      if (result.stopReason !== "end_turn" || !response.trim()) throw Error("Incomplete response");
      ended = true;
      finish(response);
    }
  }
  return {
    start: () => request("initialize", { protocolVersion: 1, clientCapabilities: {} }),
    push(chunk: string) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (!ended && line.trim()) receive(line);
    },
  };
}

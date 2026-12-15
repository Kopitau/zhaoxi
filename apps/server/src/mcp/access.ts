import { z } from "zod";
import type { LibraryDatabase } from "@wagent/research-library/server";

const mode = z.enum(["off", "read", "write"]);
const schema = z.object({ http: mode, stdio: mode, models: z.boolean() }).strict();
export type McpAccess = z.infer<typeof schema>;
export type McpChannel = "http" | "stdio";
export type Permission = "read" | "write" | "model";
const preference = "local:mcpAccess";

export function mcpAccess(db: LibraryDatabase): McpAccess {
  const value = db.getReadingPreference(preference);
  // Existing users configured these tools for bidirectional access. A damaged
  // preference, in contrast to an absent one, must never grant new privileges.
  if (value === null) return { http: "write", stdio: "write", models: true };
  try {
    return schema.parse(JSON.parse(value));
  } catch {
    return { http: "off", stdio: "off", models: false };
  }
}
export function saveMcpAccess(db: LibraryDatabase, raw: unknown) {
  const settings = schema.parse(raw);
  db.setReadingPreference(preference, JSON.stringify(settings));
  return settings;
}
export function authorizeMcp(db: LibraryDatabase, channel: McpChannel, action: Permission) {
  const policy = mcpAccess(db);
  if (policy[channel] === "off") throw Error("本机已关闭此 MCP 接口。");
  if (action === "write" && policy[channel] !== "write") throw Error("当前 MCP 连接仅允许读取。");
  if (action === "model" && (!policy.models || policy[channel] !== "write"))
    throw Error("当前 MCP 连接未获模型调用权限。");
}

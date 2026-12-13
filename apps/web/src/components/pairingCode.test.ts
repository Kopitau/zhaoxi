import { expect, it } from "vitest";
import { mobilePairingCode } from "./pairingCode.ts";

it("shares just the canonical HTTPS server address, including a workspace path", () => {
  expect(mobilePairingCode("https://READER.invalid:9443/zhaoxi/")).toBe(
    "wagent:server:v1:https://reader.invalid:9443/zhaoxi",
  );
  expect(mobilePairingCode("https://reader.invalid/")).toBe("wagent:server:v1:https://reader.invalid");
});
it("does not generate connection codes for unsafe or ambiguous input", () => {
  for (const value of [
    "",
    "local-alias",
    "http://reader.invalid",
    "https://x.invalid?token=private",
    "https://a:b@x.invalid",
    "https://reader.invalid/#secret",
    "https://reader.invalid/%252f",
    "https://x.invalid/../test",
    "https://x.invalid/a//b",
    "https://x.invalid:0",
    "https://x.invalid/" + "a".repeat(481),
  ]) {
    expect(mobilePairingCode(value)).toBeNull();
  }
});

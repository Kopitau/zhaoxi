import { afterEach, describe, expect, it, vi } from "vitest";
import { wagentApi } from "./api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("local reading requests", () => {
  it("uses one timeout across all pages and starts a fresh one on retry", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ items: [{ id: "a" }], more: true }))
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
      .mockResolvedValueOnce(Response.json({ items: [{ id: "b" }], more: false }));
    vi.stubGlobal("fetch", fetch);
    await expect(wagentApi.getIntelBootstrap()).rejects.toThrow("请求响应超时");
    expect(fetch.mock.calls[1]![0]).toContain("offset=1");
    const signal = fetch.mock.calls[0]![1].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(fetch.mock.calls[1]![1].signal).toBe(signal);
    expect((await wagentApi.getIntelBootstrap()).items).toEqual([{ id: "b" }]);
    expect(fetch.mock.calls[2]![1].signal).not.toBe(signal);
  });

  it("explains a timeout while reading the document body after headers arrived", async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => { throw new DOMException("timed out", "TimeoutError"); },
    });
    vi.stubGlobal("fetch", fetch);
    await expect(wagentApi.getDocumentView("book")).rejects.toThrow("本地服务可能正忙");
    expect(fetch.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
  });
});

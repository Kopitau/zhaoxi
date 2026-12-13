import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pdfAssetDirectory, resolvePdfjsAssetLocations } from "./pdfExtract.ts";

describe("PDF.js asset directories", () => {
  it("accepts Windows drive, Tauri extended, and UNC paths without percent-encoding", () => {
    const dir = "Wagent 研究#1\\service\\cmaps";
    expect(pdfAssetDirectory("D:\\" + dir, true)).toBe("D:/Wagent 研究#1/service/cmaps/");
    expect(pdfAssetDirectory("\\\\?\\D:\\" + dir + "\\", true)).toBe("D:/Wagent 研究#1/service/cmaps/");
    expect(pdfAssetDirectory("\\\\?\\UNC\\server\\docs\\" + dir, true)).toBe(
      "//server/docs/Wagent 研究#1/service/cmaps/",
    );
    expect(pdfAssetDirectory("\\\\server\\docs\\cmaps", true)).toBe("//server/docs/cmaps/");
    expect(pdfAssetDirectory("/Users/name\\folder/cmaps", false)).toBe("/Users/name\\folder/cmaps/");
  });

  it("supplies readable local directories with the slash required by the PDF.js factory", () => {
    const { cMapUrl, standardFontDataUrl, wasmUrl } = resolvePdfjsAssetLocations();
    for (const directory of [cMapUrl, standardFontDataUrl, wasmUrl]) {
      expect(directory.endsWith("/")).toBe(true);
      expect(existsSync(directory)).toBe(true);
    }
  });
});

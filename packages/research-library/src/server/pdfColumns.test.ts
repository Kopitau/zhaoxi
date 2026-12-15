import { expect, it } from "vitest";
import { normalizePageText } from "./pdfExtract.ts";

function columns(separate: boolean, table = false) {
  return Array.from({ length: 6 }, (_, i) =>
    [0, 1].map((side) => ({
      str: (side ? "Right" : "Left") + i + (table ? " 0.42" : " several words in the same column"),
      transform: [10, 0, 0, 10, 48 + side * 250, 700 - i * 12],
      width: 230,
      height: 10,
      hasEOL: separate || side === 1,
    })),
  ).flat();
}

it.each([true, false])("reads interleaved prose down each column with separate EOL = %s", (separate) => {
  const text = normalizePageText(columns(separate));
  expect(text.match(/(?:Left|Right)\d/g)).toEqual([
    "Left0",
    "Left1",
    "Left2",
    "Left3",
    "Left4",
    "Left5",
    "Right0",
    "Right1",
    "Right2",
    "Right3",
    "Right4",
    "Right5",
  ]);
  expect(text).toContain("column\n\nRight0");
});

it("keeps tables and isolated pairs in source order", () => {
  for (const items of [columns(false, true), columns(true).slice(0, 6)]) {
    expect(normalizePageText(items)).toMatch(/Left0.*Right0.*Left1/s);
  }
});

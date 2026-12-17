import { expect, it } from "vitest";
import { findCaptions, cropBounds } from "./paperFigures.ts";

it("locates split captions in either column without interpreting prose references as pictures", () => {
  const labels = findCaptions(
    [
      { text: "Figure", x: 0.1, end: 0.14, y: 0.35 },
      { text: "2: Training", x: 0.145, end: 0.41, y: 0.35 },
      { text: "表 3：消融", x: 0.53, end: 0.84, y: 0.35 },
      { text: "Figure 2 shows the result", x: 0.1, end: 0.47, y: 0.55 },
      { text: "See Fig. 3.", x: 0.1, end: 0.47, y: 0.75 },
    ],
    6,
  );
  expect(labels.map((c) => c.label)).toEqual(["图 2", "表 3"]);
  expect(cropBounds(labels[0]!, false).right).toBeLessThan(1);
  expect(cropBounds(labels[1]!, false).left).toBeGreaterThan(0);
  expect(cropBounds(labels[1]!, true)).toEqual({ top: 0, bottom: 1, left: 0, right: 1 });
});

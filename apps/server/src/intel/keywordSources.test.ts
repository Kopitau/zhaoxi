import { it, expect } from "vitest";
import { parseFeedXml } from "@wagent/research-library/server";
import { sourceKeywords } from "./catalog.ts";
it("keeps explicit RSS and Atom keywords separate from categories, with no AI metadata fallback", () => {
  const rss = parseFeedXml(
    "<rss><item><title>Article</title><category>cs.LG</category><keywords>JEPA, robotics</keywords></item></rss>",
    "rss",
  )[0]!;
  expect(sourceKeywords(rss.keywords)).toBe("Keywords: JEPA, robotics");
  const atom = parseFeedXml(
    "<feed><entry><title>Next</title><keyword>GRPO</keyword><keyword>RLVR</keyword></entry></feed>",
    "arxiv",
  )[0]!;
  expect(sourceKeywords(atom.keywords)).toBe("Keywords: GRPO, RLVR");
  expect(sourceKeywords({ ai_keywords: ["synthetic"] })).toBe("");
});

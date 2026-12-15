import { it, expect } from "vitest";
import { parseCatalog } from "./catalog.ts";
import { storyKey } from "../../../../packages/research-library/src/intelDedupe.ts";
import { focusReason, topicScore } from "../../../../packages/research-library/src/intake.ts";

const profile = {
  currentFocus: [
    { label: "RL / Post-Training", weight: 1 },
    { label: "过去", weight: 1, expiresAt: "2020-01-01" },
  ],
  digestFormat: { strictFocus: true, excludedTopics: ["数据库", "recommender"] },
};
it("requires a current explicit interest, not a conference or an expired topic", () => {
  const item = { title: "New results", matchedFocus: ["RL / Post-Training"] };
  expect(focusReason(item, profile)).toBeNull();
  expect(focusReason({ ...item, matchedFocus: ["过去", "ICML"] }, profile)).toBeTruthy();
  expect(focusReason({ ...item, originalTitle: "Recommender systems" }, profile)).toContain("排除");
  expect(topicScore("GRPO for robot control", profile)).toBe(1);
  expect(topicScore("Benchmarking databases", profile)).toBe(0);
});
it("groups versions and tracking aliases without collapsing unrelated papers", () => {
  const key = (url: string, portalId = "a") => storyKey({ portalId, url, id: "row" });
  expect(key("https://huggingface.co/papers/2612.12345")).toBe(
    key("https://arxiv.org/pdf/2612.12345v3.pdf", "b"),
  );
  expect(key("https://a.test/p?utm_source=a")).toBe(key("https://a.test/p", "c"));
  expect(key("https://a.test/p?id=3")).not.toBe(key("https://a.test/p?id=4"));
});
it("reads decisions from the conference and rejects a broken index", () => {
  const rows = parseCatalog(
    "https://iclr.cc/static/feed",
    JSON.stringify({
      results: [
        {
          decision: "Accept (Oral)",
          name: "Policy training",
          paper_url: "https://openreview.net/forum?id=abc",
          topic: "RL",
        },
        { decision: "Reject", name: "Other", paper_url: "https://openreview.net/forum?id=b" },
      ],
    }),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.rawExcerpt).toContain("Oral");
  expect(() => parseCatalog("https://proceedings.mlr.press/v306/", "invalid")).toThrow();
});

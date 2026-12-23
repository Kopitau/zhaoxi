import { expect, it } from "vitest";
import { foundationOrder, lessons, nextLesson, placement, tracks } from "./foundations.ts";

it("keeps explicit prerequisites, independent completion and access to the original readings", () => {
  const ids = lessons.map((s) => s.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(lessons.map((s) => s.url)).size).toBe(ids.length);
  expect(ids.indexOf("prob")).toBeLessThan(ids.indexOf("attention"));
  expect(ids.indexOf("rl")).toBeLessThan(ids.indexOf("ppo"));
  expect(ids.indexOf("ppo")).toBeLessThan(ids.indexOf("grpo"));
  expect(ids.indexOf("grpo")).toBeLessThan(ids.indexOf("r1"));
  expect(nextLesson(new Set())?.id).toBe("loss");
  expect(nextLesson(new Set(tracks[0]!.steps.map((s) => s.id)))?.id).toBe("rl");
  expect(nextLesson(new Set(ids))).toBeUndefined();
  for (const lesson of lessons) {
    expect(new URL(lesson.url).protocol).toBe("https:");
    expect(lesson.read && lesson.ask && lesson.answer).toBeTruthy();
  }
});

it("groups daily reading by the chosen direction, putting known papers and surveys first", () => {
  const item = (title: string, url: string | null = null) => ({ title, url, matchedFocus: [] });
  const all = [item("GRPO for code"), item("机器人触觉"), item("强化学习综述"),
    item("PPO", "https://arxiv.org/pdf/1707.06347v3.pdf"), item("Transformer 入门"), item("未分类")];
  const sorted = foundationOrder(all, 1);
  expect(sorted.map((s) => s.title)).toEqual(["PPO", "强化学习综述", "GRPO for code", "Transformer 入门", "机器人触觉", "未分类"]);
  expect(foundationOrder(all, 5)[0]?.title).toBe("机器人触觉");
  expect(placement(all[3]!, 1).label).toContain("经典论文");
  expect(all[0]?.title).toBe("GRPO for code");
});

it("puts the RL overview before specialist surveys even if the overview was already opened", () => {
  const survey = { title: "元强化学习综述", matchedFocus: [], url: null };
  const intro = { ...survey, title: "强化学习长篇概览", openedAt: "2026-01-01", url: "https://lilianweng.github.io/posts/2018-02-19-rl-overview/" };
  expect(foundationOrder([survey, intro], 1)[0]).toBe(intro);
});

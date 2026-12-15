import { expect, it } from "vitest";
import type { IntelBootstrap, IntelPortal } from "../api.ts";
import { sources } from "../../../../packages/research-library/src/intake.ts";
import { planPresetGroup, presetGroups, presetPortal } from "./intelSources.ts";
import { sharedFocusDiffers, topicName } from "./intelPresentation.ts";

const blank = { portals: [], archivedPortals: [] };
const fromPreset = (n: number, id: string, enabled = false): IntelPortal => ({
  ...presetGroups[0]!.items[n]!,
  id,
  enabled,
  authMode: "none",
  lastStatus: "idle",
  lastError: null,
  lastFetchedCount: 0,
});

it("keeps conferences, technical publications, arXiv and repositories separate", () => {
  expect(presetGroups.map((group) => group.items.length)).toEqual([8, 15, 6, 4]);
  const targets = presetGroups.flatMap((group) => planPresetGroup(blank, group).add.map((s) => s.target));
  expect(targets.sort()).toEqual(sources.map((s) => s.target).sort());
  expect(new Set(targets).size).toBe(targets.length);
});

it("preserves prior settings, skips archives, and never re-enables credential-bound custom sources", () => {
  const meetings = presetGroups[0]!;
  const active = fromPreset(0, "chosen", true);
  const custom = { ...fromPreset(1, "paused"), name: "自己的名称", maxItems: 2, intervalMinutes: 90 };
  const privateFeed = { ...fromPreset(2, "external"), authMode: "bearer_secret" as const };
  const archived = fromPreset(3, "old");
  const snapshot = { portals: [active, custom, privateFeed], archivedPortals: [archived] };
  const plan = planPresetGroup(snapshot, meetings);
  expect(plan.resume).toEqual([{ id: custom.id, name: custom.name, target: custom.target }]);
  expect(plan.add).toEqual(meetings.items.slice(4));
  expect(custom.enabled).toBe(false);
  expect(
    planPresetGroup(
      { ...snapshot, portals: [active, custom, privateFeed, { ...custom, id: "another", enabled: true }] },
      meetings,
    ).resume,
  ).toEqual([]);
});

it("identifies the original DeepSeek subscription without creating another copy", () => {
  const previous = {
    ...fromPreset(0, "legacy", true),
    target: "https://api-docs.deepseek.com/news/news261214/",
    category: "blog" as const,
  };
  expect(presetPortal([previous], "https://api-docs.deepseek.com/")).toEqual(previous);
  const plan = planPresetGroup({ portals: [previous] }, presetGroups[1]!);
  expect(plan.add).toHaveLength(14);
  expect(plan.add.some((s) => s.target === "https://api-docs.deepseek.com/")).toBe(false);
});

it("shows differences for additional cloud topics, priorities and explicit exclusions without mutating local choices", () => {
  const topics = ["Agent Eval / Tool-Use", "RL / Post-Training", "Long-Context & Memory"].map((label, i) => ({
    label,
    id: "local" + i,
    weight: 1,
    expiresAt: null,
  }));
  const profile: IntelBootstrap["profile"] = {
    revision: 3,
    categoryRules: [],
    currentFocus: topics,
    digestFormat: {
      style: "table",
      language: "zh-CN",
      maxItemsPerRun: 20,
      includeWhyItMatters: true,
      strictFocus: true,
      blockedSubjects: ["databases"],
    },
  };
  const cloudFocus = {
    focusTopics: topics.map((t) => ({ ...t, id: t.id + "-remote" })),
    strictFocus: true,
    excludedTopics: [],
  };
  expect(sharedFocusDiffers({ profile, cloudFocus: null })).toBe(false);
  expect(sharedFocusDiffers({ profile, cloudFocus })).toBe(false);
  expect(sharedFocusDiffers({ profile, cloudFocus: { ...cloudFocus, blockedSubjects: [] } })).toBe(true);
  expect(
    sharedFocusDiffers({ profile, cloudFocus: { ...cloudFocus, blockedSubjectsInExcerpt: false } }),
  ).toBe(true);
  const next = [...cloudFocus.focusTopics, { ...topics[1]!, id: "another", label: "新方向" }];
  expect(sharedFocusDiffers({ profile, cloudFocus: { ...cloudFocus, focusTopics: next } })).toBe(true);
  expect(
    sharedFocusDiffers({
      profile,
      cloudFocus: { ...cloudFocus, focusTopics: topics.map((t) => ({ ...t, weight: 0.5 })) },
    }),
  ).toBe(true);
  expect(topicName(topics[1]!.label)).toBe("强化学习与后训练");
  expect(topicName("RL / Post-Training 课程")).toBe("RL / Post-Training 课程");
  expect(profile.currentFocus).toHaveLength(3);
  expect(profile.currentFocus.at(-1)?.label).toBe("Long-Context & Memory");
});

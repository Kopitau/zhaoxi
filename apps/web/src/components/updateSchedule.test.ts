import { afterEach, expect, it, vi } from "vitest";
import { createUpdateSchedule } from "./updateSchedule.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("detects a release published after startup when the app regains focus", () => {
  vi.useFakeTimers();
  const policy = createUpdateSchedule(true);
  expect(policy.delay()).toBe(15000);
  expect(policy.due("focus")).toBe(false);
  vi.advanceTimersByTime(15000);
  expect(policy.due("timer")).toBe(true);
  policy.record("latest");
  expect(policy.delay()).toBe(3600000);
  vi.advanceTimersByTime(14 * 60000);
  expect(policy.due("focus")).toBe(false);
  vi.advanceTimersByTime(60000);
  expect(policy.due("focus")).toBe(true);
  expect(policy.due("timer")).toBe(false);
});

it("recovers on reconnect, limits automatic retries and resets after success", () => {
  vi.useFakeTimers();
  const policy = createUpdateSchedule(false);
  for (const mins of [5, 10, 20, 40, 60, 60]) {
    policy.record("error");
    expect(policy.delay()).toBe(mins * 60000);
    expect(policy.due("online")).toBe(false);
    vi.advanceTimersByTime(15000);
    expect(policy.due("online")).toBe(true);
  }
  policy.record("busy");
  expect(policy.delay()).toBe(15000);
  policy.record("latest");
  expect(policy.delay()).toBe(6 * 3600000);
  policy.record("error");
  expect(policy.delay()).toBe(300000);
});

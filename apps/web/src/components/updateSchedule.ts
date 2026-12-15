const minute = 60_000;

export function createUpdateSchedule(mac: boolean) {
  let failures = 0;
  let next = Date.now() + 15_000;
  let lastAttempt = 0;
  return {
    due(trigger: "timer" | "focus" | "online") {
      const now = Date.now();
      if (now >= next) return true;
      if (!lastAttempt) return false;
      if (trigger === "online" && failures) return now - lastAttempt >= 15_000;
      return trigger === "focus" && !failures && now - lastAttempt >= 15 * minute;
    },
    record(result: string) {
      lastAttempt = Date.now();
      if (result === "error") {
        next = lastAttempt + Math.min(5 * 2 ** failures, 60) * minute;
        failures++;
      } else if (result === "busy") {
        next = lastAttempt + 15_000;
      } else {
        failures = 0;
        next = lastAttempt + (mac ? 60 : 360) * minute;
      }
    },
    delay() {
      return Math.max(0, next - Date.now());
    },
  };
}

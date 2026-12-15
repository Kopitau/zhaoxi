import { createUpdateSchedule } from "./updateSchedule.ts";
import { useEffect, useState, useSyncExternalStore } from "react";

type Action = "check" | "download" | "restart" | "version";
const bridge = (window as Window & {
  __TAURI_INTERNALS__?: { invoke(command: string, args: { action: Action }): Promise<string> };
}).__TAURI_INTERNALS__;
const automatic = "__WAGENT_MAC__" in window;
const schedule = createUpdateSchedule(automatic);
let snapshot = { status: "idle", version: "", error: "" };
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(status: string, version = "", error = "") {
  snapshot = { status, version, error };
  listeners.forEach(listener => listener());
}
async function run(action: Action) {
  if (!bridge || snapshot.status === "busy") return;
  if (automatic && action === "check") action = "download";
  publish("busy");
  try {
    const result = await bridge.invoke("desktop_update", { action });
    const [state, version] = result.split(":");
    schedule.record(state ?? "error");
    publish(state === "busy" ? "idle" : state!, version);
  } catch (error) {
    schedule.record("error");
    publish("idle", "", String(error));
  }
}

export function useAutomaticUpdates() {
  useEffect(() => {
    if (!bridge) return;
    let stopped = false;
    let checking = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check(trigger: "timer" | "focus" | "online") {
      if (stopped || checking || snapshot.status === "ready" || snapshot.status === "available") return;
      clearTimeout(timer);
      checking = true;
      if (schedule.due(trigger) && snapshot.status !== "busy") await run("check");
      checking = false;
      if (!stopped) timer = setTimeout(() => void check("timer"), Math.max(1_000, schedule.delay()));
    }
    const focus = () => void check("focus");
    const online = () => void check("online");
    const unsubscribe = subscribe(() => {
      if (!checking && snapshot.status !== "busy") void check("timer");
    });
    window.addEventListener("focus", focus);
    window.addEventListener("online", online);
    void check("timer");
    return () => {
      stopped = true;
      unsubscribe();
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("online", online);
    };
  }, []);
  const { status } = useSyncExternalStore(subscribe, () => snapshot);
  return status === "ready" || status === "available";
}

export function DesktopUpdate() {
  const [current, setCurrent] = useState("");
  const { status, version, error } = useSyncExternalStore(subscribe, () => snapshot);
  useEffect(() => {
    void bridge?.invoke("desktop_update", { action: "version" }).then(setCurrent).catch(() => {});
  }, []);
  if (!bridge) return null;
  const ready = status === "ready";
  const available = status === "available";
  return (
    <>
      <h3 className="group-heading">软件更新 {current && "· " + current}</h3>
      <div className="shortcut">
        <span role="status">
          {error || (ready ? `已验证 ${version}，退出应用时自动安装。`
            : available ? `发现新版本 ${version}`
            : status === "latest" ? "已是最新版本"
            : status === "busy" ? "正在检查或下载更新…"
            : automatic ? "自动下载新版本，退出应用时安装。" : "自动检查新版本，在此下载并安装。")}
        </span>
        <button className="btn" disabled={status === "busy"}
          onClick={() => void run(ready ? "restart" : available ? "download" : "check")}>
          {ready ? "更新并重启" : available ? "下载更新" : "检查更新"}
        </button>
      </div>
    </>
  );
}

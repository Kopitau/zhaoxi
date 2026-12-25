import { recentTopics, sourceDate } from "../../../../packages/research-library/src/recentTopics.ts";
import { readingState } from "./intelReadiness.ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { requestJson, type IntelItem } from "../api.ts";
import { topicName } from "./intelPresentation.ts";
import { tracks } from "./foundations.ts";

export const roleNames = { core: "核心跟进", follow: "延伸阅读", new: "近期发表", explore: "领域拓展" };
type Pick = {
  id: string;
  role: keyof typeof roleNames;
  topic: string;
  track: number;
  recent: boolean;
  engineering: boolean;
};
type Feedback = "more" | "less" | "enable" | "pause" | "save" | "unsave" | "study" | "undo" | "clear";
type Controls = { enabled: boolean; count: number; recent: { id: string; action: string; time: number }[] };
type Daily = { edition: { day: string; picks: Pick[]; radar: Pick[] }; controls: Controls };

export function useDaily(enabled: boolean, revision: string) {
  const [daily, setDaily] = useState<Daily>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const load = async () => {
      try {
        const result = await requestJson<Daily>("/api/intel/daily", { signal: AbortSignal.timeout(20_000) });
        if (active) {
          setDaily(result);
          setError("");
        }
      } catch {
        if (active) setError("精选暂未载入，可重试或查看全部资讯。");
      }
    };
    void load();
    const timer = setInterval(() => void load(), 120_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled, revision, retry]);
  const feedback = useCallback(
    async (action: Feedback, id?: string) => {
      if (["study", "save", "unsave"].includes(action) && !daily?.controls.enabled) return false;
      try {
        const controls = await requestJson<Controls>("/api/intel/daily/feedback", {
          method: "POST",
          body: JSON.stringify({ action, id }),
          signal: AbortSignal.timeout(10_000),
        });
        setDaily((d) => (d ? { ...d, controls } : d));
        setError("");
        return (
          (action !== "more" && action !== "less") ||
          controls.recent.some((e) => e.id === id && e.action === action)
        );
      } catch {
        setError("未能保存推荐偏好，请稍后重试。");
        return false;
      }
    },
    [daily?.controls.enabled],
  );
  return { daily, feedback, error, reload: () => setRetry((n) => n + 1) };
}

export function DailyNotes({
  feed,
  lookup,
  open,
  learn,
  done,
}: {
  feed: ReturnType<typeof useDaily>;
  lookup: Map<string, IntelItem>;
  open: (it: IntelItem) => void;
  learn: (index: number) => void;
  done: ReadonlySet<string>;
}) {
  const { daily, feedback, error, reload } = feed;
  const [confirm, setConfirm] = useState(false);
  const edition = daily?.edition,
    controls = daily?.controls;
  const track = edition?.picks.find((s) => lookup.has(s.id))?.track;
  const lesson = track === undefined ? undefined : tracks[track]?.steps.find((s) => !done.has(s.id));
  const radar = edition?.radar.filter((row) => lookup.has(row.id)) ?? [];
  return (
    <section className="daily-notes">
      {error && (
        <div role="alert">
          {error} <button onClick={reload}>重新加载</button>
        </div>
      )}
      {lesson && track !== undefined && (
        <button className="daily-lesson" onClick={() => learn(track)}>
          <b>补基础 · {lesson.kind}</b>
          <strong>{lesson.goal}</strong>
          <span>{lesson.read}</span>
        </button>
      )}
      {radar.length > 0 && (
        <details>
          <summary>七日领域速览 · {radar.length} 个方向</summary>
          <p>仅列出订阅中有明确发表日期和完整解读的近期进展。来源入选只代表对应平台。</p>
          {radar.map((row) => (
            <button className="daily-radar" key={row.topic} onClick={() => open(lookup.get(row.id)!)}>
              <b>{topicName(row.topic)}</b>
              <span>
                {lookup.get(row.id)!.title} · {lookup.get(row.id)!.portalName}{" "}
                {shortDate(lookup.get(row.id)!)}
              </span>
            </button>
          ))}
        </details>
      )}
      {controls && (
        <details>
          <summary>推荐偏好 · {controls.enabled ? "学习中" : "已暂停"}</summary>
          <p>
            启用后仅在本机使用主动反馈、稍后读和加入学习。点击、停留时间和后台入库不计分。偏好从下次本机选稿起生效。跟随云端精选时，请在发布清单的电脑上调整。
          </p>
          <div className="row wrap">
            <button onClick={() => void feedback(controls.enabled ? "pause" : "enable")}>
              {controls.enabled ? "暂停学习" : "开启个性化"}
            </button>
            {!!controls.count && (
              <button
                onClick={() => {
                  if (confirm) void feedback("clear");
                  setConfirm(!confirm);
                }}
              >
                {confirm ? "确认清空" : "清空 " + controls.count + " 条记录"}
              </button>
            )}
            {confirm && <button onClick={() => setConfirm(false)}>取消</button>}
          </div>
          {controls.recent
            .filter((e) => lookup.has(e.id))
            .map((e) => (
              <p key={e.id + e.action}>
                {
                  ({ more: "多看", less: "少看", save: "稍后读", study: "学习" } as Record<string, string>)[
                    e.action
                  ]
                }{" "}
                · {lookup.get(e.id)!.title}
                <button onClick={() => void feedback("undo", e.id)}>撤销该文反馈</button>
              </p>
            ))}
        </details>
      )}
    </section>
  );
}

export function DailyIntro({
  pick,
  controls,
  onFeedback,
  done,
}: {
  pick: Pick;
  controls?: Controls;
  onFeedback: (kind: "more" | "less") => Promise<boolean>;
  done: ReadonlySet<string>;
}) {
  const step = tracks[pick.track]?.steps.find((s) => !done.has(s.id));
  const response = controls?.recent.find(
    (e) => e.id === pick.id && (e.action === "more" || e.action === "less"),
  );
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  async function submit(kind: "more" | "less") {
    setPending(true);
    setFailed(!(await onFeedback(kind)));
    setPending(false);
  }
  return (
    <aside className="daily-intro">
      <b>
        {roleNames[pick.role]} · {topicName(pick.topic)}
      </b>
      {step && (
        <details>
          <summary>先想一个问题　{step.ask}</summary>
          <p>{step.answer}</p>
        </details>
      )}
      {controls?.enabled && (
        <div className="row wrap">
          <button disabled={pending} onClick={() => void submit("more")}>
            多看此类
          </button>
          <button disabled={pending} onClick={() => void submit("less")}>
            少看此类
          </button>
          {failed ? (
            <span role="alert">未保存，请稍后重试</span>
          ) : (
            response && (
              <span role="status">已选择{response.action === "more" ? "多看" : "少看"} · 下期生效</span>
            )
          )}
        </div>
      )}
    </aside>
  );
}

function shortDate(item: IntelItem) {
  const time = sourceDate(item);
  return Number.isFinite(time) ? new Date(time + 8 * 3600000).toISOString().slice(5, 10) : "";
}

export function RecentTopics({
  items,
  day,
  open,
}: {
  items: readonly IntelItem[];
  day?: string;
  open: (item: IntelItem) => void;
}) {
  const themes = useMemo(() => recentTopics(items), [items, day]);
  const lookup = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  if (!themes.length) return null;
  return (
    <details className="daily-trends">
      <summary>近期多篇提及 · {themes.map((t) => t.name).join(" / ")}</summary>
      <p>近两周至少两条资料提及，最近七天仍有进展。按来源日期排列，含尚未生成长解读的资料。</p>
      {themes.map((t) => (
        <section key={t.name}>
          <strong>{t.name}</strong>
          {t.ids.map((id) => {
            const item = lookup.get(id)!;
            return (
              <button key={id} onClick={() => open(item)}>
                <span>{item.title}</span>
                <small>
                  {shortDate(item)} · {item.portalName} ·{" "}
                  {readingState(item).summary ? "已总结" : "提要或原文"}
                </small>
              </button>
            );
          })}
        </section>
      ))}
    </details>
  );
}

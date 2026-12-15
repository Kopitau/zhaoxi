import type { VpsSyncStatus } from "../api.ts";

type Config = VpsSyncStatus["config"];
const labels = {
  idle: "等待可处理的资料",
  checking: "正在核对队列",
  paused: "翻译已暂停",
  busy: "等待本机队列空闲",
  budget: "本机今日自动调用预算已用完",
  limit: "已达到本机今日上限",
  curating: "正在整理摘要",
  translating: "正在提取和翻译全文",
  sharing: "正在核对同步结果",
  error: "本轮未完成",
};
const health = {
  idle: "尚未采集",
  ok: "正常",
  empty: "无新增匹配",
  partial: "部分来源未完成",
  limited: "请求受限",
  error: "采集失败",
};
const format = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function CoordinationSettings({
  status,
  draft,
  disabled,
  patch,
}: {
  status: VpsSyncStatus;
  draft: Config;
  disabled: boolean;
  patch: (next: Partial<Config>) => void;
}) {
  const supported =
    draft.enabled &&
    draft.syncIntel &&
    draft.syncMode === "push_and_pull" &&
    draft.vpsUrl.startsWith("https://") &&
    status.connected &&
    status.deviceRole === "desktop";
  const state = status.coordination;
  const queue = state?.queue;
  return (
    <details className="manual-connection">
      <summary>VPS 采集与协同翻译{draft.coordinateIntel ? " · 已选择" : ""}</summary>
      <p className="help-text">
        需在你的 VPS 单独部署采集服务。服务器按管理员配置定时采集，电脑关机时仍会排队。
        领取任务会用本机模型整理和翻译全文，可能产生费用。只处理本机已启用、与 VPS
        相同的公开来源及命中关注主题的资料。
      </p>
      <label className="check-label">
        <input
          type="checkbox"
          checked={!!draft.coordinateIntel}
          disabled={disabled || (!supported && !draft.coordinateIntel)}
          onChange={(event) => patch({ coordinateIntel: event.target.checked })}
        />
        在这台电脑上自动领取翻译任务
      </label>
      {!supported && <p className="help-text">请先通过 HTTPS 完成一次电脑配对与双向资讯同步。</p>}
      {draft.coordinateIntel && (
        <>
          <label className="field">
            本机每日最多领取（篇）
            <input
              className="input"
              type="number"
              min={1}
              max={50}
              step={1}
              disabled={disabled}
              value={draft.coordinationLimit || ""}
              onChange={(event) => patch({ coordinationLimit: Number(event.target.value) })}
            />
          </label>
          <p className="help-text">
            每篇可多次调用模型，失败尝试也计入上限。确认由 VPS
            采集的来源会跳过本机每日收集，手动刷新仍可使用。可在「收集与翻译」暂停。
          </p>
          {state && (
            <section>
              <p role="status">
                {labels[state.phase]} · 今日已领取 {state.claimedToday} 篇
              </p>
              {state.title && <p className="help-text">{state.title}</p>}
              {state.message && <p className="help-text">{state.message}</p>}
              {state.lastCompleted && <p className="help-text">上次完成于 {format(state.lastCompleted)}</p>}
              {queue && (
                <details>
                  <summary>
                    VPS 有 {queue.pending} 篇待处理，{queue.working} 篇正在处理，{queue.failed} 篇待检查
                  </summary>
                  <p className="help-text">
                    已完成 {queue.complete} 篇。连续失败的任务需要管理员检查后再排队。
                  </p>
                  {queue.sources.map((source) => (
                    <p key={source.source} className="help-text">
                      <b>{source.name}</b> · {health[source.status]} · 上次匹配 {source.received} 篇
                      {source.lastAt && (
                        <>
                          {" "}
                          · {format(source.lastAt)} · 下次采集 {format(source.nextAt)}
                        </>
                      )}
                    </p>
                  ))}
                </details>
              )}
            </section>
          )}
        </>
      )}
    </details>
  );
}

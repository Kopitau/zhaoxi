import { subjectLabels } from "../../../../packages/research-library/src/intake.ts";
import { CoordinationSettings } from "./CoordinationSettings.tsx";
import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { mobilePairingCode } from "./pairingCode.ts";
import { Copy, Laptop, QrCode, RefreshCw, Smartphone } from "lucide-react";
import { wagentApi, type VpsSyncDevice, type VpsSyncStatus } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

type SyncConfig = VpsSyncStatus["config"];
const phases = {
  connecting: "正在验证连接",
  intel: "正在同步资讯",
  library: "正在同步书库",
  bilingual: "正在同步双语全文",
};
export function syncLabel(s: VpsSyncStatus | null) {
  if (!s) return "正在读取同步状态";
  if (!s.config.enabled) return "同步已关闭";
  if (s.phase && s.transfer) {
    const { action, index, total, percent } = s.transfer;
    const label = { upload: "上传原件", download: "下载原件", check: "核对书库", translations: "核对译文" }[
      action
    ];
    return `${label} ${index}/${total}${percent === undefined ? "" : " · " + percent + "%"}`;
  }
  const time = s.lastSuccessAt
    ? new Date(s.lastSuccessAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : "";
  const base = s.phase
    ? phases[s.phase]
    : s.lastError
      ? "最近同步未完成"
      : time
        ? "同步完成"
        : "等待首次同步";
  return time ? `${base} · ${s.phase || s.lastError ? "上次完成于 " : ""}${time}` : base;
}
type DeviceAction = "approve" | "deny" | "revoke";
const options = [
  ["syncIntel", "资讯、简报与关注规则", "含原文摘录、关联的双语全文。采编对话保留在本机。"],
  ["syncLibrary", "书库目录与双语正文", "含原文段落、机器翻译和手工改译。"],
  [
    "syncOriginals",
    "上传文献原件",
    "支持 PDF、EPUB 和完整的文章或纯文本正文。Office、音视频、附件和分页文稿的原件请使用备份迁移。",
  ],
  ["syncProgress", "同步本机阅读进度", "翻页后自动上传位置和百分比。遇到其他设备的新进度会先核对。"],
  [
    "syncNotes",
    "上传本机笔记与批注",
    "含 Markdown、TXT、Office、HTML、字幕及媒体文稿的目录与可同步文字，另含笔记、批注、标记和术语备注。分页文稿同样需要勾选。",
  ],
] as const;
const direction = { push_and_pull: "双向同步", pull_only: "仅拉取", push_only: "仅推送" };
const actionNames = { approve: "批准", deny: "拒绝", revoke: "撤销" };

export function VpsSyncModal({
  onClose,
  onStatusChanged,
}: {
  open: boolean;
  onClose: () => void;
  onStatusChanged: (status: VpsSyncStatus) => void;
}) {
  const [status, setStatus] = useState<VpsSyncStatus | null>(null);
  const [draft, setDraft] = useState<SyncConfig | null>(null);
  const [token, setToken] = useState("");
  const [clear, setClear] = useState(false);
  const [devices, setDevices] = useState<VpsSyncDevice[] | null>(null);
  const [tab, setTab] = useState("sync");
  const fields = useRef<HTMLDivElement>(null);
  // Return to the live status once on an explicit start. Polling never moves
  // the scroll position while the user is checking the selected categories.
  function revealProgress() {
    if (tab === "sync") fields.current?.scrollTo({ top: 0 });
    else setTab("sync");
  }
  const [showCode, setShowCode] = useState(false);
  const [confirmFocus, setConfirmFocus] = useState<string | null>(null);
  const [action, setAction] = useState<{
    device: VpsSyncDevice;
    action: DeviceAction;
    role: "desktop" | "mobile";
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean } | null>(null);
  function receive(st: VpsSyncStatus) {
    setStatus(st);
    setDraft(
      st.pairing && !st.config.hasDeviceToken
        ? { ...st.config, vpsUrl: st.pairing.vpsUrl, workerId: st.pairing.workerId }
        : st.config,
    );
    onStatusChanged(st);
    setClear(false);
    setToken("");
    setDevices(null);
  }
  useEffect(() => {
    let live = true;
    wagentApi
      .getVpsStatus()
      .then((st) => {
        if (live) receive(st);
      })
      .catch((e) => {
        if (live) setResult({ text: errorText(e), error: true });
      });
    return () => {
      live = false;
    };
  }, []);
  // Refresh activity in the open dialog without replacing edited fields or a pending device choice.
  const monitor = !!status?.config.enabled;
  useEffect(() => {
    if (!monitor) return;
    let live = true;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const fresh = await wagentApi.getVpsStatus();
        if (live) {
          setStatus((current) =>
            current && JSON.stringify(current.config) === JSON.stringify(fresh.config) ? fresh : current,
          );
          onStatusChanged(fresh);
        }
      } catch {
        /* A manual test or sync reports its own error. */
      } finally {
        pending = false;
      }
    }, 2500);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [monitor, onStatusChanged]);
  async function run(callback: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setResult(null);
    try {
      await callback();
    } catch (e) {
      setResult({ text: errorText(e), error: true });
    } finally {
      setBusy(false);
    }
  }
  function patch(next: Partial<SyncConfig>) {
    setConfirmFocus(null);
    if (draft) {
      const cfg = { ...draft, ...next };
      if (
        !cfg.enabled ||
        !cfg.syncIntel ||
        cfg.syncMode !== "push_and_pull" ||
        cfg.vpsUrl !== status?.config.vpsUrl
      )
        cfg.coordinateIntel = false;
      setDraft(cfg);
    }
    setResult(null);
  }
  const changed = !!draft && (JSON.stringify(draft) !== JSON.stringify(status?.config) || !!token || clear);
  const sameServer = status?.config.vpsUrl === draft?.vpsUrl.trim().replace(/\/+$/u, "");
  const replacingConnection = !!status?.config.hasDeviceToken && (!sameServer || clear || !!token.trim());
  const canAuth =
    !!draft?.vpsUrl.trim() && (!!token.trim() || (!clear && sameServer && draft.hasDeviceToken));
  const uploadAllowed = draft?.syncMode !== "pull_only" && status?.deviceRole !== "mobile";
  const loadDevices = async () => setDevices((await wagentApi.listVpsDevices()).devices);
  const server = status?.config.vpsUrl || "";
  const waiting =
    status?.pairing &&
    status.pairing.vpsUrl === draft?.vpsUrl.trim().replace(/\/+$/u, "") &&
    status.pairing.workerId === draft.workerId.trim()
      ? status.pairing
      : undefined;
  const setup = !!draft && !draft.hasDeviceToken && !token && !clear;
  const chooseReadingSync = () =>
    patch({
      enabled: true,
      syncMode: "push_and_pull",
      syncLibrary: true,
      syncProgress: true,
      syncNotes: true,
      syncOriginals: true,
    });
  const code = !changed && canAuth ? mobilePairingCode(server) : null;
  // While someone is looking at an address card, wait briefly for their phone.
  // Only a manual approval after checking the code authorizes that phone.
  useEffect(() => {
    if (!showCode || !code || tab !== "devices" || action || busy) return;
    let cancelled = false;
    let timer = 0;
    const expires = Date.now() + 120_000;
    let existingRequests: Set<string> | undefined;
    const check = async () => {
      if (cancelled || Date.now() > expires) return;
      try {
        if (!document.hidden) {
          const result = await wagentApi.listVpsDevices();
          if (cancelled) return;
          setDevices(result.devices);
          const requests = result.devices.filter((d) => d.status === "pending");
          // A previously pending phone must not keep another phone from seeing the code.
          existingRequests ??= new Set(requests.map((d) => d.id));
          if (requests.some((d) => !existingRequests!.has(d.id))) {
            setShowCode(false);
            return;
          }
        }
      } catch (error) {
        if (!cancelled) setResult({ text: errorText(error), error: true });
        return;
      }
      if (!cancelled) timer = window.setTimeout(() => void check(), 4000);
    };
    void check();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [showCode, code, tab, action, busy]);
  return (
    <Dialog title="设备同步" wide onClose={onClose}>
      <div className="dialog-body sync-body">
        <div className="segmented">
          {[
            ["sync", "同步内容"],
            ["connection", "服务器连接"],
            ["devices", "设备与配对"],
          ].map(([k, v]) => (
            <button
              key={k}
              aria-pressed={tab === k}
              onClick={() => {
                setTab(k!);
                setShowCode(false);
                setConfirmFocus(null);
                setResult(null);
                setAction(null);
              }}
            >
              {v}
            </button>
          ))}
        </div>
        {replacingConnection && tab !== "devices" && (
          <p className="help-text" role="status">
            更换服务器、服务路径或设备令牌后，会关闭自动同步并清空同步范围。请先保存连接，再为新目标选择同步内容和方向。
          </p>
        )}
        {result && <Notice {...result} onDismiss={() => setResult(null)} />}
        {!draft || !status ? (
          <p>{result ? "无法读取同步设置" : "正在读取同步设置…"}</p>
        ) : (
          <>
            <div className="sync-fields" key={tab} ref={fields}>
              {tab === "sync" && (
                <>
                  <div className="row">
                    <label className="check-label">
                      <input
                        type="checkbox"
                        className="switch"
                        checked={!replacingConnection && draft.enabled}
                        disabled={replacingConnection}
                        onChange={(e) => patch({ enabled: e.target.checked })}
                      />
                      自动同步
                    </label>
                    <span className="spacer" />
                    <span className="help-text" role="status">
                      {replacingConnection
                        ? "请先保存连接"
                        : changed
                          ? draft.enabled
                            ? "保存后生效"
                            : "修改待保存"
                          : syncLabel(status)}
                    </span>
                  </div>
                  {status.lastError && <Notice error text={`上次尝试未完成。 ${status.lastError}`} />}
                  {!changed && status.focusConflict && (
                    <details className="manual-connection">
                      <summary>关注规则不同，已保留两端的选择</summary>
                      {(
                        [
                          ["本机", status.focusConflict.current],
                          ["云端", status.focusConflict.incoming],
                        ] as const
                      ).map(([label, focus]) => (
                        <p key={label}>
                          <b>{label}</b> ·{" "}
                          {focus.focusTopics
                            .map(
                              (t) =>
                                t.label +
                                "（权重 " +
                                t.weight +
                                (t.quota ? "，每期 " + t.quota + " 篇" : "") +
                                (t.expiresAt ? "，至 " + t.expiresAt.slice(0, 10) : "") +
                                "）",
                            )
                            .join("、") || "无主题"}
                          <br />
                          严格匹配{focus.strictFocus ? "开启" : "关闭"} · 排除词{" "}
                          {focus.excludedTopics.join("、") || "无"}
                          <br />
                          排除主题{" "}
                          {focus.blockedSubjects === undefined
                            ? "旧版未设置，填入时保留本机选择"
                            : focus.blockedSubjects.map((id) => subjectLabels[id]).join("、") || "无"}
                          <br />
                          检查来源摘录 ·{" "}
                          {focus.blockedSubjectsInExcerpt === undefined
                            ? "保留本机选择"
                            : focus.blockedSubjectsInExcerpt
                              ? "开启"
                              : "关闭"}
                        </p>
                      ))}
                      <p className="help-text">
                        可保持各自设置，或在「采编偏好 →
                        关注主题」查看并填入云端规则。更新云端只替换上面显示的关注规则。
                      </p>
                      {confirmFocus === status.focusConflict.confirmation ? (
                        <div className="row wrap">
                          <button
                            className="btn btn-primary"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                receive(await wagentApi.publishSharedFocus(confirmFocus));
                                setConfirmFocus(null);
                                setResult({ text: "已将本机关注规则保存到云端。" });
                              })
                            }
                          >
                            确认替换云端关注规则
                          </button>
                          <button className="btn" onClick={() => setConfirmFocus(null)}>
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          className="btn"
                          disabled={busy}
                          onClick={() => setConfirmFocus(status.focusConflict!.confirmation)}
                        >
                          用本机关注规则更新云端
                        </button>
                      )}
                    </details>
                  )}
                  <div className="field-pair">
                    <label className="field">
                      同步方向
                      <select
                        className="select"
                        value={replacingConnection ? "pull_only" : draft.syncMode}
                        disabled={replacingConnection}
                        onChange={(e) => patch({ syncMode: e.target.value as SyncConfig["syncMode"] })}
                      >
                        {Object.entries(direction).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      同步间隔（秒）
                      <input
                        type="number"
                        min="5"
                        max="300"
                        step="1"
                        className="input"
                        value={draft.pollIntervalMs / 1000 || ""}
                        onChange={(e) => patch({ pollIntervalMs: Number(e.target.value) * 1000 })}
                      />
                    </label>
                  </div>
                  <section>
                    {options.map(([key, name, help]) => {
                      const extra =
                        key === "syncOriginals" || key === "syncNotes" || key === "syncProgress";
                      return (
                        <label key={key} className="source-row check-label">
                          <input
                            type="checkbox"
                            checked={!replacingConnection && draft[key]}
                            disabled={
                              replacingConnection || (extra && (!uploadAllowed || !draft.syncLibrary))
                            }
                            onChange={(e) => patch({ [key]: e.target.checked })}
                          />
                          <span>
                            {name}
                            <small>{help}</small>
                          </span>
                          {extra && <small>可选</small>}
                        </label>
                      );
                    })}
                  </section>
                  <p className="help-text">
                    配对后可在手机上续读和批注。上传原件、进度与笔记需开启书库同步。问答记录保留在本机。
                  </p>
                  <CoordinationSettings
                    status={status}
                    draft={draft}
                    disabled={busy || !!token || clear || !sameServer}
                    patch={patch}
                  />
                  {!canAuth ? (
                    <button className="btn btn-primary" onClick={() => setTab("connection")}>
                      {status.pairing ? "查看配对申请" : "连接这台电脑"}
                    </button>
                  ) : (
                    status.deviceRole !== "mobile" &&
                    (!draft.syncLibrary ||
                      !draft.syncProgress ||
                      !draft.syncOriginals ||
                      !draft.syncNotes ||
                      draft.syncMode !== "push_and_pull") && (
                      <button
                        className="btn"
                        disabled={busy || replacingConnection}
                        onClick={chooseReadingSync}
                      >
                        选中原件、进度和笔记双向同步
                      </button>
                    )
                  )}
                </>
              )}
              {tab === "connection" && (
                <>
                  <label className="field">
                    VPS 地址
                    <input
                      className="input"
                      placeholder="https://example.org/zhaoxi"
                      disabled={busy}
                      value={draft.vpsUrl}
                      onChange={(e) => patch({ vpsUrl: e.target.value })}
                    />
                  </label>
                  {sameServer && status.viaSsh && (
                    <span className="help-text">
                      通过本机 SSH 配置连接，使用原服务器的 HTTPS 证书验证身份。
                    </span>
                  )}
                  <label className="field">
                    设备名称
                    <input
                      className="input"
                      value={draft.workerId}
                      maxLength={setup ? 40 : 120}
                      disabled={busy}
                      onChange={(e) => patch({ workerId: e.target.value })}
                    />
                  </label>
                  {setup && (
                    <section className="computer-pair">
                      {waiting ? (
                        <>
                          <div role="status">
                            <span>这台电脑的确认码</span>
                            <strong aria-label="六位配对确认码">
                              {waiting.code.slice(0, 3)} {waiting.code.slice(3)}
                            </strong>
                            <p>
                              在已连接的电脑上打开「设备与配对」，点「获取设备」。核对名称、确认码和电脑权限后批准。
                            </p>
                          </div>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                try {
                                  const ready = await wagentApi.finishComputer(waiting.session);
                                  receive(ready);
                                  setDraft({ ...ready.config, enabled: true });
                                  setTab("sync");
                                  setResult({ text: "这台电脑已配对。请核对同步范围，保存后开始同步。" });
                                } catch (error) {
                                  const now = await wagentApi.getVpsStatus();
                                  setStatus(now);
                                  throw error;
                                }
                              })
                            }
                          >
                            已批准，完成配对
                          </button>
                        </>
                      ) : (
                        <>
                          <div>
                            <b>用已连接的电脑批准</b>
                            <p>在原电脑核对六位码即可，无需复制令牌。</p>
                          </div>
                          <button
                            className="btn btn-primary"
                            type="button"
                            disabled={busy || !draft.workerId.trim() || !draft.vpsUrl.trim()}
                            onClick={() =>
                              void run(async () => {
                                const pairing = await wagentApi.requestComputer(
                                  draft.vpsUrl,
                                  draft.workerId,
                                );
                                setStatus({ ...status, pairing });
                                setDraft({ ...draft, vpsUrl: pairing.vpsUrl, workerId: pairing.workerId });
                              })
                            }
                          >
                            申请电脑配对
                          </button>
                        </>
                      )}
                    </section>
                  )}
                  <details className="manual-connection">
                    <summary>
                      {draft.hasDeviceToken ? "令牌和高级设置" : "使用已有令牌或配置远端知识库"}
                    </summary>
                    <label className="field">
                      设备令牌
                      <input
                        className="input"
                        autoComplete="off"
                        type="password"
                        disabled={clear || busy}
                        value={token}
                        placeholder={
                          draft.hasDeviceToken && sameServer ? "已保存，留空沿用" : "仅填写这台电脑的令牌"
                        }
                        onChange={(e) => {
                          setToken(e.target.value);
                          if (e.target.value.trim()) patch({ coordinateIntel: false });
                        }}
                      />
                    </label>
                    {draft.hasDeviceToken && (
                      <label className="check-label">
                        <input
                          type="checkbox"
                          checked={clear}
                          onChange={(e) => {
                            setClear(e.target.checked);
                            if (e.target.checked) {
                              setToken("");
                              patch({ enabled: false });
                            }
                          }}
                        />
                        保存时清除旧令牌并关闭同步
                      </label>
                    )}
                    {!sameServer && draft.hasDeviceToken && (
                      <p className="help-text">更换服务器后需要填写新令牌，或清除旧令牌后重新配对。</p>
                    )}
                    <label className="field">
                      远端知识库 MCP 地址（可选）
                      <input
                        className="input"
                        value={draft.wkbMcpUrl}
                        onChange={(e) => patch({ wkbMcpUrl: e.target.value })}
                      />
                    </label>
                  </details>
                </>
              )}
              {tab === "devices" && (
                <>
                  <div className="row">
                    <button
                      type="button"
                      className="btn"
                      disabled={!code || busy}
                      aria-expanded={showCode}
                      onClick={() => {
                        setShowCode(!showCode);
                        setResult(null);
                      }}
                    >
                      <QrCode size={16} />
                      {showCode ? "收起连接码" : "手机连接码"}
                    </button>
                    <span className="spacer" />
                    <button
                      className="btn"
                      disabled={busy || changed || !canAuth}
                      onClick={() => void run(loadDevices)}
                    >
                      <RefreshCw size={14} />
                      获取设备
                    </button>
                  </div>
                  {(changed || !canAuth) && <p className="help-text">请先保存有效的连接。</p>}
                  {!changed && canAuth && !code && (
                    <p className="help-text">手机连接码需要有效的 HTTPS 服务地址。</p>
                  )}
                  {showCode && code && (
                    <section className="mobile-address">
                      <QRCodeSVG
                        value={code}
                        title="朝夕资料库连接码"
                        role="img"
                        marginSize={4}
                        level="M"
                        size={174}
                      />
                      <div>
                        <h3>用朝夕连接资料库</h3>
                        <p>在手机上选“拍摄连接码”，核对服务地址后申请配对。也可以直接输入下面的地址。</p>
                        <div className="row">
                          <code>{server}</code>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label="复制服务地址"
                            title="复制服务地址"
                            onClick={() =>
                              void run(async () => {
                                await navigator.clipboard.writeText(server);
                                setResult({ text: "服务地址已复制。" });
                              })
                            }
                          >
                            <Copy size={15} />
                          </button>
                        </div>
                        <p className="help-text">
                          连接码只含地址。请核对手机显示的六位确认码，再批准对应设备。
                        </p>
                      </div>
                    </section>
                  )}
                  {devices?.some((d) => d.status === "pending") && (
                    <p className="help-text" role="status">
                      请核对名称、六位确认码和设备类型。电脑可上传原件，手机可回传进度与笔记。
                    </p>
                  )}
                  {devices?.length === 0 && !showCode && <p>当前没有设备。</p>}
                  {devices
                    ?.slice()
                    .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"))
                    .map((device) => (
                      <div key={device.id} className="source-row wrap">
                        {device.role === "mobile" ? <Smartphone size={19} /> : <Laptop size={19} />}
                        <div className="source-text">
                          <strong>{device.name}</strong>
                          <small>
                            {device.role === "desktop" ? "电脑" : "手机"} ·{" "}
                            {
                              {
                                active: "已连接",
                                pending: "等待配对",
                                denied: "已拒绝",
                                revoked: "已撤销",
                              }[device.status]
                            }{" "}
                            {device.status === "pending" ? device.code : ""}
                          </small>
                        </div>
                        {action?.device.id === device.id ? (
                          <>
                            {action.action === "approve" && (
                              <select
                                aria-label="设备权限"
                                className="select device-role"
                                value={action.role}
                                onChange={(e) =>
                                  setAction({ ...action, role: e.target.value as "desktop" | "mobile" })
                                }
                              >
                                <option value="mobile">手机</option>
                                <option value="desktop">电脑</option>
                              </select>
                            )}
                            <button
                              className="btn btn-primary"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await wagentApi.manageVpsDevice(
                                    device.id,
                                    action.action,
                                    action.action === "approve" ? action.role : undefined,
                                  );
                                  setAction(null);
                                  await loadDevices();
                                  setResult({ text: "设备状态已更新。" });
                                })
                              }
                            >
                              确认{actionNames[action.action]}
                            </button>
                            <button className="btn" onClick={() => setAction(null)}>
                              取消
                            </button>
                          </>
                        ) : (
                          (device.status === "pending"
                            ? (["approve", "deny"] as const)
                            : device.status === "active"
                              ? (["revoke"] as const)
                              : []
                          ).map((a) => (
                            <button
                              key={a}
                              className="btn"
                              disabled={busy}
                              onClick={() => setAction({ device, action: a, role: device.role })}
                            >
                              {actionNames[a]}
                            </button>
                          ))
                        )}
                      </div>
                    ))}
                </>
              )}
            </div>
            {tab !== "devices" &&
              !(tab === "connection" && setup && draft.wkbMcpUrl === status.config.wkbMcpUrl) && (
                <div className="dialog-actions">
                  {tab === "connection" ? (
                    <button
                      className="btn"
                      disabled={busy || !canAuth}
                      onClick={() =>
                        void run(async () => {
                          const tested = await wagentApi.testVps({
                            vpsUrl: draft.vpsUrl,
                            deviceToken: token || undefined,
                          });
                          setResult({ text: tested.message, error: !tested.ok });
                        })
                      }
                    >
                      测试连接
                    </button>
                  ) : (
                    <button
                      className="btn"
                      disabled={busy || changed || !status.config.enabled}
                      onClick={() =>
                        void run(async () => {
                          revealProgress();
                          const res = await wagentApi.syncVpsNow();
                          setResult({
                            text: `资讯上传 ${res.intelPushed}、下载 ${res.intelPulled}，双语全文上传 ${res.bilingualPushed}、下载 ${res.bilingualPulled}，原件上传 ${res.originalsPushed}，书库下载 ${res.libraryPulled}，进度上传 ${res.positionsPushed ?? 0}、下载 ${res.positionsPulled}，笔记上传 ${res.notesPushed}、下载 ${res.notesPulled}。${res.warnings.join("；")}`,
                            error: !res.ok,
                          });
                          receive(await wagentApi.getVpsStatus());
                        })
                      }
                    >
                      <RefreshCw size={14} className={busy ? "spin" : ""} />
                      立即同步
                    </button>
                  )}
                  <button
                    className="btn btn-primary"
                    disabled={
                      busy ||
                      !changed ||
                      (!replacingConnection &&
                        draft.enabled &&
                        (!canAuth || (!draft.syncIntel && !draft.syncLibrary))) ||
                      draft.pollIntervalMs < 5000 ||
                      draft.pollIntervalMs > 300000 ||
                      (draft.coordinateIntel &&
                        (!Number.isInteger(draft.coordinationLimit) ||
                          draft.coordinationLimit < 1 ||
                          draft.coordinationLimit > 50))
                    }
                    onClick={() =>
                      void run(async () => {
                        const saved = await wagentApi.updateVpsConfig({
                          ...draft,
                          deviceToken: token || undefined,
                          clearDeviceToken: clear,
                        });
                        receive(saved);
                        const reset = saved.config.connectionId !== status.config.connectionId;
                        if (reset || (saved.config.enabled && !status.config.enabled)) revealProgress();
                        setResult({
                          text: reset
                            ? "连接已更换，自动同步已关闭。请为新连接重新选择方向和同步范围。"
                            : "同步设置已保存。",
                        });
                      })
                    }
                  >
                    {busy
                      ? "处理中…"
                      : replacingConnection
                        ? "保存连接"
                        : draft.enabled && !status.config.enabled
                          ? "保存并开始同步"
                          : "保存设置"}
                  </button>
                </div>
              )}
          </>
        )}
      </div>
    </Dialog>
  );
}

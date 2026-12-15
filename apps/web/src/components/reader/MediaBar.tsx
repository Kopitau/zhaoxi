import { useEffect, useRef, useState } from "react";
import { wagentApi, type DocumentView } from "../../api.ts";
import "./media-bar.css";

export function mediaTime(value: number) {
  const seconds = Math.max(0, Math.floor(value));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

export function MediaBar({
  doc,
  initialSeconds,
  onJump,
  activeAnchor,
  onChanged,
}: {
  doc: DocumentView;
  initialSeconds?: number;
  onChanged?: (next: DocumentView) => void;
  activeAnchor?: string | null;
  onJump?: (page: number, anchor?: string) => void;
}) {
  const player = useRef<HTMLVideoElement | null>(null);
  const [second, setSecond] = useState(0);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const [issue, setIssue] = useState("");
  const [draft, setDraft] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const media = doc.media;
  const key = "zhaoxi.playback." + doc.entry.id;
  useEffect(() => {
    const node = player.current;
    return () => {
      if (node && node.currentTime > 0) save(node);
    };
  }, [key]);
  if (!media) return null;
  const video = media.kind === "video";
  const selected = media.cues.find((c) => c.anchor && c.anchor === activeAnchor);
  const atTime = (time: number) => media.cues.findLast((c) => c.seconds <= Math.round(time * 1000) / 1000);
  const current = atTime(second);
  const save = (element: HTMLMediaElement) => {
    try {
      localStorage.setItem(key, String(element.ended ? 0 : element.currentTime));
    } catch {
      /* Session-only playback. */
    }
  };
  async function attach(file: File) {
    setBusy(true);
    setIssue("");
    try {
      if (file.size > 8 * 1024 * 1024) throw Error("文稿超过 8 MB。");
      if (doc.entry.revision === undefined) throw Error("请重新打开资料。");
      const format = file.name.split(".").at(-1)?.toLowerCase() ?? "";
      await wagentApi.saveTranscript(doc.entry.id, doc.entry.revision, format, await file.text());
      onChanged?.(await wagentApi.getDocumentView(doc.entry.id));
      setDraft(null);
    } catch (error) {
      setIssue(error instanceof Error ? error.message : "文稿导入失败。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="媒体播放" className={`zx-media-bar ${video && expanded ? "is-open" : ""}`}>
      <video
        ref={player}
        src={media.url}
        aria-label={doc.entry.title}
        preload="metadata"
        controls
        playsInline
        onTimeUpdate={(event) => {
          const position = event.currentTarget.currentTime;
          setSecond(position);
          if (Math.floor(position) % 5 === 0) save(event.currentTarget);
        }}
        onSeeked={(event) => setSecond(event.currentTarget.currentTime)}
        onPause={(event) => {
          setSecond(event.currentTarget.currentTime);
          save(event.currentTarget);
        }}
        onEnded={(event) => save(event.currentTarget)}
        onLoadedMetadata={(event) => {
          let start = initialSeconds;
          if (start === undefined) {
            try {
              start = Number(localStorage.getItem(key));
            } catch {
              /* Not persisted. */
            }
          }
          if (start && Number.isFinite(start) && start > 0 && start < event.currentTarget.duration)
            event.currentTarget.currentTime = start;
        }}
        onError={() => setError(true)}
      />
      {video && (
        <button className="btn" type="button" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "收起画面" : "显示画面"}
        </button>
      )}
      <input
        ref={picker}
        type="file"
        hidden
        accept=".srt,.vtt,.txt"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          setIssue("");
          if (file) setDraft(file);
        }}
      />
      {draft ? (
        <div className="row wrap">
          <span>将用《{draft.name}》替换当前文稿，保留媒体原件。</span>
          <button disabled={busy} className="btn" onClick={() => void attach(draft)}>
            确认导入
          </button>
          <button disabled={busy} className="btn" onClick={() => setDraft(null)}>
            取消
          </button>
        </div>
      ) : (
        <button type="button" className="btn" onClick={() => picker.current?.click()}>
          导入字幕或文稿
        </button>
      )}
      {issue && <span role="alert">{issue}</span>}
      {error ? (
        <span role="status">本机无法播放此格式，可继续阅读文稿。</span>
      ) : (
        <>
          {selected && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                const node = player.current;
                if (node) {
                  node.currentTime = selected.seconds;
                  void node.play().catch(() => setIssue("请使用播放器中的播放按钮。"));
                }
              }}
            >
              从 {mediaTime(selected.seconds)} 播放
            </button>
          )}
          {current?.anchor && onJump && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                const cue = atTime(player.current?.currentTime ?? second);
                if (cue?.anchor) onJump(cue.page ?? 1, cue.anchor);
              }}
            >
              定位当前字幕
            </button>
          )}
        </>
      )}
    </section>
  );
}

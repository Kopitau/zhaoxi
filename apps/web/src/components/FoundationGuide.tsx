import { useEffect, useRef, useState } from "react";
import { Dialog, errorText } from "./Dialog.tsx";
import { lessons, nextLesson, tracks, type Lesson } from "./foundations.ts";
import { wagentApi } from "../api.ts";

export function useFoundationGuide() {
  const [done, setDone] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("intel.foundations.done") ?? "[]");
      return new Set(lessons.filter((s) => Array.isArray(saved) && saved.includes(s.id)).map((s) => s.id));
    } catch { return new Set<string>(); }
  });
  const [track, setTrack] = useState(() => {
    const n = Number(localStorage.getItem("intel.foundations.track"));
    return tracks[n] ? n : 0;
  });
  function pick(n: number) {
    setTrack(n);
    localStorage.setItem("intel.foundations.track", String(n));
  }
  function toggle(id: string) {
    const next = new Set(done);
    if (next.has(id)) next.delete(id); else next.add(id);
    localStorage.setItem("intel.foundations.done", JSON.stringify([...next]));
    setDone(next);
    return next;
  }
  return { track, pick, done, toggle, next: nextLesson(done, track) };
}

export function FoundationGuide({ guide, close, open, apply }: {
  guide: ReturnType<typeof useFoundationGuide>; close: () => void;
  open: (id: string) => void; apply: () => void;
}) {
  const { track, done, next, pick, toggle } = guide;
  const [selected, setSelected] = useState(next ?? tracks[track]!.steps[0]!);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const group = tracks.find((t) => t.steps.includes(selected))!;
  const index = group.steps.indexOf(selected);
  function show(step: Lesson) {
    setError("");
    setSelected(step);
    pick(tracks.findIndex((t) => t.steps.includes(step)));
  }
  async function read() {
    setSaving(true);
    setError("");
    try {
      const { entry } = await wagentApi.saveUrl(selected.url, selected.title);
      if (alive.current) open(entry.id);
    } catch (err) {
      setError(errorText(err) + " 可访问原站，稍后再试。");
    } finally { setSaving(false); }
  }
  return <Dialog title="从零开始 · 阅读路线" wide onClose={close}>
    <div className="dialog-body foundation-guide">
      <div className="row wrap">
        <select aria-label="学习方向" disabled={saving} value={tracks.indexOf(group)} onChange={(e) => {
          const steps = tracks[Number(e.target.value)]!.steps;
          show(steps.find((s) => !done.has(s.id)) ?? steps[0]!);
        }}>
          {tracks.map((t, i) => <option value={i} key={t.name}>{t.name}　{t.steps.filter((s) => done.has(s.id)).length}/{t.steps.length}</option>)}
        </select>
        <button className="source-action" disabled={saving} onClick={() => { pick(tracks.indexOf(group)); apply(); }}>按这条路线排序</button>
      </div>
      <p>{group.intro}</p>
      <div className="foundation-chapters" role="group" aria-label="本阶段阅读顺序">
        {group.steps.map((s, i) => <button key={s.id} disabled={saving} aria-pressed={s.id === selected.id}
          onClick={() => show(s)}>{done.has(s.id) ? "✓ " : ""}{i + 1} · {s.goal}</button>)}
      </div>
      <article key={selected.id}>
        <small>第 {index + 1} 步 · {selected.kind}</small>
        <h3>{selected.title}</h3>
        <p>{selected.read}</p>
        <div className="row wrap">
          <button className="btn" disabled={saving} onClick={() => void read()}>{saving ? "正在读取…" : "收进书库并阅读"}</button>
          <a href={selected.url} target="_blank" rel="noreferrer">访问原站 ↗</a>
        </div>
        {error && <p role="alert">{error}</p>}
        <h4>读完试着回答</h4>
        <p>{selected.ask}</p>
        <details><summary>看参考答案</summary><p>{selected.answer}</p></details>
      </article>
      <div className="row wrap">
        <button className="read-action" disabled={saving} onClick={() => {
          const updated = toggle(selected.id);
          const upcoming = nextLesson(updated, tracks.indexOf(group));
          if (updated.has(selected.id) && upcoming) show(upcoming);
        }}>{done.has(selected.id) ? "撤销完成" : "我读懂了，继续"}</button>
        <small>本机已完成 {done.size}/{lessons.length} · 可跳读</small>
      </div>
    </div>
  </Dialog>;
}

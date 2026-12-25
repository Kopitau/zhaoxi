import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import type { IntelItem } from "../api.ts";
import { Dialog } from "./Dialog.tsx";
import { keywordChoices, groupsFor, normalizeTerm, subtopicText, termPredicate } from "./subtopics.ts";

const storage = "zhaoxi.subtopics.pinned";
function loadPins(): string[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storage) ?? "[]");
    return Array.isArray(data) ? data.filter((v) => typeof v === "string" && v.trim()) : [];
  } catch {
    return [];
  }
}

export function SubtopicSearch({
  scope,
  topic,
  items,
  value,
  onChange,
}: {
  scope: string;
  topic: string;
  items: readonly IntelItem[];
  value: string;
  onChange: (term: string) => void;
}) {
  const [pins, setPins] = useState(loadPins);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const term = draft.trim();
  const pinned = pins.find((pin) => normalizeTerm(pin) === normalizeTerm(term));
  const keywords = useMemo(() => (editing ? keywordChoices(items) : []), [editing, items]);
  const display = useMemo(() => groupsFor(topic), [topic]);
  const indexed = useMemo(() => (editing ? items.map(subtopicText) : []), [items, editing]);
  const matches = useMemo(
    () => (term ? indexed.filter(termPredicate(term)).length : indexed.length),
    [indexed, term],
  );
  function commit(next: string) {
    onChange(next);
    setEditing(false);
  }
  function toggle() {
    const next = pinned ? pins.filter((pin) => pin !== pinned) : [term, ...pins];
    setPins(next);
    localStorage.setItem(storage, JSON.stringify(next));
  }
  return (
    <>
      <div className="narrow-bar">
        <button
          onClick={() => {
            setDraft(value);
            setEditing(true);
          }}
        >
          <Search size={14} />
          细分搜索
        </button>
        {value && (
          <button className="narrow-selected" aria-label={"清除细分 " + value} onClick={() => commit("")}>
            <span>{value}</span>
            <X size={13} />
          </button>
        )}
        {pins
          .filter((p) => p !== value)
          .map((pin) => (
            <button key={pin} onClick={() => commit(pin)}>
              {pin}
            </button>
          ))}
      </div>
      {editing && (
        <Dialog title="细分搜索" onClose={() => setEditing(false)}>
          <form
            className="dialog-body narrow-picker"
            onSubmit={(e) => {
              e.preventDefault();
              commit(term);
            }}
          >
            <p>
              在「{scope}」内搜索 · {matches} 篇匹配
            </p>
            <input
              className="input"
              aria-label="细分关键词"
              maxLength={80}
              autoFocus
              type="search"
              value={draft}
              placeholder="关键词或方法，例如 JEPA 机器人"
              onChange={(e) => setDraft(e.currentTarget.value)}
            />
            <div className="row wrap">
              <button type="submit" className="btn primary">
                {term ? "查看结果" : "清除细分"}
              </button>
              <button type="button" className="btn" disabled={!term} onClick={toggle}>
                {pinned ? "取消固定" : "固定到本机"}
              </button>
            </div>
            <p>论文只查来源关键词、原题和摘要，文章也查解读。空格分开的词需同时出现，固定不改变订阅。</p>
            {pins.length > 0 && (
              <div className="narrow-options">
                <strong>已固定</strong>
                {pins.map((pin) => (
                  <button key={pin} type="button" onClick={() => setDraft(pin)}>
                    {pin}
                  </button>
                ))}
              </div>
            )}
            {keywords.map((group) => (
              <div className="narrow-options" key={group.source}>
                <strong>{group.source}</strong>
                {group.words.map((word) => (
                  <button type="button" key={word} onClick={() => commit(word)}>
                    {word}
                  </button>
                ))}
              </div>
            ))}
            <p>常用细分 · 支持中英文别名</p>
            {display.map((g) => (
              <div className="narrow-options" key={g.name}>
                <strong>{g.name}</strong>
                {Object.entries(g.topics).map(([key, aliases]) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={value === key}
                    title={aliases?.join(" · ")}
                    onClick={() => commit(key)}
                  >
                    {key}
                  </button>
                ))}
              </div>
            ))}
          </form>
        </Dialog>
      )}
    </>
  );
}

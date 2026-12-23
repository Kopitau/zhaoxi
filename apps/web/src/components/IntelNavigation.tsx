import {
  Archive,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Cloud,
  Inbox,
  Mail,
  MailOpen,
  Rss,
  SlidersHorizontal,
  Tags,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { offerLegacyFocus } from "../../../../packages/research-library/src/intake.ts";
import type { IntelBootstrap } from "../api.ts";
import { sharedFocusDiffers, topicName } from "./intelPresentation.ts";

export const folders = [
  { id: "all", name: "全部资讯", icon: Inbox },
  { id: "unread", name: "未读", icon: Mail },
  { id: "starred", name: "稍后读", icon: Bookmark },
  { id: "read", name: "已读", icon: MailOpen },
  { id: "dismissed", name: "已忽略", icon: Archive },
] as const;
export const categories = [
  { id: "paper", name: "论文" },
  { id: "conference", name: "会议论文" },
  { id: "report", name: "技术报告" },
  { id: "blog", name: "技术文章与博客" },
  { id: "code", name: "开源代码" },
  { id: "model", name: "模型发布" },
  { id: "hf", name: "Hugging Face" },
  { id: "x", name: "动态" },
  { id: "custom", name: "其他" },
] as const;

export type IntelDialog = "foundation" | "director" | "topics" | "shared" | "portals" | "brief";

function TopicLabel({ label }: { label: string }) {
  const name = topicName(label);
  return (
    <span>
      {name}
      {name !== label && <span className="topic-alias">{label}</span>}
    </span>
  );
}

interface NavigationProps {
  data: IntelBootstrap | null;
  folder: string;
  topic: string;
  focus: string[];
  count: (section: string) => number;
  move: (folder: string) => void;
  onTopic: (name: string) => void;
  onDialog: (dialog: IntelDialog) => void;
}

// The list is a dedicated scroll area. Windows may hide native scrollbars,
// so the same viewport can also be moved by keyboard or explicit buttons.
export function IntelNavigation({
  data,
  folder,
  topic,
  focus,
  count,
  move,
  onTopic,
  onDialog,
}: NavigationProps) {
  const [types, setTypes] = useState(() => categories.some((c) => c.id === folder));
  const list = useRef<HTMLDivElement>(null);
  const [state, setState] = useState({ up: false, down: false });
  const different = !!data && sharedFocusDiffers(data);
  const initial = data && offerLegacyFocus(data.profile);
  const unseen =
    data?.cloudFocus?.focusTopics.filter(
      (remote) =>
        !data.profile.currentFocus.some(
          (local) => local.label.trim().toLowerCase() === remote.label.trim().toLowerCase(),
        ),
    ) ?? [];
  const enabled = data?.portals.filter((p) => p.enabled).length ?? 0;
  const key = types ? "kinds" : "topics";
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const measure = () => {
      const up = node.scrollTop > 1;
      const down = node.scrollHeight - node.clientHeight - node.scrollTop > 1;
      setState((old) => (old.up === up && old.down === down ? old : { up, down }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", measure);
    };
  }, [key]);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const active = node.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (active) active.scrollIntoView({ block: "nearest" });
    else node.scrollTop = 0;
  }, [key, topic, folder]);
  useLayoutEffect(() => {
    if (topic) setTypes(false);
  }, [topic]);
  const scrollByPage = (direction: number) => {
    const node = list.current;
    if (node) node.scrollBy({ top: direction * Math.max(36, node.clientHeight - 38) });
  };
  return (
    <aside className="feed-nav" aria-label="资讯筛选">
      <section className="nav-folders" aria-label="阅读状态">
        {folders.map((c) => (
          <button key={c.id} aria-pressed={folder === c.id && !topic} onClick={() => move(c.id)}>
            <c.icon size={16} strokeWidth={1.6} />
            <span>{c.name}</span>
            {c.id !== "all" && <small>{count(c.id) || ""}</small>}
          </button>
        ))}
      </section>
      <div className="nav-switch" role="group" aria-label="筛选方式">
        <button aria-pressed={!types} onClick={() => setTypes(false)}>
          关注主题 <span>{focus.length}</span>
        </button>
        <button aria-pressed={types} onClick={() => setTypes(true)}>
          资料类型
        </button>
        <button
          className="icon-btn"
          title="调整关注主题"
          aria-label="调整关注主题"
          onClick={() => onDialog("topics")}
        >
          <Tags size={15} />
        </button>
      </div>
      <div
        className="nav-scroll"
        ref={list}
        tabIndex={0}
        role="region"
        aria-label={types ? "资料类型列表" : "关注主题列表"}
        onKeyDown={(e) => {
          if (e.altKey || e.ctrlKey || e.metaKey) return;
          const node = e.currentTarget;
          if (e.key === "Home" || e.key === "End") {
            e.preventDefault();
            const buttons = node.querySelectorAll<HTMLButtonElement>("section > button");
            buttons[e.key === "Home" ? 0 : buttons.length - 1]?.focus();
          } else if (e.key === "PageDown" || e.key === "PageUp") {
            e.preventDefault();
            scrollByPage(e.key === "PageDown" ? 1 : -1);
          }
        }}
      >
        <section key={key}>
          {types
            ? categories.map((c) => (
                <button key={c.id} aria-pressed={folder === c.id} onClick={() => move(c.id)}>
                  <span>{c.name}</span>
                  <small>{count(c.id)}</small>
                </button>
              ))
            : focus.map((name) => (
                <button
                  className="topic-link"
                  key={name}
                  title={name}
                  aria-pressed={topic === name}
                  onClick={() => onTopic(topic === name ? "" : name)}
                >
                  <TopicLabel label={name} />
                </button>
              ))}
          {!types && !focus.length && <button onClick={() => onDialog("topics")}>设置关注主题</button>}
          {!types && unseen.length > 0 && (
            <>
              <div className="nav-cloud-title">云端待核对 · {unseen.length} 个</div>
              {unseen.map((t) => (
                <button
                  key={"cloud-" + t.id}
                  className="cloud-topic"
                  title={t.label}
                  onClick={() => onDialog("shared")}
                >
                  <Cloud size={13} />
                  <TopicLabel label={t.label} />
                </button>
              ))}
            </>
          )}
        </section>
      </div>
      {(state.up || state.down) && (
        <div className="nav-pager">
          <button aria-label="向上滚动筛选列表" onClick={() => scrollByPage(-1)} disabled={!state.up}>
            <ChevronUp size={16} />
          </button>
          <span>{types ? "资料类型" : "滚动主题"}</span>
          <button aria-label="向下滚动筛选列表" onClick={() => scrollByPage(1)} disabled={!state.down}>
            <ChevronDown size={16} />
          </button>
        </div>
      )}
      <div className="nav-foot">
        {different && data?.cloudFocus ? (
          <button className="cloud-directions" onClick={() => onDialog("shared")}>
            <Cloud size={15} />
            <span>核对云端 {data.cloudFocus.focusTopics.length} 个主题</span>
          </button>
        ) : (
          initial && (
            <button className="legacy-focus" onClick={() => onDialog("director")}>
              新版关注规则待确认
            </button>
          )
        )}
        <button onClick={() => onDialog("director")}>
          <SlidersHorizontal size={16} />
          采编偏好
        </button>
        <button onClick={() => onDialog("portals")}>
          <Rss size={16} />
          信息源管理<small>{enabled}</small>
        </button>
      </div>
    </aside>
  );
}

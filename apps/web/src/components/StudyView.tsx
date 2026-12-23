import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderInput,
  Layers,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  StudyTree,
  StudyItem,
  StudySubject,
  StudyPlan,
  StudyModule,
  LibraryEntrySummary,
} from "../../../../packages/research-library/src/types.ts";
import { requestJson, type OpenLocation } from "../api.ts";
import { CourseEditor, loadStudyOverview, MaterialRole, StagePanel } from "./StudyPracticePanel.tsx";
import type { StudyOverview } from "../../../../packages/research-library/src/studyPractice.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";
import {
  CONTENT_ROLE_LABELS,
  resolveEntryRole,
} from "../../../../packages/research-library/src/entryTags.ts";
import { shortBookTitle } from "./reader/bookLabels.ts";
import { DocumentCover } from "./reader/DocumentCover.tsx";
import "./study.css";

type Edit =
  | { kind: "subject"; record?: StudySubject }
  | { kind: "plan"; parent: string; record?: StudyPlan }
  | { kind: "module"; parent: string; record?: StudyModule }
  | { kind: "assign"; parent: string }
  | { kind: "move"; item: StudyItem; target?: string }
  | { kind: "remove"; target: "subject" | "plan" | "module" | "item"; id: string; name: string };
interface Props {
  active: boolean;
  libraryChangedAt: string | null;
  searchQuery: string;
  clearSearch: () => void;
  onRead: (id: string, location?: OpenLocation) => void;
  onLibrary: () => void;
}
const labels = { subject: "科目", plan: "学习计划或知识库", module: "模块", item: "资料" };
const statusNames = { todo: "待读", reading: "在读", done: "已读完" } as const;
function entryKindLabel(entry: Pick<LibraryEntrySummary, "kind" | "tags">) {
  const role = resolveEntryRole(entry);
  return role === "article" ? "资讯" : CONTENT_ROLE_LABELS[role];
}
const queryTree = () => requestJson<StudyTree>("/api/study");
const mutate = (payload: Record<string, unknown>) =>
  requestJson<{ result: { id: string } }>("/api/study", { method: "POST", body: JSON.stringify(payload) });

function Progress({ items }: { items: readonly StudyItem[] }) {
  if (!items.length) return null;
  const n = items.filter((item) => item.status === "done").length;
  const pct =
    items.reduce((total, item) => total + (item.status === "done" ? 100 : item.progressPct), 0) /
    items.length;
  return (
    <span className="study-progress">
      <progress value={pct} max={100} />
      {n} / {items.length} 已读完
    </span>
  );
}

function FirstCollection({
  entries,
  onCreate,
  onLibrary,
  saving,
  onCancel,
}: {
  onCancel?: () => void;
  entries: LibraryEntrySummary[];
  onCreate: (input: {
    name: string;
    mode: "plan" | "library";
    entryIds: string[];
    requestId: string;
  }) => void;
  onLibrary: () => void;
  saving: boolean;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"plan" | "library">("plan");
  const [chosen, setChosen] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const sorted = useMemo(
    () => [...entries].sort((a, b) => (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? "")),
    [entries],
  );
  const matches = sorted.filter((e) => e.title.toLowerCase().includes(search.trim().toLowerCase()));
  const shown = showAll || search ? matches : matches.slice(0, 5);
  return (
    <form
      className="first-collection"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onCreate({ name: name.trim(), mode, entryIds: chosen, requestId: id });
      }}
    >
      <div className="collection-page">
        <header>
          <div className="collection-name">
            <h1>{onCancel ? "新建科目" : mode === "plan" ? "学习计划" : "知识库"}</h1>
            <p>
              {mode === "plan"
                ? "按顺序阅读，记录每份资料的完成进度。"
                : "按主题归档，随时查找资料和补充笔记。"}
            </p>
            <label className="field">
              科目
              <input
                className="input"
                value={name}
                maxLength={200}
                required
                placeholder="例如  机器人学习"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className="row wrap collection-mode">
              <label>
                <input type="radio" name="mode" checked={mode === "plan"} onChange={() => setMode("plan")} />
                学习计划
              </label>
              <label>
                <input
                  type="radio"
                  name="mode"
                  checked={mode === "library"}
                  onChange={() => setMode("library")}
                />
                知识库
              </label>
            </div>
          </div>
          <img src="/folio.png" alt="" className="engraving" />
        </header>
        <section>
          <div className="row wrap">
            <h2>{search || showAll ? "选择资料" : "最近的资料"}</h2>
            {!search && entries.length > 5 && (
              <button
                className="show-all"
                type="button"
                aria-expanded={showAll}
                onClick={() => setShowAll(!showAll)}
              >
                {showAll ? "收起清单" : `查看全部 ${entries.length} 份资料`}
              </button>
            )}

            <span className="spacer" />
            {!!entries.length && (
              <label className="search-field">
                <Search size={14} />
                <input
                  aria-label="检索候选资料"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="从书库查找"
                />
              </label>
            )}
          </div>
          {shown.map((entry) => (
            <label className="study-choice" key={entry.id}>
              <input
                type="checkbox"
                checked={chosen.includes(entry.id)}
                onChange={(e) =>
                  setChosen(e.target.checked ? [...chosen, entry.id] : chosen.filter((i) => i !== entry.id))
                }
              />
              <DocumentCover entry={entry} />
              <span title={entry.title}>
                {resolveEntryRole(entry) === "book" && !search ? shortBookTitle(entry.title) : entry.title}
              </span>
              <small>
                {entryKindLabel(entry)}
                {entry.pageCount > 1 && ` · ${entry.pageCount} ${entry.kind === "epub" ? "节" : "页"}`}
              </small>
            </label>
          ))}
          {!entries.length ? (
            <button className="btn" type="button" onClick={onLibrary}>
              去书库导入资料
            </button>
          ) : !shown.length ? (
            <p className="help-text">未找到相符的资料。</p>
          ) : null}
        </section>
      </div>
      <footer className="row">
        <span>{chosen.length ? `已选 ${chosen.length} 份资料` : "可以稍后添加资料"}</span>
        <div className="row">
          {onCancel && (
            <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={saving}>
              取消
            </button>
          )}
          <button className="btn btn-primary" disabled={saving || !name.trim()}>
            {mode === "plan" ? "创建学习计划" : "创建知识库"}
          </button>
        </div>
      </footer>
    </form>
  );
}

export function StudyView({ active, libraryChangedAt, searchQuery, onRead, onLibrary, clearSearch }: Props) {
  const [tree, setTree] = useState<StudyTree | null>(null);
  const [overview, setOverview] = useState<StudyOverview>({
    stages: [],
    courses: [],
    roles: [],
    cards: [],
    sources: [],
  });
  const loadSequence = useRef(0);
  const [lastOpened, setLastOpened] = useState<string | null>(null);
  const dragging = useRef<StudyItem | null>(null);
  const [dropTarget, setDropTarget] = useState("");
  const [subjectId, setSubjectId] = useState(() => localStorage.getItem("wagent.subject") || "");
  const [edit, setEdit] = useState<Edit | null>(null);
  const rail = useRef<HTMLElement>(null);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState("");
  const [saving, setSaving] = useState(false);
  const [lookup, setLookup] = useState("");
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [adding, setAdding] = useState(new Set<string>());
  const query = searchQuery.trim().toLocaleLowerCase();
  const load = useCallback(async () => {
    const request = ++loadSequence.current;
    const [current, details] = await Promise.all([queryTree(), loadStudyOverview()]);
    if (request !== loadSequence.current) return;
    setTree(current);
    setOverview(details);
  }, []);
  function openItem(item: StudyItem, location?: OpenLocation) {
    if (!item.entry) return;
    setLastOpened(item.id);
    if (item.status === "todo") {
      void mutate({ action: "opened", id: item.id }).catch((err) => setFailure(errorText(err)));
    }
    onRead(item.entryId, { ...location, studyModuleId: item.moduleId });
  }
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => void load().catch((e) => setFailure(errorText(e))), tree ? 160 : 0);
    return () => clearTimeout(timer);
  }, [active, load, libraryChangedAt]);
  useEffect(() => {
    if (!active || creating) return;
    rail.current
      ?.querySelector<HTMLElement>('[aria-pressed="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [subjectId, creating, active, tree, query]);
  const entries = useMemo(() => {
    const all = new Map<string, LibraryEntrySummary>();
    for (const entry of tree?.unfiledEntries ?? []) all.set(entry.id, entry);
    for (const item of tree?.items ?? []) if (item.entry) all.set(item.entryId, item.entry);
    return [...all.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [tree]);
  const select = (id: string) => {
    localStorage.setItem("wagent.subject", id);
    setSubjectId(id);
  };
  function close() {
    setEdit(null);
    setLookup("");
    setAdding(new Set());
    setFailure("");
  }
  async function save(action: () => Promise<unknown>) {
    if (saving) return;
    setSaving(true);
    setFailure("");
    try {
      await action();
      await load();
      close();
    } catch (err) {
      setFailure(errorText(err));
      await load().catch(() => {});
    } finally {
      setSaving(false);
    }
  }
  function renderItem(item: StudyItem, index: number, items: StudyItem[]) {
    const active = item.entry;
    function reorder(by: number) {
      const order = items.map((i) => i.id);
      order.splice(index + by, 0, order.splice(index, 1)[0]!);
      void save(() => mutate({ action: "order", moduleId: item.moduleId, orderedItemIds: order }));
    }
    return (
      <div
        className="study-item"
        key={item.id}
        data-study-id={item.id}
        onDragOver={(event) => {
          if (!dragging.current || saving || dragging.current.moduleId !== item.moduleId) return;
          event.stopPropagation();
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDropTarget(item.id);
        }}
        data-drop={dropTarget === item.id || undefined}
        onDrop={(event) => {
          const source = dragging.current;
          if (!source || source.moduleId !== item.moduleId || saving) return;
          event.stopPropagation();
          event.preventDefault();
          const origin = items.findIndex((i) => i.id === source.id);
          setDropTarget("");
          dragging.current = null;
          if (origin < 0 || origin === index) return;
          const order = items.map((i) => i.id);
          order.splice(index, 0, order.splice(origin, 1)[0]!);
          void save(() => mutate({ action: "order", moduleId: item.moduleId, orderedItemIds: order }));
        }}
      >
        <button
          className="study-open"
          disabled={!active}
          onClick={() => openItem(item)}
          draggable={!saving && !!active}
          onDragStart={(event) => {
            dragging.current = item;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("application/x-zhaoxi-study-item", "move");
          }}
          onDragEnd={() => {
            dragging.current = null;
            setDropTarget("");
          }}
        >
          <span className="study-number">{String(index + 1).padStart(2, "0")}</span>
          {active && <DocumentCover entry={active} />}
          <span className="study-details">
            <strong>{active?.title ?? "资料已移除"}</strong>
            {active && (
              <small>
                {[
                  item.addedFrom === "intel" && item.status === "todo" ? "资讯新收录" : "",
                  entryKindLabel(active),
                  active.pageCount > 1
                    ? item.status === "reading" && active.lastReadPage
                      ? `第 ${active.lastReadPage} / ${active.pageCount} ${active.kind === "epub" ? "节" : "页"}`
                      : `${active.pageCount} ${active.kind === "epub" ? "节" : "页"}`
                    : "",
                  active.annotationCount ? `${active.annotationCount} 条批注` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            )}
          </span>
        </button>
        <div className="item-controls">
          <button
            className="icon-btn"
            disabled={index === 0 || saving}
            title="上移"
            aria-label="上移"
            onClick={() => reorder(-1)}
          >
            <ArrowUp size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={index === items.length - 1 || saving}
            title="下移"
            aria-label="下移"
            onClick={() => reorder(1)}
          >
            <ArrowDown size={14} />
          </button>
          {(tree?.modules.length ?? 0) > 1 && (
            <button
              type="button"
              className="icon-btn"
              aria-label="移动到其他模块"
              title="移动到其他模块"
              disabled={saving || !active}
              onClick={() => setEdit({ kind: "move", item })}
            >
              <FolderInput size={15} />
            </button>
          )}
          <button
            className="icon-btn"
            aria-label="从模块移除"
            title="从模块移除"
            onClick={() =>
              setEdit({ kind: "remove", target: "item", id: item.id, name: active?.title || "资料" })
            }
          >
            <X size={15} />
          </button>
        </div>
        <MaterialRole
          item={item}
          disabled={saving || !active}
          role={overview.roles.find((r) => r.itemId === item.id)?.role}
          onChange={(role) => void save(() => mutate({ action: "material-role", id: item.id, role }))}
        />
        {item.status === "reading" && item.progressPct > 0 && <small>{item.progressPct}%</small>}
        <select
          className={`study-status ${item.status}`}
          aria-label="阅读状态"
          value={item.status}
          disabled={saving}
          onChange={(e) => {
            const status = e.target.value;
            void save(() =>
              mutate({
                action: "progress",
                id: item.id,
                status,
                progressPct: status === "done" ? 100 : status === "todo" ? 0 : Math.min(item.progressPct, 99),
              }),
            );
          }}
        >
          {Object.entries(statusNames).map(([key, title]) => (
            <option key={key} value={key}>
              {title}
            </option>
          ))}
        </select>
      </div>
    );
  }
  if (!tree)
    return (
      <div className="subtle-state">
        {failure || "正在读取学习计划…"}
        {failure && (
          <button className="btn" onClick={() => void load().catch((e) => setFailure(errorText(e)))}>
            重试
          </button>
        )}
      </div>
    );
  const matches = (...values: (string | undefined)[]) => values.some((v) => v?.toLowerCase().includes(query));
  const moduleMatches = (m: StudyModule) =>
    matches(m.name, m.goal, m.notesMd, overview.stages.find((s) => s.moduleId === m.id)?.summary) ||
    overview.cards.some((card) => card.moduleId === m.id && matches(card.question, card.answer)) ||
    tree.items.some((i) => i.moduleId === m.id && matches(i.entry?.title));
  const planMatches = (p: StudyPlan) =>
    matches(p.name) ||
    overview.courses.some((c) => c.planId === p.id && matches(c.instructor, c.provider)) ||
    tree.modules.some((m) => m.planId === p.id && moduleMatches(m));
  const subjects = tree.subjects.filter(
    (s) =>
      !query || matches(s.name, s.goal) || tree.plans.some((p) => p.subjectId === s.id && planMatches(p)),
  );
  const subject = subjects.find((s) => s.id === subjectId) ?? subjects[0];
  const plans = tree.plans.filter((p) => p.subjectId === subject?.id);
  const finished = tree.items.find(
    (item) => item.id === lastOpened && item.status === "reading" && item.progressPct >= 99,
  );
  const planItems = (id: string) =>
    tree.items.filter((i) => tree.modules.some((m) => m.planId === id && m.id === i.moduleId));
  const label = edit
    ? edit.kind === "assign"
      ? "从书库添加资料"
      : edit.kind === "move"
        ? "移动到其他模块"
        : edit.kind === "remove"
          ? "确认移除"
          : (edit.record ? "编辑" : "新建") + labels[edit.kind]
    : "";
  const existing =
    edit?.kind === "assign"
      ? new Set(tree.items.filter((i) => i.moduleId === edit.parent).map((i) => i.entryId))
      : new Set<string>();
  const destinations =
    edit?.kind === "move"
      ? tree.modules
          .filter((m) => m.id !== edit.item.moduleId)
          .map((m) => {
            const plan = tree.plans.find((p) => p.id === m.planId);
            const subject = tree.subjects.find((s) => s.id === plan?.subjectId);
            const assigned = tree.items.some((i) => i.entryId === edit.item.entryId && i.moduleId === m.id);
            return {
              id: m.id,
              name: [subject?.name, plan?.name, m.name].join(" › "),
              assigned,
              subjectId: subject?.id,
            };
          })
      : [];
  function submit(form: FormData) {
    if (!edit) return;
    if (edit.kind === "move") {
      const target = destinations.find((d) => d.id === form.get("moduleId") && !d.assigned);
      if (!target) return;
      return void save(async () => {
        await mutate({
          action: "move",
          id: edit.item.id,
          fromModuleId: edit.item.moduleId,
          moduleId: target.id,
        });
        setCollapsed((old) => {
          const next = new Set(old);
          next.delete(target.id);
          return next;
        });
        if (target.subjectId) select(target.subjectId);
        clearSearch();
      });
    }
    if (edit.kind === "remove")
      return void save(() => mutate({ action: "remove", kind: edit.target, id: edit.id }));
    if (edit.kind === "assign")
      return void save(async () => {
        for (const entryId of adding)
          await mutate({ action: "add", moduleId: edit.parent, entryId, addedFrom: "manual" });
      });
    const name = String(form.get("name") ?? "").trim();
    if (!name) {
      setFailure("请输入名称。");
      return;
    }
    const goal = String(form.get("goal") ?? "").trim();
    const common = { action: edit.kind, id: edit.record?.id, name };
    void save(async () => {
      if (edit.kind === "subject") {
        const result = await mutate({ ...common, goal });
        select(result.result.id);
      } else if (edit.kind === "plan") {
        await mutate({
          ...common,
          subjectId: edit.parent,
          mode: form.get("mode"),
          targetDate: form.get("date") || null,
        });
      } else {
        await mutate({ ...common, planId: edit.parent, goal, notesMd: form.get("notes") ?? "" });
      }
    });
  }
  if (!tree.subjects.length || creating)
    return (
      <div className="study-scroll study-new">
        {failure && <Notice text={failure} error onDismiss={() => setFailure("")} />}
        <FirstCollection
          entries={entries}
          onLibrary={onLibrary}
          saving={saving}
          onCancel={
            tree.subjects.length
              ? () => {
                  setCreating(false);
                  setFailure("");
                }
              : undefined
          }
          onCreate={(input) =>
            void save(async () => {
              const created = await mutate({ action: "create", ...input });
              clearSearch();
              setCreating(false);
              select(created.result.id);
            })
          }
        />
      </div>
    );
  return (
    <div className="study-layout">
      <aside className="study-rail" ref={rail}>
        <div className="row">
          <h2>科目</h2>
          <span className="spacer" />
          <button
            className="icon-btn"
            onClick={() => setCreating(true)}
            aria-label="新建科目"
            title="新建科目"
          >
            <Plus size={18} />
          </button>
        </div>
        {subjects.map((s) => (
          <button
            className="subject"
            key={s.id}
            title={s.name}
            aria-pressed={subject?.id === s.id}
            onClick={() => select(s.id)}
          >
            <Folder size={16} />
            <span>{s.name}</span>
            <small>{tree.plans.filter((p) => p.subjectId === s.id).length}</small>
          </button>
        ))}
        {!subjects.length && <span className="help-text">{query ? "未找到匹配项" : "还没有科目"}</span>}
        <div className="rail-bottom">
          <button className="btn btn-ghost" onClick={onLibrary}>
            <BookOpen size={16} />
            浏览书库
          </button>
        </div>
      </aside>
      <div className="study-scroll">
        <div className="study-content">
          {failure && !edit && <Notice text={failure} error onDismiss={() => setFailure("")} />}
          {!subject ? (
            <div className="study-welcome">
              <h1>没有匹配的学习资料</h1>
              <p>尝试其他科目、计划或资料名称。</p>
            </div>
          ) : (
            <>
              <div className="study-heading">
                <div className="row">
                  <h1>{subject.name}</h1>
                  <button
                    className="icon-btn"
                    title="编辑科目"
                    aria-label="编辑科目"
                    onClick={() => setEdit({ kind: "subject", record: subject })}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    className="icon-btn"
                    title="移除科目"
                    aria-label="移除科目"
                    onClick={() =>
                      setEdit({ kind: "remove", target: "subject", id: subject.id, name: subject.name })
                    }
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
                <button
                  className="btn btn-primary"
                  onClick={() => setEdit({ kind: "plan", parent: subject.id })}
                >
                  <Plus size={15} />
                  新建计划或知识库
                </button>
              </div>
              {subject.goal && <p className="subject-goal">{subject.goal}</p>}
              {finished?.entry && (
                <div className="notice study-finished">
                  <span>已读到《{finished.entry.title}》末尾，标记为已读完吗？</span>
                  <button type="button" className="btn" onClick={() => setLastOpened(null)}>
                    暂不
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={saving}
                    onClick={() =>
                      void save(() =>
                        mutate({ action: "progress", id: finished.id, status: "done", progressPct: 100 }),
                      )
                    }
                  >
                    标记已读完
                  </button>
                </div>
              )}
              {plans.length > 1 && <Progress items={plans.flatMap((p) => planItems(p.id))} />}
              {!plans.length && (
                <div className="subtle-state">
                  <Layers size={26} />
                  添加学习计划来安排进度，或用知识库长期整理资料。
                </div>
              )}
              {plans.map((p) => {
                const modules = tree.modules.filter((m) => m.planId === p.id);
                if (query && !matches(subject.name, subject.goal) && !planMatches(p)) return null;
                const ordered = modules.flatMap((m) =>
                  tree.items.filter((item) => item.moduleId === m.id && item.entry),
                );
                const resume =
                  ordered
                    .filter((item) => item.status === "reading")
                    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ??
                  ordered.find((item) => item.status === "todo");
                const course = overview.courses.find((c) => c.planId === p.id);
                const label = course ? "课程" : p.mode === "plan" ? "学习计划" : "知识库";
                return (
                  <section className="plan" key={p.id}>
                    <header>
                      <div className="row">
                        {p.name !== label && <span className="file-type">{label}</span>}
                        <h2>{p.name}</h2>
                        <button
                          className="icon-btn"
                          title="编辑计划"
                          aria-label="编辑计划"
                          onClick={() => setEdit({ kind: "plan", parent: subject.id, record: p })}
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          className="icon-btn"
                          title="移除计划"
                          aria-label="移除计划"
                          onClick={() => setEdit({ kind: "remove", target: "plan", id: p.id, name: p.name })}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <button className="btn" onClick={() => setEdit({ kind: "module", parent: p.id })}>
                        <Plus size={14} />
                        添加模块
                      </button>
                    </header>
                    <div className="plan-meta">
                      {course && (course.provider || course.instructor) && (
                        <span>{[course.provider, course.instructor].filter(Boolean).join(" · ")}</span>
                      )}
                      <CourseEditor plan={p} course={course} refresh={load} />
                      {p.targetDate && <span>目标日期 {p.targetDate}</span>}
                      <Progress items={ordered} />
                      {resume && p.mode === "plan" && (
                        <button
                          className="next-reading"
                          title={resume.entry?.title}
                          onClick={() => openItem(resume)}
                        >
                          {resume.status === "reading"
                            ? "继续阅读"
                            : ordered.some((it) => it.status === "done")
                              ? "阅读下一篇"
                              : "开始阅读"}
                          <ArrowUpRight size={15} />
                        </button>
                      )}
                    </div>
                    {!modules.length && <p className="help-text">先建一个模块，再从书库选择资料。</p>}
                    {modules.map((m) => {
                      const list = tree.items.filter((i) => i.moduleId === m.id);
                      if (
                        query &&
                        !matches(subject.name, subject.goal, p.name, course?.instructor, course?.provider) &&
                        !moduleMatches(m)
                      )
                        return null;
                      return (
                        <section
                          className="study-module"
                          key={m.id}
                          data-drop={dropTarget === m.id || undefined}
                          onDragOver={(event) => {
                            if (!dragging.current || saving || dragging.current.moduleId === m.id) return;
                            event.preventDefault();
                            event.dataTransfer.dropEffect = "move";
                            setDropTarget(m.id);
                          }}
                          onDrop={(event) => {
                            const item = dragging.current;
                            if (!item || saving || item.moduleId === m.id) return;
                            event.preventDefault();
                            setDropTarget("");
                            dragging.current = null;
                            if (list.some((row) => row.entryId === item.entryId))
                              setFailure("这个模块已包含该资料。");
                            else setEdit({ kind: "move", item, target: m.id });
                          }}
                        >
                          <header>
                            <div className="row">
                              <button
                                className="module-name"
                                aria-expanded={!collapsed.has(m.id)}
                                onClick={() => {
                                  const next = new Set(collapsed);
                                  if (next.has(m.id)) next.delete(m.id);
                                  else next.add(m.id);
                                  setCollapsed(next);
                                }}
                              >
                                {collapsed.has(m.id) ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                                {m.name}
                                <small>{list.length}</small>
                              </button>
                              <button
                                className="icon-btn"
                                aria-label="编辑模块"
                                title="编辑模块"
                                onClick={() => setEdit({ kind: "module", parent: p.id, record: m })}
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                className="icon-btn"
                                aria-label="移除模块"
                                title="移除模块"
                                onClick={() =>
                                  setEdit({ kind: "remove", target: "module", id: m.id, name: m.name })
                                }
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                            <button
                              className="btn btn-ghost"
                              onClick={() => setEdit({ kind: "assign", parent: m.id })}
                            >
                              <Plus size={14} />
                              添加资料
                            </button>
                          </header>
                          {!collapsed.has(m.id) && (
                            <>
                              {m.goal && <p>{m.goal}</p>}
                              {m.notesMd && (
                                <details>
                                  <summary>模块笔记</summary>
                                  <p>{m.notesMd}</p>
                                </details>
                              )}
                              <StagePanel
                                module={m}
                                items={list}
                                overview={overview}
                                refresh={load}
                                onRead={openItem}
                              />
                              {list.map(renderItem)}
                            </>
                          )}
                        </section>
                      );
                    })}
                  </section>
                );
              })}
            </>
          )}
        </div>
      </div>
      {edit && (
        <Dialog
          title={label}
          onClose={() => {
            if (!saving) close();
          }}
        >
          <form
            className="dialog-body"
            onSubmit={(e) => {
              e.preventDefault();
              submit(new FormData(e.currentTarget));
            }}
          >
            {failure && <Notice text={failure} error />}
            {edit.kind === "move" ? (
              <>
                <p>移动《{edit.item.entry?.title}》并保留原文、批注、资料用途和阅读进度。</p>
                <label className="field">
                  目标模块
                  <select
                    className="select"
                    required
                    name="moduleId"
                    aria-label="目标模块"
                    defaultValue={edit.target ?? destinations.find((target) => !target.assigned)?.id}
                  >
                    {destinations.map((target) => (
                      <option key={target.id} value={target.id} disabled={target.assigned}>
                        {target.name}
                        {target.assigned ? "（已加入）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {destinations.every((target) => target.assigned) && <p>所有其他模块都已有这份资料。</p>}
                {overview.cards.some((c) => c.itemId === edit.item.id) && (
                  <p className="help-text">
                    已关联的问题和练习记录将保留在原阶段，移动后会解除与这份资料的关联。
                  </p>
                )}
              </>
            ) : edit.kind === "remove" ? (
              <p>
                移除{labels[edit.target]}「{edit.name}」{edit.target !== "item" ? "及其下级分组" : ""}？
                {edit.target !== "item" && "相关阶段小结、问题和练习记录也会移除。"}
                原始资料和阅读笔记会保留在书库。
              </p>
            ) : edit.kind === "assign" ? (
              <>
                <label className="search-field">
                  <Search size={15} />
                  <input
                    placeholder="搜索书库资料"
                    value={lookup}
                    onChange={(e) => setLookup(e.target.value)}
                  />
                </label>
                <div className="assign-list">
                  {entries
                    .filter((e) => e.title.toLowerCase().includes(lookup.toLowerCase()))
                    .map((e) => (
                      <label key={e.id} className="check-label">
                        <input
                          type="checkbox"
                          disabled={existing.has(e.id)}
                          checked={adding.has(e.id) || existing.has(e.id)}
                          onChange={() => {
                            const next = new Set(adding);
                            if (next.has(e.id)) next.delete(e.id);
                            else next.add(e.id);
                            setAdding(next);
                          }}
                        />
                        <span>{e.title}</span>
                        {existing.has(e.id) && <small>已添加</small>}
                      </label>
                    ))}
                  {!entries.length && <p className="help-text">书库为空，请先导入资料。</p>}
                  {entries.length > 0 &&
                    !entries.some((e) => e.title.toLowerCase().includes(lookup.toLowerCase())) && (
                      <p className="help-text">没有符合条件的资料。</p>
                    )}
                </div>
              </>
            ) : (
              <>
                <label className="field">
                  名称
                  <input
                    className="input"
                    required
                    name="name"
                    maxLength={200}
                    defaultValue={edit.record?.name}
                    autoFocus
                  />
                </label>
                {edit.kind === "plan" ? (
                  <div className="field-pair">
                    <label className="field">
                      类型
                      <select className="select" name="mode" defaultValue={edit.record?.mode ?? "plan"}>
                        <option value="plan">学习计划</option>
                        <option value="library">知识库</option>
                      </select>
                    </label>
                    <label className="field">
                      目标日期（可选）
                      <input
                        className="input"
                        type="date"
                        name="date"
                        defaultValue={edit.record?.targetDate || ""}
                      />
                    </label>
                  </div>
                ) : (
                  <label className="field">
                    目标（可选）
                    <textarea className="textarea" name="goal" rows={3} defaultValue={edit.record?.goal} />
                  </label>
                )}
                {edit.kind === "module" && (
                  <label className="field">
                    模块笔记
                    <textarea
                      className="textarea"
                      name="notes"
                      rows={4}
                      defaultValue={edit.record?.notesMd}
                    />
                  </label>
                )}
              </>
            )}
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={close} disabled={saving}>
                取消
              </button>
              <button
                className={edit.kind === "remove" ? "btn danger" : "btn btn-primary"}
                disabled={
                  saving ||
                  (edit.kind === "assign" && !adding.size) ||
                  (edit.kind === "move" && destinations.every((t) => t.assigned))
                }
              >
                {edit.kind === "remove"
                  ? "确认移除"
                  : edit.kind === "move"
                    ? "确认移动"
                    : edit.kind === "assign"
                      ? `添加 ${adding.size} 份资料`
                      : "保存"}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}

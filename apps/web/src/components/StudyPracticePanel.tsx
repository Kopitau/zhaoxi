import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Check, ChevronRight, GraduationCap, ListChecks, Plus, RotateCcw } from "lucide-react";
import type { StudyItem, StudyModule, StudyPlan } from "../../../../packages/research-library/src/types.ts";
import {
  reviewGrades,
  studyRoles,
  type CourseInfo,
  type PracticeCard,
  type PracticeHistory,
  type ReviewGrade,
  type StageSource,
  type StudyOverview,
  type StudyPrompt,
  type StudyRole,
} from "../../../../packages/research-library/src/studyPractice.ts";
import { requestJson, type OpenLocation } from "../api.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";

type OpenItem = (item: StudyItem, location?: OpenLocation) => void;
type Refresh = () => Promise<void>;

const roleLabels: Record<StudyRole, string> = {
  course: "课程",
  textbook: "教材",
  paper: "论文",
  notes: "笔记",
  practice: "习题",
  other: "其他",
};
const gradeLabels: Record<ReviewGrade, string> = {
  again: "未掌握",
  partial: "待巩固",
  familiar: "较熟悉",
  mastered: "已掌握",
};

const action = async <T,>(body: object) => {
  const response = await requestJson<{ result: T }>("/api/study", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return response.result;
};
export const loadStudyOverview = () => action<StudyOverview>({ action: "overview" });
const when = (date: string) =>
  new Date(date).toLocaleString("zh-CN", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function MaterialRole({
  item,
  role,
  disabled,
  onChange,
}: {
  item: StudyItem;
  role?: StudyRole;
  disabled: boolean;
  onChange: (role: StudyRole | null) => void;
}) {
  return (
    <select
      className="material-role"
      aria-label={`资料用途 · ${item.entry?.title ?? "书库资料"}`}
      value={role ?? ""}
      disabled={disabled}
      onChange={(event) => onChange((event.currentTarget.value || null) as StudyRole | null)}
    >
      <option value="">用途</option>
      {studyRoles.map((value) => (
        <option key={value} value={value}>
          {roleLabels[value]}
        </option>
      ))}
    </select>
  );
}

export function CourseEditor({
  plan,
  course,
  refresh,
}: {
  plan: StudyPlan;
  course?: CourseInfo;
  refresh: Refresh;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remove, setRemove] = useState(false);
  const close = () => {
    if (!busy) {
      setOpen(false);
      setRemove(false);
      setError("");
    }
  };
  const save = async (form: FormData) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action({
        action: "course",
        planId: plan.id,
        active: !remove,
        instructor: String(form.get("instructor") ?? ""),
        provider: String(form.get("provider") ?? ""),
      });
      await refresh();
      setOpen(false);
      setRemove(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="study-secondary" onClick={() => setOpen(true)}>
        <GraduationCap size={15} />
        {course ? "编辑课程信息" : "设为课程"}
      </button>
      {open && (
        <Dialog title={course ? "编辑课程信息" : "设为课程"} onClose={close}>
          <form
            className="dialog-body"
            onSubmit={(e) => {
              e.preventDefault();
              void save(new FormData(e.currentTarget));
            }}
          >
            {error && <Notice text={error} error />}
            <p className="help-text">《{plan.name}》沿用当前计划和资料，每个模块对应一个学习阶段。</p>
            <label className="field">
              课程来源或学期
              <input
                className="input"
                name="provider"
                maxLength={300}
                defaultValue={course?.provider}
                placeholder="例如  公开课 · 春季学期"
                disabled={busy || remove}
              />
            </label>
            <label className="field">
              讲师（可选）
              <input
                className="input"
                name="instructor"
                maxLength={200}
                defaultValue={course?.instructor}
                disabled={busy || remove}
              />
            </label>
            {course && (
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={remove}
                  onChange={(e) => setRemove(e.currentTarget.checked)}
                />
                清除课程信息，保留计划和阅读记录
              </label>
            )}
            <div className="dialog-actions">
              <button type="button" className="btn" disabled={busy} onClick={close}>
                取消
              </button>
              <button className={remove ? "btn danger" : "btn btn-primary"} disabled={busy}>
                {remove ? "清除课程信息" : "保存课程"}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}

type Tab = "stage" | "problems" | "practice";
type PanelProps = {
  module: StudyModule;
  items: StudyItem[];
  overview: StudyOverview;
  refresh: Refresh;
  onRead: OpenItem;
};
function draftFor(moduleId: string, source?: StageSource): StudyPrompt {
  return {
    id: crypto.randomUUID(),
    moduleId,
    itemId: source?.itemId ?? null,
    page: source?.page ?? null,
    anchor: source?.anchor ?? null,
    question: source?.note || "",
    answer: "",
    practice: false,
    resolved: false,
    revision: 0,
  };
}

function ReviewHistory({ id }: { id: string }) {
  const [attempts, setAttempts] = useState<PracticeHistory[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void action<PracticeHistory[]>({ action: "history", id })
      .then((result) => {
        if (active) setAttempts(result);
      })
      .catch((reason) => {
        if (active) setError(errorText(reason));
      });
    return () => {
      active = false;
    };
  }, [id]);
  if (error) return <Notice text={error} error />;
  if (!attempts)
    return (
      <p role="status" className="help-text">
        正在读取记录…
      </p>
    );
  if (!attempts.length) return <p className="help-text">还没有练习记录。</p>;
  return (
    <ol className="study-attempts" aria-label="最近 50 次练习">
      {attempts.map((attempt) => (
        <li key={attempt.id}>
          <span>
            {when(attempt.reviewedAt)} · {gradeLabels[attempt.grade]}
          </span>
          <strong>{attempt.question}</strong>
          <p>{attempt.answer || "这次没有写下答案。"}</p>
        </li>
      ))}
    </ol>
  );
}

function itemLocation(item: StudyItem, page: number | null) {
  return page ? ` · 第 ${page} ${item.entry?.kind === "epub" ? "节" : "页"}` : "";
}
function SourceLink({
  item,
  page,
  anchor,
  onRead,
}: {
  item?: StudyItem;
  page: number | null;
  anchor: string | null;
  onRead: OpenItem;
}) {
  if (!item?.entry) return null;
  return (
    <button
      type="button"
      className="study-secondary study-source"
      onClick={() => onRead(item, page ? { page, anchor } : undefined)}
    >
      <ArrowUpRight size={14} />
      查看出处 · {item.entry.title}
      {itemLocation(item, page)}
    </button>
  );
}

function QuestionEditor({
  initial,
  items,
  enabled,
  source,
  busy,
  onSave,
  onCancel,
}: {
  initial: StudyPrompt;
  items: StudyItem[];
  enabled: boolean;
  source?: StageSource;
  busy: boolean;
  onSave: (draft: StudyPrompt) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const patch = (next: Partial<StudyPrompt>) => setDraft((prev) => ({ ...prev, ...next }));
  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(draft);
      }}
    >
      <label className="field">
        问题
        <textarea
          className="textarea"
          autoFocus
          required
          maxLength={4000}
          rows={3}
          placeholder="写下还想弄懂的概念或准备复习的问题"
          value={draft.question}
          onChange={(e) => patch({ question: e.currentTarget.value })}
        />
      </label>
      <label className="field">
        参考答案或思路（可选）
        <textarea
          className="textarea"
          maxLength={12000}
          rows={4}
          value={draft.answer}
          onChange={(e) => patch({ answer: e.currentTarget.value })}
        />
      </label>
      <label className="field">
        关联资料
        <select
          className="select"
          value={draft.itemId ?? ""}
          onChange={(e) => patch({ itemId: e.currentTarget.value || null, page: null, anchor: null })}
        >
          <option value="">不关联资料</option>
          {items
            .filter((item) => item.entry)
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.entry!.title}
              </option>
            ))}
        </select>
      </label>
      {draft.anchor && (
        <div className="study-origin">
          <span>
            原文位置 · 第 {draft.page}{" "}
            {items.find((item) => item.id === draft.itemId)?.entry?.kind === "epub" ? "节" : "页"}
          </span>
          {source && <p>{source.quote}</p>}
          <button
            type="button"
            className="study-secondary"
            onClick={() => patch({ page: null, anchor: null })}
          >
            仅关联整份资料
          </button>
        </div>
      )}
      <label className="check-label">
        <input
          type="checkbox"
          checked={draft.resolved}
          onChange={(e) => patch({ resolved: e.currentTarget.checked })}
        />
        问题已解决
      </label>
      {enabled && (
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.practice}
            onChange={(e) => patch({ practice: e.currentTarget.checked })}
          />
          加入本阶段练习
        </label>
      )}
      {initial.revision > 0 && (initial.question !== draft.question || initial.answer !== draft.answer) && (
        <p className="help-text">修改问题或参考答案会重新计算掌握度，以前的练习记录仍会保留。</p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button className="btn btn-primary" disabled={busy || !draft.question.trim()}>
          保存问题
        </button>
      </div>
    </form>
  );
}

function Exercise({
  card,
  busy,
  onGrade,
  onCancel,
}: {
  card: PracticeCard;
  busy: boolean;
  onGrade: (id: string, answer: string, grade: ReviewGrade) => void;
  onCancel: () => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [answer, setAnswer] = useState("");
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="form-stack">
      <p className="study-prompt">{card.question}</p>
      <label className="field">
        我的回答（可选）
        <textarea
          className="textarea"
          maxLength={12000}
          autoFocus
          rows={5}
          value={answer}
          onChange={(e) => setAnswer(e.currentTarget.value)}
          disabled={busy}
        />
      </label>
      {revealed ? (
        <>
          <section className="study-origin">
            <strong>参考答案</strong>
            <p>{card.answer || "尚未填写参考答案，请根据自己的理解评估。"}</p>
          </section>
          <div className="form-stack" role="group" aria-label="自评掌握度">
            <strong>自评掌握度</strong>
            <div className="review-grades">
              {reviewGrades.map((grade) => (
                <button
                  className="btn"
                  type="button"
                  key={grade}
                  disabled={busy}
                  onClick={() => onGrade(id, answer, grade)}
                >
                  {gradeLabels[grade]}
                </button>
              ))}
            </div>
            <p className="help-text">点击自评后保存本次回答，并安排下次复习。不会改变阅读进度。</p>
          </div>
        </>
      ) : (
        <button type="button" className="btn btn-primary" onClick={() => setRevealed(true)}>
          核对答案
        </button>
      )}
      <div className="dialog-actions">
        <button className="btn" type="button" onClick={onCancel} disabled={busy}>
          退出本次练习
        </button>
      </div>
    </div>
  );
}

function StageDialog({
  module,
  items,
  overview,
  refresh,
  onRead,
  initialTab,
  onClose,
}: PanelProps & { initialTab: Tab; onClose: () => void }) {
  const stage = overview.stages.find((s) => s.moduleId === module.id);
  const cards = overview.cards.filter((c) => c.moduleId === module.id);
  const byId = new Map(items.map((item) => [item.id, item]));
  const sources = overview.sources.filter((s) => byId.has(s.itemId));
  const [summary, setSummary] = useState(stage?.summary ?? "");
  const [enabled, setEnabled] = useState(!!stage?.enabled);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [edit, setEdit] = useState<StudyPrompt | null>(null);
  const [remove, setRemove] = useState<PracticeCard | null>(null);
  const [exercise, setExercise] = useState<PracticeCard | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [discard, setDiscard] = useState(false);
  const [solved, setSolved] = useState(false);
  const [search, setSearch] = useState("");
  const dirty = summary !== (stage?.summary ?? "") || enabled !== !!stage?.enabled;
  const lock = busy || !!edit || !!exercise || !!remove;
  const close = () => {
    if (busy) return;
    if (edit || exercise || dirty) setDiscard(true);
    else onClose();
  };
  const open: OpenItem = (item, location) => {
    onClose();
    onRead(item, location);
  };
  const select = (next: Tab) => {
    setTab(next);
    setMessage("");
    setError("");
    setHistory(null);
    setDiscard(false);
  };
  async function save(payload: object, after: () => void) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action(payload);
      await refresh();
      after();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }
  const due = cards.filter((c) => c.practice && (!c.dueAt || Date.parse(c.dueAt) <= Date.now()));
  const practice = cards
    .filter((c) => c.practice)
    .sort((a, b) => (a.dueAt ?? "").localeCompare(b.dueAt ?? ""));
  const completed = items.filter((i) => i.status === "done").length;
  const pending = cards.filter((c) => !c.resolved).length;
  const matches = cards.filter(
    (c) =>
      c.resolved === solved &&
      (c.question + " " + c.answer).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );
  const title = edit
    ? edit.revision
      ? "编辑问题"
      : "添加问题"
    : exercise
      ? "自测练习"
      : remove
        ? "移除问题"
        : module.name;
  return (
    <Dialog title={title} onClose={close} wide>
      <div className="dialog-body study-stage-dialog">
        {!lock && (
          <div className="segmented" role="group" aria-label="学习阶段">
            <button
              type="button"
              aria-pressed={tab === "stage"}
              disabled={dirty}
              onClick={() => select("stage")}
            >
              阶段小结
            </button>
            <button
              type="button"
              aria-pressed={tab === "problems"}
              disabled={dirty}
              onClick={() => select("problems")}
            >
              问题清单
            </button>
            {stage?.enabled && (
              <button
                type="button"
                aria-pressed={tab === "practice"}
                disabled={dirty}
                onClick={() => select("practice")}
              >
                练习与复习
              </button>
            )}
          </div>
        )}
        {error && <Notice text={error} error />}
        {message && <Notice text={message} onDismiss={() => setMessage("")} />}
        {discard && (
          <div role="alert" className="form-stack">
            <p>有未保存的内容，确定关闭吗？</p>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={() => setDiscard(false)}>
                继续编辑
              </button>
              <button type="button" className="btn danger" onClick={onClose}>
                舍弃并关闭
              </button>
            </div>
          </div>
        )}
        {remove ? (
          <>
            <p>确定移除这个问题和相关练习记录吗？书库原文与批注会保留。</p>
            <p className="study-prompt">{remove.question}</p>
            <div className="dialog-actions">
              <button type="button" className="btn" disabled={busy} onClick={() => setRemove(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={busy}
                onClick={() =>
                  void save({ action: "remove-prompt", id: remove.id, revision: remove.revision }, () =>
                    setRemove(null),
                  )
                }
              >
                确认移除问题
              </button>
            </div>
          </>
        ) : edit ? (
          <QuestionEditor
            initial={edit}
            items={items}
            enabled={!!stage?.enabled}
            busy={busy}
            source={sources.find(
              (s) => s.itemId === edit.itemId && s.anchor === edit.anchor && s.page === edit.page,
            )}
            onCancel={() => {
              setEdit(null);
              setDiscard(false);
              setError("");
            }}
            onSave={(draft) =>
              void save({ ...draft, action: "prompt" }, () => {
                setEdit(null);
                setDiscard(false);
                setSolved(draft.resolved);
                setSearch("");
              })
            }
          />
        ) : exercise ? (
          <Exercise
            card={exercise}
            busy={busy}
            onCancel={() => {
              setExercise(null);
              setDiscard(false);
              setError("");
            }}
            onGrade={(id, answer, grade) =>
              void save(
                { action: "record", id, cardId: exercise.id, revision: exercise.revision, answer, grade },
                () => {
                  setExercise(null);
                  setDiscard(false);
                  setHistory(null);
                  setMessage("已记录自评与下次复习时间。");
                },
              )
            }
          />
        ) : tab === "stage" ? (
          <>
            <div>
              <h3>{module.goal || "本阶段进展"}</h3>
              <p className="help-text">
                已读完 {completed} / {items.length} 份 · 待解决 {pending} 项
                {stage?.enabled && ` · 待复习 ${due.length} 项`}
              </p>
            </div>
            <label className="field">
              阶段小结
              <textarea
                className="textarea"
                rows={5}
                maxLength={12000}
                value={summary}
                placeholder="记录本阶段掌握的内容与下一步计划"
                onChange={(e) => setSummary(e.currentTarget.value)}
              />
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.currentTarget.checked)}
              />
              开启本阶段练习与复习
            </label>
            <p className="help-text">
              手动选择问题加入练习，自评后安排下次复习。关闭后保留历史记录，不自动调用模型。
            </p>
            <div className="dialog-actions">
              {dirty && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setSummary(stage?.summary ?? "");
                    setEnabled(!!stage?.enabled);
                    setDiscard(false);
                  }}
                >
                  还原
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !dirty}
                onClick={() =>
                  void save({ action: "stage", moduleId: module.id, summary, enabled }, () => {
                    setSummary(summary.trim());
                    setDiscard(false);
                    setMessage("阶段设置已保存。");
                  })
                }
              >
                保存阶段设置
              </button>
            </div>
          </>
        ) : tab === "problems" ? (
          <>
            <div className="row wrap">
              <button type="button" className="btn" aria-pressed={!solved} onClick={() => setSolved(false)}>
                待解决 {pending}
              </button>
              <button type="button" className="btn" aria-pressed={solved} onClick={() => setSolved(true)}>
                已解决 {cards.length - pending}
              </button>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => setEdit(draftFor(module.id))}
              >
                <Plus size={14} />
                添加问题
              </button>
            </div>
            {cards.length > 3 && (
              <input
                className="input"
                type="search"
                aria-label="搜索本阶段问题"
                value={search}
                onChange={(e) => setSearch(e.currentTarget.value)}
                placeholder="搜索问题或答案"
              />
            )}
            {!matches.length && (
              <p className="help-text">
                {search
                  ? "没有匹配的问题。"
                  : solved
                    ? "暂无已解决的问题。"
                    : "记录还想弄懂的内容，或从下方批注添加问题。"}
              </p>
            )}
            {matches.map((card) => (
              <section className="study-card" key={card.id}>
                <h3>{card.question}</h3>
                {card.answer && (
                  <details>
                    <summary>参考答案与思路</summary>
                    <p>{card.answer}</p>
                  </details>
                )}
                <SourceLink
                  item={byId.get(card.itemId ?? "")}
                  page={card.page}
                  anchor={card.anchor}
                  onRead={open}
                />
                <div className="row wrap">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() =>
                      void save({ ...card, action: "prompt", resolved: !card.resolved }, () =>
                        setMessage(card.resolved ? "已移回待解决。" : "已标记为已解决。"),
                      )
                    }
                  >
                    {card.resolved ? <RotateCcw size={14} /> : <Check size={14} />}
                    {card.resolved ? "重新打开" : "标记已解决"}
                  </button>
                  {stage?.enabled && (
                    <button
                      className="btn"
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void save({ ...card, action: "prompt", practice: !card.practice }, () => {})
                      }
                    >
                      {card.practice ? "移出练习" : "加入练习"}
                    </button>
                  )}
                  <button
                    className="study-secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => setEdit(card)}
                  >
                    编辑问题
                  </button>
                  <button
                    className="study-secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => setRemove(card)}
                  >
                    移除问题
                  </button>
                </div>
              </section>
            ))}
            {!!sources.length && (
              <details className="study-sources">
                <summary>从待弄懂和批注添加（{sources.length}）</summary>
                {sources.map((source) => {
                  const item = byId.get(source.itemId)!;
                  const linked = cards.some(
                    (card) =>
                      card.itemId === source.itemId &&
                      card.anchor === source.anchor &&
                      card.page === source.page,
                  );
                  return (
                    <section
                      className="study-card"
                      key={source.itemId + ":" + source.anchor + ":" + source.page}
                    >
                      <p>
                        {source.marked && <strong>待弄懂 · </strong>}
                        {source.note || source.quote}
                      </p>
                      <SourceLink item={item} page={source.page} anchor={source.anchor} onRead={open} />
                      <button
                        type="button"
                        disabled={busy || linked}
                        className="btn"
                        onClick={() => setEdit(draftFor(module.id, source))}
                      >
                        {linked ? "已添加" : "从批注创建问题"}
                      </button>
                    </section>
                  );
                })}
              </details>
            )}
          </>
        ) : (
          <>
            <div className="row wrap">
              <span className="help-text">
                待复习 {due.length} · 已掌握 {practice.filter((c) => c.grade === "mastered").length} /{" "}
                {practice.length}
              </span>
              <span className="spacer" />
              {due[0] && (
                <button type="button" className="btn btn-primary" onClick={() => setExercise(due[0]!)}>
                  开始复习
                  <ChevronRight size={14} />
                </button>
              )}
            </div>
            {!practice.length && <p className="help-text">在问题清单中选择「加入练习」，即可开始自测。</p>}
            {!!practice.length && !due.length && (
              <p className="help-text">已完成当前复习，可以提前练习其他问题。</p>
            )}
            {practice.map((card) => (
              <section className="study-card" key={card.id}>
                <h3>{card.question}</h3>
                <p className="help-text">
                  {card.grade && card.dueAt
                    ? `自评${gradeLabels[card.grade]} · 下次复习 ${when(card.dueAt)}`
                    : "尚未自评"}
                </p>
                <SourceLink
                  item={byId.get(card.itemId ?? "")}
                  page={card.page}
                  anchor={card.anchor}
                  onRead={open}
                />
                <div className="row wrap">
                  <button type="button" className="btn" disabled={busy} onClick={() => setExercise(card)}>
                    单题练习
                  </button>
                  <button
                    type="button"
                    className="study-secondary"
                    aria-expanded={history === card.id}
                    onClick={() => setHistory(history === card.id ? null : card.id)}
                  >
                    练习记录
                  </button>
                </div>
                {history === card.id && <ReviewHistory id={card.id} />}
              </section>
            ))}
          </>
        )}
      </div>
    </Dialog>
  );
}

export function StagePanel(props: PanelProps) {
  const { module, overview, items } = props;
  const [tab, setTab] = useState<Tab | null>(null);
  const stage = overview.stages.find((s) => s.moduleId === module.id);
  const cards = overview.cards.filter((c) => c.moduleId === module.id);
  const pending = cards.filter((c) => !c.resolved).length;
  const eligible = cards.filter((c) => c.practice);
  const due = eligible.filter((c) => !c.dueAt || Date.parse(c.dueAt) <= Date.now()).length;
  const notes = useMemo(() => {
    const ids = new Set(items.map((i) => i.id));
    return overview.sources.filter((source) => ids.has(source.itemId) && source.marked).length;
  }, [items, overview.sources]);
  return (
    <>
      <div className="study-stage-row">
        <button type="button" className="study-secondary" onClick={() => setTab("stage")}>
          <ListChecks size={15} />
          阶段小结
        </button>
        <button type="button" className="study-secondary" onClick={() => setTab("problems")}>
          问题清单{pending ? ` · ${pending} 待解决` : ""}
        </button>
        {!!notes && <small>待弄懂 {notes}</small>}
        {stage?.enabled && (
          <button type="button" className="study-secondary" onClick={() => setTab("practice")}>
            练习与复习 · {due} 待复习
          </button>
        )}
      </div>
      {stage?.summary && <p className="study-summary">{stage.summary}</p>}
      {tab && <StageDialog {...props} initialTab={tab} onClose={() => setTab(null)} />}
    </>
  );
}

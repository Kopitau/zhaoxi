import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import type { StudyTarget } from "../../../../../packages/research-library/src/studyPractice.ts";
import { requestJson } from "../../api.ts";
import { ReaderDialog, displayError } from "./ReaderDialog.tsx";
import "./study-assignment.css";

const change = async <T,>(body: object, signal?: AbortSignal) =>
  (await requestJson<{ result: T }>("/api/study", { method: "POST", body: JSON.stringify(body), signal }))
    .result;

export function useStudyTargets(entryId: string, active: boolean) {
  const [targets, setTargets] = useState<StudyTarget[] | null>(null);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    setError("");
    void change<StudyTarget[]>({ action: "targets", entryId }, request.signal)
      .then((result) => {
        if (!request.signal.aborted) setTargets(result);
      })
      .catch((reason) => {
        if (!request.signal.aborted) setError(displayError(reason));
      });
    return () => request.abort();
  }, [entryId, active, version]);
  return { targets, error, reload: () => setVersion((v) => v + 1) };
}

export function StudyAssignment({
  entryId,
  title,
  fromIntel,
  information,
  onClose,
  onSaved,
}: {
  entryId: string;
  title: string;
  fromIntel: boolean;
  information: ReturnType<typeof useStudyTargets>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { targets, error, reload } = information;
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [name, setName] = useState("");
  const [initialStatus, setInitialStatus] = useState<"todo" | "reading">("todo");
  const [requestId] = useState(() => crypto.randomUUID());
  const [moduleId, setModuleId] = useState("");
  const destination =
    targets?.find((t) => t.moduleId === moduleId) ?? targets?.find((t) => !t.itemId) ?? targets?.[0];
  const modules = targets?.filter((t) => t.planId === destination?.planId) ?? [];
  const subjects = new Map(targets?.map((t) => [t.subjectId, t.subject]));
  const plans = new Map(
    targets?.filter((t) => t.subjectId === destination?.subjectId).map((t) => [t.planId, t.plan]),
  );
  const assigned = targets?.filter((t) => t.itemId) ?? [];
  const creating = adding || !targets?.length;
  const save = async () => {
    if (busy || !targets || (creating ? !name.trim() : !destination || destination.itemId)) return;
    setBusy(true);
    setProblem("");
    try {
      const origin = { addedFrom: fromIntel ? "intel" : "manual", status: initialStatus };
      if (creating)
        await change({
          action: "create",
          requestId,
          mode: "plan",
          entryIds: [entryId],
          name: name.trim(),
          ...origin,
        });
      else
        await change({
          action: "add",
          entryId,
          moduleId: destination!.moduleId,
          ...origin,
        });
      reload();
      onSaved();
    } catch (reason) {
      setProblem(displayError(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ReaderDialog title="加入学习模块" onClose={onClose} busy={busy}>
      <form
        className="dr-study-assignment"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <p>《{title}》将引用同一份书库资料，沿用已有译文和批注。</p>
        {(error || problem) && <p role="alert">{error || problem}</p>}
        {error ? (
          <button type="button" className="btn" onClick={reload}>
            重试
          </button>
        ) : !targets ? (
          <p role="status">正在读取学习模块…</p>
        ) : (
          <>
            {!!assigned.length && (
              <div className="dr-assigned">
                {assigned.map((t) => (
                  <div key={t.moduleId}>
                    <Check size={14} />
                    已加入 {t.subject} / {t.plan} / {t.module}
                  </div>
                ))}
              </div>
            )}
            {!!targets.length && (
              <div className="dr-segments" role="group" aria-label="选择归属">
                <button type="button" aria-pressed={!creating} onClick={() => setAdding(false)}>
                  已有模块
                </button>
                <button type="button" aria-pressed={creating} onClick={() => setAdding(true)}>
                  新建科目
                </button>
              </div>
            )}
            {creating ? (
              <label>
                新科目名称
                <input
                  className="input"
                  autoFocus
                  required
                  value={name}
                  maxLength={200}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
            ) : (
              <>
                <label>
                  科目
                  <select
                    value={destination?.subjectId}
                    onChange={(e) =>
                      setModuleId(targets.find((t) => t.subjectId === e.target.value)?.moduleId ?? "")
                    }
                  >
                    {[...subjects].map(([id, name]) => (
                      <option value={id} key={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  计划或知识库
                  <select
                    value={destination?.planId}
                    onChange={(e) =>
                      setModuleId(targets.find((t) => t.planId === e.target.value)?.moduleId ?? "")
                    }
                  >
                    {[...plans].map(([id, name]) => (
                      <option value={id} key={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  学习模块
                  <select value={destination?.moduleId} onChange={(e) => setModuleId(e.target.value)}>
                    {modules.map((t) => (
                      <option value={t.moduleId} key={t.moduleId}>
                        {t.module}
                        {t.itemId ? "（已加入）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {destination?.goal && <p>模块目标 · {destination.goal}</p>}
              </>
            )}
            {(creating || !destination?.itemId) && (
              <label>
                初始状态
                <select
                  value={initialStatus}
                  disabled={busy}
                  onChange={(e) => setInitialStatus(e.target.value === "reading" ? "reading" : "todo")}
                >
                  <option value="todo">待读</option>
                  <option value="reading">在读</option>
                </select>
              </label>
            )}
            <footer>
              <button className="btn" disabled={busy} type="button" onClick={onClose}>
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={busy || (creating ? !name.trim() : !destination || !!destination.itemId)}
              >
                {creating ? "创建并加入" : destination?.itemId ? "已加入此模块" : "确认加入"}
              </button>
            </footer>
          </>
        )}
      </form>
    </ReaderDialog>
  );
}

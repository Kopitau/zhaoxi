import { useState } from "react";
import type { VpsSyncStatus } from "../api.ts";
import { subjectLabels } from "../../../../packages/research-library/src/intake.ts";

type Conflict = NonNullable<VpsSyncStatus["focusConflict"]>;
type Focus = Conflict["current"];
type Topic = Focus["focusTopics"][number];
const choices = { cloud: "采用云端规则", local: "采用本机规则", merge: "合并规则" } as const;
type Choice = keyof typeof choices;
const details = (t: Topic) =>
  [
    "权重 " + t.weight,
    t.quota ? "每期 " + t.quota + " 篇" : "不限篇数",
    t.expiresAt ? new Date(t.expiresAt).toLocaleDateString("zh-CN") + " 截止" : "长期",
  ].join(" · ");
const key = (t: Topic) => t.label.trim().toLowerCase();
const list = (a: readonly string[]) => a.join("、") || "无";
const flag = (b: boolean) => (b ? "开启" : "关闭");
function rules(f: Focus) {
  return [
    flag(f.strictFocus),
    list(f.excludedTopics),
    f.blockedSubjects ? list(f.blockedSubjects.map((k) => subjectLabels[k])) : "未设置",
    flag(f.blockedSubjectsInExcerpt ?? true),
  ];
}

function focusDifferences(local: Focus, cloud: Focus) {
  const rows: string[] = [];
  for (const t of local.focusTopics) {
    const other = cloud.focusTopics.find((o) => key(t) === key(o));
    if (!other) rows.push("仅本机有 · " + t.label);
    else if (details(t) !== details(other) || t.label !== other.label)
      rows.push(t.label + "（" + details(t) + "） → " + other.label + "（" + details(other) + "）");
  }
  for (const t of cloud.focusTopics)
    if (!local.focusTopics.some((o) => key(t) === key(o))) rows.push("仅云端有 · " + t.label);
  const a = rules(local),
    b = rules(cloud);
  ["严格匹配", "标题排除词", "排除主题", "检查来源摘录"].forEach((label, i) => {
    if ((i === 2 && !cloud.blockedSubjects) || (i === 3 && cloud.blockedSubjectsInExcerpt === undefined))
      return;
    if (a[i] !== b[i]) rows.push(label + " · " + a[i] + " → " + b[i]);
  });
  if (!rows.length) rows.push("主题顺序、标识或截止时间不同，请核对下方列表。");
  return rows;
}
function Summary({ value }: { value: Focus }) {
  const [strict, excluded, blocked, excerpt] = rules(value);
  return (
    <div>
      <ol>
        {value.focusTopics.map((t) => (
          <li key={t.id}>
            {t.label} · {details(t)}
          </li>
        ))}
      </ol>
      严格匹配{strict} · 标题排除词 {excluded}
      <br />
      排除主题 {value.blockedSubjects ? blocked : "沿用本机设置"} · 检查来源摘录
      {value.blockedSubjectsInExcerpt === undefined ? "沿用本机设置" : excerpt}
    </div>
  );
}
export function FocusResolution({
  conflict,
  busy,
  resolve,
}: {
  conflict: Conflict;
  busy: boolean;
  resolve: (choice: Choice) => void;
}) {
  const [choice, choose] = useState<Choice | null>(null);
  const { current, incoming, merged, firstContact } = conflict;
  const target = choice === "merge" ? merged : choice === "cloud" ? incoming : current;
  return (
    <details className="manual-connection">
      <summary>
        {firstContact ? "首次对齐关注规则，请选择要保留的设置" : "两端都修改了关注规则，请核对差异"}
      </summary>
      <p>
        本机 {current.focusTopics.length} 个主题 → 云端 {incoming.focusTopics.length} 个主题
      </p>
      <ul>
        {focusDifferences(current, incoming).map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ul>
      <details>
        <summary>查看两端完整规则</summary>
        <b>本机</b>
        <Summary value={current} />
        <b>云端</b>
        <Summary value={incoming} />
      </details>
      <p className="help-text">确认前双方保留各自规则。对齐后，单端修改会在下次双向同步时自动应用。</p>
      {!merged && <p>合并结果超过 24 个主题或 100 个排除词，需先精简规则。</p>}
      {choice && target ? (
        <>
          <p>
            {choice === "cloud"
              ? "将用云端规则替换本机关注设置。"
              : choice === "local"
                ? "将用本机规则替换云端关注设置。"
                : "两端都将使用以下合并结果。保留两端所有主题和排除项，同名主题采用本机权重、配额与期限。任一端开启严格匹配或摘录检查，合并后就开启。"}
          </p>
          <Summary value={target} />
          <div className="row wrap">
            <button className="btn btn-primary" disabled={busy} onClick={() => resolve(choice)}>
              确认{choices[choice]}
            </button>
            <button className="btn" disabled={busy} onClick={() => choose(null)}>
              取消
            </button>
          </div>
        </>
      ) : (
        <div className="row wrap">
          {(Object.keys(choices) as Choice[]).map((c) => (
            <button
              className="btn"
              key={c}
              disabled={busy || (c === "merge" && !merged)}
              onClick={() => choose(c)}
            >
              {choices[c]}
            </button>
          ))}
        </div>
      )}
    </details>
  );
}

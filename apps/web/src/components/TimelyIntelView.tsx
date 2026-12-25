import { SubtopicSearch } from "./SubtopicSearch.tsx";
import { subtopicText, termPredicate } from "./subtopics.ts";
import { useDaily, DailyNotes, DailyIntro, roleNames, RecentTopics } from "./DailyReading.tsx";
import { FoundationGuide, useFoundationGuide } from "./FoundationGuide.tsx";
import { foundationOrder, lessons, placement, tracks } from "./foundations.ts";
import { readingFilters, readingState, type ReadingFilter } from "./intelReadiness.ts";
import {
  canReview,
  isPaperItem,
  paperSource,
  paperSources,
  visualReviewStatus,
} from "../../../../packages/research-library/src/paperDigest.ts";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bookmark,
  BookOpen,
  ChevronDown,
  ExternalLink,
  Mail,
  MailOpen,
  PanelLeft,
  RefreshCw,
  RotateCcw,
  Send,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { wagentApi, requestJson, type IntelBootstrap, type IntelItem, type JobStatus } from "../api.ts";
import {
  canonicalIntelKey as legacyKey,
  storyKey as canonicalIntelKey,
  mergeStory,
} from "../../../../packages/research-library/src/intelDedupe.ts";
import {
  activeTopics,
  digestReady,
  ccfA,
  ccfDirectory,
  dblpDirectory,
  focusReason,
  conferenceOf,
  topicScore,
} from "../../../../packages/research-library/src/intake.ts";
import { Dialog, Notice, errorText } from "./Dialog.tsx";
import type { HandoffPayload } from "./HandoffModal.tsx";
import { Director, PortalManager } from "./IntelControls.tsx";
import { StudyAssignment, useStudyTargets } from "./reader/StudyAssignment.tsx";
import { IntelPdfLink } from "./IntelPdfLink.tsx";
import {
  hasOnlyListing,
  sourceKind,
  evidenceKeys,
  topicName,
  sharedFocusDiffers,
} from "./intelPresentation.ts";
import { IntelNavigation, folders, categories, type IntelDialog } from "./IntelNavigation.tsx";
import "./intel.css";

const labels = {
  code: "开源代码",
  model: "模型发布",
  report: "技术报告",
  paper: "论文",
  blog: "博客",
  hf: "Hugging Face",
  x: "动态",
  custom: "其他",
};
type Sort = "foundation" | "recommend" | "newest" | "relevance";
const sorts: Record<Sort, string> = { recommend: "推荐排序", foundation: "由浅入深", newest: "最新发布", relevance: "相关优先" };
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};
function display(text: string) {
  return text
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, code: string) => {
      if (code[0] !== "#") return entities[code] ?? raw;
      const num = code[1] === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isInteger(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : raw;
    })
    .replace(/\s+/gu, " ")
    .trim();
}
const PaperFigures = lazy(() => import("./PaperFigures.tsx"));

function PaperOriginals({ item, inline = false, preview }: {
  item: IntelItem; inline?: boolean; preview?: HTMLDivElement | null;
}) {
  const [open, setOpen] = useState(inline);
  return (
    <details className="paper-originals" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{inline ? "论文原图与表格" : "查看论文原图与表格"}</summary>
      {open && (
        <Suspense fallback={<span>正在载入原图…</span>}>
          <PaperFigures id={item.id} bullets={item.digestBullets} preview={preview} />
        </Suspense>
      )}
    </details>
  );
}

function PaperReview({ item }: { item: IntelItem }) {
  const [preview, setPreview] = useState<HTMLDivElement | null>(null);
  const bullets = item.digestBullets;
  const source = paperSource(bullets)!;
  const article = source === "article" || source === "articleSample";
  const title = article ? "文章解读" : "论文解读";
  const sections = bullets.slice(1).map((line) => {
    const split = line.indexOf("｜");
    return { heading: line.slice(0, split).split(" · ")[0], body: line.slice(split + 1) };
  });
  const results = sections.findIndex(({ heading }) => heading === "关键结果" || heading === "Results");
  return (
    <section className="paper-review" aria-label={title}>
      <header>
        <strong>{title}</strong>
        <span>{paperSources[source][0]}</span>
        <span>{visualReviewStatus(bullets) === "reviewed" ? "已结合原图" : "仅文字解读"}</span>
        <span>约 {Math.max(1, Math.ceil(bullets.join("").length / 360))} 分钟</span>
      </header>
      <p className="paper-lead">{display(bullets[0]!)}</p>
      {source !== "paper" && source !== "article" && (
        <small>
          {source === "sample" || source === "articleSample"
            ? "基于选取的正文片段，未覆盖全文。"
            : source === "listing"
              ? "仅有题录，无法核实方法与实验结果。"
              : "未取得完整正文。以下内容仅依据公开摘录，实验细节有待核实。"}
        </small>
      )}
      {!article && results >= 0 && <div ref={setPreview} />}
      {!article && results < 0 && <PaperOriginals item={item} inline />}
      {sections.map(({ heading, body }, index) => {
        const content = body.split(/\n+/u).filter(Boolean).map((line, i) => <p key={i}>{display(line)}</p>);
        if (heading === "原图核对" || heading === "Visual review") {
          if (visualReviewStatus(bullets) !== "reviewed") return null;
          return (
            <section className="paper-analysis" key={index}>
              <h3>
                {heading}
                <span>AI 视觉分析</span>
              </h3>
              {content}
            </section>
          );
        }
        if (heading === "图表与证据" || heading === "Evidence")
          return (
            <details key={index}>
              <summary>{heading}</summary>
              {content}
            </details>
          );
        const analysis = ["独立评价", "研究启发", "实践启发", "Practical implications", "Critical assessment", "Research ideas"].includes(
          heading ?? "",
        );
        return (
          <section key={index} className={analysis ? "paper-analysis" : undefined}>
            <h3>
              {heading}
              {analysis && <span>AI 分析</span>}
            </h3>
            {content}
            {!article && index === results && <PaperOriginals item={item} inline preview={preview} />}
          </section>
        );
      })}
    </section>
  );
}

function day(value: string | null, long = false) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  const date = new Date(value);
  const now = new Date();
  if (!long && date.toDateString() === now.toDateString())
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString("zh-CN", {
    month: "short",
    day: "numeric",
    year: long || date.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}
function score(v: number) {
  return Math.min(100, Math.max(0, Math.round(v <= 1 ? v * 100 : v)));
}
function byTime(item: IntelItem) {
  return Date.parse(item.publishedAt || item.fetchedAt) || 0;
}
// Older digests split compound interests into several tags. Match those as well as
// the article text so editing a focus does not leave the existing inbox empty.
const relatedTopics = [
  {
    name: /具身|触觉|机器[人臂]|embodied|robotics|tactile/iu,
    terms:
      /具身|触觉|机器人|机械臂|灵巧手|运动控制|\b(?:embodied|robot(?:s|ics|ic)?|tactile|haptics?|dexterous|visuomotor|locomotion)\b/iu,
  },
  {
    name: /AI4S|生物与材料|AI for Science/iu,
    terms:
      /AI4S|AI for Science|生物|生化|蛋白质|分子|材料|新药|基因|晶体|\b(?:biology|biological|biomedical|protein\w*|molecul\w*|material[s]?|chemistr\w*|genom\w*|crystals?|drug discovery)\b/iu,
  },
  {
    name: /模型与 Agent RSI|架构与训练/iu,
    terms:
      /\bRSI\b|递归自我?改进|自我?进化|模型架构|架构与训练|训练等进展|技术报告|预训练|推理架构|大厂架构|大厂相应的模型|self[- ]improvement|model architecture|technical report|pre[- ]training|\b(?:MoE|LLM training|post-training)\b/iu,
  },
];
function focusLabel(raw: string) {
  const label = raw
    .replace(/^\s*\d+\s*[^：:]{1,10}[：:]\s*/u, "")
    .replace(/^以及/u, "")
    .trim();
  if (/^模型\s*(?:或者|或|\/|与)\s*agent\s*RSI$/iu.test(label)) return "模型与 Agent RSI";
  if (/^(?:模型大厂相应的)?模型架构$/u.test(label)) return "模型架构";
  return label.replace(/^训练等进展$/u, "训练进展");
}
function matchesFocus(item: IntelItem, topic: string) {
  if (!topic || item.matchedFocus.some((tag) => tag === topic || focusLabel(tag) === topic)) return true;
  const corpus = [
    item.originalTitle || item.title,
    item.rawExcerpt,
    ...(isPaperItem(item) ? [] : [item.title,...item.digestBullets]),
    ...item.matchedFocus,
  ].join(" ");
  if (topicScore(corpus, { currentFocus: [{ label: topic, weight: 1 }], digestFormat: {} }) > 0) return true;
  const group = relatedTopics.find((g) => g.name.test(topic));
  if (group) return group.terms.test(corpus);
  const terms = topic
    .split(/[·、/&，,]/u)
    .map((v) => v.trim())
    .filter((v) => v.length > 1);
  return terms.some((t) => t.length > 2 && corpus.toLowerCase().includes(t.toLowerCase()));
}

function filterKey(item: IntelItem) {
  const edition = conferenceOf(item);
  return edition ? "conference:" + edition : item.portalId;
}
function mergeIntel(items: readonly IntelItem[]) {
  const groups = new Map<string, IntelItem[]>();
  for (const item of items) {
    const key = canonicalIntelKey(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const merged: IntelItem[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      merged.push(group[0]!);
      continue;
    }
    const story = mergeStory(group);
    // Keep the displayed revision, even if an older arXiv version has a translation.
    const revision = legacyKey({ ...story, portalId: "" });
    const aliases = group.filter((it) => !it.filteredOut && legacyKey({ ...it, portalId: "" }) === revision);
    const review = aliases.find((it) => readingState(it).summary);
    const owner = story.localPdf ? story :
      aliases.find((it) => !it.localPdf && it.savedEntryId && it.translationProgress?.complete) ??
      aliases.find((it) => !it.localPdf && it.savedEntryId && it.translationProgress);
    merged.push({
      ...story,
      digestBullets: review && !readingState(story).summary ? review.digestBullets : story.digestBullets,
      savedEntryId: owner?.savedEntryId ?? story.savedEntryId,
      translationProgress: owner?.translationProgress ?? null,
    });
  }
  return { merged, groups };
}
function cachedIds() {
  try {
    return new Set<string>(JSON.parse(localStorage.getItem("wagent.saved") || "[]"));
  } catch {
    return new Set<string>();
  }
}
function preference(key: string, fallback = "") {
  return sessionStorage.getItem("intel." + key) ?? fallback;
}
function shortSource(value: string) {
  return value.replace(/^Hugging\s?Face /i, "HF ").replace(/ Weblog$/, "");
}

interface Props {
  inactive: boolean;
  searchQuery: string;
  preferredProvider?: string;
  onOpenEntryInDeepRead: (entryId: string, original: boolean) => void;
  onRequestHandoff: (payload: HandoffPayload) => void;
  jobs: JobStatus | null;
  onJobs: (status: JobStatus) => void;
  onShowJobs: () => void;
  onClearSearch: () => void;
  syncStamp?: string;
}

export function TimelyIntelView({
  inactive,
  searchQuery,
  preferredProvider,
  onOpenEntryInDeepRead,
  onRequestHandoff,
  jobs,
  onJobs,
  onShowJobs,
  onClearSearch,
  syncStamp,
}: Props) {
  const [data, setData] = useState<IntelBootstrap | null>(null);
  const ready = (item: IntelItem) => digestReady(item, data?.profile.digestFormat.language);
  const [folder, setFolder] = useState(() => preference("folder", localStorage.getItem("zhaoxi.startDaily")==="yes"?"daily":"all"));
  const isDaily=folder==="daily";
  const dailyFeed=useDaily(!!data, [data?.profile.revision, syncStamp, data?.items.length].join("/"));
  const edition=dailyFeed.daily?.edition;
  const studyItem=useRef("");
  const [readiness, setReadiness] = useState<ReadingFilter>(() => {
    const stored = preference("readiness");
    return stored === "summary" || stored === "translated" ? stored : "all";
  });
  const guide = useFoundationGuide();
  const [focused, setFocused] = useState(false);
  const [pendingPause, setPendingPause] = useState("");
  const [study, setStudy] = useState<{ id: string; title: string }>();
  const [preparing, setPreparing] = useState("");
  const [linkingPdf, setLinkingPdf] = useState<IntelItem | null>(null);
  const [narrow, setNarrow] = useState(() => preference("narrow"));
  const [topic, setTopic] = useState(() => preference("topic"));
  const [source, setSource] = useState(() => preference("source"));
  const [sort, setSort] = useState<Sort>(() => preference("sort", "recommend") as Sort);
  const [selected, setSelected] = useState(() => preference("selected"));
  const [starred, setStarred] = useState(cachedIds);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  // A visible dock can be navigated again without closing or losing its drafts.
  const [request, setRequest] = useState<{ target: IntelDialog } | null>(null);
  const dialog = request?.target;
  function setDialog(target: IntelDialog | null) {
    setRequest(target ? { target } : null);
  }
  const directorOpen = dialog === "director" || dialog === "topics" || dialog === "shared";
  const [refreshing, setRefreshing] = useState(false);
  const [opening, setOpening] = useState<{ id: string; original: boolean } | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [loadError, setLoadError] = useState("");
  const generation = useRef(0);
  const loading = useRef(false);
  const refreshPending = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLElement>(null);
  const focusAfterIssue = useRef(false);
  const lastRefresh = useRef(0);
  const jobTick = (jobs?.intel.completed ?? 0) + (jobs?.reading.completed ?? 0);
  const previousTick = useRef(jobTick);
  const wasInactive = useRef(inactive);
  const lastSync = useRef(syncStamp);
  const fail = (err: unknown) => setMessage({ text: errorText(err), error: true });
  async function load() {
    const id = ++generation.current;
    loading.current = true;
    refreshPending.current = false;
    setLoadError("");
    try {
      const next = await wagentApi.getIntelBootstrap();
      if (id === generation.current) setData(next);
    } catch (err) {
      if (id === generation.current) {
        refreshPending.current = false;
        setLoadError(errorText(err));
      }
    } finally {
      if (id === generation.current) {
        loading.current = false;
        if (refreshPending.current) void load();
      }
    }
  }
  // A slow first load must get a chance to finish even during frequent job updates.
  function refreshAfterChange() {
    if (loading.current) refreshPending.current = true;
    else void load();
  }
  useEffect(() => {
    void load();
    const onFocus = () => {
      if (Date.now() - lastRefresh.current > 20000) {
        lastRefresh.current = Date.now();
        if (!loading.current) void load();
      }
    };
    window.addEventListener("focus", onFocus);
    return () => {
      generation.current++;
      loading.current = false;
      refreshPending.current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  useEffect(() => {
    const returned = wasInactive.current && !inactive;
    wasInactive.current = inactive;
    if (!inactive && (returned || jobTick !== previousTick.current || lastSync.current !== syncStamp)) {
      lastSync.current = syncStamp;
      previousTick.current = jobTick;
      refreshAfterChange();
    }
  }, [jobTick, inactive, syncStamp]);
  useEffect(() => {
    if (!data?.syncing && !refreshing) return;
    const timer = setInterval(() => {
      if (!loading.current) void load();
    }, 4500);
    return () => clearInterval(timer);
  }, [data?.syncing, refreshing]);
  useEffect(() => {
    if (!message || message.error) return;
    const timer = setTimeout(() => setMessage(null), 5400);
    return () => clearTimeout(timer);
  }, [message]);
  useEffect(() => {
    for (const [key, value] of Object.entries({ folder, topic, source, selected, sort, readiness, narrow })) {
      sessionStorage.setItem("intel." + key, value);
    }
  }, [folder, topic, source, selected, sort, readiness, narrow]);

  const { merged: items, groups } = useMemo(() => mergeIntel(data?.items ?? []), [data?.items]);
  function isSaved(item: IntelItem) {
    const key = canonicalIntelKey(item);
    return starred.has(key) || groups.get(key)?.some((i) => starred.has(i.id) || starred.has(legacyKey(i)));
  }
  const inbox = useMemo(() => (items ?? []).filter((it) => !it.dismissed && !it.filteredOut), [items]);
  const dailyLookup = useMemo(()=>{
    const map=new Map<string, IntelItem>();
    for(const item of inbox)for(const row of groups.get(canonicalIntelKey(item))??[item]){
      if(!row.filteredOut&&!row.dismissed)map.set(row.id,item);
    }
    return map;
  },[groups,inbox]);
  const dailyPicks = useMemo(()=>{
    const map=new Map<string, NonNullable<typeof edition>["picks"][number]>();
    for(const pick of edition?.picks??[]){
      const item=dailyLookup.get(pick.id);
      if(item && !map.has(item.id)) map.set(item.id,pick);
    }
    return map;
  },[edition,dailyLookup]);
  function matches(it: IntelItem, filter: string) {
    if (filter === "dismissed") return it.dismissed || it.filteredOut;
    if (filter === "starred") return !it.dismissed && !!isSaved(it);
    if (it.dismissed || it.filteredOut) return false;
    if(filter==="daily")return dailyPicks.has(it.id);
    switch (filter) {
      case "all":
        return true;
      case "report":
      case "model":
      case "code":
        return (groups.get(canonicalIntelKey(it)) ?? [it]).some((record) => sourceKind(record) === filter);
      case "blog":
        return it.category === "blog" && sourceKind(it) === "blog";
      case "conference":
        return (groups.get(canonicalIntelKey(it)) ?? [it]).some((alias) => !!conferenceOf(alias));

      case "unread":
        return !it.openedAt;
      case "read":
        return !!it.openedAt;
      default:
        return it.category === filter;
    }
  }
  const lower = searchQuery.trim().toLowerCase();
  const baseStories = useMemo(() => {
    const filtered = items.filter(
      (it) =>
        (matches(it, folder) ||
          (folder === "unread" && it.id === selected && !it.dismissed && !it.filteredOut)) &&
        (!source ||
          groups
            .get(canonicalIntelKey(it))
            ?.some((alias) => filterKey(alias) === source || alias.portalId === source)) &&
        matchesFocus(it, topic) &&
        (!lower ||
          [
            it.title,
            it.originalTitle,
            it.portalName,
            it.whyItMatters,
            it.author,
            it.rawExcerpt,
            ...it.digestBullets,
            ...it.matchedFocus,
            ...it.matchedFocus.map(topicName),
          ].some((s) => s && display(s).toLowerCase().includes(lower))),
    );
    if(isDaily) {
      const order=[...dailyPicks.keys()];
      return filtered.sort((a,b)=>order.indexOf(a.id)-order.indexOf(b.id));
    }
    if (sort === "foundation") return foundationOrder(
      focused ? filtered.filter((it) => placement(it, guide.track).group === guide.track) : filtered, guide.track,
    );
    if (sort === "newest") return filtered.sort((a, b) => byTime(b) - byTime(a));
    if (sort === "relevance")
      return filtered.sort(
        (a, b) => score(b.relevanceScore) - score(a.relevanceScore) || byTime(b) - byTime(a),
      );
    const active = new Map(
      data ? activeTopics(data.profile).map((t) => [t.label.toLowerCase(), t.weight]) : [],
    );
    const priority = (item: IntelItem) =>
      Math.max(0, ...item.matchedFocus.map((t) => active.get(t.trim().toLowerCase()) ?? 0));
    return filtered.sort(
      (a, b) =>
        priority(b) - priority(a) ||
        Number(ready(b)) - Number(ready(a)) ||
        Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt) ||
        score(b.relevanceScore) - score(a.relevanceScore) ||
        byTime(b) - byTime(a),
    );
  }, [isDaily,dailyPicks,folder, topic, source, lower, sort, focused, guide.track, items, starred, selected, data?.profile]);
  const scoped = useMemo(() => {
    if (!narrow) return baseStories;
    const matches = termPredicate(narrow);
    return baseStories.filter(item => matches(subtopicText(item)));
  }, [baseStories, narrow]);
  const choices = useMemo(() => readiness==="all" ? baseStories :
    baseStories.filter(item=>readingState(item)[readiness]), [baseStories,readiness]);
  const states = useMemo(() => new Map(scoped.map((item) => [item.id, readingState(item)])), [scoped]);
  const visible = useMemo(() => scoped.filter((item) => states.get(item.id)![readiness]), [scoped, states, readiness]);
  const current = visible.find((it) => it.id === selected) ?? (isDaily ? visible.find(it=>!it.openedAt) : undefined) ?? visible[0];
  const dailyPick=isDaily&&current?dailyPicks.get(current.id):undefined;
  useEffect(() => {
    // Keep the open article in place across a background read receipt.
    if (isDaily && current && !selected) setSelected(current.id);
  }, [current?.id, selected, isDaily]);
  function handoff() {
    if (!current) return;
    onRequestHandoff({
      entryId: current.localPdf?.id ?? current.savedEntryId ?? undefined,
      linkedPdf: current.localPdf
        ? { itemId: current.id, title: current.localPdf.title, version: current.localPdf.version }
        : undefined,
      title: current.title,
      prompt: "请阅读这篇资料，整理核心结论、证据与可复现步骤。" + (current.url ? "\n" + current.url : ""),
    });
  }
  const index = current ? visible.indexOf(current) : -1;
  const focus = useMemo(() => (data ? activeTopics(data.profile).map((t) => t.label) : []), [data?.profile]);
  const related = useMemo(() => {
    if (!current) return [];
    const keys = evidenceKeys(current);
    if (!keys.size) return [];
    return inbox
      .filter((item) => item.id !== current.id)
      .flatMap((item) => {
        const shared = [...evidenceKeys(item)].find((key) => keys.has(key));
        return shared ? [{ shared, item }] : [];
      })
      .slice(0, 5);
  }, [current, inbox]);
  const conference =
    current && (groups.get(canonicalIntelKey(current)) ?? [current]).find((item) => conferenceOf(item));
  const venue = conference && conferenceOf(conference)?.split(" ")[0];
  const currentSource = data?.portals.find((p) => p.id === current?.portalId);
  const sourceOptions = useMemo(
    () => [
      ...new Map(
        inbox
          .flatMap((i) => groups.get(canonicalIntelKey(i)) ?? [i])
          .filter((i) => folder !== "conference" || conferenceOf(i))
          .map((i) => [filterKey(i), conferenceOf(i) ?? i.portalName] as const),
      ),
    ],
    [inbox, groups, folder],
  );
  // Clear filters invalidated by a change of focus, source or conference year.
  useEffect(() => {
    if (!data) return;
    if (source && !sourceOptions.some(([id]) => id === source)) setSource("");
    if (
      topic &&
      !focus.includes(topic) &&
      !items.some((it) => it.matchedFocus.some((t) => focusLabel(t) === topic))
    )
      setTopic("");
  }, [data, focus, sourceOptions, source, topic, items]);
  useEffect(() => {
    if (!data) return;
    const expiry = Math.min(
      ...activeTopics(data.profile)
        .filter((t) => t.expiresAt)
        .map((t) => Date.parse(t.expiresAt!)),
    );
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => void load(), Math.min(2147483647, Math.max(1, expiry - Date.now() + 10)));
    return () => clearTimeout(timer);
  }, [data?.profile]);
  const title = isDaily ? "今日精选" : [...folders, ...categories].find((c) => c.id === folder)?.name ?? "全部资讯";
  useEffect(() => {
    setPendingPause("");
    detail.current?.scrollTo({ top: 0 });
    if (current)
      list.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current?.id]);
  useLayoutEffect(() => {
    if (dialog || !focusAfterIssue.current) return;
    focusAfterIssue.current = false;
    const active = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (active?.getClientRects().length) {
      active.focus({ preventScroll: true });
      active.scrollIntoView({ block: "nearest" });
    } else {
      detail.current
        ?.closest(".feed-detail")
        ?.querySelector<HTMLElement>(".back-feed")
        ?.focus({ preventScroll: true });
    }
  }, [dialog, current?.id]);
  function move(next: string) {
    if(next==="daily" || next==="all") localStorage.setItem("zhaoxi.startDaily",next==="daily"?"yes":"no");
    if(next==="daily")setReadiness("all");
    setFocused(false);
    setFolder(next);
    setNarrow("");
    setSource("");
    setTopic("");
    setSelected("");
    setMobileDetail(false);
    setSidebar(false);
    list.current?.scrollTo({ top: 0 });
  }
  function star(item: IntelItem) {
    const next = new Set(starred);
    const key = canonicalIntelKey(item);
    if (isSaved(item)) {
      next.delete(key);
      for (const record of groups.get(key) ?? [item]) {
        next.delete(record.id);
        next.delete(legacyKey(record));
      }
    } else next.add(key);
    localStorage.setItem("wagent.saved", JSON.stringify([...next]));
    setStarred(next);
    void dailyFeed.feedback(isSaved(item)?"unsave":"save",item.id);
  }
  async function change(item: IntelItem, patch: Parameters<typeof wagentApi.updateIntelItem>[1]) {
    try {
      const records = groups.get(canonicalIntelKey(item)) ?? [item];
      const updates = await Promise.all(records.map((record) => wagentApi.updateIntelItem(record.id, patch)));
      const results = new Map(
        updates.map(({ item }) => {
          const reason = data && focusReason(item, data.profile);
          return [
            item.id,
            reason && !item.filteredOut ? { ...item, filteredOut: true, filterReason: reason } : item,
          ] as const;
        }),
      );
      setData((prev) => prev && { ...prev, items: prev.items.map((it) => results.get(it.id) ?? it) });
    } catch (e) {
      fail(e);
      void load();
    }
  }
  function choose(item: IntelItem) {
    setSelected(item.id);
    setMobileDetail(true);
    if (!item.openedAt && folder !== "dismissed") void change(item, { markOpened: true });
  }
  async function addToStudy(item: IntelItem) {
    if (opening || inactive || preparing) return;
    setPreparing(item.id);
    setMessage(null);
    try {
      const aliases = groups.get(canonicalIntelKey(item)) ?? [item];
      const target = item.localPdf
        ? item
        : (aliases.find((alias) => alias.savedEntryId && alias.savedEntryId === item.savedEntryId) ?? item);
      const result = await wagentApi.prepareStudyMaterial(target.id);
      if (!result.localPdf)
        setData(
          (prev) =>
            prev && {
              ...prev,
              items: prev.items.map((i) =>
                i.id === target.id ? { ...i, savedEntryId: result.entry.id } : i,
              ),
            },
        );
      studyItem.current=item.id;
      setStudy(result.entry);
    } catch (error) {
      fail(error);
    } finally {
      setPreparing("");
    }
  }
  async function open(item: IntelItem, original = false) {
    if (opening || inactive || preparing) return;
    setOpening({ id: item.id, original });
    setMessage(null);
    try {
      const aliases = groups.get(canonicalIntelKey(item)) ?? [item];
      const owner = item.savedEntryId
        ? aliases.find((it) => it.savedEntryId === item.savedEntryId)
        : undefined;
      const result = await wagentApi.openIntelInDeepRead(owner?.id ?? item.id);
      if (owner && owner.id !== item.id) void change(item, { markOpened: true });
      setSelected(item.id);
      setData(
        (prev) =>
          prev && {
            ...prev,
            items: prev.items.map((it) =>
              it.id === (owner?.id ?? item.id)
                ? {
                    ...it,
                    savedEntryId: result.localPdf ? it.savedEntryId : result.entry.id,
                    openedAt: it.openedAt || new Date().toISOString(),
                  }
                : it,
            ),
          },
      );
      onOpenEntryInDeepRead(result.entry.id, original);
    } catch (e) {
      fail(e);
    } finally {
      setOpening(null);
    }
  }
  async function refresh() {
    if (refreshing || data?.syncing) return;
    setRefreshing(true);
    setMessage(null);
    try {
      const category = categories.find((c) => c.id === folder)?.id;
      const result = await wagentApi.refreshIntel(
        category === "report"
          ? undefined
          : category === "conference"
            ? "paper"
            : category === "code"
              ? "blog"
              : category === "model"
                ? "hf"
                : category,
        preferredProvider,
      );
      const warnings = result.warnings;
      setMessage({
        text: `本次读取 ${result.fetchedCount} 条，当前匹配 ${result.keptCount} 条${warnings.length ? " · " + warnings.join("；") : ""}`,
        error: !!warnings.length,
      });
      onJobs(await wagentApi.jobs());
      await load();
    } catch (err) {
      fail(err);
    } finally {
      setRefreshing(false);
    }
  }
  async function pauseSource(sourceId: string) {
    if (pendingPause !== sourceId) {
      setPendingPause(sourceId);
      return;
    }
    setPendingPause("");
    try {
      await wagentApi.togglePortal(sourceId, false);
      await load();
      setMessage({ text: "已暂停该来源。已有资料和关注主题保留，可在信息源管理中恢复。" });
    } catch (error) {
      fail(error);
    }
  }

  async function translate(item: IntelItem, regenerate = false) {
    try {
      if (jobs?.intel.paused) {
        onShowJobs();
        return;
      }
      await requestJson(`/api/intel/items/${encodeURIComponent(item.id)}/translate${regenerate ? "?review=regenerate" : ""}`, {
        method: "POST",
        body: "{}",
      });
      onJobs(await wagentApi.jobs());
      setMessage({ text: regenerate ? "已安排重新解读，成功后会替换当前版本。" : "已加入整理与翻译队列。" });
    } catch (err) {
      fail(err);
    }
  }
  useEffect(() => {
    if (inactive) return;
    function key(e: KeyboardEvent) {
      if (
        current &&
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "t" &&
        !e.isComposing &&
        !e.defaultPrevented &&
        !dialog &&
        !linkingPdf &&
        !(e.target as HTMLElement)?.closest("input,textarea,select,[contenteditable]") &&
        !document.querySelector("dialog[open], .modal-backdrop")
      ) {
        e.preventDefault();
        handoff();
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "." &&
        !e.isComposing &&
        !linkingPdf &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        setDialog(directorOpen ? null : "director");
        return;
      }
      if (
        dialog ||
        e.isComposing ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        (e.target as HTMLElement)?.closest("input,textarea,select,[contenteditable],dialog") ||
        document.querySelector("dialog[open]")
      )
        return;
      if (e.key === "Escape") {
        setSidebar(false);
        setMobileDetail(false);
        return;
      }
      if (!current) return;
      if (["j", "k", "ArrowUp", "ArrowDown"].includes(e.key)) {
        const step = ["j", "ArrowDown"].includes(e.key) ? 1 : -1;
        const next = visible[index + step];
        if (next) {
          e.preventDefault();
          choose(next);
        }
      } else if (e.key === "s") {
        e.preventDefault();
        star(current);
      } else if (
        e.key === "Enter" &&
        (!(e.target as HTMLElement)?.closest("button,a") || (e.target as HTMLElement)?.closest(".feed-item"))
      ) {
        e.preventDefault();
        void open(current);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const review = current && paperSource(current.digestBullets);
  const listingOnly = review ? review === "listing" : current && hasOnlyListing(current);
  const excerpt = current?.rawExcerpt && display(current.rawExcerpt);
  const brief = data?.latestBrief;
  const issue = useMemo(() => {
    if (!brief || dialog !== "brief") return [];
    // Previous releases included skipped items and multiple snapshots in the
    // list of IDs. Reuse the best version for each source, in issue order.
    const order = new Map(brief.itemIds.map((id, i) => [id, i]));
    return inbox
      .flatMap((item) => {
        const records = groups.get(canonicalIntelKey(item)) ?? [item];
        const rank = Math.min(...records.map((r) => order.get(r.id) ?? Infinity));
        return Number.isFinite(rank) ? [{ item, rank }] : [];
      })
      .sort((a, b) => a.rank - b.rank)
      .map((x) => x.item);
  }, [brief, dialog, groups, inbox]);
  const readyCount = issue.filter(ready).length;
  const collecting = refreshing || data?.syncing;
  const updating = jobs?.intel.running || jobs?.reading.running;
  const scopedSearch = !!lower && (readiness !== "all" || folder !== "all" || !!source || !!topic);
  const firstIssue = data && !items.length && !topic && !source && folder === "all" && !lower;
  const enabledSources = data?.portals.filter((p) => p.enabled) ?? [];

  return (
    <div className={`intel ${mobileDetail && current ? "show-detail" : ""} ${sidebar ? "show-nav" : ""}`}>
      {sidebar && <button className="nav-shade" aria-label="关闭筛选" onClick={() => setSidebar(false)} />}
      <IntelNavigation
        data={data}
        folder={folder}
        topic={topic}
        focus={focus}
        move={move}
        onTopic={(name) => {
          move("all");
          setTopic(name);
        }}
        count={(filter) => items.filter((i) => matches(i, filter)).length}
        onDialog={setDialog}
      />
      {firstIssue ? (
        <section className="first-issue">
          <div>
            <button className="toggle-nav source-action" title="切换筛选栏" onClick={() => setSidebar(true)}>
              <PanelLeft size={16} />
              关注主题 · {focus.length}
            </button>
            <img src="/observatory.png" alt="" className="engraving" />
            <time>{day(new Date().toISOString(), true)}</time>
            <h1>{collecting ? "正在收集第一期简报…" : "第一期知识简报"}</h1>
            <p>
              {enabledSources.length
                ? `已启用 ${enabledSources.length} 个信息源。收集后会按关注主题整理提要和全文译文。`
                : "先选择要跟进的论文、博客或其他信息源。"}
            </p>
            {jobs?.intel.paused && (
              <button className="source-action" onClick={onShowJobs}>
                自动翻译已暂停，查看设置
                <ArrowUpRight size={15} />
              </button>
            )}
            <div className="row wrap">
              <button className="source-action" onClick={() => setDialog("foundation")}>从零开始</button>
              {enabledSources.length > 0 && (
                <button className="read-action" disabled={!!collecting} onClick={() => void refresh()}>
                  <RefreshCw size={15} className={collecting ? "spin" : ""} />
                  {collecting ? "收集中" : "收集资讯"}
                </button>
              )}
              <button
                className={enabledSources.length ? "source-action" : "read-action"}
                onClick={() => setDialog("portals")}
              >
                管理信息源
                <ArrowUpRight size={15} />
              </button>
              <button className="source-action" onClick={() => setDialog("topics")}>
                调整关注主题
                <ArrowUpRight size={15} />
              </button>
            </div>
          </div>
        </section>
      ) : (
        <>
          <section className={current ? "feed-list" : "feed-list no-results"} aria-label="资讯列表">
            <header className="feed-head">
              <div className="row">
                <button
                  className="icon-btn toggle-nav"
                  aria-label="切换筛选栏"
                  onClick={() => setSidebar(!sidebar)}
                >
                  <PanelLeft size={17} />
                  <span>筛选</span>
                </button>
                <h1>{title}</h1>
                <span className="count">{visible.length}</span>
                <div className="spacer" />
                <button className="collect-action" onClick={() => void refresh()} disabled={!!collecting}>
                  <RefreshCw size={14} className={collecting ? "spin" : ""} />
                  {collecting ? "收集中" : "收集"}
                </button>
              </div>
              {(folder==="all" || isDaily)&&<div className="daily-tabs" role="group" aria-label="阅读范围">
                <button aria-pressed={isDaily} onClick={()=>move("daily")}>今日精选</button>
                <button aria-pressed={!isDaily} onClick={()=>move("all")}>全部资讯</button>
              </div>}
              {isDaily?<div className="daily-date">{edition?.day} · 先读一篇，其余按需展开</div>:<>
              <div className="filter-row">
                <label className="compact-select">
                  <span>{sourceOptions.find((s) => s[0] === source)?.[1] ?? "全部来源"}</span>
                  <ChevronDown size={13} />
                  <select aria-label="按来源筛选" value={source} onChange={(e) => setSource(e.target.value)}>
                    <option value="">全部来源</option>
                    {sourceOptions.map(([id, name]) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="foundation-entry" onClick={() => setDialog("foundation")}>
                  <BookOpen size={14} /> 从零开始
                </button>
                <label className="compact-select">
                  <span>{sorts[sort]}</span>
                  <ChevronDown size={13} />
                  <select
                    aria-label="资讯排序"
                    value={sort}
                    onChange={(e) => {
                      setFocused(false);
                      setSort(e.target.value as Sort);
                      setSelected("");
                      list.current?.scrollTo({ top: 0 });
                    }}
                  >
                    {Object.entries(sorts).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {sort === "foundation" && (
                <button className="track-focus" aria-pressed={focused} onClick={() => {
                  setFocused(!focused);
                  setSelected("");
                  list.current?.scrollTo({ top: 0 });
                }}>{focused ? "✓ 已聚焦" : "只看本阶段"} · {tracks[guide.track]!.name.split(" · ")[1]}</button>
              )}
              <div className="feed-readiness" role="group" aria-label="按阅读状态筛选">
                {(Object.keys(readingFilters) as ReadingFilter[]).map((key) => (
                  <button key={key} aria-pressed={readiness === key} onClick={() => {
                    setReadiness(key);
                    setMobileDetail(false);
                    list.current?.scrollTo({ top: 0 });
                  }}>
                    {readingFilters[key]} <span>{scoped.filter((item) => states.get(item.id)![key]).length}</span>
                  </button>
                ))}
              </div>
              </>}
              {data?.cloudFocus && sharedFocusDiffers(data) && (
                <button className="feed-cloud-hint" onClick={() => setDialog("shared")}>
                  本机 {data.profile.currentFocus.length} 个主题 · 云端 {data.cloudFocus.focusTopics.length}{" "}
                  个，核对偏好
                </button>
              )}
              {!isDaily && <SubtopicSearch
                topic={topic}
                scope={topic ? topicName(topic) : title}
                value={narrow}
                items={choices}
                onChange={value => {
                  setNarrow(value);
                  setSelected("");
                  list.current?.scrollTo({top:0});
                }}
              />}
              {topic && (
                <button className="topic-reset" onClick={() => setTopic("")}>
                  {topicName(topic)}
                  <X size={13} />
                </button>
              )}
              {updating && (
                <button className="job-progress" onClick={onShowJobs}>
                  <RefreshCw className="spin" size={13} />
                  翻译中 · 剩余 {jobs.intel.remaining + jobs.reading.queued + Number(jobs.reading.running)} 篇
                </button>
              )}
            </header>
            <div className="feed-scroll" ref={list}>
              {(isDaily || folder === "all") && !narrow && !lower && !topic && !source && readiness === "all" && (
                <RecentTopics items={inbox} day={edition?.day} open={(item) => {
                  move("all");
                  onClearSearch();
                  setReadiness("all");
                  choose(item);
                }} />
              )}
              {!isDaily && sort === "foundation" && !lower && (
                <button className="foundation-next" onClick={() => setDialog("foundation")}>
                  <span>{guide.next ? "下一步 · " + guide.next.kind : "路线已完成"}　{guide.done.size}/{lessons.length}</span>
                  <strong>{guide.next?.goal ?? "回顾经典与综述"} ↗</strong>
                </button>
              )}
              {sort !== "foundation" && !narrow && brief && readiness === "all" && !topic && !lower && folder === "all" && !source && (
                <button className="brief-link" onClick={() => setDialog("brief")}>
                  <img className="engraving" src="/observatory.png" alt="" />
                  <span className="brief-cover">
                    <time>
                      {new Date(brief.generatedAt).toLocaleDateString("zh-CN", {
                        month: "long",
                        day: "numeric",
                        weekday: "short",
                      })}
                    </time>
                    <strong>
                      本期简报
                      <ArrowUpRight size={16} />
                    </strong>
                  </span>
                </button>
              )}
              {!data && !loadError && <div className="subtle-state">正在载入资讯…</div>}
              {loadError && (
                <div className="subtle-state" role="alert">
                  <span>{loadError}</span>
                  <button className="btn" onClick={() => void load()}>
                    重新载入
                  </button>
                </div>
              )}
              {visible.map((item) => {
                const status = states.get(item.id)!;
                return (
                  <button
                    key={item.id}
                    className="feed-item"
                    aria-current={current?.id === item.id}
                    onClick={() => choose(item)}
                    onDoubleClick={() => void open(item)}
                  >
                    {isDaily&&dailyPicks.has(item.id)&&<span className="daily-tag">
                      {roleNames[dailyPicks.get(item.id)!.role]} · {topicName(dailyPicks.get(item.id)!.topic)}
                    </span>}
                    <strong>
                      {!item.openedAt && <i className="unread" aria-label="未读" />}
                      {display(item.title)}
                    </strong>
                    <span className="teaser">
                      {display(item.digestBullets[0] || item.rawExcerpt || item.whyItMatters)}
                    </span>
                    <span className="feed-status">
                      {!isDaily && sort === "foundation" && <span>{placement(item, guide.track).label}</span>}
                      <span data-ready={status.summary}>{status.label}</span>
                      {status.translation && <span data-ready={status.translated}>{status.translation}</span>}
                    </span>
                    <span className="feed-meta">
                      <span className="source-name">{shortSource(item.portalName)}</span>
                      <span>·</span>
                      <time>{day(item.publishedAt || item.fetchedAt)}</time>
                      {isSaved(item) && <Bookmark size={13} fill="currentColor" />}
                    </span>
                  </button>
                );
              })}
              {isDaily && <DailyNotes feed={dailyFeed} lookup={dailyLookup} done={guide.done}
                learn={index=>{guide.pick(index);setDialog("foundation");}}
                open={item=>{move("all");onClearSearch();setReadiness("all");choose(item);}}/>}
              {isDaily && !visible.length && <div className="subtle-state">
                {!edition?(dailyFeed.error?"":"正在整理今日精选…"):lower?"今日精选中暂无匹配资料":"暂无符合条件的新解读"}
                <button className="btn" onClick={()=>move("all")}>浏览全部资讯</button>
              </div>}
              {data && !isDaily && !visible.length && narrow && <div className="subtle-state">
                <span>当前范围内没有匹配「{narrow}」的资料</span>
                <button className="btn" onClick={()=>setNarrow("")}>清除细分</button>
              </div>}
              {data && !isDaily && !visible.length && !narrow && (
                <div className="subtle-state empty-collection">
                  <strong role="status">
                    {readiness !== "all" ? "当前范围内暂无" + readingFilters[readiness] + "的资讯" : lower ? "没有匹配的资讯" : folder === "starred" ? "还没有稍后读的资讯" : "这里暂无资讯"}
                  </strong>
                  <span>
                    {readiness !== "all" ? "可取消状态筛选，保留当前分类、来源和关键词。" : scopedSearch
                      ? "可以保留关键词，去掉当前筛选再找一次。"
                      : lower
                        ? "试试换个关键词，或清除搜索。"
                        : folder === "starred"
                          ? "点击文章上方的书签，就能在这里找到它。"
                          : "可以切换分类，或调整信息源。"}
                  </span>
                  <div className="row wrap">
                    <button
                      className="btn"
                      onClick={() => {
                        if (readiness !== "all") setReadiness("all");
                        else if (scopedSearch || !lower) move("all");
                        else onClearSearch();
                      }}
                    >
                      {readiness !== "all" ? "取消状态筛选" : scopedSearch ? "在全部资讯中搜索" : lower ? "清除搜索" : "查看全部"}
                    </button>
                    {scopedSearch && (
                      <button className="btn btn-ghost" onClick={onClearSearch}>
                        清除搜索
                      </button>
                    )}
                    {!lower && (
                      <button className="btn btn-ghost" onClick={() => setDialog("portals")}>
                        管理信息源
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
          {current && (
            <section className="feed-detail" aria-label="资讯详情">
              <div className="detail-tools">
                <button
                  className="icon-btn back-feed"
                  aria-label="返回资讯列表"
                  onClick={() => setMobileDetail(false)}
                >
                  <ArrowLeft size={18} />
                </button>
                <span className="item-position">
                  {index + 1} / {visible.length}
                </span>
                <button
                  className="icon-btn"
                  aria-label="上一条"
                  title="上一条 (K)"
                  disabled={index === 0}
                  onClick={() => choose(visible[index - 1]!)}
                >
                  <ArrowUp size={16} />
                </button>
                <button
                  className="icon-btn"
                  aria-label="下一条"
                  title="下一条 (J)"
                  disabled={index + 1 >= visible.length}
                  onClick={() => choose(visible[index + 1]!)}
                >
                  <ArrowDown size={16} />
                </button>
                <span className="spacer" />
                <button
                  className="icon-btn"
                  title={isSaved(current) ? "移出稍后读 (S)" : "稍后读 (S)"}
                  aria-label="稍后读"
                  aria-pressed={isSaved(current)}
                  onClick={() => star(current)}
                >
                  <Bookmark size={17} fill={isSaved(current) ? "currentColor" : "none"} />
                </button>
                <button
                  className="icon-btn"
                  title={current.openedAt ? "标为未读" : "标为已读"}
                  aria-label={current.openedAt ? "标为未读" : "标为已读"}
                  onClick={() =>
                    void change(current, current.openedAt ? { markUnread: true } : { markOpened: true })
                  }
                >
                  {current.openedAt ? <Mail size={17} /> : <MailOpen size={17} />}
                </button>
                {!current.filteredOut && (
                  <button
                    className="icon-btn"
                    aria-label={current.dismissed ? "恢复资讯" : "忽略资讯"}
                    title={current.dismissed ? "恢复资讯" : "忽略资讯"}
                    onClick={() => void change(current, { dismissed: !current.dismissed })}
                  >
                    {current.dismissed ? <RotateCcw size={17} /> : <Archive size={17} />}
                  </button>
                )}
                <span className="tool-divider" />
                <button
                  className="btn btn-ghost"
                  onClick={handoff}
                  aria-label="交给助手"
                  title="交给助手"
                  aria-keyshortcuts="Meta+Shift+T Control+Shift+T"
                >
                  <Send size={15} />
                  <span>交给助手</span>
                </button>
              </div>
              <article className="story-scroll" ref={detail}>
                <div className="story">
                  {dailyPick && (
                    <DailyIntro
                      key={current.id}
                      pick={dailyPick}
                      done={guide.done}
                      controls={dailyFeed.daily?.controls}
                      onFeedback={(kind) => dailyFeed.feedback(kind, current.id)}
                    />
                  )}
                  <div className="story-byline">
                    <span className="story-kind">{labels[sourceKind(current)]}</span>
                    <strong>{current.portalName}</strong>
                    <time>{day(current.publishedAt || current.fetchedAt, true)}</time>
                  </div>
                  {new Set(groups.get(canonicalIntelKey(current))?.map((it) => it.portalName)).size > 1 && (
                    <details className="story-excerpt">
                      <summary>其他来源</summary>
                      {groups
                        .get(canonicalIntelKey(current))
                        ?.filter((it) => it.portalId !== current.portalId && /^https?:/.test(it.url ?? ""))
                        .map((it) => (
                          <p key={it.id}>
                            <a href={it.url!} target="_blank" rel="noreferrer">
                              {it.portalName} ↗
                            </a>
                          </p>
                        ))}
                    </details>
                  )}
                  {venue && conference && (
                    <div className="intel-conference">
                      <span>{conferenceOf(conference)}</span>
                      {ccfA.has(venue) && (
                        <a href={ccfDirectory} target="_blank" rel="noreferrer">
                          CCF 人工智能 A 类
                        </a>
                      )}
                      <a href={dblpDirectory(venue)} target="_blank" rel="noreferrer">
                        DBLP 目录
                      </a>
                      {conference.originalTitle && (
                        <a
                          href={"https://dblp.org/search?q=" + encodeURIComponent(conference.originalTitle)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          按原题核对
                        </a>
                      )}
                      {conference.rawExcerpt.startsWith(venue + " ") && (
                        <span>{conference.rawExcerpt.split(" · ")[1]}</span>
                      )}
                      {conference.rawExcerpt.split(" · ")[2]?.startsWith("Award: ") && (
                        <strong>会议标注 · {conference.rawExcerpt.split(" · ")[2]!.slice(7)}</strong>
                      )}
                    </div>
                  )}
                  <h2>{display(current.title)}</h2>
                  {current.originalTitle && current.originalTitle !== current.title && (
                    <p className="original-title" lang="en">
                      {display(current.originalTitle)}
                    </p>
                  )}
                  {current.author && (
                    <p className="by-author" title={current.author}>
                      {display(current.author)}
                    </p>
                  )}
                  {(current.localPdf?.id || current.savedEntryId) && !study && (
                    <StudyMembership
                      key={current.localPdf?.id || current.savedEntryId}
                      entryId={(current.localPdf?.id || current.savedEntryId)!}
                    />
                  )}
                  <div className="story-actions">
                    {!current.filteredOut && !current.dismissed && (
                      <button
                        className="source-action"
                        title="仅忽略这一条，不修改长期兴趣"
                        onClick={() => void change(current, { dismissed: true })}
                      >
                        不感兴趣
                      </button>
                    )}
                    {currentSource?.enabled && (
                      <button
                        className="source-action"
                        title={"暂停收集 " + currentSource.name}
                        onClick={() => void pauseSource(currentSource.id)}
                      >
                        {pendingPause === currentSource.id ? "确认暂停此来源" : "暂停此来源"}
                      </button>
                    )}
                    <button className="read-action" disabled={!!opening} onClick={() => void open(current)}>
                      <BookOpen size={16} strokeWidth={1.6} />
                      {opening?.id === current.id && !opening.original
                        ? "正在打开…"
                        : current.savedEntryId || current.localPdf
                          ? "打开精读"
                          : "收进书库并精读"}
                    </button>
                    <button
                      className="source-action"
                      disabled={!!opening || !!preparing}
                      onClick={() => void addToStudy(current)}
                    >
                      {preparing === current.id
                        ? "正在准备资料…"
                        : current.savedEntryId || current.localPdf
                          ? "加入学习模块"
                          : "收进书库并加入学习"}
                    </button>
                    {(current.savedEntryId || current.url || current.rawExcerpt?.trim()) && (
                      <button
                        className="source-action"
                        disabled={!!opening}
                        onClick={() => void open(current, true)}
                      >
                        {opening?.id === current.id && opening.original
                          ? "正在打开…"
                          : current.url || current.savedEntryId
                            ? "查看原文"
                            : "查看摘录"}
                      </button>
                    )}
                    {(current.localPdf ||
                      current.category === "paper" ||
                      sourceKind(current) === "report" ||
                      /^https?:\/\/(?:arxiv\.org|openreview\.net|huggingface\.co\/papers)\//iu.test(
                        current.url ?? "",
                      )) && (
                      <button
                        className="source-action"
                        disabled={!!opening}
                        title={
                          current.localPdf
                            ? "本机优先打开「" + current.localPdf.title + "」，可更换或解除"
                            : "选取本机已导入的 PDF 作为原件"
                        }
                        onClick={() => setLinkingPdf(current)}
                      >
                        {current.localPdf ? "更换或解除 PDF 关联" : "关联书库 PDF"}
                      </button>
                    )}
                    {current.url && /^https?:\/\//i.test(current.url) && (
                      <a
                        className="source-action"
                        target="_blank"
                        rel="noreferrer"
                        href={current.url}
                        onClick={() => {
                          if (!current.openedAt) void change(current, { markOpened: true });
                        }}
                      >
                        访问原站
                        <ArrowUpRight size={15} />
                      </a>
                    )}
                    {review && ready(current) && !current.filteredOut && !current.dismissed && (
                      <button className="source-action" title="重新读取正文并调用模型，成功后替换当前解读"
                        onClick={() => void translate(current, true)}>重新深入解读</button>
                    )}
                    {!ready(current) && (
                      <button className="source-action" onClick={() => void translate(current)}>
                        {jobs?.intel.paused ? "翻译已暂停" : "翻译此篇"}
                      </button>
                    )}
                  </div>
                  {canReview(current) &&
                    !current.dismissed &&
                    !current.filteredOut &&
                    !review &&
                    ready(current) && (
                      <div className="paper-wait">
                        <span>
                          {jobs?.intel.paused
                            ? "深度解读已暂停"
                            : jobs?.intel.budget?.exhausted
                              ? "今日后台额度已用完，解读顺延"
                              : "深度解读尚未完成，先看提要"}
                        </span>
                        <button onClick={onShowJobs}>查看队列</button>
                        {!jobs?.intel.paused && (
                          <button
                            onClick={() => void translate(current)}
                            title="手动调用模型，不计入后台自动任务额度"
                          >
                            优先解读此篇
                          </button>
                        )}
                      </div>
                    )}
                  {review ? (
                    <PaperReview
                      key={"paper-" + current.id + current.localPdf?.version + current.savedEntryId}
                      item={current}
                    />
                  ) : (
                    current.digestBullets.length > 0 && (
                      <section className="story-overview" aria-label="内容提要">
                        {current.digestBullets.map((bullet, i) => (
                          <p key={i}>{display(bullet)}</p>
                        ))}
                      </section>
                    )
                  )}
                  {!review && isPaperItem(current) && (
                    <PaperOriginals
                      key={"original-" + current.id + current.localPdf?.version + current.savedEntryId}
                      item={current}
                    />
                  )}
                  {data?.profile.digestFormat.includeWhyItMatters !== false &&
                    !listingOnly &&
                    current.whyItMatters && (
                      <aside className="story-why">
                        <h3>关注理由</h3>
                        <p>{display(current.whyItMatters)}</p>
                      </aside>
                    )}
                  {related.length > 0 && (
                    <section className="story-linked">
                      <h3>提到同一论文、模型或仓库</h3>
                      {related.map(({ item, shared }) => (
                        <button
                          key={item.id}
                          onClick={() => {
                            if (lower) onClearSearch();
                            move("all");
                            setReadiness("all");
                            choose(item);
                          }}
                        >
                          <span>
                            {labels[sourceKind(item)]} · {shared}
                          </span>
                          {display(item.title)}
                        </button>
                      ))}
                    </section>
                  )}
                  <div className="story-tags">
                    {current.matchedFocus.some(focusLabel) && <span>关注主题</span>}
                    {[...new Set(current.matchedFocus.map(focusLabel).filter(Boolean))].map((t) => (
                      <button
                        key={t}
                        onClick={() => {
                          move("all");
                          setTopic(t);
                        }}
                      >
                        {topicName(t)}
                      </button>
                    ))}
                  </div>
                  {(excerpt || current.originalTitle) && (
                    <details className="story-excerpt" open={!current.digestBullets.length} key={current.id}>
                      <summary>{listingOnly ? "来源信息" : "原文摘录"}</summary>
                      {current.originalTitle && <strong>{display(current.originalTitle)}</strong>}
                      {excerpt && <p>{excerpt}</p>}
                    </details>
                  )}
                  {current.filteredOut && (
                    <p className="help-text">{current.filterReason || "已按采编偏好过滤"}</p>
                  )}
                </div>
              </article>
            </section>
          )}
        </>
      )}
      {message && (
        <div className="feed-toast">
          <Notice {...message} onDismiss={() => setMessage(null)} />
        </div>
      )}
      {study && (
        <StudyFromIntel
          key={study.id}
          entry={study}
          onClose={() => setStudy(undefined)}
          onSaved={() => {
            setStudy(undefined);
            void dailyFeed.feedback("study",studyItem.current);
            setMessage({ text: "已加入学习模块，共用书库中的原资料。" });
          }}
        />
      )}
      {linkingPdf && (
        <IntelPdfLink
          item={linkingPdf}
          onClose={() => setLinkingPdf(null)}
          onSaved={() => {
            setLinkingPdf(null);
            setMessage({ text: "本机 PDF 关联已更新。" });
            void load();
          }}
        />
      )}
      {directorOpen && request && data && (
        <Director
          request={request}
          data={data}
          preferredProvider={preferredProvider}
          reload={load}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "foundation" && (
        <FoundationGuide guide={guide} close={() => setDialog(null)}
          open={(id) => { setDialog(null); onOpenEntryInDeepRead(id, true); }}
          apply={() => {
            setFocused(false);
            setSort("foundation");
            setSelected("");
            setMobileDetail(false);
            setDialog(null);
            list.current?.scrollTo({ top: 0 });
          }} />
      )}
      {dialog === "portals" && data && (
        <PortalManager data={data} reload={load} onClose={() => setDialog(null)} />
      )}
      {dialog === "brief" && brief && (
        <Dialog title="本期简报" wide onClose={() => setDialog(null)}>
          <div className="dialog-body brief-body">
            <div className="issue-masthead">
              <img className="engraving" src="/observatory.png" alt="" />
              <time>{day(brief.generatedAt, true)}</time>
              <h3>{issue.length ? `本期收录 ${issue.length} 篇` : "本期导读"}</h3>
              {!!issue.length && (
                <small>{readyCount === issue.length ? "按关注度排序" : `${readyCount} 篇已有提要`}</small>
              )}
            </div>
            {issue.length && data?.profile.digestFormat.style === "table" ? (
              <table className="issue-comparison">
                <thead>
                  <tr>
                    <th scope="col">资料与出处</th>
                    <th scope="col">内容摘要</th>
                  </tr>
                </thead>
                <tbody>
                  {issue.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <button
                          onClick={() => {
                            focusAfterIssue.current = true;
                            setDialog(null);
                            choose(item);
                          }}
                        >
                          {display(item.title)}
                        </button>
                        <br />
                        {item.portalName}
                      </td>
                      <td>
                        {paperSource(item.digestBullets)
                          ? display(item.digestBullets[0]!)
                          : item.digestBullets.map(display).join(" ") || "待整理"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : issue.length ? (
              <ol className="issue-articles">
                {issue.map((item, i) => (
                  <li key={item.id}>
                    <button
                      onClick={() => {
                        focusAfterIssue.current = true;
                        setDialog(null);
                        choose(item);
                      }}
                    >
                      <span className="issue-number">{String(i + 1).padStart(2, "0")}</span>
                      <span className="issue-copy">
                        <strong>{display(item.title).replace(/^\[[^\]]+\]\s*/u, "")}</strong>
                        {ready(item) ? (
                          <span>
                            {display(
                              data?.profile.digestFormat.style === "deep_memo" &&
                                !paperSource(item.digestBullets)
                                ? item.digestBullets.join(" ")
                                : item.digestBullets[0]!,
                            )}
                          </span>
                        ) : (
                          <small>{shortSource(item.portalName)} · 摘要待整理</small>
                        )}
                      </span>
                      <ArrowUpRight size={16} strokeWidth={1.6} />
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <>
                {brief.overviewBullets.length &&
                !data?.profile.digestFormat.strictFocus &&
                !data?.profile.digestFormat.excludedTopics?.length &&
                !data?.profile.digestFormat.blockedSubjects?.length &&
                !data?.profile.categoryRules.some((r) => r.mustInclude.length || r.mustExclude.length) ? (
                  brief.overviewBullets.map((line, i) => (
                    <p key={i}>{display(line).replace(/^\[[^\]]+\]\s*/u, "")}</p>
                  ))
                ) : (
                  <p>本期暂无可浏览的文章。</p>
                )}
                <button
                  className="btn"
                  onClick={() => {
                    setDialog(null);
                    move("all");
                    setFocused(false);
                    setSort("newest");
                  }}
                >
                  查看最新资讯
                </button>
              </>
            )}
          </div>
        </Dialog>
      )}
    </div>
  );
}

function StudyMembership({ entryId }: { entryId: string }) {
  const { targets } = useStudyTargets(entryId, true);
  const joined = targets?.filter((t) => t.itemId);
  return joined?.length ? (
    <p className="help-text">已加入 {joined.map((t) => t.subject + " / " + t.module).join("、")}</p>
  ) : null;
}

function StudyFromIntel({
  entry,
  onClose,
  onSaved,
}: {
  entry: { id: string; title: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const information = useStudyTargets(entry.id, true);
  return (
    <StudyAssignment
      entryId={entry.id}
      title={entry.title}
      information={information}
      fromIntel={true}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}

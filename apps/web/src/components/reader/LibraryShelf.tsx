import { suggestedCategories } from "../subtopics.ts";
import { KnowledgeDesk } from "../knowledge/KnowledgeDesk.tsx";
import { directoryDocuments, materialAccept, planImport } from "./importFiles.ts";
import {
  ArrowUpRight,
  BookOpen,
  Check,
  Cloud,
  Ellipsis,
  FileText,
  FileUp,
  Library,
  Link2,
  ListFilter,
  LoaderCircle,
  PencilLine,
  Search,
  Smartphone,
  StickyNote,
  Tag,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { wagentApi, type LibrarySummary, type OpenLocation } from "../../api.ts";
import {
  CONTENT_ROLE_LABELS,
  defaultEntryRole,
  displayCategoryTags,
  explicitEntryRole,
  LIBRARY_CONTENT_ROLES,
  resolveEntryRole,
  type LibraryContentRole,
} from "../../../../../packages/research-library/src/entryTags.ts";
import { DocumentCover } from "./DocumentCover.tsx";
import {
  shortBookTitle,
  editableCategoryTags,
  mergeCategoryTags,
  parseTagDraft,
} from "./bookLabels.ts";
import { headingTranslation } from "./reading.ts";
import { displayError, ReaderDialog } from "./ReaderDialog.tsx";

const filters = [
  { id: "all", title: "全部" },
  { id: "book", title: "书籍" },
  { id: "paper", title: "论文" },
  { id: "article", title: "资讯与网页" },
  { id: "note", title: "笔记" },
  { id: "media", title: "音视频" },
] as const;

type FilterKind = (typeof filters)[number]["id"];
type EditDraft = {
  entry: LibrarySummary;
  title: string;
  role: LibraryContentRole | "auto";
  tags: string;
  note: string;
};
type SortOrder = "recent" | "title" | "pages" | "read" | "notes";
const UNCATEGORIZED = "__uncategorized__";

function kindFor(entry: LibrarySummary): LibraryContentRole {
  return resolveEntryRole(entry);
}

function formatFor(entry: LibrarySummary): string {
  if (entry.kind === "pdf") return "PDF";
  if (entry.kind === "epub") return "EPUB";
  if (entry.kind === "video") return entry.tags.includes("音频") ? "音频" : "视频";
  const office = entry.tags.find((t) => /^(?:docx?|pptx?|html?|srt|vtt)$/iu.test(t));
  if (office) return office.toUpperCase();
  if (entry.tags.includes("markdown") || entry.tags.includes("md")) return "MD";
  if (entry.tags.includes("txt")) return "TXT";
  if (entry.kind === "web" || entry.kind === "wechat") return "网页";
  return "";
}

function toggleTagInDraft(draft: string, tag: string): string {
  const current = parseTagDraft(draft);
  const key = tag.toLowerCase();
  const exists = current.some((item) => item.toLowerCase() === key);
  const next = exists ? current.filter((item) => item.toLowerCase() !== key) : [...current, tag];
  return next.join("，");
}

function hostLabel(url: string | null) {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return null;
  }
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "short",
  day: "numeric",
});

function entrySummary(entry: LibrarySummary, query: string) {
  const exactMatch = query.trim() && entry.snippet.toLowerCase().includes(query.trim().toLowerCase());
  const preview = !exactMatch && entry.chinesePreview?.trim();
  const snippet = preview || entry.snippet;
  if (
    /^(?:\\(?:settheme|titlelogo|settitle|showlogo)|table of contents\b|赞助商[：:])|sponsored by:\s/iu.test(
      snippet,
    )
  )
    return entry.notePreview ?? "";
  const raw = snippet
    .replace(/!\[([^\]]*)\]\(epub-asset:\/\/[^)]*\)?/giu, "$1")
    .replace(/epub-asset:\/\/\S+/gu, "")
    .replace(/^.*?\(opens in a new window\)\s*(?:Share\s*)?/iu, "")
    .replace(/\[p\.\s*\d+\]/giu, " ")
    .replace(/(?:^|\s)#{1,6}\s+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const abstract = /(?:^|\s)(?:Abstract|摘要)\s*[:.—-]?\s+(.+)/iu.exec(raw)?.[1];
  const text = raw.toLowerCase().startsWith(entry.title.toLowerCase())
    ? raw.slice(entry.title.length).trim()
    : raw;
  if (abstract) return abstract;
  if (
    !preview &&
    entry.kind === "pdf" &&
    ((text.match(/[,†‡]/gu)?.length ?? 0) >= 5 || /^\p{Lu}[\p{L}.’-]+ \p{Lu}[\p{L}.’-]+\s*\d/gu.test(text))
  ) {
    return entry.notePreview ?? "";
  }
  return text || entry.notePreview;
}

function updatedLabel(date: string) {
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) ? dateFormat.format(timestamp) : "";
}

function matchText(text: string, query: string) {
  const phrase = query.trim().toLowerCase();
  if (!phrase) return text;
  const from = text.toLowerCase().indexOf(phrase);
  if (from < 0) return text;
  const end = from + phrase.length;
  return (
    <>
      {text.slice(0, from)}
      <mark>{text.slice(from, end)}</mark>
      {text.slice(end)}
    </>
  );
}

function LibraryItem({
  entry,
  onOpen,
  onResume,
  onSend,
  onSetRole,
  onEdit,
  onDelete,
  busy,
  query,
}: {
  entry: LibrarySummary;
  query: string;
  onOpen: () => void;
  onResume: () => void;
  onSend: () => void;
  onSetRole: (role: LibraryContentRole) => void;
  onEdit: () => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const role = kindFor(entry);
  const isBook = role === "book";
  const source = entry.tags.includes("vps-book") ? "" : hostLabel(entry.url);
  const summary = entry.contentsPreview && !query.trim() ? entry.contentsPreview : entrySummary(entry, query);
  const format = formatFor(entry);
  const roleShort = role === "article" ? "资讯" : CONTENT_ROLE_LABELS[role];
  const typeLabel = format && format !== roleShort ? `${roleShort} · ${format}` : roleShort;
  const categories = displayCategoryTags(entry.tags);
  const [menu, setMenu] = useState(false);
  const action = useRef<HTMLButtonElement>(null);
  const menuBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    function outside(e: PointerEvent) {
      if (!menuBox.current?.contains(e.target as Node)) setMenu(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);
  return (
    <article className="dr-library-item">
      <button className="dr-open-entry" type="button" onClick={onOpen} disabled={busy} title={entry.title}>
        <DocumentCover entry={entry} />
        <span className="dr-item-details">
          <strong>
            {matchText(
              isBook && !query.trim() ? shortBookTitle(entry.title) : entry.title,
              query,
            )}
          </strong>
          {summary && <span className="dr-item-snippet">{matchText(summary, query)}</span>}
          <span className="dr-item-meta">
            <span>{typeLabel}</span>
            {entry.pageCount > 1 && (
              <span>
                {entry.pageCount} {entry.kind === "epub" ? "节" : "页"}
              </span>
            )}
            {source && <span>{source}</span>}
            {categories.length > 0 && (
              <span className="dr-item-tags">
                {categories.slice(0, 3).map((tag) => (
                  <span key={tag} className="dr-tag-chip">
                    {tag}
                  </span>
                ))}
              </span>
            )}
            {entry.syncResume && <span className="dr-compact-local">本机 {entry.readingProgress ?? 0}%</span>}
            {!!entry.annotationCount && <span>{entry.annotationCount} 条批注</span>}
          </span>
        </span>
        <span className="dr-last-read">
          {entry.lastReadAt && (
            <span>
              {entry.syncResume
                ? `本机 ${entry.readingProgress ?? 0}%`
                : entry.kind === "epub"
                  ? entry.readingProgress
                    ? `已读 ${entry.readingProgress}%`
                    : "刚开始"
                  : entry.pageCount > 1
                    ? `第 ${entry.lastReadPage} 页`
                    : `读至 ${entry.readingProgress ?? 0}%`}
            </span>
          )}
          <time dateTime={entry.lastReadAt || entry.updatedAt}>
            {updatedLabel(entry.lastReadAt || entry.updatedAt)}
          </time>
        </span>
      </button>
      {entry.syncResume && (
        <button
          className="dr-sync-resume"
          type="button"
          disabled={busy}
          title={`从云端第 ${entry.syncResume.physicalPage} ${entry.kind === "epub" ? "节" : "页"}继续。翻页后才会更新本机位置。`}
          aria-label={`从云端进度 ${entry.syncResume.progressPct}% 继续阅读《${entry.title}》`}
          onClick={onResume}
        >
          <Cloud size={15} aria-hidden="true" />
          <span>云端</span>
          {entry.syncResume.progressPct}%
        </button>
      )}
      <div
        ref={menuBox}
        className="dr-item-actions"
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setMenu(false);
            action.current?.focus();
          }
        }}
      >
        <button
          className="dr-icon"
          ref={action}
          disabled={busy}
          aria-expanded={menu}
          title="书目操作"
          aria-label={`管理《${entry.title}》`}
          onClick={(e) => {
            e.currentTarget.focus();
            setMenu(!menu);
          }}
        >
          <Ellipsis size={18} />
        </button>
        {menu && (
          <div className="catalog-menu" onMouseDown={(e) => e.preventDefault()}>
            {entry.sendToPhone && (
              <button
                type="button"
                onClick={() => {
                  setMenu(false);
                  action.current?.focus();
                  onSend();
                }}
              >
                <Smartphone size={15} /> 在手机上接着读
              </button>
            )}
            {role !== "book" && (
              <button
                type="button"
                onClick={() => {
                  setMenu(false);
                  onSetRole("book");
                }}
              >
                <BookOpen size={15} />
                设为书籍
              </button>
            )}
            {role !== "paper" && (
              <button
                type="button"
                onClick={() => {
                  setMenu(false);
                  onSetRole("paper");
                }}
              >
                <FileText size={15} />
                设为论文
              </button>
            )}
            {role !== "note" && (
              <button
                type="button"
                onClick={() => {
                  setMenu(false);
                  onSetRole("note");
                }}
              >
                <StickyNote size={15} />
                设为笔记
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setMenu(false);
                onEdit();
              }}
            >
              <PencilLine size={15} />
              编辑书目与分类
            </button>
            <button
              className="dr-danger"
              type="button"
              onClick={() => {
                setMenu(false);
                onDelete();
              }}
            >
              <Trash2 size={15} />
              从书库移除
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

export function LibraryShelf({
  libraryChangedAt,
  initialQuery,
  onOpen,
  visible,
}: {
  libraryChangedAt: string | null;
  initialQuery: string;
  onOpen: (entryId: string, fromSync?: boolean, location?: OpenLocation) => void;
  visible: boolean;
}) {
  const [mode, setMode] = useState<"shelf" | "search" | "notes">("shelf");
  const [entries, setEntries] = useState<LibrarySummary[]>([]);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [importRole, setImportRole] = useState<LibraryContentRole | "auto">("auto");
  const [folderRole, setFolderRole] = useState<LibraryContentRole | "auto">("auto");
  const [folderTags, setFolderTags] = useState("");
  const [query, setQuery] = useState(initialQuery);
  const [sortOrder, setSortOrder] = useState<SortOrder>("recent");
  const [limit, setLimit] = useState(60);
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [folderFiles, setFolderFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [modalError, setModalError] = useState("");
  const [sending, setSending] = useState<LibrarySummary | null>(null);
  const [delivered, setDelivered] = useState("");
  const [editing, setEditing] = useState<EditDraft | null>(null);
  const [removing, setRemoving] = useState<LibrarySummary | null>(null);
  const [undoSeconds, setUndoSeconds] = useState<number | null>(null);
  const [importUrl, setImportUrl] = useState<string | null>(null);
  const [urlRole, setUrlRole] = useState<LibraryContentRole | "auto">("auto");
  const [urlTags, setUrlTags] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const deleteRunning = useRef(false);
  const catalog = useRef<HTMLDivElement>(null);
  const pendingKey = useRef<"Enter" | "ArrowDown" | null>(null);

  useEffect(() => setQuery(initialQuery), [initialQuery]);
  useEffect(() => setLimit(60), [filter, categoryFilter, query]);
  useEffect(() => {
    if (!visible || mode !== "shelf") return;
    const handleFind = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "f" &&
        !document.querySelector("dialog[open], .modal-backdrop")
      ) {
        event.preventDefault();
        searchInput.current?.select();
      }
    };
    window.addEventListener("keydown", handleFind);
    return () => window.removeEventListener("keydown", handleFind);
  }, [visible, mode]);

  useEffect(() => {
    if (!visible || mode !== "shelf") return;
    let disposed = false;
    const load = async () => {
      setLoadError("");
      setLoading(true);
      try {
        const results: LibrarySummary[] = [];
        // The server pages search results. Type filters must include matches after the first page.
        for (;;) {
          const response = await wagentApi.listLibrary(query, results.length);
          if (disposed) return;
          if (!response.items.length || response.items[0]?.id === results[0]?.id) break;
          results.push(...response.items);
          if (results.length >= response.total) break;
        }
        setEntries([...new Map(results.map((item) => [item.id, item])).values()]);
        setLoadedQuery(query);
      } catch (cause) {
        if (!disposed) setLoadError(displayError(cause));
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    const id = window.setTimeout(() => void load(), query ? 180 : 0);
    return () => {
      disposed = true;
      window.clearTimeout(id);
    };
  }, [query, revision, visible, libraryChangedAt, mode]);

  const roleCounts = useMemo(() => {
    const counts: Record<FilterKind, number> = {
      all: entries.length,
      book: 0,
      paper: 0,
      article: 0,
      note: 0,
      media: 0,
    };
    for (const entry of entries) counts[kindFor(entry)]++;
    return counts;
  }, [entries]);

  const allCategories = useMemo(() => {
    const map = new Map<string, { label: string; count: number }>();
    for (const entry of entries) {
      for (const tag of displayCategoryTags(entry.tags)) {
        const key = tag.toLowerCase();
        const existing = map.get(key);
        if (existing) existing.count++;
        else map.set(key, { label: tag, count: 1 });
      }
    }
    return [...map.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"),
    );
  }, [entries]);

  const roleScoped = useMemo(
    () => entries.filter((entry) => filter === "all" || kindFor(entry) === filter),
    [entries, filter],
  );

  const shelfCategories = useMemo(() => {
    const counts = new Map<string, number>();
    let uncategorized = 0;
    for (const entry of roleScoped) {
      const tags = displayCategoryTags(entry.tags);
      if (!tags.length) uncategorized++;
      for (const tag of tags) {
        const key = tag.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const items = allCategories
      .map((item) => ({ label: item.label, count: counts.get(item.label.toLowerCase()) ?? 0 }))
      .filter((item) => item.count > 0 || item.label.toLowerCase() === categoryFilter.toLowerCase());
    return { items, uncategorized };
  }, [roleScoped, allCategories, categoryFilter]);

  const filtered = useMemo(() => {
    const result = roleScoped.filter((entry) => {
      if (!categoryFilter) return true;
      const tags = displayCategoryTags(entry.tags);
      if (categoryFilter === UNCATEGORIZED) return tags.length === 0;
      const key = categoryFilter.toLowerCase();
      return tags.some((tag) => tag.toLowerCase() === key);
    });
    if (sortOrder === "title")
      result.sort((a, b) => a.title.localeCompare(b.title, "zh-CN", { numeric: true }));
    if (sortOrder === "pages") result.sort((a, b) => b.pageCount - a.pageCount);
    if (sortOrder === "notes") result.sort((a, b) => (b.annotationCount || 0) - (a.annotationCount || 0));
    if (sortOrder === "read") result.sort((a, b) => (b.lastReadAt || "").localeCompare(a.lastReadAt || ""));
    const phrase = query.trim().toLowerCase();
    if (phrase) {
      const rank = (entry: LibrarySummary) => {
        const title = entry.title.toLowerCase();
        return title === phrase ? 2 : title.includes(phrase) ? 1 : 0;
      };
      result.sort((a, b) => rank(b) - rank(a));
    }
    return result;
  }, [roleScoped, categoryFilter, sortOrder, query]);

  function searchAction(key: "Enter" | "ArrowDown") {
    if (!visible || busy || loadError) return;
    if (loading || loadedQuery !== query) {
      pendingKey.current = key;
      return;
    }
    if (key === "Enter" && query.trim() && filtered[0]) onOpen(filtered[0].id);
    if (key === "ArrowDown") catalog.current?.querySelector<HTMLButtonElement>(".dr-open-entry")?.focus();
  }
  useEffect(() => {
    if (loading || loadedQuery !== query || !pendingKey.current) return;
    const key = pendingKey.current;
    pendingKey.current = null;
    if (document.activeElement === searchInput.current) searchAction(key);
  }, [loading, loadedQuery, query]);

  function openImportedEntry(id: string) {
    // A previous search or type filter shouldn't hide the newly imported book on return.
    pendingKey.current = null;
    setQuery("");
    setFilter("all");
    setCategoryFilter("");
    setLimit(60);
    catalog.current?.closest(".dr-shelf-page")?.scrollTo({ top: 0 });
    onOpen(id);
  }

  const importFiles = async (
    list: FileList | File[] | null,
    directory = false,
    options?: { role?: LibraryContentRole | "auto"; tags?: readonly string[] },
  ) => {
    const selected = Array.from(list ?? []);
    if (busy || !selected.length) return;
    setMode("shelf");
    const chosenRole = options?.role ?? importRole;
    const plan = planImport(selected, directory, {
      role: chosenRole === "auto" ? undefined : chosenRole,
      tags: options?.tags,
    });
    const files = plan.documents;
    if (!files.length) {
      setError("图片需与引用它的 Markdown 文档一起导入。");
      if (fileInput.current) fileInput.current.value = "";
      return;
    }
    setError("");
    setDelivered("");
    const errors: string[] = [];
    let imported = 0;
    try {
      for (const [index, file] of files.entries()) {
        setBusy(`正在导入 ${index + 1} / ${files.length} · ${file.name}`);
        try {
          const result = await plan.save(file);
          imported++;
          if (files.length === 1) openImportedEntry(result.entry.id);
        } catch (cause) {
          errors.push(file.name + " · " + displayError(cause));
        }
      }
      if (files.length > 1 && imported) {
        setQuery("");
        setFilter("all");
        setCategoryFilter("");
        setLimit(60);
        setRevision((v) => v + 1);
        setDelivered(`已导入 ${imported} / ${files.length} 份资料`);
      }
      if (errors.length)
        setError(errors.slice(0, 3).join("；") + (errors.length > 3 ? `（共 ${errors.length} 项失败）` : ""));
    } finally {
      setBusy("");
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const saveUrl = async () => {
    if (busy || !importUrl?.trim()) return;
    setBusy("正在提取网页内容…");
    setModalError("");
    try {
      const url = new URL(importUrl);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("请输入 HTTP 或 HTTPS 网址。");
      const result = await wagentApi.saveUrl(url.href, undefined, {
        role: urlRole === "auto" ? undefined : urlRole,
        tags: parseTagDraft(urlTags),
      });
      setImportUrl(null);
      setUrlRole("auto");
      setUrlTags("");
      openImportedEntry(result.entry.id);
    } catch (cause) {
      setModalError(displayError(cause));
    } finally {
      setBusy("");
    }
  };

  const sendPosition = async () => {
    if (busy || !sending?.sendToPhone) return;
    const option = sending.sendToPhone;
    setBusy("正在发送进度…");
    setModalError("");
    try {
      await wagentApi.sendPositionToPhone(sending.id, option.confirmation);
      setDelivered(`已发送 ${option.progressPct}% 的阅读进度。在朝夕同步后重新打开这本书即可继续。`);
      setSending(null);
      setRevision((revision) => revision + 1);
    } catch (cause) {
      setModalError(displayError(cause));
    } finally {
      setBusy("");
    }
  };
  useEffect(() => {
    if (!delivered) return;
    const timer = window.setTimeout(() => setDelivered(""), 7000);
    return () => window.clearTimeout(timer);
  }, [delivered]);

  const editEntry = async (entry: LibrarySummary) => {
    if (busy) return;
    setBusy("正在载入书目信息…");
    setError("");
    setModalError("");
    try {
      const { entry: detail } = await wagentApi.getEntryMeta(entry.id);
      setEditing({
        entry: { ...entry, tags: detail.tags, revision: detail.revision ?? entry.revision },
        title: detail.title,
        role: explicitEntryRole(detail.tags) ?? "auto",
        tags: editableCategoryTags(detail.tags),
        note: detail.note || "",
      });
    } catch (cause) {
      setError(displayError(cause));
    } finally {
      setBusy("");
    }
  };

  const quickSetRole = async (entry: LibrarySummary, role: LibraryContentRole) => {
    if (busy) return;
    setBusy("正在更新类型…");
    setError("");
    try {
      const { entry: updated } = await wagentApi.updateEntry(entry.id, {
        role,
        expectedRevision: entry.revision,
      });
      setEntries((current) =>
        current.map((item) =>
          item.id === entry.id
            ? {
                ...item,
                tags: updated.tags,
                revision: updated.revision ?? (item.revision ? item.revision + 1 : undefined),
                updatedAt: updated.updatedAt ?? item.updatedAt,
              }
            : item,
        ),
      );
      setDelivered(`已将《${shortBookTitle(entry.title)}》设为${CONTENT_ROLE_LABELS[role]}`);
    } catch (cause) {
      setError(displayError(cause));
    } finally {
      setBusy("");
    }
  };

  const saveDetails = async () => {
    if (!editing?.title.trim() || busy) return;
    setBusy("正在保存…");
    setModalError("");
    try {
      const tags = mergeCategoryTags(editing.entry.tags, editing.tags, editing.role);
      const { entry: updated } = await wagentApi.updateEntry(editing.entry.id, {
        title: editing.title.trim(),
        tags,
        role: editing.role,
        note: editing.note,
        expectedRevision: editing.entry.revision,
      });
      const notePreview = editing.note.trim().slice(0, 240);
      setEntries((current) =>
        current.map((item) =>
          item.id === editing.entry.id
            ? {
                ...item,
                title: updated.title ?? editing.title.trim(),
                tags: updated.tags ?? tags,
                notePreview,
                revision: updated.revision ?? (item.revision ? item.revision + 1 : undefined),
                updatedAt: updated.updatedAt ?? item.updatedAt,
              }
            : item,
        ),
      );
      setEditing(null);
    } catch (cause) {
      setModalError(displayError(cause));
    } finally {
      setBusy("");
    }
  };

  const cancelDelete = () => {
    if (deleteRunning.current) return;
    setRemoving(null);
    setUndoSeconds(null);
    setModalError("");
  };

  const confirmDelete = async (entry: LibrarySummary) => {
    if (deleteRunning.current) return;
    deleteRunning.current = true;
    setBusy("正在移除…");
    setModalError("");
    try {
      await wagentApi.deleteEntry(entry.id, entry.revision);
      setEntries((current) => current.filter((item) => item.id !== entry.id));
      setRemoving(null);
    } catch (cause) {
      setModalError(displayError(cause));
    } finally {
      setUndoSeconds(null);
      setBusy("");
      deleteRunning.current = false;
    }
  };

  useEffect(() => {
    if (!removing || undoSeconds === null) return;
    if (undoSeconds <= 0) {
      void confirmDelete(removing);
      return;
    }
    const timer = window.setTimeout(() => setUndoSeconds(undoSeconds - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [removing, undoSeconds]);

  const openFile = () => fileInput.current?.click();
  function chooseMarkdownFolder() {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.multiple = true;
    picker.setAttribute("webkitdirectory", "");
    picker.onchange = () => {
      const files = Array.from(picker.files ?? []);
      if (!directoryDocuments(files).length) setError("没有找到 Markdown 文档。");
      else {
        setFolderRole(importRole === "auto" ? "note" : importRole);
        setFolderTags("");
        setFolderFiles(files);
      }
    };
    picker.click();
  }

  const resume = useMemo(
    () =>
      entries
        .filter((e) => e.lastReadAt && (e.readingProgress ?? 0) < 100)
        .sort((a, b) => b.lastReadAt!.localeCompare(a.lastReadAt!))
        .slice(0, 3),
    [entries],
  );
  const browsing = filter === "all" && !categoryFilter && !query;

  return (
    <section
      className="dr-shelf-page"
      aria-label="我的书库"
      hidden={!visible}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        if (!busy) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void importFiles(event.dataTransfer.files);
      }}
    >
      <div className="dr-library-content">
        <header className="dr-shelf-header">
          <h1>我的书库</h1>
          <div className="dr-shelf-tools">
            <input
              ref={fileInput}
              hidden
              type="file"
              multiple
              accept={materialAccept}
              onChange={(event) => void importFiles(event.target.files)}
            />
            <button
              className="btn"
              type="button"
              disabled={!!busy}
              onClick={() => {
                setModalError("");
                setUrlRole(importRole);
                setUrlTags("");
                setImportUrl("");
              }}
            >
              <Link2 size={16} /> 添加链接
            </button>
            <button
              className="btn"
              type="button"
              disabled={!!busy}
              onClick={chooseMarkdownFolder}
              title="批量导入文件夹中的 Markdown 文档，可设为书籍、论文或笔记"
            >
              导入目录
            </button>
            <select
              className="dr-import-role"
              aria-label="导入资料类型"
              title="选择导入文件的默认定义（如把 Markdown 或 PDF 直接导入为书籍或论文）"
              disabled={!!busy}
              value={importRole}
              onChange={(event) => setImportRole(event.target.value as LibraryContentRole | "auto")}
            >
              <option value="auto">导入类型：自动</option>
              <option value="book">导入为书籍</option>
              <option value="paper">导入为论文</option>
              <option value="article">导入为资讯</option>
              <option value="note">导入为笔记</option>
            </select>
            <button
              className="btn btn-primary"
              type="button"
              disabled={!!busy}
              onClick={openFile}
              title="导入 PDF、EPUB、Markdown、Word、PPT、HTML、TXT 或音视频。可在左侧选择直接导入为书籍或论文。"
            >
              <FileUp size={16} /> 导入文件
            </button>
          </div>
        </header>

        <nav className="zx-shelf-mode" aria-label="书库视图">
          <button type="button" aria-pressed={mode === "shelf"} onClick={() => setMode("shelf")}>
            书架
          </button>
          <button type="button" aria-pressed={mode === "search"} onClick={() => setMode("search")}>
            知识检索
          </button>
          <button type="button" aria-pressed={mode === "notes"} onClick={() => setMode("notes")}>
            笔记与摘录
          </button>
        </nav>
        {mode !== "shelf" ? (
          <KnowledgeDesk
            key={mode}
            notes={mode === "notes"}
            visible={visible}
            initialQuery={mode === "search" ? query : ""}
            open={onOpen}
            changed={() => setRevision((n) => n + 1)}
          />
        ) : (
          <>
            {browsing && resume.length > 0 && (
              <section className="resume-reading">
                <h2>继续阅读</h2>
                <div className="resume-list">
                  {resume.map((entry) => (
                    <button key={entry.id} disabled={!!busy} onClick={() => onOpen(entry.id)}>
                      <DocumentCover entry={entry} />
                      <span className="resume-label">
                        <strong title={entry.title}>
                          {entry.kind === "epub" ? shortBookTitle(entry.title) : entry.title}
                        </strong>
                        <span>
                          {(entry.lastChapterTitle && headingTranslation(entry.lastChapterTitle)) ||
                            (entry.pageCount > 1
                              ? `第 ${entry.lastReadPage} / ${entry.pageCount} ${entry.kind === "epub" ? "节" : "页"}`
                              : `已读 ${entry.readingProgress ?? 0}%`)}
                          {!!entry.annotationCount && ` · ${entry.annotationCount} 条批注`}
                        </span>
                        <progress aria-label="阅读进度" value={entry.readingProgress ?? 0} max={100} />
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}
            <div className="dr-library-controls">
              <nav aria-label="按类型筛选" className="dr-kind-tabs">
                {filters.map((kind) => (
                  <button
                    key={kind.id}
                    type="button"
                    aria-pressed={filter === kind.id}
                    onClick={() => setFilter(kind.id)}
                  >
                    {kind.title}
                    {!loading && (kind.id === "all" || roleCounts[kind.id] > 0) && (
                      <span>{roleCounts[kind.id]}</span>
                    )}
                  </button>
                ))}
              </nav>
              <div className="dr-library-search">
                <label className="dr-find-field">
                  <Search size={15} />
                  <input
                    type="search"
                    value={query}
                    maxLength={500}
                    aria-label="搜索书库"
                    ref={searchInput}
                    placeholder="搜索标题、正文、笔记"
                    onChange={(event) => {
                      pendingKey.current = null;
                      setQuery(event.target.value);
                    }}
                    onBlur={() => {
                      pendingKey.current = null;
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Enter" || event.key === "ArrowDown") {
                        event.preventDefault();
                        searchAction(event.key);
                      }
                    }}
                  />
                </label>
                <label className="dr-sort">
                  <ListFilter size={16} />
                  <select
                    aria-label="书库排序"
                    value={sortOrder}
                    onChange={(event) => setSortOrder(event.target.value as SortOrder)}
                  >
                    <option value="recent">最近更新</option>
                    <option value="read">最近阅读</option>
                    <option value="notes">批注最多</option>
                    <option value="title">按标题</option>
                    <option value="pages">页数最多</option>
                  </select>
                </label>
              </div>
            </div>
            {!loading && (allCategories.length > 0 || categoryFilter) && (
              <nav aria-label="按分类标签筛选" className="dr-category-bar">
                <span className="dr-category-label">
                  <Tag size={13} aria-hidden="true" />
                  分类
                </span>
                <button
                  type="button"
                  className="dr-category-pill"
                  aria-pressed={!categoryFilter}
                  onClick={() => setCategoryFilter("")}
                >
                  全部
                </button>
                {shelfCategories.items.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="dr-category-pill"
                    aria-pressed={categoryFilter.toLowerCase() === item.label.toLowerCase()}
                    onClick={() =>
                      setCategoryFilter(
                        categoryFilter.toLowerCase() === item.label.toLowerCase() ? "" : item.label,
                      )
                    }
                  >
                    {item.label}
                    <span>{item.count}</span>
                  </button>
                ))}
                {shelfCategories.uncategorized > 0 && (
                  <button
                    type="button"
                    className="dr-category-pill"
                    aria-pressed={categoryFilter === UNCATEGORIZED}
                    onClick={() =>
                      setCategoryFilter(categoryFilter === UNCATEGORIZED ? "" : UNCATEGORIZED)
                    }
                  >
                    未分类
                    <span>{shelfCategories.uncategorized}</span>
                  </button>
                )}
              </nav>
            )}
            {delivered && (
              <div className="dr-feedback" role="status">
                <Check size={16} /> {delivered}
              </div>
            )}
            {error && (
              <div className="dr-feedback error" role="alert">
                {error}
                <button className="dr-icon" aria-label="关闭" onClick={() => setError("")}>
                  <X size={15} />
                </button>
              </div>
            )}
            {busy && !editing && !removing && importUrl === null && (
              <div className="dr-feedback" role="status">
                <LoaderCircle size={16} className="dr-spin" />
                {busy}
              </div>
            )}

            {loadError ? (
              <div className="dr-empty">
                <strong>书库加载失败</strong>
                <span>{loadError}</span>
                <button type="button" className="btn" onClick={() => setRevision((value) => value + 1)}>
                  重新加载
                </button>
              </div>
            ) : loading && !entries.length ? (
              <div className="dr-empty" role="status">
                <LoaderCircle size={22} className="dr-spin" />
                正在载入书库…
              </div>
            ) : !filtered.length ? (
              <div className="dr-empty">
                {filter !== "all" || categoryFilter || query ? (
                  <>
                    <Library size={32} strokeWidth={1.4} />
                    <strong>没有找到匹配的文档</strong>
                    <button
                      className="btn"
                      type="button"
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                        setCategoryFilter("");
                      }}
                    >
                      清除筛选
                    </button>
                  </>
                ) : (
                  <>
                    <img className="engraving empty-illustration" src="/folio.png" alt="" />
                    <strong>导入第一篇文档</strong>
                    <span>
                      可拖入 PDF、EPUB、Word、PPT、HTML、Markdown、TXT
                      和音视频，或添加网页链接。音视频可与同名 SRT / VTT 一起导入。
                    </span>
                    <button className="btn btn-primary" type="button" onClick={openFile} disabled={!!busy}>
                      选择文件 <ArrowUpRight size={15} />
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div
                className="dr-library-list"
                aria-busy={loading}
                ref={catalog}
                onKeyDown={(event) => {
                  if (
                    !["ArrowUp", "ArrowDown"].includes(event.key) ||
                    !(event.target as HTMLElement).matches(".dr-open-entry")
                  )
                    return;
                  event.preventDefault();
                  const results = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(".dr-open-entry"),
                  );
                  const at = results.indexOf(event.target as HTMLButtonElement);
                  if (event.key === "ArrowUp" && at === 0) searchInput.current?.focus();
                  else results[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
                }}
              >
                {filtered.slice(0, limit).map((entry) => (
                  <LibraryItem
                    key={entry.id}
                    entry={entry}
                    query={query}
                    busy={!!busy || loading}
                    onOpen={() => onOpen(entry.id)}
                    onResume={() => onOpen(entry.id, true)}
                    onSend={() => {
                      setModalError("");
                      setDelivered("");
                      setSending(entry);
                    }}
                    onSetRole={(role) => void quickSetRole(entry, role)}
                    onEdit={() => void editEntry(entry)}
                    onDelete={() => {
                      setModalError("");
                      setRemoving(entry);
                    }}
                  />
                ))}
                {filtered.length > limit && (
                  <button className="btn dr-more" type="button" onClick={() => setLimit(limit + 60)}>
                    显示更多（剩余 {filtered.length - limit} 篇）
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {dragging && (
        <div className="dr-drop-target">
          <FileUp size={30} />
          松开文件即可导入
        </div>
      )}

      {folderFiles.length > 0 && (
        <ReaderDialog title="导入 Markdown 目录" onClose={() => setFolderFiles([])}>
          <p>
            将创建 {directoryDocuments(folderFiles).length}{" "}
            份独立的书库副本，仅保存文档引用的本地图片。同一批次的 Markdown
            可相互跳转。重复导入会新增副本，更新旧笔记请在编辑时选择“从文件载入”。
          </p>
          <ul style={{ maxHeight: "30vh", overflow: "auto" }}>
            {directoryDocuments(folderFiles).map((f) => (
              <li key={f.webkitRelativePath || f.name}>{f.webkitRelativePath || f.name}</li>
            ))}
          </ul>
          <label>
            资料类型
            <select
              className="input"
              value={folderRole}
              onChange={(event) => setFolderRole(event.target.value as LibraryContentRole | "auto")}
            >
              <option value="note">笔记（默认）</option>
              <option value="book">书籍</option>
              <option value="paper">论文</option>
              <option value="article">资讯与网页</option>
            </select>
          </label>
          <label>
            分类标签（可选）
            <input
              type="text"
              className="input"
              value={folderTags}
              placeholder="例如：强化学习教材，多个用逗号分隔"
              onChange={(event) => setFolderTags(event.target.value)}
            />
          </label>
          {allCategories.length > 0 && (
            <div className="dr-tag-suggestions" aria-label="已有分类">
              {allCategories.slice(0, 12).map((item) => {
                const active = parseTagDraft(folderTags).some(
                  (t) => t.toLowerCase() === item.label.toLowerCase(),
                );
                return (
                  <button
                    key={item.label}
                    type="button"
                    className="dr-category-pill"
                    aria-pressed={active}
                    onClick={() => setFolderTags(toggleTagInDraft(folderTags, item.label))}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          )}
          <footer>
            <button type="button" className="btn" onClick={() => setFolderFiles([])}>
              取消
            </button>
            <button
              className="btn btn-primary"
              type="button"
              onClick={() => {
                const files = folderFiles;
                const role = folderRole === "note" ? undefined : folderRole;
                const tags = parseTagDraft(folderTags);
                setFolderFiles([]);
                void importFiles(files, true, { role, tags });
              }}
            >
              确认导入
            </button>
          </footer>
        </ReaderDialog>
      )}
      {importUrl !== null && (
        <ReaderDialog title="添加链接" busy={!!busy} onClose={() => setImportUrl(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveUrl();
            }}
          >
            <label>
              网页或论文链接
              <input
                data-initial-focus
                className="input"
                type="url"
                required
                maxLength={2048}
                placeholder="https://arxiv.org/abs/…"
                value={importUrl}
                onChange={(event) => setImportUrl(event.target.value)}
              />
            </label>
            <label>
              资料类型
              <select
                className="input"
                value={urlRole}
                onChange={(event) => setUrlRole(event.target.value as LibraryContentRole | "auto")}
              >
                <option value="auto">自动判断</option>
                <option value="paper">论文</option>
                <option value="book">书籍</option>
                <option value="article">资讯与网页</option>
                <option value="note">笔记</option>
              </select>
            </label>
            <label>
              分类标签（可选）
              <input
                type="text"
                className="input"
                value={urlTags}
                placeholder="多个分类用逗号分隔"
                onChange={(event) => setUrlTags(event.target.value)}
              />
            </label>
            <p className="help-text">将联网获取原文并存入本机书库。此操作不会发起模型翻译。</p>
            {modalError && <p role="alert">{modalError}</p>}
            <footer>
              <button type="button" className="btn" disabled={!!busy} onClick={() => setImportUrl(null)}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={!!busy || !importUrl.trim()}>
                {busy || "添加并打开"}
              </button>
            </footer>
          </form>
        </ReaderDialog>
      )}
      {sending?.sendToPhone && (
        <ReaderDialog title="在手机上接着读" busy={!!busy} onClose={() => setSending(null)}>
          <div className="dr-phone-position">
            <DocumentCover entry={sending} />
            <div>
              <strong>{sending.title}</strong>
              <p>
                第 {sending.sendToPhone.physicalPage} {sending.kind === "epub" ? "节" : "页"} · 本机已读{" "}
                {sending.sendToPhone.progressPct}%
              </p>
            </div>
          </div>
          <p>
            将 {sending.sendToPhone.host} 上这本书的进度从 {sending.sendToPhone.remotePct}% 更新至{" "}
            {sending.sendToPhone.progressPct}%。
          </p>
          <p className="dr-transfer-details">这次只发送阅读位置和百分比，不会发送书籍原件、正文或笔记。</p>
          {modalError && <p role="alert">{modalError}</p>}
          <footer>
            <button className="btn" data-initial-focus disabled={!!busy} onClick={() => setSending(null)}>
              取消
            </button>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => void sendPosition()}>
              {busy || "确认发送"}
            </button>
          </footer>
        </ReaderDialog>
      )}
      {editing && (
        <ReaderDialog title="编辑书目信息" busy={!!busy} onClose={() => setEditing(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveDetails();
            }}
          >
            <label>
              标题
              <input
                type="text"
                className="input"
                data-initial-focus
                required
                maxLength={300}
                value={editing.title}
                onChange={(event) => setEditing({ ...editing, title: event.target.value })}
              />
            </label>
            <label>
              资料类型
              <select
                className="input"
                value={editing.role}
                onChange={(event) =>
                  setEditing({ ...editing, role: event.target.value as LibraryContentRole | "auto" })
                }
              >
                <option value="auto">
                  自动判断（默认：{CONTENT_ROLE_LABELS[defaultEntryRole(editing.entry)]}）
                </option>
                {LIBRARY_CONTENT_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {CONTENT_ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              分类标签
              <input
                className="input"
                value={editing.tags}
                placeholder="例如：强化学习，教材（多个用逗号分隔）"
                onChange={(event) => setEditing({ ...editing, tags: event.target.value })}
              />
            </label>
            {suggestedCategories(
              editing.role === "auto" ? defaultEntryRole(editing.entry) : editing.role,
              [editing.title,editing.entry.snippet,editing.entry.contentsPreview].join(" "),
            ).map(label => (
              <button type="button" className="dr-category-pill" key={label}
                aria-pressed={parseTagDraft(editing.tags).includes(label)}
                onClick={() => setEditing({...editing,tags:toggleTagInDraft(editing.tags,label)})}>
                根据题名、目录或摘录建议 · {label}
              </button>
            ))}
            {allCategories.length > 0 && (
              <div className="dr-tag-suggestions" aria-label="已有分类">
                {allCategories.slice(0, 14).map((item) => {
                  const active = parseTagDraft(editing.tags).some(
                    (t) => t.toLowerCase() === item.label.toLowerCase(),
                  );
                  return (
                    <button
                      key={item.label}
                      type="button"
                      className="dr-category-pill"
                      aria-pressed={active}
                      onClick={() =>
                        setEditing({ ...editing, tags: toggleTagInDraft(editing.tags, item.label) })
                      }
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            )}
            <label>
              文档笔记
              <textarea
                className="textarea"
                rows={5}
                value={editing.note}
                onChange={(event) => setEditing({ ...editing, note: event.target.value })}
              />
            </label>
            {modalError && <p role="alert">{modalError}</p>}
            <footer>
              <button type="button" className="btn" disabled={!!busy} onClick={() => setEditing(null)}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={!!busy || !editing.title.trim()}>
                <Check size={15} />
                {busy || "保存"}
              </button>
            </footer>
          </form>
        </ReaderDialog>
      )}
      {removing && (
        <ReaderDialog title="从书库移除" busy={!!busy} onClose={cancelDelete}>
          <p>《{removing.title}》及其译文与批注将从书库中移除。</p>
          {modalError && <p role="alert">{modalError}</p>}
          <footer>
            <button type="button" className="btn" disabled={!!busy} onClick={cancelDelete} data-initial-focus>
              {undoSeconds !== null ? (
                <>
                  <Undo2 size={15} />
                  撤销移除
                </>
              ) : (
                "取消"
              )}
            </button>
            {undoSeconds === null ? (
              <button
                className="btn dr-destructive"
                type="button"
                disabled={!!busy}
                onClick={() => setUndoSeconds(5)}
              >
                确认移除
              </button>
            ) : (
              <button
                className="btn dr-destructive"
                type="button"
                disabled={!!busy || undoSeconds === 5}
                onClick={() => void confirmDelete(removing)}
              >
                {busy || `立即移除（${undoSeconds} 秒后执行）`}
              </button>
            )}
          </footer>
        </ReaderDialog>
      )}
    </section>
  );
}

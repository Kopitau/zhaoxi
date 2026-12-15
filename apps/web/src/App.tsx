import { useAutomaticUpdates } from "./components/DesktopUpdate.tsx";
import { shortcut, syncFrame } from "./platform.ts";
import { Cloud, Search, Settings2, X, Languages, Pause, AlertCircle } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  wagentApi,
  type OpenLocation,
  type JobStatus,
  type ModelSettings,
  type VpsSyncStatus,
} from "./api.ts";
import { HandoffModal, type HandoffPayload } from "./components/HandoffModal.tsx";
import { TimelyIntelView } from "./components/TimelyIntelView.tsx";
import { VpsSyncModal, syncLabel } from "./components/VpsSyncModal.tsx";
import { SettingsDialog, type SettingsPage } from "./components/SettingsDialog.tsx";
import { Notice, errorText } from "./components/Dialog.tsx";

const DeepReadView = lazy(async () => ({
  default: (await import("./components/DeepReadView.tsx")).DeepReadView,
}));
const StudyView = lazy(async () => ({ default: (await import("./components/StudyView.tsx")).StudyView }));

const pages = [
  { id: "intel", label: "资讯", placeholder: "搜标题、来源或摘要" },
  { id: "library", label: "书库", placeholder: "搜索论文、书籍和笔记" },
  { id: "study", label: "学习", placeholder: "搜索科目、计划和资料" },
] as const;
type Page = (typeof pages)[number]["id"];

export function App() {
  const updateAvailable = useAutomaticUpdates();
  const [page, setPage] = useState<Page>(
    () => pages.find((p) => p.id === localStorage.getItem("wagent.page"))?.id ?? "intel",
  );
  const [queries, setQueries] = useState({ intel: "", library: "", study: "" });
  const [activeEntry, setActiveEntry] = useState<string | null>(null);
  const [original, setOriginal] = useState(false);
  const [returnTo, setReturnTo] = useState<Page | null>(null);
  const [location, setLocation] = useState<OpenLocation>();
  const [reading, setReading] = useState(false);
  const [models, setModels] = useState<ModelSettings | null>(null);
  const [sync, setSync] = useState<VpsSyncStatus | null>(null);
  const [jobs, setJobs] = useState<JobStatus | null>(null);
  const [settings, setSettings] = useState<SettingsPage | null>(null);
  const [vpsOpen, setVpsOpen] = useState(false);
  const [handoff, setHandoff] = useState<HandoffPayload | null>(null);
  const [theme, setTheme] = useState(() => localStorage.getItem("wagent.theme") ?? "light");
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const query = queries[page];
  const updateQuery = (text: string) => setQueries((prev) => ({ ...prev, [page]: text }));
  const navigate = (next: Page, entry: string | null = null) => {
    setReading(false);
    setLocation(undefined);
    setReturnTo(null);
    setOriginal(false);
    setActiveEntry(entry);
    setPage(next);
    localStorage.setItem("wagent.page", next);
  };
  const openEntry = (id: string, showOriginal = false, target?: OpenLocation) => {
    setLocation(target);
    setOriginal(showOriginal);
    setActiveEntry(id);
    setReturnTo(page);
    setPage("library");
    setReading(true);
  };
  const syncStatus = syncLabel(sync);
  const [recentSuccess, setRecentSuccess] = useState(false);
  const lastSuccess = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!sync) return;
    const previous = lastSuccess.current;
    lastSuccess.current = sync.lastSuccessAt;
    if (
      !sync.config.enabled ||
      !sync.lastSuccessAt ||
      previous === undefined ||
      sync.lastError ||
      sync.phase
    ) {
      setRecentSuccess(false);
      return;
    }
    if (previous === sync.lastSuccessAt) return;
    setRecentSuccess(true);
    const done = setTimeout(() => setRecentSuccess(false), 2600);
    return () => clearTimeout(done);
  }, [sync?.lastSuccessAt, sync?.config.enabled, sync?.lastError, sync?.phase]);
  const busy = Boolean(jobs?.intel.running || jobs?.reading.running);
  const failed = (jobs?.intel.failed ?? 0) + (jobs?.reading.failed ?? 0);
  const paused = jobs?.intel.paused;
  useLayoutEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const paint = () => {
      const root = document.documentElement;
      const next = theme === "system" ? (system.matches ? "dark" : "light") : theme;
      if (root.dataset.theme === next) return;
      // Switch foreground, paper and controls in the same frame.
      root.dataset.changingTheme = "";
      root.dataset.theme = next;
      syncFrame();
      void root.offsetWidth;
      delete root.dataset.changingTheme;
    };
    paint();
    localStorage.setItem("wagent.theme", theme);
    system.addEventListener("change", paint);
    return () => system.removeEventListener("change", paint);
  }, [theme]);

  useEffect(() => {
    let disposed = false;
    const initial = async () => {
      try {
        const [modelData, status] = await Promise.all([wagentApi.models(), wagentApi.getVpsStatus()]);
        if (!disposed) {
          setModels(modelData);
          setSync(status);
        }
      } catch (e) {
        if (!disposed) setError(errorText(e));
      }
    };
    void initial();
    const timer = setInterval(() => {
      if (!document.hidden)
        void wagentApi
          .getVpsStatus()
          .then(setSync)
          .catch(() => {});
    }, 8000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await wagentApi.jobs();
        if (active) setJobs(next);
      } catch (e) {
        if (active) setError(errorText(e));
      }
      if (active) timer = setTimeout(poll, document.hidden ? 30000 : busy ? 2300 : 7000);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [busy]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        event.isComposing ||
        !(event.metaKey || event.ctrlKey) ||
        settings ||
        vpsOpen ||
        handoff ||
        reading ||
        document.querySelector("dialog[open], .modal-backdrop")
      )
        return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        const input =
          document.querySelector<HTMLInputElement>(
            ".page:not([hidden]) .first-collection .search-field input",
          ) ??
          search.current ??
          document.querySelector<HTMLInputElement>(".dr-find-field input");
        input?.focus();
        input?.select();
      } else if (key === ",") {
        event.preventDefault();
        setSettings("general");
      } else if (["1", "2", "3"].includes(key)) {
        event.preventDefault();
        navigate(pages[Number(key) - 1]!.id);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settings, vpsOpen, handoff, reading]);

  return (
    <div className={`app-shell${reading ? " reading" : ""}`}>
      {!reading && (
        <header className="topbar" data-tauri-drag-region="deep">
          <div className="brand" aria-label="zhaoxi">
            <span>zhaoxi</span>
          </div>
          <nav aria-label="主要页面">
            {pages.map(({ id, label }, index) => (
              <button
                key={id}
                className={page === id ? "active" : ""}
                title={`${label}  ${shortcut(String(index + 1))}`}
                aria-current={page === id ? "page" : undefined}
                onClick={() => navigate(id)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div className={page === "library" ? "spacer" : "topbar-spacer"} />
          {page !== "library" && (
            <label className="search-field">
              <Search size={16} />
              <input
                ref={search}
                aria-label="搜索"
                value={query}
                onChange={(e) => updateQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    updateQuery("");
                    search.current?.blur();
                  }
                }}
                placeholder={pages.find((p) => p.id === page)?.placeholder}
              />
              {query ? (
                <button onClick={() => updateQuery("")} className="icon-btn" aria-label="清空搜索">
                  <X size={14} />
                </button>
              ) : (
                <kbd>{shortcut("K")}</kbd>
              )}
            </label>
          )}
          <div className="quick-actions">
            <button
              className={`icon-btn job-button ${busy ? "working" : failed ? "issue" : ""}`}
              title={
                paused
                  ? "自动翻译已暂停"
                  : busy
                    ? "查看翻译进度"
                    : failed
                      ? `${failed} 个任务待重试`
                      : "收集与翻译"
              }
              aria-label="收集与翻译"
              onClick={() => setSettings("jobs")}
            >
              {paused ? (
                <Pause size={18} />
              ) : failed && !busy ? (
                <AlertCircle size={18} />
              ) : (
                <Languages size={18} />
              )}
              {busy && <span className="status-dot" />}
            </button>
            <button
              className="icon-btn"
              title={syncStatus}
              aria-description={syncStatus}
              aria-label="设备同步"
              onClick={() => setVpsOpen(true)}
            >
              <Cloud size={19} />
              {sync?.config.enabled && (
                <span
                  className={`status-dot ${sync.phase ? "syncing" : sync.lastError || sync.focusConflict ? "issue" : recentSuccess ? "done" : "waiting"}`}
                />
              )}
            </button>
            <button
              className="icon-btn"
              title={`偏好设置  ${shortcut(",")}`}
              aria-label="偏好设置"
              onClick={() => setSettings("general")}
            >
              <Settings2 size={18} />
              {updateAvailable && <span className="status-dot" title="有软件更新" />}
            </button>
          </div>
        </header>
      )}
      {error && <Notice text={error} error onDismiss={() => setError("")} />}
      <main className="main-area">
        {(page === "intel" || returnTo === "intel") && (
          <div className="page" hidden={!!returnTo}>
            <TimelyIntelView
              inactive={!!returnTo}
              searchQuery={queries.intel}
              syncStamp={
                sync?.config.enabled && sync.config.syncIntel ? (sync.lastSuccessAt ?? "pending") : "local"
              }
              preferredProvider={models?.defaultProvider || undefined}
              onOpenEntryInDeepRead={openEntry}
              onRequestHandoff={setHandoff}
              jobs={jobs}
              onJobs={setJobs}
              onShowJobs={() => setSettings("jobs")}
              onClearSearch={() => updateQuery("")}
            />
          </div>
        )}
        {page === "library" && (
          <Suspense
            fallback={
              <div className="subtle-state" role="status">
                正在打开书库…
              </div>
            }
          >
            <DeepReadView
              initialEntryId={activeEntry}
              initialLocation={location}
              original={original}
              libraryChangedAt={sync?.lastLibraryChangeAt ?? null}
              searchQuery={query}
              preferredProvider={models?.defaultProvider || undefined}
              onRequestHandoff={setHandoff}
              returnLabel={returnTo === "study" ? "学习" : returnTo === "intel" ? "资讯" : "书库"}
              onReturn={returnTo ? () => navigate(returnTo) : undefined}
              onReadingChange={setReading}
            />
          </Suspense>
        )}
        {(page === "study" || returnTo === "study") && (
          <div className="page" hidden={!!returnTo}>
            <Suspense
              fallback={
                <div className="subtle-state" role="status">
                  正在打开学习计划…
                </div>
              }
            >
              <StudyView
                searchQuery={queries.study}
                clearSearch={() => updateQuery("")}
                active={!returnTo}
                libraryChangedAt={sync?.lastLibraryChangeAt ?? null}
                onRead={(id: string, target?: OpenLocation) => openEntry(id, false, target)}
                onLibrary={() => navigate("library")}
              />
            </Suspense>
          </div>
        )}
      </main>
      {settings && (
        <SettingsDialog
          page={settings}
          onPage={setSettings}
          theme={theme}
          onTheme={setTheme}
          models={models}
          onModels={setModels}
          jobs={jobs}
          onJobs={setJobs}
          onClose={() => setSettings(null)}
        />
      )}
      {vpsOpen && <VpsSyncModal open onClose={() => setVpsOpen(false)} onStatusChanged={setSync} />}
      {handoff && <HandoffModal payload={handoff} onClose={() => setHandoff(null)} />}
    </div>
  );
}

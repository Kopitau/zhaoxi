import { localTarget } from "../../../../../packages/research-library/src/localPath.ts";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import GithubSlugger from "github-slugger";
import { ArrowLeft, List, Minus, Plus, BookOpen, Pencil, Copy, Check, Hand } from "lucide-react";
import { requestJson, wagentApi, type DocumentView } from "../../api.ts";
import { setPaperFrame } from "../../platform.ts";
import { PageScrubber } from "./PageScrubber.tsx";
import { useReaderSettings } from "./reading.ts";
import { displayError } from "./ReaderDialog.tsx";
import { useDragScroll } from "./useDragScroll.ts";
import "katex/dist/katex.min.css";
import "./markdown.css";

function CodeBlock({
  code,
  language,
  children,
  dark,
}: {
  code: string;
  language: string;
  children: React.ReactNode;
  dark: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [svg, setSvg] = useState("");
  useEffect(() => {
    if (language !== "mermaid" || code.length > 12000 || code.split("\n").length > 150) return;
    let closed = false;
    let url = "";
    void import("beautiful-mermaid")
      .then(({ renderMermaidSVG }) => {
        if (closed) return;
        const text = renderMermaidSVG(code, {
          transparent: true,
          bg: dark ? "#202124" : "#ffffff",
          fg: dark ? "#e1e2e4" : "#222427",
        });
        // Use image isolation: generated SVG never becomes part of the document DOM.
        url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
        setSvg(url);
      })
      .catch(() => {
        if (!closed) setSvg("");
      });
    return () => {
      closed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [code, language, dark]);
  return (
    <div className="md-code">
      <div className="md-caption">
        <span>{language || "纯文本"}</span>
        <button
          className="dr-tool"
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code);
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "已复制" : "复制代码"}
        </button>
      </div>
      {svg ? (
        <>
          <img alt="Mermaid 图表" src={svg} onError={() => setSvg("")} />
          <details>
            <summary>图表源码</summary>
            <pre>{children}</pre>
          </details>
        </>
      ) : (
        <pre>{children}</pre>
      )}
    </div>
  );
}

const Page = memo(function Page({
  text,
  dark,
  images,
  fileName,
  siblings,
  onNavigate,
}: {
  text: string;
  dark: boolean;
  images: Map<string, string>;
  fileName: string;
  siblings: Map<string, string>;
  onNavigate?: (id: string, location?: import("../../api.ts").OpenLocation) => void;
}) {
  return (
    <Markdown
      skipHtml
      remarkPlugins={[remarkGfm, remarkMath]}
      remarkRehypeOptions={{ footnoteLabel: "脚注", footnoteBackLabel: "返回引用" }}
      rehypePlugins={[
        [rehypeKatex, { trust: false, maxExpand: 500, maxSize: 20 }],
        [rehypeHighlight, { plainText: ["mermaid"], detect: false }],
      ]}
      urlTransform={(url, key) => {
        if (key === "src") return url;
        return /^(?:#|https?:\/\/)/i.test(url) || siblings.has(localTarget(fileName, url) ?? "") ? url : "";
      }}
      components={{
        a: ({ href, children, id }) => {
          if (href?.startsWith("#"))
            return (
              <a id={id} href={href}>
                {children}
              </a>
            );
          if (href && /^https?:\/\//iu.test(href))
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          const docId = href && siblings.get(localTarget(fileName, href) ?? "");
          if (!docId || !href || !onNavigate) return <span>{children}</span>;
          return (
            <a
              href="#local-document"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                let heading = href.split("#")[1];
                try {
                  if (heading) heading = decodeURIComponent(heading);
                } catch {
                  heading = undefined;
                }
                onNavigate(docId, heading ? { heading } : undefined);
              }}
            >
              {children}
            </a>
          );
        },
        img: ({ src, alt }) => {
          const path = typeof src === "string" ? src : "";
          const local = localTarget(fileName, path);
          const url = local && images.get(local);
          return url ? (
            <img src={url} alt={alt ?? ""} loading="lazy" />
          ) : (
            <span className="md-alt">
              {alt || "图片"} · {/^(?:https?:)?\/\//i.test(path) ? "未加载外部图片" : "未提供本地附件"}
            </span>
          );
        },
        table: ({ children }) => (
          <div className="md-table">
            <table>{children}</table>
          </div>
        ),
        pre: ({ node, children }) => {
          const child = node?.children[0];
          if (!child || child.type !== "element" || child.tagName !== "code") return <pre>{children}</pre>;
          const classes = String(child.properties.className ?? "");
          const language = /language-([\w+#-]+)/.exec(classes)?.[1] ?? "";
          function flatten(node: {
            type: string;
            value?: unknown;
            children?: readonly { type: string }[];
          }): string {
            if (node.type === "text" && typeof node.value === "string") return node.value;
            return node.children?.map(flatten).join("") ?? "";
          }
          const code = flatten(child).replace(/\r?\n$/, "");
          return (
            <CodeBlock key={code} dark={dark} code={code} language={language}>
              {children}
            </CodeBlock>
          );
        },
      }}
    >
      {text}
    </Markdown>
  );
});

export default function MarkdownReader({
  doc,
  onBack,
  onRead,
  onSaved,
  initialHeading,
  onNavigate,
  returnLabel,
}: {
  doc: DocumentView;
  onBack: () => void;
  onRead: () => void;
  onSaved: (doc: DocumentView) => void;
  initialHeading?: string;
  onNavigate?: (id: string, location?: import("../../api.ts").OpenLocation) => void;
  returnLabel?: string | undefined;
}) {
  const { entry } = doc;
  const [settings, change] = useReaderSettings();
  const [draft, setDraft] = useState(entry.body ?? "");
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);
  const [staleRef, setStaleRef] = useState<{ id: string; title: string }>();
  const checking = useRef<AbortController | null>(null);
  useEffect(() => () => checking.current?.abort(), [entry.id]);
  async function followSource(ordinal: number) {
    checking.current?.abort();
    const controller = new AbortController();
    checking.current = controller;
    setError("");
    setStaleRef(undefined);
    try {
      const ref = await requestJson<{
        id: string;
        page: number;
        title: string;
        anchor: string | null;
        seconds?: number | null;
        moved: boolean;
      }>("/api/knowledge/reference", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ noteId: entry.id, ordinal }),
      });
      if (controller.signal.aborted) return;
      if (ref.moved) {
        setStaleRef(ref);
        return;
      }
      onNavigate?.(ref.id, { page: ref.page, anchor: ref.anchor, seconds: ref.seconds ?? undefined });
    } catch (error) {
      if (!controller.signal.aborted) setError(displayError(error));
    }
  }
  const [toc, setToc] = useState(window.innerWidth > 900);
  const [dragScroll, setDragScroll] = useState(false);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 900px)");
    const collapse = () => {
      if (narrow.matches) setToc(false);
    };
    narrow.addEventListener("change", collapse);
    return () => narrow.removeEventListener("change", collapse);
  }, []);
  const [headings, setHeadings] = useState<{ id: string; label: string; level: number }[]>([]);
  const [images, setImages] = useState(new Map<string, string>());
  const fileName = doc.localFiles?.folder?.name ?? "document.md";
  const siblings = useMemo(
    () => new Map(doc.localFiles?.folder?.files.map((item) => [item.name, item.id])),
    [doc.localFiles],
  );
  const allImages = useMemo(
    () =>
      new Map([...(doc.localFiles?.images.map((item) => [item.path, item.url] as const) ?? []), ...images]),
    [doc.localFiles, images],
  );
  const appliedHeading = useRef<string | undefined>(undefined);
  const content = useRef<HTMLElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useDragScroll(scroll, dragScroll);
  const key = "zhaoxi.markdown.scroll." + entry.id;
  const dirty = draft !== entry.body;
  useLayoutEffect(() => {
    setPaperFrame(settings.theme === "dark");
    return () => setPaperFrame(undefined);
  }, [settings.theme]);
  useEffect(
    () => () => {
      for (const url of images.values()) URL.revokeObjectURL(url);
    },
    [images],
  );
  useLayoutEffect(() => {
    if (!content.current || edit) return;
    const slugger = new GithubSlugger();
    const links = Array.from(content.current.querySelectorAll("h1,h2,h3,h4,h5,h6")).map((h) => {
      const label = h.textContent?.trim() || "章节";
      h.id = h.closest(".footnotes") ? "footnote-label" : "md-" + slugger.slug(label);
      return { id: h.id, label, level: Number(h.tagName[1]) };
    });
    setHeadings(links);
    if (initialHeading && appliedHeading.current !== initialHeading) {
      appliedHeading.current = initialHeading;
      const heading = links.find(
        (link) => link.id === "md-" + initialHeading || link.label === initialHeading,
      );
      if (heading) {
        jump(heading.id);
        return;
      }
    }
    try {
      if (scroll.current) scroll.current.scrollTop = Number(localStorage.getItem(key) || 0);
    } catch {
      /* Private session */
    }
  }, [entry.body, key, edit, settings.theme, images, initialHeading]);
  function jump(id: string) {
    const target = document.getElementById(id);
    if (target && content.current?.contains(target)) {
      target.scrollIntoView({ block: "start" });
      if (window.innerWidth <= 900) setToc(false);
    }
  }
  function cancel() {
    if (busy) return;
    if (dirty) {
      setDiscard(true);
      return;
    }
    setDraft(entry.body ?? "");
    setDiscard(false);
    setError("");
    setEdit(false);
  }
  function reloadSource() {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".md,.markdown,.txt";
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        if (!text.trim() || text.includes("\u0000")) throw Error("请选择非空文本文件。");
        setDraft(text);
        setDiscard(false);
        setError("");
      } catch (e) {
        setError(displayError(e));
      }
    };
    picker.click();
  }
  async function saveCopy() {
    if (busy || !draft.trim()) return;
    setBusy(true);
    try {
      await wagentApi.importMarkdown(entry.title.slice(0, 285) + "（副本）", draft, true, entry.id);
      onBack();
    } catch (e) {
      setError(displayError(e));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!dirty || busy || !draft.trim() || entry.revision === undefined) return;
    setBusy(true);
    setError("");
    try {
      const saved = await wagentApi.saveMarkdown(entry.id, draft, entry.revision);
      onSaved({ ...doc, entry: { ...entry, ...saved.entry } });
      setEdit(false);
      setDiscard(false);
      const current = await wagentApi.getDocumentView(entry.id);
      setDraft(current.entry.body ?? draft);
      onSaved(current);
    } catch (e) {
      setError(displayError(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      if (busy || e.isComposing || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (edit) cancel();
        else if (toc && window.innerWidth <= 900) setToc(false);
        else onBack();
      }
      if (edit && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    }
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });
  return (
    <section
      className={`dr-reader-full theme-${settings.theme} font-${settings.font}`}
      style={{ "--dr-zoom": settings.zoom / 100, "--dr-lines": settings.lineSpacing } as CSSProperties}
    >
      <header className="dr-zrow1 md-bar" data-tauri-drag-region="deep">
        <button className="dr-tool" disabled={busy} onClick={edit ? cancel : onBack}>
          <ArrowLeft size={16} />
          {edit ? "取消" : "返回" + (returnLabel || "书库")}
        </button>
        <strong className="dr-ztitle">{entry.title}</strong>
        {edit ? (
          <>
            <button className="dr-tool" disabled={busy || dirty} onClick={reloadSource}>
              从文件载入
            </button>
            <button className="dr-tool" disabled={busy || !draft.trim()} onClick={() => void saveCopy()}>
              另存副本
            </button>
            <button
              className="btn btn-primary"
              disabled={!dirty || !draft.trim() || busy}
              onClick={() => void save()}
            >
              保存到书库
            </button>
          </>
        ) : (
          <>
            <button className="dr-tool" aria-pressed={toc} aria-label="文档目录" onClick={() => setToc(!toc)}>
              <List size={16} />
              目录
            </button>
            <button
              className="dr-icon"
              aria-label="缩小字号"
              disabled={settings.zoom <= 70}
              onClick={() => change({ zoom: settings.zoom - 10 })}
            >
              <Minus size={15} />
            </button>
            <button
              className="dr-icon"
              aria-label="放大字号"
              disabled={settings.zoom >= 200}
              onClick={() => change({ zoom: settings.zoom + 10 })}
            >
              <Plus size={15} />
            </button>
            <button
              className="dr-icon dr-drag-toggle"
              aria-pressed={dragScroll}
              aria-label="鼠标拖拽滚动"
              title={
                dragScroll
                  ? "已锁定全局拖拽（点击恢复水平划词）"
                  : "锁定任意方向拖拽（页面默认支持直接上下拖动，水平拖动可划词）"
              }
              onClick={() => setDragScroll((v) => !v)}
            >
              <Hand size={15} />
            </button>
            <button
              className="dr-tool"
              title="仅本次打开时读取所选目录内的相对路径图片"
              onClick={() => folder.current?.click()}
            >
              加载图片
            </button>
            <input
              type="file"
              hidden
              multiple
              ref={(el) => {
                folder.current = el;
                el?.setAttribute("webkitdirectory", "");
              }}
              onChange={(e) => {
                const next = new Map<string, string>();
                for (const file of Array.from(e.target.files ?? [])) {
                  if (!/^image\/(?:png|gif|jpeg|webp|avif)$/.test(file.type)) continue;
                  const path = file.webkitRelativePath.split("/").slice(1).join("/") || file.name;
                  next.set(path, URL.createObjectURL(file));
                }
                setImages(next);
                e.target.value = "";
              }}
            />
            {doc.localFiles?.source && (
              <a className="dr-tool" href={doc.localFiles.source.url} download={doc.localFiles.source.name}>
                导出原件
              </a>
            )}
            {(entry.kind === "note" ||
              (entry.kind === "file" && /\.(?:md|markdown)$/iu.test(doc.localFiles?.source?.name ?? ""))) && (
              <button className="dr-tool" disabled={busy} onClick={() => setEdit(true)}>
                <Pencil size={14} />
                编辑
              </button>
            )}
            <button className="dr-tool" disabled={busy} onClick={onRead}>
              <BookOpen size={15} />
              精读
            </button>
          </>
        )}
      </header>
      {error && (
        <div className="dr-feedback error" role="alert">
          {error}
        </div>
      )}
      {staleRef && (
        <div className="dr-feedback" role="alert">
          《{staleRef.title}》已更新，原段落位置可能有变化。
          <button
            className="btn"
            onClick={() => {
              setStaleRef(undefined);
              onNavigate?.(staleRef.id);
            }}
          >
            打开当前版本
          </button>
          <button className="btn" onClick={() => setStaleRef(undefined)}>
            留在笔记
          </button>
        </div>
      )}
      {discard && (
        <div className="dr-feedback">
          有未保存的修改。
          <button
            className="btn"
            onClick={() => {
              setDraft(entry.body ?? "");
              setEdit(false);
              setDiscard(false);
              setError("");
            }}
          >
            放弃修改
          </button>
          <button className="btn" onClick={() => setDiscard(false)}>
            继续编辑
          </button>
        </div>
      )}
      {edit ? (
        <textarea
          className="md-editor"
          aria-label="Markdown 源码"
          spellCheck={false}
          disabled={busy}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setDiscard(false);
          }}
        />
      ) : (
        <div className="md-layout">
          {toc && (
            <nav className="md-outline" aria-label="Markdown 目录">
              <strong>文档目录</strong>
              {!headings.length && <p>暂无标题</p>}
              {headings.map((h) => (
                <button
                  key={h.id}
                  style={{ paddingLeft: 8 + Math.min(h.level - 1, 4) * 12 }}
                  onClick={() => jump(h.id)}
                >
                  {h.label}
                </button>
              ))}
            </nav>
          )}
          <div
            className="md-scroll has-scrubber"
            ref={scroll}
            role="region"
            tabIndex={0}
            aria-label="Markdown 正文"
            onScroll={(e) => {
              try {
                localStorage.setItem(key, String(e.currentTarget.scrollTop));
              } catch {
                /* Private session */
              }
            }}
          >
            <article
              className="md-prose"
              ref={content}
              onClick={(e) => {
                const href = (e.target as HTMLElement).closest("a")?.getAttribute("href");
                if (!href?.startsWith("#")) return;
                e.preventDefault();
                try {
                  const id = decodeURIComponent(href.slice(1));
                  if (/^source-\d+$/u.test(id) && entry.tags.includes("知识笔记")) {
                    const ref = doc.localFiles?.references?.find((r) => "source-" + r.ordinal === id);
                    if (!ref || !onNavigate) {
                      setError("这条来源未在当前书库中找到。");
                      return;
                    }
                    void followSource(ref.ordinal);
                    return;
                  }
                  jump(id.startsWith("user-content-") ? id : "md-" + id);
                } catch {}
              }}
            >
              <Page
                text={entry.body ?? ""}
                dark={settings.theme === "dark"}
                images={allImages}
                fileName={fileName}
                siblings={siblings}
                onNavigate={onNavigate}
              />
            </article>
          </div>
          <PageScrubber mode="scroll" scrollRef={scroll} label="拖动快速滚动 Markdown" />
        </div>
      )}
    </section>
  );
}

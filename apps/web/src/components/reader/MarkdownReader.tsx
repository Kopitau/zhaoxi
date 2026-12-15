import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import GithubSlugger from "github-slugger";
import { ArrowLeft, List, Minus, Plus, BookOpen, Pencil, Copy, Check } from "lucide-react";
import { wagentApi, type DocumentView } from "../../api.ts";
import { setPaperFrame } from "../../platform.ts";
import { useReaderSettings } from "./reading.ts";
import { displayError } from "./ReaderDialog.tsx";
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
}: {
  text: string;
  dark: boolean;
  images: Map<string, string>;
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
        return /^(?:#|https?:\/\/)/i.test(url) ? url : "";
      }}
      components={{
        a: ({ href, children, id }) =>
          href?.startsWith("#") ? (
            <a id={id} href={href}>
              {children}
            </a>
          ) : href ? (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ) : (
            <span>{children}</span>
          ),
        img: ({ src, alt }) => {
          const path = typeof src === "string" ? src : "";
          let local = path;
          try {
            local = decodeURIComponent(path).replace(/^\.\//, "");
          } catch {}
          const url = images.get(local);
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
  returnLabel,
}: {
  doc: DocumentView;
  onBack: () => void;
  onRead: () => void;
  onSaved: (doc: DocumentView) => void;
  returnLabel?: string | undefined;
}) {
  const { entry } = doc;
  const [settings, change] = useReaderSettings();
  const [draft, setDraft] = useState(entry.body ?? "");
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);
  const [toc, setToc] = useState(window.innerWidth > 900);
  const [headings, setHeadings] = useState<{ id: string; label: string; level: number }[]>([]);
  const [images, setImages] = useState(new Map<string, string>());
  const content = useRef<HTMLElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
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
    try {
      if (scroll.current) scroll.current.scrollTop = Number(localStorage.getItem(key) || 0);
    } catch {
      /* Private session */
    }
  }, [entry.body, key, edit, settings.theme, images]);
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
      await wagentApi.importMarkdown(entry.title.slice(0, 285) + "（副本）", draft);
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
            <button className="dr-tool" disabled={busy} onClick={() => setEdit(true)}>
              <Pencil size={14} />
              编辑
            </button>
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
            className="md-scroll"
            ref={scroll}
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
                  jump(id.startsWith("user-content-") ? id : "md-" + id);
                } catch {}
              }}
            >
              <Page text={entry.body ?? ""} dark={settings.theme === "dark"} images={images} />
            </article>
          </div>
        </div>
      )}
    </section>
  );
}

import { ImageOff, Minus, Plus, ZoomIn } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ReaderDialog } from "./ReaderDialog.tsx";
import { captionInText, epubImageParts, type BookImage } from "./epubImages.ts";
import "./epub-reading.css";

export interface PreviewImage extends BookImage {
  width: number;
  height: number;
}

const visibility = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | null = null;

function Illustration({
  image,
  hideCaption,
  onResize,
  onPreview,
}: {
  image: BookImage;
  hideCaption: boolean;
  onResize: () => void;
  onPreview: (image: PreviewImage) => void;
}) {
  const frame = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    if (size || failed) onResize();
  }, [size, failed, onResize]);
  useEffect(() => {
    const container = frame.current!;
    observer ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) visibility.get(entry.target)?.(entry.isIntersecting);
      },
      { rootMargin: "480px 0px" },
    );
    visibility.set(container, setNear);
    observer.observe(container);
    return () => {
      visibility.delete(container);
      observer?.unobserve(container);
    };
  }, []);
  const caption = image.caption || "书中插图";
  return (
    <span className="dr-book-figure" ref={frame}>
      {failed ? (
        <button
          className="dr-book-missing"
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            setFailed(false);
          }}
        >
          <ImageOff size={15} />
          插图暂不可用，点击重试
        </button>
      ) : (
        <button
          className="dr-book-art"
          type="button"
          style={
            size
              ? {
                  width: `min(100%, ${size.width}px, ${(size.width / size.height) * 76}dvh)`,
                  aspectRatio: `${size.width}/${size.height}`,
                }
              : undefined
          }
          aria-label={`放大查看${caption}`}
          disabled={!size}
          onClick={(event) => {
            event.stopPropagation();
            if (size) onPreview({ ...image, ...size });
          }}
        >
          {near && (
            <img
              src={image.src}
              alt={caption}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onLoad={(event) => {
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                if (width && height) setSize({ width, height });
                else setFailed(true);
              }}
              onError={() => setFailed(true)}
            />
          )}
          {size && <ZoomIn size={18} aria-hidden="true" />}
        </button>
      )}
      {!hideCaption && image.caption && <span className="dr-book-caption">{image.caption}</span>}
    </span>
  );
}

export function illustratedText(
  entryId: string,
  text: string,
  render: (text: string) => ReactNode,
  onPreview: (image: PreviewImage) => void,
  onResize: () => void,
  nextParagraph = "",
) {
  const parts = epubImageParts(entryId, text);
  return parts.map((part, index) =>
    typeof part === "string" ? (
      <span key={index}>{render(part)}</span>
    ) : (
      <Illustration
        key={part.src + "-" + index}
        image={part}
        hideCaption={
          !!captionInText(
            part.caption,
            typeof parts[index + 1] === "string"
              ? String(parts[index + 1]).trim() || nextParagraph
              : index === parts.length - 1
                ? nextParagraph
                : "",
          )
        }
        onPreview={onPreview}
        onResize={onResize}
      />
    ),
  );
}

export function IllustrationDialog({ image, onClose }: { image: PreviewImage; onClose: () => void }) {
  const pane = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(100);
  const [base, setBase] = useState(1);
  const center = useRef({ x: 0.5, y: 0.5 });
  const change = (next: number) => {
    const el = pane.current!;
    center.current = {
      x: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
      y: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
    };
    setZoom(Math.max(100, Math.min(400, next)));
  };
  useLayoutEffect(() => {
    const region = pane.current!;
    const measure = () =>
      setBase(Math.min(region.clientWidth / image.width, region.clientHeight / image.height));
    const resize = new ResizeObserver(measure);
    measure();
    resize.observe(region);
    return () => resize.disconnect();
  }, [image]);
  useLayoutEffect(() => {
    const el = pane.current!;
    el.scrollLeft = center.current.x * el.scrollWidth - el.clientWidth / 2;
    el.scrollTop = center.current.y * el.scrollHeight - el.clientHeight / 2;
  }, [zoom, base]);
  const scale = (base * zoom) / 100;
  return (
    <ReaderDialog title={image.caption || "书中插图"} onClose={onClose}>
      <div className="dr-book-zoom dr-zoom">
        <button
          type="button"
          aria-label="缩小插图"
          className="dr-icon"
          disabled={zoom === 100}
          onClick={() => change(zoom - 50)}
        >
          <Minus size={15} />
        </button>
        <button type="button" title="适合窗口" onClick={() => change(100)}>
          {zoom}%
        </button>
        <button
          type="button"
          aria-label="放大插图"
          className="dr-icon"
          disabled={zoom === 400}
          onClick={() => change(zoom + 50)}
        >
          <Plus size={15} />
        </button>
      </div>
      <div
        className="dr-book-image-view"
        ref={pane}
        tabIndex={0}
        data-initial-focus
        onKeyDown={(event) => {
          if (event.key === "+" || event.key === "=") change(zoom + 50);
          else if (event.key === "-") change(zoom - 50);
          else if (event.key === "0") change(100);
          else return;
          event.preventDefault();
        }}
      >
        <button
          type="button"
          className="dr-book-magnify"
          aria-label={zoom === 100 ? "双倍放大" : "适合窗口"}
          style={{
            width: image.width * scale,
            height: image.height * scale,
            cursor: zoom === 100 ? "zoom-in" : "zoom-out",
          }}
          onClick={() => change(zoom === 100 ? 200 : 100)}
        >
          <img src={image.src} alt={image.caption || "书中插图"} draggable={false} />
        </button>
      </div>
    </ReaderDialog>
  );
}

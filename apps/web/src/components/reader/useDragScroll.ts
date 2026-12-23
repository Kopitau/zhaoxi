import { useEffect, type RefObject } from "react";

const INTERACTIVE_SELECTOR =
  'a, button:not(.dr-excerpt-paper), input, textarea, select, summary, [role="slider"], [role="button"], .dr-source-controls, .torto-floatbar, .dr-split-p-tools, .dr-scrubber';

const TEXT_SURFACE_SELECTOR =
  ".dr-pdf-text span, .torto-prose, .torto-prose-sub, .torto-heading, .torto-doc-title, .dr-split-p-text, .dr-split-h, .md-prose p, .md-prose li, .md-prose pre, .md-prose td, .md-prose th, .md-prose h1, .md-prose h2, .md-prose h3, .md-prose h4, .md-prose blockquote";

export type DragIntent = "pending" | "scroll" | "select";

/**
 * Decide whether a pointer move from the initial press should engage page drag-scroll
 * or yield to native browser text selection.
 * - On margins/canvas/images/tables or in locked hand/middle-button mode: scroll after 4px in any direction.
 * - On selectable text in default mode: predominantly vertical drag (>= 7px, |dy| >= |dx| * 1.25) scrolls;
 *   horizontal drag yields immediately to native text selection.
 */
export function classifyDragIntent(
  dx: number,
  dy: number,
  options: { freeDrag: boolean; onText: boolean },
): DragIntent {
  const dist = Math.hypot(dx, dy);
  if (options.freeDrag || !options.onText) {
    return dist >= 4 ? "scroll" : "pending";
  }
  if (dist < 7) return "pending";
  if (Math.abs(dy) >= Math.abs(dx) * 1.25) return "scroll";
  return "select";
}

/**
 * Enable mouse drag-to-scroll on a reading container:
 * - Default (no toggle needed): dragging vertically anywhere on the page (or in any direction on
 *   margins/PDF canvas/tables/figures) directly drags & scrolls the page, while horizontal dragging
 *   across text still lets users select/highlight text naturally.
 * - Locked hand mode (`enabled = true`) or middle-mouse drag: drags in any direction immediately.
 */
export function useDragScroll(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    el.classList.toggle("dr-drag-mode", enabled);

    let active: {
      pointerId: number;
      startX: number;
      startY: number;
      anchorX: number;
      anchorY: number;
      startLeft: number;
      startTop: number;
      lastY: number;
      lastTime: number;
      velocityY: number;
      moved: boolean;
      freeDrag: boolean;
      onText: boolean;
      speed: number;
    } | null = null;
    let suppressClick = false;
    let inertiaRaf = 0;

    const stopInertia = () => {
      if (inertiaRaf) {
        cancelAnimationFrame(inertiaRaf);
        inertiaRaf = 0;
      }
    };

    const startInertia = (initialVelocityPxPerMs: number) => {
      stopInertia();
      let velocity = Math.max(-4.5, Math.min(4.5, initialVelocityPxPerMs));
      if (Math.abs(velocity) < 0.35) return;
      let prevTime = performance.now();
      const step = (now: number) => {
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const nextTop = Math.max(0, Math.min(maxTop, el.scrollTop - velocity * dt));
        el.scrollTop = nextTop;
        velocity *= Math.pow(0.92, dt / 16);
        if (Math.abs(velocity) < 0.04 || nextTop <= 0 || nextTop >= maxTop) {
          inertiaRaf = 0;
          return;
        }
        inertiaRaf = requestAnimationFrame(step);
      };
      inertiaRaf = requestAnimationFrame(step);
    };

    const onPointerDown = (event: PointerEvent) => {
      stopInertia();
      if (event.pointerType === "touch") return;
      const middle = event.button === 1;
      const left = event.button === 0;
      if (!middle && !left) return;

      const canScrollY = el.scrollHeight > el.clientHeight + 2;
      const canScrollX = el.scrollWidth > el.clientWidth + 2;
      if (!canScrollY && !canScrollX) return;

      const target = event.target as HTMLElement | null;
      if (!middle && target?.closest(INTERACTIVE_SELECTOR)) return;

      const freeDrag = middle || enabled;
      const onText = !freeDrag && Boolean(target?.closest(TEXT_SURFACE_SELECTOR));
      const speed = el.scrollHeight > el.clientHeight * 2.5 ? 1.35 : 1.05;
      const now = performance.now();

      active = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        anchorX: event.clientX,
        anchorY: event.clientY,
        startLeft: el.scrollLeft,
        startTop: el.scrollTop,
        lastY: event.clientY,
        lastTime: now,
        velocityY: 0,
        moved: false,
        freeDrag,
        onText,
        speed,
      };
      if (middle) event.preventDefault();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!active || event.pointerId !== active.pointerId) return;
      const dx = event.clientX - active.startX;
      const dy = event.clientY - active.startY;
      if (!active.moved) {
        const intent = classifyDragIntent(dx, dy, {
          freeDrag: active.freeDrag,
          onText: active.onText,
        });
        if (intent === "pending") return;
        if (intent === "select") {
          active = null;
          return;
        }
        active.moved = true;
        active.anchorX = event.clientX;
        active.anchorY = event.clientY;
        active.startLeft = el.scrollLeft;
        active.startTop = el.scrollTop;
        active.lastY = event.clientY;
        active.lastTime = performance.now();
        try {
          el.setPointerCapture(event.pointerId);
        } catch {
          /* Ignore capture failure on detached nodes */
        }
        el.classList.add("is-dragging-scroll");
        window.getSelection()?.removeAllRanges();
      }
      event.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - active.lastTime);
      const instantV = ((event.clientY - active.lastY) * active.speed) / dt;
      active.velocityY = active.velocityY * 0.55 + instantV * 0.45;
      active.lastY = event.clientY;
      active.lastTime = now;

      const moveY = event.clientY - active.anchorY;
      const moveX = event.clientX - active.anchorX;
      el.scrollTop = Math.max(0, active.startTop - moveY * active.speed);
      if (active.freeDrag || !active.onText) {
        el.scrollLeft = Math.max(0, active.startLeft - moveX);
      }
    };

    const finish = (event: PointerEvent) => {
      if (!active || event.pointerId !== active.pointerId) return;
      const didMove = active.moved;
      const stale = performance.now() - active.lastTime > 90;
      const releaseVelocity = didMove && !stale ? active.velocityY : 0;
      active = null;
      el.classList.remove("is-dragging-scroll");
      try {
        if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
      } catch {
        /* Ignore */
      }
      if (didMove) {
        window.getSelection()?.removeAllRanges();
        suppressClick = true;
        window.setTimeout(() => {
          suppressClick = false;
        }, 80);
        if (Math.abs(releaseVelocity) >= 0.35) {
          startInertia(releaseVelocity);
        }
      }
    };

    const onSelectStart = (event: Event) => {
      if (active?.moved) event.preventDefault();
    };

    const onDragStart = (event: DragEvent) => {
      if (active && !(event.target as HTMLElement | null)?.closest("a")) {
        event.preventDefault();
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", finish);
    el.addEventListener("pointercancel", finish);
    el.addEventListener("wheel", stopInertia, { passive: true });
    el.addEventListener("dragstart", onDragStart);
    el.addEventListener("click", onClickCapture, true);
    document.addEventListener("selectstart", onSelectStart);
    return () => {
      stopInertia();
      el.classList.remove("dr-drag-mode", "is-dragging-scroll");
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", finish);
      el.removeEventListener("pointercancel", finish);
      el.removeEventListener("wheel", stopInertia);
      el.removeEventListener("dragstart", onDragStart);
      el.removeEventListener("click", onClickCapture, true);
      document.removeEventListener("selectstart", onSelectStart);
    };
  }, [ref, enabled]);
}

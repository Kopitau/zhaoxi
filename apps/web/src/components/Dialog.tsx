import { X } from "lucide-react";
import { useLayoutEffect, useId, useRef, type ReactNode } from "react";

export function Dialog({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? "dialog wide" : "dialog"}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div className="dialog-content">
        <header>
          <h2 id={id}>{title}</h2>
          <button className="icon-btn" aria-label="关闭" title="关闭 (Esc)" onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function Notice({
  text,
  onDismiss,
  error = false,
}: {
  text: string;
  onDismiss?: () => void;
  error?: boolean;
}) {
  return (
    <div className={error ? "notice error" : "notice"} role={error ? "alert" : "status"}>
      <span>{text}</span>
      {onDismiss && (
        <button className="icon-btn" onClick={onDismiss} aria-label="关闭提示">
          <X size={15} />
        </button>
      )}
    </div>
  );
}

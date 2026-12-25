import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "lucide-react";
import { cx } from "../lib/utils";

export type ToastKind = "success" | "error" | "info" | "warning";

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title: string;
  message?: string;
}

interface ToastsProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function Toasts({ toasts, onDismiss }: ToastsProps) {
  return (
    <div className="toasts" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div className={cx("toast", `is-${toast.kind}`)} key={toast.id} role={toast.kind === "error" ? "alert" : "status"}>
          <span className="toast-icon" aria-hidden="true">
            {toast.kind === "success" ? (
              <CircleCheck size={17} />
            ) : toast.kind === "error" ? (
              <CircleAlert size={17} />
            ) : toast.kind === "warning" ? (
              <TriangleAlert size={17} />
            ) : (
              <Info size={17} />
            )}
          </span>
          <div className="toast-text">
            <strong>{toast.title}</strong>
            {toast.message ? <p>{toast.message}</p> : null}
          </div>
          <button type="button" className="toast-close" onClick={() => onDismiss(toast.id)} aria-label="Dismiss notification">
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

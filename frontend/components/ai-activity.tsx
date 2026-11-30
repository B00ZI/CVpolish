"use client";

import { useEffect, useRef } from "react";
import { Check, Loader2, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AiEvent } from "@/lib/types";

const NAMES: Record<string, string> = {
  "gemini-lite": "Gemini flash-lite",
  "gemini-flash": "Gemini flash",
  "groq-120b": "Groq 120B",
  "groq-20b": "Groq 20B",
  "groq-qwen": "Groq Qwen",
  "gemini-flash2": "Gemini flash 2",
};

export interface AiActivityState {
  phase: "loading" | "success" | "error";
  title: string;
  detail?: string;
  events?: AiEvent[];
}

/** Floating AI status card. Shows a spinner while a call runs, then the
 *  outcome plus which free models were tried. Success auto-dismisses;
 *  errors stay until closed. The parent decides where it is docked through
 *  `className` (viewport by default, or a pane-relative overlay). */
export function AiActivity({
  state,
  onClose,
  autoCloseMs = 6000,
  className,
}: {
  state: AiActivityState | null;
  onClose: () => void;
  autoCloseMs?: number;
  className?: string;
}) {
  // Keep the latest onClose without restarting the auto-close timer on every
  // parent render (the callback is usually re-created inline).
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!state || state.phase !== "success" || autoCloseMs <= 0) return;
    const t = window.setTimeout(() => closeRef.current(), autoCloseMs);
    return () => window.clearTimeout(t);
  }, [state, autoCloseMs]);

  if (!state) return null;

  const { phase, title, detail } = state;
  const events = state.events ?? [];
  const loading = phase === "loading";
  const success = phase === "success";

  return (
    <div
      className={cn(
        "pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4 print:hidden",
        className,
      )}
    >
      <div
        role={phase === "error" ? "alert" : "status"}
        aria-live="polite"
        className="ai-toast pointer-events-auto w-full max-w-md overflow-hidden rounded-xl border border-border bg-background/95 shadow-lg backdrop-blur"
      >
        <div className="flex items-start gap-3 px-4 py-3">
          <span
            className={cn(
              "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full",
              loading && "bg-sky-50 text-sky-600 dark:bg-sky-950 dark:text-sky-300",
              success &&
                "bg-emerald-50 text-emerald-600 dark:bg-emerald-950 dark:text-emerald-300",
              phase === "error" &&
                "bg-red-50 text-red-600 dark:bg-red-950 dark:text-red-300",
            )}
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : success ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <TriangleAlert className="h-3.5 w-3.5" />
            )}
          </span>

          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium leading-6">{title}</p>
            {detail ? (
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {detail}
              </p>
            ) : null}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Dismiss"
            className="-mr-1 -mt-0.5 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {events.length > 0 ? (
          <ul className="max-h-32 space-y-1 overflow-y-auto border-t border-border/70 px-4 py-2.5">
            {events.map((e, i) => (
              <li
                key={`${e.provider}-${i}`}
                className="flex items-center gap-2 text-xs"
              >
                {e.status === "trying" ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
                ) : e.status === "ok" ? (
                  <Check className="h-3 w-3 shrink-0 text-emerald-600" />
                ) : (
                  <TriangleAlert className="h-3 w-3 shrink-0 text-red-500" />
                )}
                <span className="text-muted-foreground">
                  {e.status === "ok" ? "Used" : e.status === "trying" ? "Trying" : "Failed"}
                </span>
                <span className="truncate font-medium text-foreground">
                  {NAMES[e.provider] ?? e.provider}
                </span>
                {e.status === "failed" && e.reason ? (
                  <span className="ml-auto truncate text-muted-foreground">
                    {e.reason}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}

        {success && autoCloseMs > 0 ? (
          <span
            aria-hidden
            className="ai-toast-timer block h-0.5 bg-emerald-500/60"
            style={{ animationDuration: `${autoCloseMs}ms` }}
          />
        ) : null}
      </div>
    </div>
  );
}

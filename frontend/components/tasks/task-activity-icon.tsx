import { AlertCircle, Check, Clock, Sparkles } from "lucide-react";

import { cn } from "@/lib/utils/cn";

export type TaskActivityTone =
  "running" | "waiting" | "failed" | "review" | "done" | "idle";

export function TaskActivityIcon({
  tone,
  percent,
  className,
}: {
  readonly tone: TaskActivityTone;
  readonly percent?: number | null;
  readonly className?: string;
}) {
  const Icon =
    tone === "failed"
      ? AlertCircle
      : tone === "waiting" || tone === "review"
        ? Clock
        : tone === "done"
          ? Check
          : Sparkles;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex size-7 shrink-0 items-center justify-center rounded-full",
        tone === "idle" && "bg-sky text-primary",
        tone === "done" && "bg-emerald-100 text-emerald-800",
        tone === "failed" && "bg-red-100 text-danger",
        (tone === "waiting" || tone === "review") &&
          "bg-amber-100 text-amber-900",
        tone === "running" && "text-primary",
        className,
      )}
    >
      {tone === "running" && percent != null ? (
        <svg
          viewBox="0 0 32 32"
          className="absolute inset-0 size-full -rotate-90 fill-none stroke-current"
          strokeWidth="3"
        >
          <circle cx="16" cy="16" r="14" opacity=".16" />
          <circle
            cx="16"
            cy="16"
            r="14"
            pathLength="100"
            strokeDasharray={`${percent} 100`}
            strokeLinecap="round"
            className="motion-safe:transition-[stroke-dasharray] motion-safe:duration-300"
          />
        </svg>
      ) : null}
      <Icon
        className={tone === "running" ? "size-3.5" : "size-4"}
        strokeWidth={2.2}
      />
    </span>
  );
}

"use client";

import { X } from "lucide-react";
import { createPortal } from "react-dom";

import {
  TaskActivityIcon,
  type TaskActivityTone,
} from "@/components/tasks/task-activity-icon";
import { useTaskProgress } from "@/components/tasks/use-task-progress";
import { useTranslations } from "@/hooks/use-i18n";
import { needsAttention } from "@/lib/tasks/task-presentation";
import { cn } from "@/lib/utils/cn";
import type { GlobalTaskItem } from "@/types/global-tasks";

export function TaskTrackingBar({
  task,
  onOpen,
  onUnpin,
}: {
  readonly task: GlobalTaskItem;
  readonly onOpen: () => void;
  readonly onUnpin: () => void;
}) {
  const t = useTranslations("common");
  const { percent, estimated } = useTaskProgress(task);
  const running = task.status === "RUNNING";
  const tone: TaskActivityTone = running
    ? "running"
    : task.status === "SUCCEEDED"
      ? "done"
      : task.status === "FAILED"
        ? "failed"
        : needsAttention(task.status)
          ? "review"
          : task.status === "STALE" || task.status === "CANCELLED"
            ? "idle"
            : "waiting";
  const subtitle = running
    ? task.stage_label_vi || task.title_vi
    : task.status_label_vi;
  const title = task.book_title || task.title_vi;
  const page = task.page_number
    ? t(
        "taskCenter.pageSeparator",
        { pageNumber: task.page_number },
        " • Trang {pageNumber}",
      )
    : "";

  return createPortal(
    <div
      className={cn(
        "fixed start-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-40 flex w-[min(22rem,calc(100vw-6.5rem))] items-center overflow-hidden rounded-2xl border border-border bg-white text-ink shadow-[0_8px_28px_rgb(22_65_60/0.18)]",
        task.actor_role === "admin"
          ? "lg:start-[16rem] lg:bottom-5"
          : "xl:start-5 xl:bottom-5",
      )}
      data-testid="tracked-ai-task"
    >
      <button
        aria-haspopup="dialog"
        className="flex min-h-14 min-w-0 flex-1 items-center gap-2.5 rounded-s-2xl py-2 ps-3 pe-1 text-start transition-colors hover:bg-sky/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        onClick={onOpen}
        title={`${title}${page} · ${task.title_vi} · ${subtitle}`}
        type="button"
      >
        <TaskActivityIcon percent={percent} tone={tone} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-extrabold">
            {title}
            {page}
          </span>
          <span
            aria-live="polite"
            className="block truncate text-xs font-semibold text-muted"
          >
            {subtitle}
          </span>
        </span>
        {running && percent !== null ? (
          <span className="shrink-0 text-sm font-extrabold text-primary tabular-nums">
            {estimated ? "≈" : ""}
            {Math.round(percent)}%
          </span>
        ) : null}
      </button>
      <button
        aria-label={t("taskCenter.unpin", undefined, "Bỏ ghim")}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-surface-subtle hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        onClick={onUnpin}
        type="button"
      >
        <X aria-hidden="true" className="size-4" />
      </button>
      {running && percent !== null ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-sky"
        >
          <span
            style={{ width: `${percent}%` }}
            className="block h-full rounded-e-full bg-primary motion-safe:transition-[width]"
          />
        </span>
      ) : null}
    </div>,
    document.body,
  );
}

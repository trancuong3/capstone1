"use client";

import { ChevronRight } from "lucide-react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useId, useState } from "react";

import {
  type AiTaskCenterContextValue,
  useOptionalAiTaskCenter,
} from "@/components/tasks/ai-task-center-provider";
import {
  TaskActivityIcon,
  type TaskActivityTone,
} from "@/components/tasks/task-activity-icon";
import { useTaskProgress } from "@/components/tasks/use-task-progress";
import { TaskTrackingBar } from "@/components/tasks/task-tracking-bar";
import { useTranslations } from "@/hooks/use-i18n";
import { buildTaskAlertKey } from "@/lib/tasks/task-alert-acknowledgment";
import { cn } from "@/lib/utils/cn";
import { taskActivity } from "@/lib/tasks/task-presentation";

export { TaskProgressView } from "@/components/tasks/task-progress-view";

const LazyGlobalTaskCenterDrawer = dynamic(
  () =>
    import("@/components/tasks/global-task-center-drawer").then(
      (mod) => mod.GlobalTaskCenterDrawer,
    ),
  { ssr: false },
);

export interface GlobalTaskCenterProps {
  readonly variant?:
    "header-pill" | "floating" | "sidebar" | "topbar" | "drawer-only";
  readonly hideOnPaths?: readonly string[];
  readonly className?: string;
}

function isChildReadingPath(pathname: string): boolean {
  return pathname === "/reading" || pathname.startsWith("/reading/");
}

function shouldHideOnPath(
  pathname: string,
  hideOnPaths: readonly string[],
): boolean {
  if (isChildReadingPath(pathname)) {
    return true;
  }
  return hideOnPaths.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function GlobalTaskCenter({
  variant = "header-pill",
  hideOnPaths = [],
  className,
}: GlobalTaskCenterProps) {
  const pathname = usePathname() ?? "/";
  const taskCenter = useOptionalAiTaskCenter();

  if (
    !taskCenter?.scopeKey ||
    !taskCenter.actorRole ||
    shouldHideOnPath(pathname, hideOnPaths)
  ) {
    return null;
  }

  return (
    <ScopedTaskCenter
      center={taskCenter}
      className={className}
      key={taskCenter.scopeKey}
      variant={variant}
    />
  );
}

function ScopedTaskCenter({
  center,
  className,
  variant,
}: GlobalTaskCenterProps & { readonly center: AiTaskCenterContextValue }) {
  // Keep only a composite ID in this account's mounted shell. The feed owns all book data.
  const [trackedKey, setTrackedKey] = useState<string | null>(null);
  const tracked = trackedKey
    ? center.tasks.find((task) => buildTaskAlertKey(task) === trackedKey)
    : undefined;
  return (
    <>
      {variant !== "drawer-only" ? (
        <TaskCenterTrigger
          center={center}
          className={className}
          variant={variant}
        />
      ) : null}
      {center.isOpen ? (
        <LazyGlobalTaskCenterDrawer tracked={tracked} onTrack={setTrackedKey} />
      ) : tracked ? (
        <TaskTrackingBar
          task={tracked}
          onOpen={center.openPanel}
          onUnpin={() => {
            setTrackedKey(null);
            document
              .querySelector<HTMLElement>(
                '[data-testid="global-task-center-trigger"], [data-ai-task-return]',
              )
              ?.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </>
  );
}

function TaskCenterTrigger({
  center,
  className,
  variant,
}: GlobalTaskCenterProps & { readonly center: AiTaskCenterContextValue }) {
  const t = useTranslations("common");
  const tNav = useTranslations("navigation");
  const descriptionId = useId();
  const {
    actorRole,
    unreadFailedCount,
    unreadWaitingReviewCount,
    unreadCompletedCount,
  } = center;
  const { lead, runningCount, waitingCount, workerQueueOnly } = taskActivity(
    center.tasks,
  );
  const progress = useTaskProgress(lead);
  const percent =
    progress.percent === null ? null : Math.round(progress.percent);
  const progressText = `${progress.estimated ? "≈" : ""}${percent ?? 0}`;
  const waitingText = workerQueueOnly
    ? t(
        "taskCenter.pillWaitingForWorker",
        { count: waitingCount },
        "Hàng chờ OCR ({count})",
      )
    : t(
        "taskCenter.pillPending",
        { count: waitingCount },
        "Đang chờ ({count})",
      );
  const failedText = unreadFailedCount
    ? t(
        "taskCenter.pillFailed",
        { count: unreadFailedCount },
        "Tác vụ lỗi ({count})",
      )
    : null;
  const reviewText = unreadWaitingReviewCount
    ? t(
        "taskCenter.pillWaitingReview",
        { count: unreadWaitingReviewCount },
        "Cần xác minh ({count})",
      )
    : null;
  const doneText = unreadCompletedCount
    ? tNav("accountMenu.taskStatusNewDone", { count: unreadCompletedCount })
    : null;

  const tone: TaskActivityTone = lead
    ? "running"
    : failedText
      ? "failed"
      : reviewText
        ? "review"
        : waitingCount
          ? "waiting"
          : doneText
            ? "done"
            : "idle";
  const pillText = lead
    ? t(
        "taskCenter.pillRunningWithPct",
        { count: runningCount, percent: progressText },
        "AI đang chạy ({count}) · {percent}%",
      )
    : (failedText ??
      reviewText ??
      (waitingCount ? waitingText : doneText) ??
      t("taskCenter.pillIdle", undefined, "Tác vụ AI"));
  const highlightCount =
    unreadFailedCount ||
    unreadWaitingReviewCount ||
    waitingCount ||
    unreadCompletedCount;
  const mixedWarning = Boolean(lead && (failedText || reviewText));
  const compact = variant === "header-pill" || variant === "topbar";
  const description = [
    pillText,
    lead?.title_vi,
    lead?.book_title,
    waitingCount && waitingText,
    failedText,
    reviewText,
    doneText,
  ]
    .filter((part, i, parts) => part && parts.indexOf(part) === i)
    .join(" · ");

  return (
    <>
      <button
        aria-controls="viread-global-task-center-panel"
        aria-describedby={descriptionId}
        aria-expanded={center.isOpen}
        aria-haspopup="dialog"
        aria-label={t(
          "taskCenter.openAria",
          undefined,
          "Mở trung tâm tác vụ AI",
        )}
        className={cn(
          "relative inline-flex items-center gap-2 border text-xs font-bold shadow-2xs transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
          variant === "sidebar" &&
            "min-h-12 w-full justify-between rounded-card px-2.5 py-2",
          compact &&
            "min-h-11 min-w-11 justify-center rounded-full px-2 sm:pe-3.5",
          variant === "floating" &&
            "fixed bottom-20 end-4 z-40 min-h-12 max-w-[calc(100vw-2rem)] justify-center rounded-full ps-2.5 pe-4 shadow-lg sm:text-sm xl:bottom-5 xl:end-5",
          tone === "failed"
            ? "border-red-200 bg-red-50 text-danger hover:bg-red-100"
            : tone === "waiting" || tone === "review"
              ? "border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100"
              : tone === "running"
                ? "border-primary/30 bg-sky text-primary-hover hover:bg-sky/70"
                : tone === "done"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                  : "border-border bg-white text-ink hover:border-primary/40 hover:bg-sky/40",
          className,
        )}
        data-portal={actorRole}
        data-testid="global-task-center-trigger"
        data-variant={variant}
        onClick={center.togglePanel}
        title={description}
        type="button"
      >
        <TaskActivityIcon percent={percent} tone={tone} />
        <span
          className={cn(
            "min-w-0 flex-1 text-start tabular-nums",
            compact && "sr-only sm:not-sr-only sm:whitespace-nowrap",
          )}
        >
          <span className="block leading-snug">{pillText}</span>
          {variant === "sidebar" && lead ? (
            <span className="mt-0.5 block truncate text-[11px] font-medium text-muted">
              {lead.book_title || lead.title_vi}
            </span>
          ) : null}
        </span>
        {compact && (lead || highlightCount > 0) ? (
          <span aria-hidden="true" className="tabular-nums sm:hidden">
            {lead ? `${progressText}%` : highlightCount}
          </span>
        ) : null}
        {mixedWarning && variant !== "sidebar" ? (
          <span
            aria-hidden="true"
            className="absolute -end-0.5 -top-0.5 size-3 rounded-full bg-danger ring-2 ring-white"
          />
        ) : null}
        {variant === "sidebar" ? (
          highlightCount > 0 ? (
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-bold tabular-nums",
                failedText
                  ? "bg-danger text-white"
                  : reviewText || waitingCount
                    ? "bg-amber-600 text-white"
                    : "bg-primary text-white",
              )}
              data-testid="global-task-center-sidebar-count"
            >
              {highlightCount}
            </span>
          ) : (
            <ChevronRight
              aria-hidden="true"
              className="size-4 shrink-0 text-muted viread-rtl-flip"
            />
          )
        ) : null}
      </button>
      <span hidden id={descriptionId}>
        {description}
      </span>
    </>
  );
}

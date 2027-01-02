"use client";

import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  Clock,
  FileCheck2,
  Image as ImageIcon,
  Layers3,
  Loader2,
  Pin,
  PinOff,
  RotateCcw,
  ScanText,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { useAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { TaskProgressView } from "@/components/tasks/task-progress-view";
import { useTranslations } from "@/hooks/use-i18n";
import { buildTaskAlertKey } from "@/lib/tasks/task-alert-acknowledgment";
import {
  needsAttention,
  taskBookHref,
  taskDuration,
  taskAttemptLabel,
  taskFailureMessage,
  taskRecoveryMessage,
  taskPageHref,
  taskResultHref,
} from "@/lib/tasks/task-presentation";
import { cn } from "@/lib/utils/cn";
import {
  ACTIVE_GLOBAL_TASK_STATUSES,
  type GlobalTaskItem,
} from "@/types/global-tasks";

function taskArtwork(task: GlobalTaskItem) {
  if (
    task.job_type.includes("ILLUSTRATION") ||
    task.job_type === "COVER_GENERATE" ||
    task.job_type === "STYLE_BIBLE"
  ) {
    return { Icon: ImageIcon, color: "bg-purple text-purple-ink" };
  }
  if (task.job_type === "BATCH_BOOK_IMPORT") {
    return { Icon: Layers3, color: "bg-desk text-[#225c84]" };
  }
  if (
    task.source === "admin_ai_workflow" ||
    task.source === "parent_submission"
  ) {
    return { Icon: ShieldCheck, color: "bg-book-orange/70 text-[#88401c]" };
  }
  return { Icon: ScanText, color: "bg-sky text-primary-hover" };
}

export function TaskDrawerCard({
  task,
  now,
  tracked,
  onTrack,
}: {
  readonly task: GlobalTaskItem;
  readonly now: number;
  readonly tracked: boolean;
  readonly onTrack: (key: string | null) => void;
}) {
  const t = useTranslations("common");
  const {
    actorRole,
    closePanel,
    markTaskAlertSeen,
    pendingActionJobIds,
    retryTask,
    cancelTask,
  } = useAiTaskCenter();
  const [actionError, setActionError] = useState<string | null>(null);
  if (!actorRole) return null;
  const busy = pendingActionJobIds.has(task.id);
  const { Icon, color } = taskArtwork(task);
  const running = task.status === "RUNNING";
  const active = ACTIVE_GLOBAL_TASK_STATUSES.has(task.status);
  const attention = needsAttention(task.status);
  const failed = task.status === "FAILED";
  const done = task.status === "SUCCEEDED";
  const elapsed = taskDuration(task, now, t);
  const resultHref = taskResultHref(task, actorRole);
  const pageHref = taskPageHref(task, actorRole);
  const targetHref =
    resultHref ??
    (attention && !task.can_retry
      ? (pageHref ?? taskBookHref(task, actorRole))
      : null);
  const StatusIcon = running
    ? Loader2
    : done
      ? CheckCircle2
      : task.status === "WAITING_FOR_REVIEW"
        ? FileCheck2
        : attention
          ? AlertCircle
          : active
            ? Clock
            : XCircle;
  const hasActions = task.can_cancel || task.can_retry || Boolean(targetHref);
  const attemptLabel = taskAttemptLabel(task, t);
  const showAttempt = Boolean(
    attemptLabel && (failed || task.can_retry || task.attempt_count > 1),
  );
  const failureMessage = taskFailureMessage(task, t);
  const recoveryMessage = taskRecoveryMessage(task, t);
  const pinLabel = tracked
    ? t("taskCenter.unpin", undefined, "Bỏ ghim")
    : t("taskCenter.pin", undefined, "Ghim theo dõi");
  const actionClass =
    "inline-flex min-h-12 items-center justify-center gap-1.5 rounded-control px-3 text-xs font-bold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50";

  async function performAction(action: "retry" | "cancel") {
    setActionError(null);
    try {
      await (action === "retry" ? retryTask(task.id) : cancelTask(task.id));
    } catch {
      setActionError(
        action === "retry"
          ? t(
              "taskCenter.retryError",
              undefined,
              "Không thể thử lại tác vụ lúc này.",
            )
          : t(
              "taskCenter.cancelError",
              undefined,
              "Không thể hủy tác vụ lúc này.",
            ),
      );
    }
  }

  return (
    <article
      aria-busy={busy}
      className={cn(
        "min-w-0 rounded-2xl border bg-white p-3.5 shadow-[0_2px_4px_rgb(35_62_64/0.03)] sm:p-4",
        tracked ? "border-primary ring-2 ring-primary/10" : "border-border/85",
      )}
      data-testid={`task-card-${task.id}`}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-xl",
            color,
          )}
        >
          <Icon aria-hidden="true" className="size-5" />
        </span>
        <div className="min-w-0 flex-1 wrap-anywhere">
          <h3 className="text-sm font-extrabold leading-snug text-ink">
            {task.title_vi}
          </h3>
          {task.book_title || task.page_number ? (
            <p className="mt-0.5 text-xs font-medium text-muted">
              {task.book_title ??
                t("taskCenter.defaultBookLabel", undefined, "Sách")}
              {task.page_number
                ? t(
                    "taskCenter.pageSeparator",
                    { pageNumber: task.page_number },
                    " • Trang {pageNumber}",
                  )
                : ""}
            </p>
          ) : null}
        </div>
        {active || tracked ? (
          <button
            aria-label={`${pinLabel} · ${task.title_vi}`}
            aria-pressed={tracked}
            title={pinLabel}
            className={cn(
              "-me-1 -mt-1 inline-flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary",
              tracked ? "bg-sky text-primary" : "text-muted",
            )}
            onClick={() => {
              onTrack(tracked ? null : buildTaskAlertKey(task));
              if (!tracked) closePanel();
            }}
            type="button"
          >
            {tracked ? (
              <PinOff aria-hidden="true" className="size-4" />
            ) : (
              <Pin aria-hidden="true" className="size-4" />
            )}
          </button>
        ) : null}
      </div>

      {active ||
      task.status === "PARTIAL_SUCCESS" ||
      (failed && (task.progress_pct ?? 0) > 0) ? (
        <TaskProgressView t={t} task={task} />
      ) : null}

      {failureMessage ? (
        <p
          className={cn(
            "mt-2.5 rounded-control px-3 py-2 text-xs font-medium wrap-anywhere",
            failed
              ? "bg-danger-surface/75 text-danger"
              : "bg-amber-50 text-amber-900",
          )}
        >
          {failureMessage}
        </p>
      ) : null}
      {recoveryMessage ? (
        <p className="mt-1.5 text-xs text-muted wrap-anywhere">
          {recoveryMessage}
        </p>
      ) : null}
      {actionError ? (
        <p className="mt-2 text-xs font-bold text-danger" role="alert">
          {actionError}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-28 flex-col items-start gap-1 text-xs">
          <span
            className={cn(
              "inline-flex min-w-0 items-center gap-1.5 font-bold wrap-anywhere",
              failed
                ? "text-danger"
                : attention || (active && !running)
                  ? "text-amber-800"
                  : running
                    ? "text-primary"
                    : done
                      ? "text-emerald-800"
                      : "text-muted",
            )}
          >
            <StatusIcon
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0",
                running && "motion-safe:animate-spin",
              )}
            />
            {task.status_label_vi}
          </span>

          {elapsed || showAttempt ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-medium text-muted tabular-nums">
              {elapsed ? (
                <span>
                  {running
                    ? t(
                        "taskCenter.elapsedRunning",
                        { elapsed },
                        "Đã chạy {elapsed}",
                      )
                    : elapsed}
                </span>
              ) : null}
              {showAttempt ? <span>{attemptLabel}</span> : null}
            </span>
          ) : null}
        </div>
        {hasActions ? (
          <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            {task.can_cancel ? (
              <button
                className={cn(
                  actionClass,
                  "border border-border text-muted hover:bg-surface-subtle hover:text-danger",
                )}
                disabled={busy}
                onClick={() => void performAction("cancel")}
                type="button"
              >
                <XCircle aria-hidden="true" className="size-4" />
                {t("actions.cancel", undefined, "Hủy")}
              </button>
            ) : null}
            {task.can_retry ? (
              <button
                className={cn(
                  actionClass,
                  "bg-sky text-primary-hover hover:bg-primary/20",
                )}
                disabled={busy}
                onClick={() => void performAction("retry")}
                type="button"
              >
                <RotateCcw
                  aria-hidden="true"
                  className={cn("size-4", busy && "motion-safe:animate-spin")}
                />
                {t("actions.retry", undefined, "Thử lại")}
              </button>
            ) : null}
            {targetHref ? (
              <Link
                className={cn(
                  actionClass,
                  attention
                    ? "bg-primary text-white hover:bg-primary-hover"
                    : "bg-sky text-primary-hover hover:bg-primary/20",
                )}
                href={targetHref}
                onClick={() => {
                  markTaskAlertSeen(task);
                  closePanel();
                }}
                prefetch={false}
              >
                {!resultHref ? (
                  <BookOpen aria-hidden="true" className="size-4" />
                ) : null}
                {resultHref
                  ? t("taskCenter.viewResultAction", undefined, "Xem kết quả")
                  : pageHref
                    ? t("taskCenter.openPageAction", undefined, "Mở trang")
                    : t("taskCenter.openBookAction", undefined, "Mở sách")}
                <ArrowUpRight
                  aria-hidden="true"
                  className="size-4 viread-rtl-flip"
                />
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}

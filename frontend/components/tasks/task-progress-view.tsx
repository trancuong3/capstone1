"use client";

import { Clock } from "lucide-react";

import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { useTaskProgress } from "@/components/tasks/use-task-progress";
import { useI18n } from "@/hooks/use-i18n";
import type { TranslateFn } from "@/lib/i18n/types";
import { taskFailedAdminReview } from "@/lib/tasks/task-presentation";
import {
  ACTIVE_GLOBAL_TASK_STATUSES,
  type GlobalTaskItem,
} from "@/types/global-tasks";

export function TaskProgressView({
  task,
  t,
}: {
  readonly task: GlobalTaskItem;
  readonly t: TranslateFn;
}) {
  const { percent, estimated, hasCounts } = useTaskProgress(task);
  const { t: translate } = useI18n();
  if (task.status === "CANCELLED" || task.status === "STALE") return null;
  // A completed processing attempt may still have a current page-review hold.
  // Show the explicit hold message on the task card, not a green 100% bar.
  if (
    task.source === "admin_ai_workflow" &&
    task.status === "WAITING_FOR_REVIEW" &&
    task.error_message_vi
  ) {
    return null;
  }
  if (
    task.job_type === "LOCAL_PAGE_SCAN" &&
    task.status === "WAITING_FOR_REVIEW"
  ) {
    return (
      <p className="mt-2.5 text-sm font-semibold text-amber-900">
        {translate("scanInstant.held")}
      </p>
    );
  }

  const waiting =
    ACTIVE_GLOBAL_TASK_STATUSES.has(task.status) && task.status !== "RUNNING";
  const label =
    task.stage_label_vi ||
    task.status_label_vi ||
    t("taskCenter.progressAria", { title: task.title_vi }, "Tiến độ {title}");

  if (waiting && !percent) {
    return (
      <div
        className="mt-2.5 flex items-start gap-2 rounded-control bg-amber-50 px-2.5 py-2 text-xs font-semibold text-amber-900"
        data-testid={`task-queued-offline-${task.id}`}
      >
        <Clock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">{label}</span>
      </div>
    );
  }
  if (percent === null) return null;

  // A failed safety task may retain completed spelling chunks; do not
  // present them as successful completion of the later review phase.
  const failedAdminReview = taskFailedAdminReview(task);
  const detail =
    hasCounts && !failedAdminReview
      ? `${task.progress_completed}/${task.progress_total}${task.progress_unit ? ` ${task.progress_unit}` : ""}`
      : undefined;
  const tone =
    task.status === "FAILED"
      ? "danger"
      : waiting || task.status === "PARTIAL_SUCCESS"
        ? "warning"
        : task.status === "SUCCEEDED" || task.status === "WAITING_FOR_REVIEW"
          ? "success"
          : "primary";

  return (
    <div data-testid={waiting ? `task-queued-offline-${task.id}` : undefined}>
      <AiProgressBar
        active={task.status === "RUNNING"}
        className="mt-2.5"
        detail={detail}
        estimated={estimated || failedAdminReview}
        label={label}
        percent={percent}
        size="sm"
        testId={`task-progress-${task.id}`}
        tone={tone}
      />
    </div>
  );
}

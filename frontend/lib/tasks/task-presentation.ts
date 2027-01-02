import type { TranslateFn } from "@/lib/i18n/types";
import {
  ACTIVE_GLOBAL_TASK_STATUSES,
  type GlobalTaskActorRole,
  type GlobalTaskItem,
  type GlobalTaskStatus,
} from "@/types/global-tasks";

export type TaskFilter = "all" | "attention" | "active" | "succeeded";

export function needsAttention(status: GlobalTaskStatus): boolean {
  return (
    status === "FAILED" ||
    status === "PARTIAL_SUCCESS" ||
    status === "WAITING_FOR_REVIEW"
  );
}

function taskPriority(task: GlobalTaskItem): number {
  if (needsAttention(task.status)) return 0;
  if (task.status === "RUNNING") return 1;
  if (ACTIVE_GLOBAL_TASK_STATUSES.has(task.status)) return 2;
  if (task.status === "SUCCEEDED") return 3;
  return 4;
}

/** Retain the feed order within each group, including ties during a poll. */
export function prioritizeTasks(
  tasks: readonly GlobalTaskItem[],
  tracked?: GlobalTaskItem,
) {
  const rank = (task: GlobalTaskItem) =>
    task === tracked ? -1 : taskPriority(task);
  return [...tasks].sort((a, b) => rank(a) - rank(b));
}

function searchText(value: string) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replaceAll("đ", "d")
    .trim();
}

export function searchTasks(
  tasks: readonly GlobalTaskItem[],
  query: string,
  t: TranslateFn,
) {
  const normalized = searchText(query);
  if (!normalized) return tasks;
  const terms = normalized.split(/\s+/u);
  return tasks.filter((task) => {
    const page =
      task.page_number === null
        ? ""
        : t(
            "taskCenter.pageSeparator",
            { pageNumber: task.page_number },
            " • Trang {pageNumber}",
          );
    const text = searchText(
      [
        task.title_vi,
        task.book_title,
        page,
        task.status_label_vi,
        task.stage_label_vi,
        task.job_type.replaceAll("_", " "),
      ].join(" "),
    );
    return terms.every((term) =>
      /^\d+$/.test(term)
        ? text.split(/\D+/u).includes(term)
        : text.includes(term),
    );
  });
}

export function taskMatchesFilter(task: GlobalTaskItem, filter: TaskFilter) {
  switch (filter) {
    case "all":
      return true;
    case "attention":
      return needsAttention(task.status);
    case "active":
      return ACTIVE_GLOBAL_TASK_STATUSES.has(task.status);
    case "succeeded":
      return task.status === "SUCCEEDED";
  }
}

// Report actual attempts separately from their current limit; historic attempts
// can legitimately exceed a revised retry budget.
export function taskAttemptLabel(
  task: GlobalTaskItem,
  t: TranslateFn,
): string | null {
  if (task.attempt_count <= 0) return null;
  if (task.max_attempts <= 0)
    return t(
      "taskCenter.attemptCountOnly",
      { attempt: task.attempt_count },
      "Đã thử {attempt} lần",
    );
  const values = {
    attempt: task.attempt_count,
    maxAttempts: task.max_attempts,
  };
  return task.attempt_count > task.max_attempts
    ? t(
        "taskCenter.attemptExceeded",
        values,
        "Đã thử {attempt} lần (giới hạn hiện tại: {maxAttempts})",
      )
    : t("taskCenter.attemptLabel", values, "Lần thử {attempt}/{maxAttempts}");
}

export function taskFailedAdminReview(task: GlobalTaskItem) {
  return task.source === "admin_ai_workflow" && task.status === "FAILED";
}

export function taskFailureMessage(
  task: GlobalTaskItem,
  t: TranslateFn,
): string | null {
  if (!taskFailedAdminReview(task)) return task.error_message_vi;
  // Never echo arbitrary provider text, even if its code is familiar.
  const code = task.error_code ?? "";
  if (
    (code.startsWith("PRINT_READER_") &&
      [
        "PRINT_READER_UNAVAILABLE",
        "PRINT_READER_DEPENDENCY_UNAVAILABLE",
        "PRINT_READER_INIT_FAILED",
        "PRINT_READER_RECOGNITION_FAILED",
        "PRINT_READER_BUSY",
      ].includes(code)) ||
    code === "PRINT_MODEL_UNAVAILABLE"
  )
    return t(
      "taskCenter.adminFailurePrint",
      undefined,
      "Bộ đọc chữ độc lập chưa hoàn tất kiểm tra. Trang chưa được duyệt.",
    );
  if (
    [
      "ALL_PROVIDERS_SKIPPED",
      "PROVIDER_QUOTA",
      "QUOTA_EXHAUSTED",
      "RATE_LIMIT",
    ].includes(code)
  )
    return t(
      "taskCenter.adminFailureQuota",
      undefined,
      "Hạn mức hoặc dịch vụ AI đang bị giới hạn. Trang chưa được duyệt.",
    );
  if (
    [
      "PROVIDER_TIMEOUT",
      "PROVIDER_UNAVAILABLE",
      "AI_UNAVAILABLE",
      "INVALID_AI_CONFIGURATION",
    ].includes(code)
  )
    return t(
      "taskCenter.adminFailureProvider",
      undefined,
      "Dịch vụ AI chưa trả được kết quả hợp lệ. Trang chưa được duyệt.",
    );
  if (
    [
      "INVALID_EVIDENCE",
      "INVALID_JSON",
      "MISSING_REQUIRED_FIELDS",
      "INVALID_OUTPUT_SCHEMA",
      "INCOMPLETE_TEXT_CHECK",
      "PAGE_IMAGE_UNAVAILABLE",
      "INVALID_WORKFLOW_STAGE",
      "PROVIDER_SAFETY_HOLD",
    ].includes(code)
  )
    return t(
      "taskCenter.adminFailureEvidence",
      undefined,
      "Chưa có đủ bằng chứng kiểm tra. Trang chưa được duyệt.",
    );
  return t(
    "taskCenter.adminFailureUnknown",
    undefined,
    "Máy chủ chưa cung cấp nguyên nhân cụ thể. Trang chưa được duyệt.",
  );
}

export function taskRecoveryMessage(
  task: GlobalTaskItem,
  t: TranslateFn,
): string | null {
  if (!taskFailedAdminReview(task)) return null;
  if (task.can_retry)
    return t(
      "taskCenter.adminRecoveryRetry",
      undefined,
      "Kiểm tra bước lỗi rồi thử lại. Không duyệt trang khi kiểm tra an toàn chưa hoàn tất.",
    );
  if (task.max_attempts > 0 && task.attempt_count >= task.max_attempts)
    return t(
      "taskCenter.adminRecoveryExhausted",
      undefined,
      "Đã đến giới hạn thử hiện tại. Kiểm tra worker, dịch vụ AI và hạn mức; mở bản nháp để xem bước lỗi. Chỉ duyệt khi kiểm tra an toàn hoàn tất.",
    );
  return t(
    "taskCenter.adminRecoveryReview",
    undefined,
    "Kiểm tra worker, dịch vụ AI và hạn mức; mở bản nháp để xác định bước lỗi. Chỉ duyệt khi kiểm tra an toàn hoàn tất.",
  );
}

export function taskProgressData(task: GlobalTaskItem) {
  const hasCounts =
    task.progress_completed !== null &&
    task.progress_total !== null &&
    task.progress_total > 0;
  const percent =
    typeof task.progress_pct === "number" && Number.isFinite(task.progress_pct)
      ? task.progress_pct
      : hasCounts
        ? (task.progress_completed / task.progress_total) * 100
        : null;
  const estimated =
    percent === null ||
    task.progress_mode === "staged" ||
    (!task.progress_mode && task.is_indeterminate && !hasCounts);
  return { hasCounts, percent, estimated };
}

/** Only processing jobs can lead the progress meter. Never average unrelated jobs. */
export function taskActivity(tasks: readonly GlobalTaskItem[]) {
  const running = tasks.filter((task) => task.status === "RUNNING");
  const waiting = tasks.filter(
    (task) =>
      task.status !== "RUNNING" && ACTIVE_GLOBAL_TASK_STATUSES.has(task.status),
  );
  const lead =
    running.find((task) => !taskProgressData(task).estimated) ?? running[0];
  return {
    lead,
    runningCount: running.length,
    waitingCount: waiting.length,
    workerQueueOnly:
      waiting.length > 0 &&
      waiting.every((task) => task.status === "WAITING_FOR_WORKER"),
  };
}

export function taskBookHref(task: GlobalTaskItem, role: GlobalTaskActorRole) {
  if (!task.book_id) return null;
  const bookId = encodeURIComponent(task.book_id);
  return role === "admin" ? `/admin/books/${bookId}` : `/my-books/${bookId}`;
}

export function taskPageHref(task: GlobalTaskItem, role: GlobalTaskActorRole) {
  const bookHref = taskBookHref(task, role);
  if (!bookHref) return null;
  if (task.book_page_id) {
    const pageId = encodeURIComponent(task.book_page_id);
    return role === "admin"
      ? `${bookHref}/pages/${pageId}`
      : `${bookHref}?task=page-${pageId}`;
  }
  // Family submissions have their own ID before a page has been added to the book.
  return role === "parent" && task.source === "parent_submission"
    ? `${bookHref}?task=submission-${encodeURIComponent(task.id)}`
    : null;
}

export function taskResultHref(
  task: GlobalTaskItem,
  role: GlobalTaskActorRole,
) {
  if (
    task.status !== "SUCCEEDED" &&
    task.status !== "PARTIAL_SUCCESS" &&
    task.status !== "WAITING_FOR_REVIEW"
  )
    return null;
  const href = task.result_href;
  if (
    !href ||
    !href.startsWith("/") ||
    href.startsWith("//") ||
    /[\\\u0000-\u001f]/u.test(href)
  )
    return null;
  const url = new URL(href, "https://viread.invalid");
  const path = url.pathname;
  const adminPath = path === "/admin" || path.startsWith("/admin/");
  if (adminPath !== (role === "admin")) return null;
  if (
    role === "parent" &&
    task.job_type === "LOCAL_PAGE_SCAN" &&
    path === "/book-scanner"
  ) {
    return "/studio/tasks?scanId=" + encodeURIComponent(task.id);
  }
  if (role === "parent" && task.book_id) {
    // The feed still returns a bookId query on the list route, which ignores it.
    const legacy =
      path === "/my-books" && url.searchParams.get("bookId") === task.book_id;
    const book = taskBookHref(task, role);
    if (legacy || href === book) return taskPageHref(task, role) ?? book;
  }
  return href;
}

export function taskDuration(
  task: GlobalTaskItem,
  nowMs: number,
  t: TranslateFn,
): string {
  const start = Date.parse(task.started_at ?? task.created_at);
  const end = ACTIVE_GLOBAL_TASK_STATUSES.has(task.status)
    ? nowMs
    : Date.parse(task.completed_at ?? task.updated_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return "";
  const elapsedSec = Math.floor((end - start) / 1000);
  if (elapsedSec < 60) {
    return t(
      "taskCenter.elapsedSeconds",
      { seconds: elapsedSec },
      "{seconds} giây",
    );
  }
  const minutes = Math.floor(elapsedSec / 60);
  const seconds = elapsedSec % 60;
  if (minutes < 60) {
    return seconds > 0
      ? t(
          "taskCenter.elapsedMinutesSeconds",
          { minutes, seconds },
          "{minutes} phút {seconds} giây",
        )
      : t("taskCenter.elapsedMinutes", { minutes }, "{minutes} phút");
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0
    ? t(
        "taskCenter.elapsedHoursMinutes",
        { hours, minutes: remMinutes },
        "{hours} giờ {minutes} phút",
      )
    : t("taskCenter.elapsedHours", { hours }, "{hours} giờ");
}

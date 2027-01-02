"use client";

import {
  Clock3,
  ExternalLink,
  Loader2,
  RefreshCw,
  UploadCloud,
} from "lucide-react";
import Link from "next/link";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import { AdminBadge } from "@/components/admin/admin-ui";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button } from "@/components/common/button";
import { OcrServiceStatusBanner } from "@/components/common/ocr-service-status-banner";
import { StatusMessage } from "@/components/common/status-message";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { TaskProgressView } from "@/components/tasks/global-task-center";
import { useAdminServices } from "@/hooks/use-admin-services";
import { useAdminBookOcrDiscovery } from "@/hooks/use-admin-book-ocr-discovery";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useTranslations } from "@/hooks/use-i18n";
import {
  useOcrWorkerStatus,
  type UseOcrWorkerStatusResult,
} from "@/hooks/use-ocr-worker-status";
import {
  adminBookUploadTaskKey,
  canRecoverAdminBookUploadTasks,
  emptyAdminBookUploadSession,
  getAdminBookUploadSession,
  hasRetryableAdminBookUploads,
  reconcileAdminBookUploadJobs,
  reconcileAdminBookUploadTaskFeed,
  rehydrateAdminBookUploadTasks,
  retryAdminBookUpload,
  runAdminBookUpload,
  subscribeAdminBookUploadSession,
} from "@/lib/admin/admin-book-upload-session";
import type { AdminOcrJobDTO } from "@/lib/api/admin-page-service";
import {
  getApiActorGeneration,
  getApiActorSignal,
  registerCacheResetListener,
} from "@/lib/api/read-cache";
import { STUDIO_TASKS_CHANGED_EVENT } from "@/lib/api/global-tasks-service";
import type { TranslateFn } from "@/lib/i18n/types";
import type {
  AdminPageUploadInputUI,
  AdminPageUploadProgressUI,
  AdminUploadMimeType,
} from "@/types/admin";

interface AdminPageUploaderProps {
  bookId: string;
  ocrJobs?: readonly AdminOcrJobDTO[];
  collapsed?: boolean;
  onUploaded: () => void;
  ocrWorkerStatus?: UseOcrWorkerStatusResult;
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 6000;

const ACCEPTED_UPLOAD_ACCEPT =
  ".jpg,.jpeg,.png,.webp,.bmp,.tif,.tiff,.pdf,.docx,image/jpeg,image/png,image/webp,image/bmp,image/tiff,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const STANDARD_IMAGE_EXTENSIONS: Record<
  string,
  "image/jpeg" | "image/png" | "image/webp"
> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const DOCUMENT_EXTENSIONS: Record<
  string,
  { mime: AdminUploadMimeType; maxBytes: number; label: string }
> = {
  ".bmp": { mime: "image/bmp", maxBytes: MAX_IMAGE_BYTES, label: "BMP" },
  ".tif": { mime: "image/tiff", maxBytes: MAX_DOCUMENT_BYTES, label: "TIFF" },
  ".tiff": { mime: "image/tiff", maxBytes: MAX_DOCUMENT_BYTES, label: "TIFF" },
  ".pdf": {
    mime: "application/pdf",
    maxBytes: MAX_DOCUMENT_BYTES,
    label: "PDF",
  },
  ".docx": {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    maxBytes: MAX_DOCUMENT_BYTES,
    label: "DOCX",
  },
};

const GENERIC_MIMES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
]);

function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
}

function classifyUploadFile(
  file: File,
  t: TranslateFn,
):
  | {
      kind: "image";
      mime: "image/jpeg" | "image/png" | "image/webp";
      maxBytes: number;
    }
  | {
      kind: "document";
      mime: AdminUploadMimeType;
      maxBytes: number;
      label: string;
    }
  | { kind: "invalid"; error: string } {
  const ext = fileExtension(file.name);
  const rawMime = (file.type || "").split(";", 1)[0].trim().toLowerCase();

  if (ext === ".docm") {
    return {
      kind: "invalid",
      error: t("books.uploader.errors.docm"),
    };
  }
  if (ext === ".doc") {
    return {
      kind: "invalid",
      error: t("books.uploader.errors.docLegacy"),
    };
  }

  const stdMime = STANDARD_IMAGE_EXTENSIONS[ext];
  if (stdMime) {
    if (
      !GENERIC_MIMES.has(rawMime) &&
      rawMime !== stdMime &&
      rawMime !== "image/jpg"
    ) {
      return {
        kind: "invalid",
        error: t("books.uploader.errors.mimeMismatch"),
      };
    }
    return { kind: "image", mime: stdMime, maxBytes: MAX_IMAGE_BYTES };
  }

  const docSpec = DOCUMENT_EXTENSIONS[ext];
  if (docSpec) {
    const allowedMimes =
      ext === ".bmp"
        ? new Set(["image/bmp", "image/x-ms-bmp", "image/x-bmp"])
        : ext === ".tif" || ext === ".tiff"
          ? new Set(["image/tiff", "image/x-tiff"])
          : ext === ".pdf"
            ? new Set(["application/pdf", "application/x-pdf"])
            : new Set([
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              ]);
    if (!GENERIC_MIMES.has(rawMime) && !allowedMimes.has(rawMime)) {
      return {
        kind: "invalid",
        error: t("books.uploader.errors.mimeMismatch"),
      };
    }
    return {
      kind: "document",
      mime: docSpec.mime,
      maxBytes: docSpec.maxBytes,
      label: docSpec.label,
    };
  }

  return {
    kind: "invalid",
    error: t("books.uploader.errors.unsupportedType"),
  };
}

function UploadFileProgressItem({
  item,
  t,
}: {
  item: AdminPageUploadProgressUI;
  t: TranslateFn;
}) {
  const tCommon = useTranslations("common");
  const isQueuedOffline =
    item.status === "QUEUED_OFFLINE" || item.queued_offline === true;
  const isHandedOff =
    item.status === "QUEUED" && Boolean(item.ocr_job_ids?.length);
  const isCompleted =
    !isQueuedOffline &&
    item.status === "PROCESSING" &&
    item.progress_percent >= 100;
  const isFailed = item.status === "FAILED";
  const isActive =
    !isCompleted && !isFailed && !isQueuedOffline && !isHandedOff;

  const stages = useMemo(
    () => [
      { atPct: 0, label: tCommon("aiProgress.preparing") },
      { atPct: 18, label: tCommon("aiProgress.uploading") },
      { atPct: 45, label: tCommon("aiProgress.ocrExtracting") },
      { atPct: 85, label: tCommon("aiProgress.finalizing") },
    ],
    [tCommon],
  );

  const realPct = isCompleted
    ? 100
    : isFailed || isQueuedOffline
      ? item.progress_percent
      : item.progress_percent > 0
        ? item.progress_percent
        : item.status === "UPLOADING"
          ? 14
          : 8;

  const progress = useAiProgress({
    active: isActive,
    realPercent: realPct,
    progressMode:
      isCompleted || isFailed || isQueuedOffline ? "measured" : "staged",
    stages,
    expectedDurationMs: 14_000,
    completed: isCompleted,
    failed: isFailed,
  });

  const barTone = isFailed
    ? "danger"
    : isQueuedOffline
      ? "warning"
      : isCompleted
        ? "success"
        : "primary";
  const barLabel = isQueuedOffline
    ? tCommon("aiProgress.waitingWorker")
    : isCompleted
      ? tCommon("aiProgress.completed")
      : (progress.stageLabel ??
        (item.status === "UPLOADING"
          ? tCommon("aiProgress.uploading")
          : tCommon("aiProgress.preparing")));

  return (
    <div className="space-y-2 rounded-lg border border-border bg-surface-subtle/50 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 break-all text-xs font-semibold text-ink">
          {item.file_name ?? item.client_id}
        </span>
        <AdminBadge
          icon={
            isQueuedOffline ? (
              <Clock3 aria-hidden="true" className="size-3.5 shrink-0" />
            ) : undefined
          }
          tone={
            item.status === "FAILED"
              ? "danger"
              : isQueuedOffline
                ? "warning"
                : item.status === "UPLOADING"
                  ? "info"
                  : item.status === "QUEUED"
                    ? "neutral"
                    : "success"
          }
        >
          {item.status === "FAILED"
            ? t("books.uploader.statusFailed")
            : isQueuedOffline
              ? t(
                  "books.uploader.statusQueuedOffline",
                  undefined,
                  "Đã đưa vào hàng chờ OCR",
                )
              : item.status === "UPLOADING"
                ? t("books.uploader.statusUploading")
                : item.status === "QUEUED"
                  ? t("books.uploader.statusPending")
                  : (item.summary_message ??
                    t("books.uploader.statusSavedFallback"))}
        </AdminBadge>
      </div>
      {!isQueuedOffline && !isHandedOff && !isFailed ? (
        <AiProgressBar
          active={isActive}
          elapsedSeconds={isActive ? progress.elapsedSeconds : undefined}
          label={barLabel}
          percent={isFailed ? item.progress_percent : progress.percent}
          size="compact"
          tone={barTone}
        />
      ) : null}
      {(isQueuedOffline || isHandedOff) && item.summary_message ? (
        <span className="block text-xs text-amber-900">
          {item.summary_message}
        </span>
      ) : null}
      {item.status === "FAILED" && item.error_message ? (
        <span className="block text-xs text-danger">{item.error_message}</span>
      ) : null}
    </div>
  );
}

// Điều phối tải ảnh hoặc tài liệu vào cuốn đang quản trị và hiển thị tiến trình xử lý theo từng
// tệp.
export function AdminPageUploader(props: AdminPageUploaderProps) {
  const actorId = useOptionalAiTaskCenter()?.actorId ?? null;
  const login = useSyncExternalStore(
    registerCacheResetListener,
    getApiActorGeneration,
    () => 0,
  );
  // A file selection belongs to this book and this login. Accepted uploads
  // survive navigation in the separate, account-scoped session store.
  return (
    <AdminBookUploadForm
      {...props}
      actorId={actorId}
      key={`${login}:${actorId}:${props.bookId}`}
    />
  );
}

function AdminBookUploadForm({
  actorId,
  bookId,
  collapsed = false,
  onUploaded,
  ocrJobs,
  ocrWorkerStatus,
}: AdminPageUploaderProps & { actorId: string | null }) {
  const { pages } = useAdminServices();
  const taskCenter = useOptionalAiTaskCenter();
  const [preparing, setPreparing] = useState(false);
  const validating = useRef(false);
  const t = useTranslations("admin");
  const tCommon = useTranslations("common");
  const [files, setFiles] = useState<File[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const session = useSyncExternalStore(
    (onChange) => subscribeAdminBookUploadSession(bookId, onChange, actorId),
    () => getAdminBookUploadSession(bookId, actorId),
    () => emptyAdminBookUploadSession,
  );
  const discovery = useAdminBookOcrDiscovery(bookId, actorId);
  const lastCompletedRunIdRef = useRef(0);
  const lastServerSettlementRef = useRef(session.serverSettlementVersion);

  useEffect(() => {
    if (!session.busy && ocrJobs?.length) {
      reconcileAdminBookUploadJobs(bookId, ocrJobs, actorId);
    }
  }, [actorId, bookId, ocrJobs, session.busy, session.completedRunId]);

  // Reuse the canonical actor-scoped live task feed, instead of holding a
  // one-time snapshot after route entry or doubling every global poll.
  const liveFeed =
    taskCenter?.actorRole === "admin" &&
    taskCenter.actorId === actorId &&
    taskCenter.hasLoadedFeed &&
    !taskCenter.errorMessage
      ? taskCenter.tasks
      : null;
  useEffect(() => {
    // Restore the opaque receipt immediately on F5, without waiting for a
    // network response. Show unknown status rather than a made-up percentage.
    if (liveFeed) reconcileAdminBookUploadTaskFeed(bookId, liveFeed, actorId);
    else reconcileAdminBookUploadTaskFeed(bookId, [], actorId, false);
  }, [actorId, bookId, liveFeed]);

  const hasLiveFeed = liveFeed !== null;
  const needsRecovery = !hasLiveFeed || canRecoverAdminBookUploadTasks(session);
  // A limited feed can omit known IDs; verify those receipts independently.
  // Without the task center (e.g. first mount) keep polling durably accepted
  // work. Coalesce overlapping events and pause while the document is hidden.
  useEffect(() => {
    if (!needsRecovery) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let pending = false;
    const visible = () => document.visibilityState !== "hidden";
    const clearTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const schedule = (delay: number) => {
      clearTimer();
      if (disposed || !visible()) return;
      timer = setTimeout(syncServerTasks, delay);
    };
    function syncServerTasks() {
      if (disposed || !visible()) return;
      clearTimer();
      if (controller) {
        pending = true;
        return;
      }
      controller = new AbortController();
      void rehydrateAdminBookUploadTasks(bookId, {
        actorId,
        signal: controller.signal,
        exactOnly: hasLiveFeed,
      }).finally(() => {
        controller = null;
        if (disposed) return;
        const current = getAdminBookUploadSession(bookId, actorId);
        const recoverable = canRecoverAdminBookUploadTasks(current);
        const knownRunning = current.serverTasks.some(
          (task) =>
            !current.unverifiedServerTaskKeys.includes(
              adminBookUploadTaskKey(task),
            ),
        );
        if (pending) {
          pending = false;
          schedule(250);
        } else if (recoverable || (!hasLiveFeed && knownRunning)) {
          const offline =
            current.serverTasks.length > 0 &&
            current.serverTasks.every(
              (task) => task.status === "WAITING_FOR_WORKER",
            );
          schedule(offline ? 12_000 : 4_000);
        }
      });
    }
    const onVisibility = () => {
      if (visible()) syncServerTasks();
      else clearTimer();
    };

    syncServerTasks();
    window.addEventListener(STUDIO_TASKS_CHANGED_EVENT, syncServerTasks);
    window.addEventListener("viread:android-resume", syncServerTasks);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      clearTimer();
      controller?.abort();
      window.removeEventListener(STUDIO_TASKS_CHANGED_EVENT, syncServerTasks);
      window.removeEventListener("viread:android-resume", syncServerTasks);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [actorId, bookId, hasLiveFeed, needsRecovery]);

  const shouldRender =
    !collapsed ||
    preparing ||
    session.busy ||
    session.interruptedUpload ||
    session.progress.length > 0 ||
    session.serverReceipts.length > 0;

  const ownWorkerStatus = useOcrWorkerStatus({
    enabled: !ocrWorkerStatus && shouldRender,
  });
  const workerStatusState = ocrWorkerStatus ?? ownWorkerStatus;

  useEffect(() => {
    const uploadFinished =
      session.completedRunId > lastCompletedRunIdRef.current && !session.busy;
    const serverSettled =
      session.serverSettlementVersion > lastServerSettlementRef.current;
    if (uploadFinished) lastCompletedRunIdRef.current = session.completedRunId;
    if (serverSettled)
      lastServerSettlementRef.current = session.serverSettlementVersion;
    // Only a terminal observation of a known receipt can signal settlement.
    // Omission from a limited feed or a failed request is never completion.
    if (uploadFinished || serverSettled) onUploaded();
  }, [
    onUploaded,
    session.busy,
    session.completedRunId,
    session.serverSettlementVersion,
  ]);

  const discoveryNotice =
    actorId && discovery.status !== "complete" ? (
      <StatusMessage
        compact
        data-testid="book-ocr-discovery-status"
        tone={discovery.status === "loading" ? "info" : "warning"}
      >
        {t(
          discovery.status === "loading"
            ? "books.uploader.discoveryLoading"
            : "books.uploader.discoveryIncomplete",
        )}
        {discovery.status !== "loading" ? (
          <Button
            className="mt-2"
            onClick={discovery.continueDiscovery}
            size="admin"
            type="button"
            variant="secondary"
          >
            {discovery.status === "partial"
              ? t("books.uploader.discoveryMore")
              : tCommon("actions.retry")}
          </Button>
        ) : null}
      </StatusMessage>
    ) : null;

  if (!shouldRender) {
    return discovery.status === "loading" ? null : discoveryNotice;
  }

  // Chuẩn hóa lựa chọn tệp và thông tin trang trước khi chuyển yêu cầu sang phiên tải lên.
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (validating.current || session.busy) return;
    setFormError(null);
    if (!files.length) {
      setFormError(t("books.uploader.errors.noFilesSelected"));
      return;
    }
    const form = event.currentTarget;
    const login = getApiActorSignal();
    validating.current = true;
    setPreparing(true);
    try {
      await prepareAndSubmit(form, login);
    } finally {
      validating.current = false;
      setPreparing(false);
    }
  }

  async function prepareAndSubmit(form: HTMLFormElement, login: AbortSignal) {
    const entries: AdminPageUploadInputUI[] = [];
    const localFailures: AdminPageUploadProgressUI[] = [];
    for (const [index, file] of files.entries()) {
      if (login.aborted || !form.isConnected) return;
      const clientId = `${index}-${file.name}-${file.size}`;
      const classified = classifyUploadFile(file, t);
      if (classified.kind === "invalid") {
        localFailures.push({
          client_id: clientId,
          file_name: file.name,
          progress_percent: 0,
          status: "FAILED",
          error_message: classified.error,
        });
        continue;
      }
      if (file.size <= 0 || file.size > classified.maxBytes) {
        const limitMb = Math.round(classified.maxBytes / (1024 * 1024));
        localFailures.push({
          client_id: clientId,
          file_name: file.name,
          progress_percent: 0,
          status: "FAILED",
          error_message:
            file.size <= 0
              ? t("books.uploader.errors.emptyFile")
              : t("books.uploader.errors.sizeExceeded", { limitMb }),
        });
        continue;
      }
      if (classified.kind === "document") {
        entries.push({
          client_id: clientId,
          file_name: file.name,
          mime_type: classified.mime,
          size_bytes: file.size,
          upload_kind: "document",
          file,
        });
        continue;
      }
      try {
        const bitmap = await createImageBitmap(file);
        const width = bitmap.width;
        const height = bitmap.height;
        bitmap.close();
        if (
          width <= 0 ||
          height <= 0 ||
          width > MAX_IMAGE_DIMENSION ||
          height > MAX_IMAGE_DIMENSION
        ) {
          localFailures.push({
            client_id: clientId,
            file_name: file.name,
            progress_percent: 0,
            status: "FAILED",
            error_message: t("books.uploader.errors.imageDimensions"),
          });
          continue;
        }
        entries.push({
          client_id: clientId,
          file_name: file.name,
          mime_type: classified.mime,
          size_bytes: file.size,
          width,
          height,
          upload_kind: "image",
          file,
        });
      } catch {
        localFailures.push({
          client_id: clientId,
          file_name: file.name,
          progress_percent: 0,
          status: "FAILED",
          error_message: t("books.uploader.errors.imageUnreadable"),
        });
      }
    }
    if (login.aborted || !form.isConnected) return;
    const initialProgress: AdminPageUploadProgressUI[] = [
      ...localFailures,
      ...entries.map((entry) => ({
        client_id: entry.client_id,
        file_name: entry.file_name,
        progress_percent: 0,
        status: "QUEUED" as const,
      })),
    ];
    if (entries.length === 0) {
      setFormError(
        localFailures.length === 1 && localFailures[0].error_message
          ? localFailures[0].error_message
          : t("books.uploader.errors.noValidFiles"),
      );
      return;
    }
    if (localFailures.length > 0) {
      setFormError(t("books.uploader.errors.someInvalidFiles"));
    }
    setFiles([]);
    form.reset();
    void runAdminBookUpload(bookId, pages, entries, initialProgress, actorId);
  }

  return (
    <section
      aria-labelledby="upload-title"
      className="space-y-3 rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5"
    >
      <div className="space-y-1">
        <h2
          className="flex items-center gap-2 text-base font-extrabold text-ink"
          id="upload-title"
        >
          <UploadCloud
            aria-hidden="true"
            className="size-4 shrink-0 text-primary"
          />
          {t("books.uploader.heading")}
        </h2>
        <p className="text-xs leading-relaxed text-muted">
          {t("books.uploader.instructions")}
        </p>
      </div>

      {!ocrWorkerStatus ? (
        <OcrServiceStatusBanner
          body={
            workerStatusState.status === "unreachable"
              ? t(
                  "books.uploader.workerUnreachableBody",
                  undefined,
                  "Hệ thống đang khởi động hoặc mạng chậm. Bạn vẫn có thể bấm Kiểm tra lại hoặc tải lên để xếp hàng xử lý.",
                )
              : t(
                  "books.uploader.workerOfflineBody",
                  undefined,
                  "Bạn vẫn có thể tải ảnh hoặc PDF/DOCX ngay bây giờ: hệ thống sẽ xếp hàng an toàn và tự động chạy OCR khi dịch vụ xử lý OCR hoạt động.",
                )
          }
          isChecking={workerStatusState.isChecking}
          justRecovered={workerStatusState.justRecovered}
          onDismissRecovered={workerStatusState.dismissRecoveredNotice}
          onRecheck={() => void workerStatusState.recheckNow()}
          queuedCount={workerStatusState.queueDepth}
          recheckLabel={t(
            "books.uploader.recheckWorkerBtn",
            undefined,
            "Kiểm tra lại kết nối OCR",
          )}
          status={workerStatusState.status}
          title={
            workerStatusState.status === "unreachable"
              ? t(
                  "books.uploader.workerUnreachableTitle",
                  undefined,
                  "Chưa kiểm tra được trạng thái dịch vụ OCR",
                )
              : t(
                  "books.uploader.workerOfflineTitle",
                  undefined,
                  "Dịch vụ xử lý OCR hiện đang ngoại tuyến",
                )
          }
          variant="admin"
        />
      ) : null}

      {discoveryNotice}

      {formError || session.error ? (
        <StatusMessage tone="error">{formError ?? session.error}</StatusMessage>
      ) : null}

      <form className="space-y-3" onSubmit={submit}>
        <label className="flex min-h-24 cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-border bg-surface-subtle/60 px-4 py-4 text-center transition-colors hover:border-primary/50 hover:bg-sky/20">
          <UploadCloud
            aria-hidden="true"
            className="mb-1.5 size-6 text-primary"
          />
          <span className="text-sm font-bold text-ink">
            {t("books.uploader.selectFilesLabel")}
          </span>
          <span className="mt-1 text-xs text-muted">
            {files.length
              ? t("books.uploader.filesSelected", { count: files.length })
              : t("books.uploader.noFilesHint")}
          </span>
          <input
            accept={ACCEPTED_UPLOAD_ACCEPT}
            className="sr-only"
            id="page-images"
            disabled={preparing}
            multiple
            onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
            type="file"
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted">
            {t("books.uploader.orderingNote")}
          </p>
          <Button
            disabled={session.busy || preparing}
            isLoading={session.busy || preparing}
            size="admin"
            type="submit"
            variant="primary"
          >
            <UploadCloud aria-hidden="true" className="size-4 shrink-0" />
            {workerStatusState.status === "unavailable"
              ? t(
                  "books.uploader.submitOffline",
                  undefined,
                  "Tải lên & đưa vào hàng chờ OCR",
                )
              : t("books.uploader.submit")}
          </Button>
        </div>
      </form>

      {session.interruptedUpload ? (
        <StatusMessage tone="warning" title={tCommon("states.unavailable")}>
          {t(
            "books.uploader.interruptedUploadNotice",
            undefined,
            "Một lượt tải trước chưa được xác nhận. Kiểm tra danh sách trang và tác vụ trước khi chọn lại tệp; ViRead không tự gửi lại ảnh hoặc tài liệu.",
          )}
        </StatusMessage>
      ) : null}
      {session.serverReceipts.length > 0 ? (
        <div
          className="space-y-2 rounded-xl border border-primary/25 bg-white p-3.5"
          data-testid="rehydrated-server-tasks"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="inline-flex items-center gap-1.5 text-sm font-bold text-primary-hover">
              {session.serverTasks.some(
                (task) =>
                  !session.unverifiedServerTaskKeys.includes(
                    adminBookUploadTaskKey(task),
                  ),
              ) ? (
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              ) : (
                <Clock3 aria-hidden="true" className="size-4" />
              )}
              {tCommon("taskCenter.resultCount", {
                count: session.serverReceipts.length,
              })}
            </p>
            <Link
              className="inline-flex min-h-11 items-center gap-1 rounded-control px-2.5 text-xs font-bold text-primary underline hover:bg-sky/50 focus-visible:outline-3 focus-visible:outline-primary"
              href="/admin/tasks"
            >
              Mở trung tâm tác vụ
              <ExternalLink aria-hidden="true" className="size-3.5" />
            </Link>
          </div>
          {session.unverifiedServerTaskKeys.length > 0 ? (
            <StatusMessage tone="warning" title={tCommon("states.unavailable")}>
              {tCommon("taskCenter.staleFeedNotice")}
            </StatusMessage>
          ) : null}
          <div className="grid gap-2">
            {session.serverTasks.map((task) => (
              <div
                className="space-y-2 rounded-lg border border-border bg-surface-subtle/50 px-3 py-2.5 text-xs"
                key={`${task.source}-${task.id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold text-ink">
                      {task.title_vi}
                    </p>
                    <p className="text-muted">
                      {task.stage_label_vi}
                      {task.page_number ? ` · Trang ${task.page_number}` : ""}
                    </p>
                  </div>
                  {session.unverifiedServerTaskKeys.includes(
                    adminBookUploadTaskKey(task),
                  ) ? (
                    <AdminBadge tone="warning">
                      {tCommon("states.unavailable")}
                    </AdminBadge>
                  ) : (
                    <AdminBadge tone="info">{task.status_label_vi}</AdminBadge>
                  )}
                </div>
                {!session.unverifiedServerTaskKeys.includes(
                  adminBookUploadTaskKey(task),
                ) ? (
                  <TaskProgressView t={tCommon} task={task} />
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {session.progress.length ? (
        <div className="space-y-2" aria-live="polite">
          {session.progress.map((item) => (
            <UploadFileProgressItem item={item} key={item.client_id} t={t} />
          ))}
        </div>
      ) : null}

      {hasRetryableAdminBookUploads(bookId, actorId) ? (
        <Button
          disabled={session.busy || preparing}
          isLoading={session.busy}
          onClick={() => void retryAdminBookUpload(bookId, pages, actorId)}
          size="admin"
          variant="outline"
        >
          <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
          {t("books.uploader.retryFailed")}
        </Button>
      ) : null}
    </section>
  );
}

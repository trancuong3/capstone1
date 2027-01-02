"use client";

import {
  Bot,
  Camera,
  Clock3,
  FileImage,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
} from "react";

import { openViReadAssistant } from "@/components/assistant/viread-assistant-widget";
import { QuietBookDialog } from "@/components/books/quiet-book-dialog";
import { Button, ButtonLink } from "@/components/common/button";
import { OcrServiceStatusBanner } from "@/components/common/ocr-service-status-banner";
import { PaginationBar } from "@/components/common/pagination-bar";
import { StatusMessage } from "@/components/common/status-message";
import { CameraPreview } from "@/components/reading/camera-preview";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import {
  ContinueReviewedReading,
  ReviewedScanResult,
  type ResumeReadingPage,
} from "@/components/reading/reviewed-scan-result";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useOcrWorkerStatus } from "@/hooks/use-ocr-worker-status";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { emitStudioTasksChanged } from "@/lib/api/global-tasks-service";
import {
  cancelScanPageOcrJob,
  enqueueScanPageOcrJob,
  getCameraScanSubmission,
  getScanPageOcrJob,
  listScanPageOcrJobs,
  scanPageImageWithLocalOcr,
  type LocalOcrPageScanDTO,
  type LocalOcrPageScanJobDTO,
  type LocalOcrScanJobStatus,
} from "@/lib/api/page-match-service";
import { isServiceError } from "@/lib/api/service-error";
import {
  cameraSubmissionFromPointer,
  readStoredScanJobId,
  writeStoredScanJobId,
} from "@/lib/cache/scan-job-storage";
import {
  ScanImagePreparationError,
  UnsafeScanSourceError,
} from "@/lib/reading/scan-image-preprocess";
import { prepareScanForUpload } from "@/lib/reading/scan-image-upload";
import type { QuietBookStart } from "@/lib/reading/quiet-reading";
import {
  isChildModeLockedForUser,
  subscribeChildModeLock,
} from "@/lib/security/child-mode-lock";
import { cn } from "@/lib/utils/cn";
import type { ReadingPageDTO } from "@/types/reading";

function dispatchTasksChanged(): void {
  emitStudioTasksChanged({ portal: "parent" });
}

interface BookScannerScreenProps {
  bookId?: string;
}

const MAX_RAW_CAMERA_FILE_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_FILE_BYTES = 12 * 1024 * 1024;
const ALLOWED_SCAN_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/png",
  "image/x-png",
  "image/webp",
]);

const SCAN_ACCEPT_ATTRIBUTE =
  "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp";

function createIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0").slice(-12)}`;
}

type OcrProcessingStage = "optimizing" | "uploading";

const POLL_INTERVAL_WORKER_ONLINE_MS = 2_000;
const POLL_INTERVAL_ONLINE_MAX_MS = 6_000;
const POLL_INTERVAL_WORKER_OFFLINE_MS = 12_000;
const POLL_INTERVAL_OFFLINE_MAX_MS = 15_000;
const MAX_ONLINE_POLL_ATTEMPTS = 120;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
const QUEUED_JOBS_PAGE_SIZE = 5;

function formatQueuedTimeLabel(
  iso: string | null | undefined,
  formatTime: ReturnType<typeof useI18n>["formatTime"],
): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const formatted = formatTime(new Date(parsed), { fallback: "" });
  return formatted || null;
}

function isActiveScanJobStatus(
  status: LocalOcrScanJobStatus,
): status is Extract<
  LocalOcrScanJobStatus,
  "QUEUED" | "CLAIMED" | "RUNNING" | "FAILED_RETRYABLE"
> {
  return (
    status === "QUEUED" ||
    status === "CLAIMED" ||
    status === "RUNNING" ||
    status === "FAILED_RETRYABLE"
  );
}

function isTransientPollError(error: unknown): boolean {
  if (isServiceError(error)) {
    return (
      error.retryable ||
      error.status === 0 ||
      error.status === 429 ||
      error.status === 502 ||
      error.status === 503 ||
      error.status === 504
    );
  }
  return error instanceof TypeError;
}

function waitUntilVisible(signal: AbortSignal): Promise<void> {
  if (
    typeof document === "undefined" ||
    document.visibilityState !== "hidden"
  ) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      signal.removeEventListener("abort", onAbort);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") {
        cleanup();
        resolve();
      }
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    document.addEventListener("visibilitychange", onVisibility);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function sleepWithAbortOrWake(
  ms: number,
  signal: AbortSignal,
  registerWake?: (wake: (() => void) | null) => void,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      registerWake?.(null);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const wakeNow = () => {
      cleanup();
      resolve();
    };
    const timer = window.setTimeout(wakeNow, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    registerWake?.(wakeNow);
  });
}

type OcrTranslateFn = ReturnType<typeof useTranslations>;

function describeAsyncJobFailure(
  job: LocalOcrPageScanJobDTO,
  t: OcrTranslateFn,
): string {
  if (job.status === "CANCELLED") {
    return t("scanner.errorCancelled");
  }
  const code = (job.error_code ?? "").toUpperCase();
  if (code.includes("TIMEOUT")) {
    return t("scanner.errorTimeout");
  }
  if (code.includes("UNAVAILABLE") || code.includes("WORKER")) {
    return t("scanner.errorWorkerOffline");
  }
  // A worker's free-form diagnostic may contain text from the unreviewed page.
  return t("scanner.errorGeneric");
}

type LocalOcrScanState =
  | { readonly status: "idle" }
  | {
      readonly status: "processing";
      readonly stage: OcrProcessingStage;
      readonly fileName: string;
      readonly file: File;
      readonly idempotencyKey: string;
    }
  | {
      readonly status: "queued";
      readonly jobId: string;
      readonly jobStatus: Extract<
        LocalOcrScanJobStatus,
        "QUEUED" | "CLAIMED" | "RUNNING" | "FAILED_RETRYABLE"
      >;
      readonly workerOnline: boolean;
      readonly workerPhase: string | null;
      readonly fileName: string;
      readonly file: File | null;
      readonly wasOptimized: boolean;
      readonly idempotencyKey: string | null;
      readonly createdAt: string | null;
      readonly queuePosition: number | null;
    }
  | {
      readonly status: "succeeded";
      readonly fileName: string;
      readonly file: File | null;
      readonly wasOptimized: boolean;
      readonly result: LocalOcrPageScanDTO;
    }
  | {
      readonly status: "error";
      readonly fileName: string;
      readonly file: File | null;
      readonly idempotencyKey: string | null;
      readonly message: string;
      readonly authExpired: boolean;
      readonly retryable: boolean;
    };

export function BookScannerScreen({ bookId }: BookScannerScreenProps) {
  const generation = useApiActorGeneration();
  const authRuntime = useAuthRuntime();
  const actorUserId =
    authRuntime.session?.user?.id ?? authRuntime.initialUserId ?? null;
  const selection = useValidatedSelectedChild();
  const childId =
    selection.state.status === "ready" ? selection.state.child.id : null;
  return (
    <ScannerForChild
      key={JSON.stringify([actorUserId, childId, bookId, generation])}
      actorGeneration={generation}
      bookId={bookId}
      actorUserId={actorUserId}
      selection={selection}
    />
  );
}

function ScannerForChild({
  bookId,
  actorUserId,
  actorGeneration,
  selection,
}: BookScannerScreenProps & {
  actorUserId: string | null;
  actorGeneration: number;
  selection: ReturnType<typeof useValidatedSelectedChild>;
}) {
  const { formatNumber, formatTime, t: tRoot } = useI18n();
  const t = useTranslations("ocr");
  const reading = useTranslations("reading");
  const tc = useTranslations("child");
  const tCommon = useTranslations("common");
  const taskCenter = useOptionalAiTaskCenter();
  const taskCenterRef = useRef(taskCenter);
  useEffect(() => {
    taskCenterRef.current = taskCenter;
  }, [taskCenter]);
  const { state: childState, retry: retryChild } = selection;
  const childReadyId =
    childState.status === "ready" ? childState.child.id : null;
  const belongsToReader = useCallback(
    (job: LocalOcrPageScanJobDTO) =>
      !!childReadyId &&
      job.child_id === childReadyId &&
      (job.book_id ?? null) === (bookId ?? null),
    [bookId, childReadyId],
  );
  const rememberJob = useCallback(
    (jobId: string | null) =>
      writeStoredScanJobId(actorUserId, jobId, childReadyId, bookId),
    [actorUserId, bookId, childReadyId],
  );
  const [cameraMode, setCameraMode] = useState<"child" | "parent" | null>(null);
  const [cameraSending, setCameraSending] = useState(false);
  const [manualCaptureOnly, setManualCaptureOnly] = useState(false);
  const previewChosen = useRef(false);
  // Keep the quiet reader independent of the scan's progress. Finishing or
  // holding a new page must never remove the sentence being read.
  const [quiet, setQuiet] = useState<QuietBookStart | null>(null);
  const scanner = useRef<HTMLElement>(null);
  const wasReading = useRef(false);
  const closeQuiet = useCallback(() => setQuiet(null), []);
  useLayoutEffect(() => {
    const returning = wasReading.current && !quiet;
    wasReading.current = !!quiet;
    // QuietBookDialog restores its opener when it survives the scan. If a
    // verdict replaced it, focus the new reading action only on return.
    if (
      returning &&
      !document.hidden &&
      document.activeElement === document.body
    )
      scanner.current
        ?.querySelector<HTMLElement>("[data-scan-reading-action]")
        ?.focus();
  }, [quiet]);
  const [cameraUnavailable, setCameraUnavailable] = useState(false);
  const [ocrState, setOcrState] = useState<LocalOcrScanState>({
    status: "idle",
  });
  const locked = useSyncExternalStore(
    subscribeChildModeLock,
    () => !actorUserId || isChildModeLockedForUser(actorUserId),
    () => true,
  );
  const isScanProcessing = ocrState.status === "processing";
  const isScanQueued = ocrState.status === "queued";
  const isReviewing = isScanQueued && ocrState.workerPhase === "PAGE_REVIEW";
  const calmWait =
    cameraSending ||
    isReviewing ||
    (locked && (isScanProcessing || isScanQueued));
  const childScan = locked && ocrState.status !== "idle";
  const childFailed = locked && ocrState.status === "error";
  const offerReading =
    cameraSending ||
    isScanProcessing ||
    isScanQueued ||
    (ocrState.status === "error" && (locked || !ocrState.authExpired));
  const showScanner = !isReviewing && !childScan;
  const currentMode = locked ? "child" : "parent";
  // Keep an already dispatched review alive while the child reads. The
  // preview drops its video track before yielding to the quiet reader.
  const cameraStarted =
    cameraMode === currentMode && showScanner && !isScanProcessing;
  // A tap only authorizes this uninterrupted preview. Switching modes or
  // hiding the scanner must not turn the camera back on when the UI returns.
  if (cameraMode !== null && !cameraStarted) setCameraMode(null);
  if (cameraSending && !cameraStarted) setCameraSending(false);
  const [queuedJobs, setQueuedJobs] = useState<
    readonly LocalOcrPageScanJobDTO[]
  >([]);
  const [queuedJobsPage, setQueuedJobsPage] = useState(1);
  const [checkingQueueNow, setCheckingQueueNow] = useState(false);

  const queuedJobsRef = useRef<readonly LocalOcrPageScanJobDTO[]>([]);
  useEffect(() => {
    queuedJobsRef.current = queuedJobs;
  }, [queuedJobs]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const nativeCameraInputRef = useRef<HTMLInputElement | null>(null);
  const ocrAbortRef = useRef<AbortController | null>(null);
  const pollWakeRef = useRef<(() => void) | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const ocrGenerationRef = useRef(0);
  const startPollingQueuedJobRef = useRef<
    ((job: LocalOcrPageScanJobDTO) => void) | null
  >(null);

  const loadQueuedJobs = useCallback(
    async (signal?: AbortSignal) => {
      if (!childReadyId) return [];
      const listed = await listScanPageOcrJobs({
        activeOnly: true,
        limit: 10,
        childId: childReadyId,
        bookId,
        signal,
      });
      return listed.jobs.filter(
        (job) => belongsToReader(job) && isActiveScanJobStatus(job.status),
      );
    },
    [bookId, childReadyId, belongsToReader],
  );

  const refreshQueuedJobs = useCallback(async () => {
    try {
      const activeItems = await loadQueuedJobs();
      setQueuedJobs(activeItems);
    } catch {
      // Older backend or isolated test mock without GET /reading/scan-page-ocr/jobs: stay quiet.
    }
  }, [loadQueuedJobs]);

  const ocrWorker = useOcrWorkerStatus({
    enabled: !locked && !isReviewing && !quiet,
    onRecovered: () => {
      pollWakeRef.current?.();
      void refreshQueuedJobs();
    },
  });

  useEffect(() => {
    return () => {
      // Leaving to read an approved page stops polling, not the durable review.
      // Only an explicit cancel should abandon a page in progress.
      // Generation zero means no user scan has started. Replaying initial
      // effects must still allow the account-scoped restore below. That
      // lookup owns a separate AbortController and stale-result check.
      if (ocrGenerationRef.current !== 0) ocrGenerationRef.current += 1;
      ocrAbortRef.current?.abort();
      ocrAbortRef.current = null;
      pollWakeRef.current = null;
      activeJobIdRef.current = null;
    };
  }, []);

  const upsertQueuedJob = useCallback((job: LocalOcrPageScanJobDTO) => {
    setQueuedJobs((current) => {
      if (!isActiveScanJobStatus(job.status)) {
        return current.filter((item) => item.job_id !== job.job_id);
      }
      const exists = current.some((item) => item.job_id === job.job_id);
      if (!exists) return [job, ...current];
      return current.map((item) => (item.job_id === job.job_id ? job : item));
    });
  }, []);

  const stopWatchingJob = useCallback(
    (jobId: string, error: unknown) => {
      activeJobIdRef.current = null;
      // A network interruption may leave a durable job to resume later. Never
      // keep polling a denied or invalid job, or submit the image again.
      if (jobId && !isTransientPollError(error)) rememberJob(null);
      setQueuedJobs((current) => current.filter((job) => job.job_id !== jobId));
      setCameraMode(null);
      setCheckingQueueNow(false);
      const authExpired =
        isServiceError(error) && error.code === "AUTH_REQUIRED";
      setOcrState({
        status: "error",
        fileName: "",
        file: null,
        idempotencyKey: null,
        message: authExpired
          ? t("scanner.errorSessionExpired")
          : t("scanner.errorGeneric"),
        authExpired,
        retryable: false,
      });
    },
    [rememberJob, t],
  );

  const pollScanJobLoop = useCallback(
    async (
      initialJob: LocalOcrPageScanJobDTO,
      options: {
        readonly generation: number;
        readonly controller: AbortController;
        readonly fileName: string;
        readonly file: File | null;
        readonly wasOptimized: boolean;
        readonly idempotencyKey: string | null;
      },
    ) => {
      const { generation, controller, file, wasOptimized, idempotencyKey } =
        options;
      let currentJob = initialJob;
      let onlineAttempts = 0;
      let offlineAttempts = 0;
      let prevStatus = initialJob.status;
      let prevWorkerPhase = initialJob.worker_phase ?? null;
      let prevQueuePosition = initialJob.queue_position ?? null;
      let lastQueuedListRefreshAt = Date.now();
      const QUEUED_LIST_REFRESH_INTERVAL_MS = 30_000;

      while (true) {
        if (
          generation !== ocrGenerationRef.current ||
          controller.signal.aborted
        ) {
          return;
        }

        if (
          !belongsToReader(currentJob) ||
          currentJob.job_id !== initialJob.job_id ||
          (currentJob.result &&
            currentJob.result.scan_job_id !== initialJob.job_id)
        ) {
          stopWatchingJob(initialJob.job_id, null);
          return;
        }
        if (currentJob === initialJob) {
          activeJobIdRef.current = initialJob.job_id;
          rememberJob(initialJob.job_id);
        }
        const resolvedFileName =
          currentJob.file_name || options.fileName || "book-page.jpg";
        upsertQueuedJob(currentJob);
        if (currentJob.status === "SUCCEEDED" && currentJob.result) {
          activeJobIdRef.current = null;
          // The server job is the durable receipt for the selected result.
          // Keep only its scoped ID across reloads; the restore path asks the
          // server to revalidate the current result before showing any text.
          if (
            typeof document === "undefined" ||
            document.visibilityState !== "hidden"
          ) {
            taskCenterRef.current?.markTaskAlertSeen(currentJob.job_id, {
              includeNextSync: true,
            });
          }
          dispatchTasksChanged();
          void refreshQueuedJobs();
          setOcrState({
            status: "succeeded",
            fileName: resolvedFileName,
            file,
            wasOptimized,
            result: currentJob.result,
          });
          return;
        }

        if (!isActiveScanJobStatus(currentJob.status)) {
          activeJobIdRef.current = null;
          rememberJob(null);
          if (
            typeof document === "undefined" ||
            document.visibilityState !== "hidden"
          ) {
            taskCenterRef.current?.markTaskAlertSeen(currentJob.job_id, {
              includeNextSync: true,
            });
          }
          dispatchTasksChanged();
          const remaining = queuedJobsRef.current.filter(
            (item) => item.job_id !== currentJob.job_id,
          );
          if (currentJob.status === "CANCELLED" && remaining.length > 0) {
            startPollingQueuedJobRef.current?.(remaining[0]);
            return;
          }
          void refreshQueuedJobs();
          setOcrState({
            status: "error",
            fileName: resolvedFileName,
            file,
            idempotencyKey,
            message: describeAsyncJobFailure(currentJob, t),
            authExpired: false,
            retryable: currentJob.status === "DEAD_LETTER",
          });
          return;
        }

        setOcrState({
          status: "queued",
          jobId: currentJob.job_id,
          jobStatus: currentJob.status,
          workerOnline: currentJob.worker_online,
          workerPhase: currentJob.worker_phase ?? null,
          fileName: resolvedFileName,
          file,
          wasOptimized,
          idempotencyKey,
          createdAt: currentJob.created_at ?? null,
          queuePosition: currentJob.queue_position ?? null,
        });

        let pollDelay: number;
        if (currentJob.worker_phase === "PAGE_REVIEW") {
          // OCR worker liveness says nothing about the separate page review.
          onlineAttempts = 0;
          offlineAttempts = 0;
          pollDelay = 5000;
        } else if (currentJob.worker_online) {
          onlineAttempts += 1;
          offlineAttempts = 0;
          if (onlineAttempts > MAX_ONLINE_POLL_ATTEMPTS) {
            activeJobIdRef.current = null;
            setOcrState({
              status: "error",
              fileName: resolvedFileName,
              file,
              idempotencyKey,
              message: t("scanner.errorQueuedTooLong"),
              authExpired: false,
              retryable: true,
            });
            return;
          }
          const backoffStep = Math.min(3, Math.floor((onlineAttempts - 1) / 3));
          pollDelay = Math.min(
            POLL_INTERVAL_ONLINE_MAX_MS,
            Math.round(
              POLL_INTERVAL_WORKER_ONLINE_MS * Math.pow(1.4, backoffStep),
            ),
          );
        } else {
          // Laptop OCR worker is offline: keep the job durably queued forever without erroring,
          // and poll politely every 12-15s (pausing on hidden tabs) to protect Render DB.
          onlineAttempts = 0;
          offlineAttempts += 1;
          pollDelay =
            offlineAttempts <= 2
              ? POLL_INTERVAL_WORKER_OFFLINE_MS
              : POLL_INTERVAL_OFFLINE_MAX_MS;
        }

        await sleepWithAbortOrWake(pollDelay, controller.signal, (wake) => {
          pollWakeRef.current = wake;
        });
        await waitUntilVisible(controller.signal);

        if (
          generation !== ocrGenerationRef.current ||
          controller.signal.aborted
        ) {
          return;
        }

        let transientFailures = 0;
        while (true) {
          try {
            const nextJob = await getScanPageOcrJob(
              currentJob.job_id,
              controller.signal,
            );
            setCheckingQueueNow(false);

            const nextQueuePos = nextJob.queue_position ?? null;
            const nextPhase = nextJob.worker_phase ?? null;
            const statusChanged = nextJob.status !== prevStatus;
            const queueAdvanced =
              typeof nextQueuePos === "number" &&
              (prevQueuePosition === null || nextQueuePos < prevQueuePosition);
            const phaseOrStatusChanged =
              statusChanged || nextPhase !== prevWorkerPhase;

            if (queueAdvanced || phaseOrStatusChanged) {
              onlineAttempts = 0;
            }
            prevStatus = nextJob.status;
            prevWorkerPhase = nextPhase;
            prevQueuePosition = nextQueuePos;
            currentJob = nextJob;

            const nowMs = Date.now();
            if (
              isActiveScanJobStatus(nextJob.status) &&
              (statusChanged ||
                nowMs - lastQueuedListRefreshAt >=
                  QUEUED_LIST_REFRESH_INTERVAL_MS)
            ) {
              lastQueuedListRefreshAt = nowMs;
              void refreshQueuedJobs();
            }
            break;
          } catch (pollErr) {
            if (
              generation !== ocrGenerationRef.current ||
              controller.signal.aborted
            ) {
              return;
            }
            transientFailures += 1;
            if (
              !isTransientPollError(pollErr) ||
              transientFailures > MAX_CONSECUTIVE_POLL_ERRORS
            ) {
              stopWatchingJob(currentJob.job_id, pollErr);
              return;
            }
            const retryDelay = Math.min(
              POLL_INTERVAL_OFFLINE_MAX_MS,
              POLL_INTERVAL_WORKER_ONLINE_MS *
                Math.pow(2, transientFailures - 1),
            );
            await sleepWithAbortOrWake(
              retryDelay,
              controller.signal,
              (wake) => {
                pollWakeRef.current = wake;
              },
            );
            await waitUntilVisible(controller.signal);
          }
        }
      }
    },
    [
      belongsToReader,
      rememberJob,
      refreshQueuedJobs,
      stopWatchingJob,
      t,
      upsertQueuedJob,
    ],
  );

  const startPollingQueuedJob = useCallback(
    (job: LocalOcrPageScanJobDTO) => {
      ocrAbortRef.current?.abort();
      setCameraMode(null);
      const controller = new AbortController();
      ocrAbortRef.current = controller;
      const generation = ++ocrGenerationRef.current;
      void pollScanJobLoop(job, {
        generation,
        controller,
        fileName: job.file_name || "book-page.jpg",
        file: null,
        wasOptimized: false,
        idempotencyKey: null,
      }).catch((error) => {
        if (
          !controller.signal.aborted &&
          generation === ocrGenerationRef.current
        )
          stopWatchingJob(job.job_id, error);
      });
    },
    [pollScanJobLoop, stopWatchingJob],
  );

  useEffect(() => {
    startPollingQueuedJobRef.current = startPollingQueuedJob;
  }, [startPollingQueuedJob]);

  // Keep remaining queued pages updated when active card is showing a finished/idle state.
  useEffect(() => {
    if (
      locked ||
      queuedJobs.length === 0 ||
      ocrState.status === "queued" ||
      ocrState.status === "processing"
    ) {
      return;
    }
    const intervalMs = ocrWorker.isReady
      ? POLL_INTERVAL_WORKER_ONLINE_MS * 2
      : POLL_INTERVAL_WORKER_OFFLINE_MS;
    let timerId: number | null = null;
    let disposed = false;

    const scheduleNext = () => {
      if (disposed) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      timerId = window.setTimeout(() => {
        if (disposed) return;
        void refreshQueuedJobs().finally(() => {
          if (!disposed) {
            scheduleNext();
          }
        });
      }, intervalMs);
    };

    const onVisibility = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (!disposed && document.visibilityState !== "hidden") {
        void refreshQueuedJobs().finally(() => {
          if (!disposed) {
            scheduleNext();
          }
        });
      }
    };

    scheduleNext();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      disposed = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [
    locked,
    ocrState.status,
    ocrWorker.isReady,
    queuedJobs.length,
    refreshQueuedJobs,
  ]);

  // Never inherit another child's pending scan on a shared device.
  useEffect(() => {
    if (!childReadyId) return;
    let active = true;
    const restoreController = new AbortController();

    const reader = childReadyId;
    async function restoreQueuedScans() {
      const storedJobId = readStoredScanJobId(
        actorUserId,
        childReadyId,
        bookId,
      );
      try {
        const activeItems = await loadQueuedJobs(restoreController.signal);
        if (!active || restoreController.signal.aborted) return;
        if (ocrGenerationRef.current !== 0 || previewChosen.current) return;
        setQueuedJobs(activeItems);

        // A different active page must not supersede the page the reader
        // actually selected, which may now be complete or awaiting review.
        if (!storedJobId) {
          if (activeItems.length) startPollingQueuedJob(activeItems[0]);
          return;
        }
        const selected = activeItems.find(
          (item) => item.job_id === storedJobId,
        );
        if (selected) {
          startPollingQueuedJob(selected);
          return;
        }
        // Only after an authorized queue read. Never upload the photo again.
        const submission = cameraSubmissionFromPointer(storedJobId);
        const savedJob = submission
          ? await getCameraScanSubmission(
              submission,
              reader,
              bookId,
              restoreController.signal,
            )
          : await getScanPageOcrJob(storedJobId, restoreController.signal);
        if (
          !active ||
          restoreController.signal.aborted ||
          previewChosen.current ||
          ocrGenerationRef.current !== 0
        )
          return;
        if (
          !savedJob.job_id.trim() ||
          (!submission && savedJob.job_id !== storedJobId)
        ) {
          stopWatchingJob(storedJobId, null);
          return;
        }
        // Reuse the live path for the child/book binding, result identity and
        // terminal states. A saved job can also still be running.
        startPollingQueuedJob(savedJob);
      } catch (error) {
        if (
          active &&
          storedJobId &&
          !restoreController.signal.aborted &&
          !previewChosen.current &&
          ocrGenerationRef.current === 0
        )
          stopWatchingJob(storedJobId, error);
      }
    }

    void restoreQueuedScans();
    return () => {
      active = false;
      restoreController.abort();
    };
  }, [
    actorUserId,
    bookId,
    childReadyId,
    loadQueuedJobs,
    startPollingQueuedJob,
    stopWatchingJob,
  ]);

  const handleCameraUnavailable = useCallback(() => {
    setCameraUnavailable(true);
    setCameraMode(null);
  }, []);

  const handleCameraSubmission = useCallback(
    (job: LocalOcrPageScanJobDTO) => {
      setManualCaptureOnly(false);
      dispatchTasksChanged();
      startPollingQueuedJob(job);
    },
    [startPollingQueuedJob],
  );

  const handleCameraScanError = useCallback(
    (error: unknown) => {
      setCameraMode(null);
      setManualCaptureOnly(true);
      // A failed new upload does not own the previous durable job.
      if (activeJobIdRef.current) return;
      stopWatchingJob("", error);
    },
    [stopWatchingJob],
  );

  // Install and remove the listener in the same commit as the camera UI.
  // An online event between paint and passive effects would otherwise be lost.
  useLayoutEffect(() => {
    if (
      !manualCaptureOnly ||
      cameraStarted ||
      ocrState.status !== "error" ||
      !childReadyId
    )
      return;
    const pointer = readStoredScanJobId(actorUserId, childReadyId, bookId);
    const submission = pointer && cameraSubmissionFromPointer(pointer);
    if (!submission) return;
    const controller = new AbortController();
    const generation = ocrGenerationRef.current;
    const ownsReceipt = () =>
      !controller.signal.aborted &&
      generation === ocrGenerationRef.current &&
      readStoredScanJobId(actorUserId, childReadyId, bookId) === pointer;
    // A return of connectivity may recover the exact receipt. No file, photo
    // or camera request is involved. A new selection cancels this lookup.
    let recovering = false;
    let reconnectPending = false;
    const recover = async (): Promise<void> => {
      if (!ownsReceipt()) return;
      if (recovering) {
        reconnectPending = true;
        return;
      }
      recovering = true;
      try {
        await waitUntilVisible(controller.signal);
        if (!ownsReceipt()) return;
        // This request covers all events before it started, including
        // duplicate notifications and reconnects while the tab was hidden.
        reconnectPending = false;
        const job = await getCameraScanSubmission(
          submission,
          childReadyId,
          bookId,
          controller.signal,
        );
        if (!ownsReceipt()) return;
        if (job.job_id.trim() && belongsToReader(job))
          handleCameraSubmission(job);
        else rememberJob(null);
        return;
      } catch (error) {
        if (!ownsReceipt()) return;
        if (!isTransientPollError(error)) {
          rememberJob(null);
          return;
        }
      } finally {
        recovering = false;
      }
      // A second network may have come up while the old request was
      // failing. Only retry a transient error, never resubmit the image.
      if (reconnectPending) void recover();
    };
    window.addEventListener("online", recover);
    return () => {
      controller.abort();
      window.removeEventListener("online", recover);
    };
  }, [
    actorUserId,
    belongsToReader,
    bookId,
    cameraStarted,
    childReadyId,
    handleCameraSubmission,
    manualCaptureOnly,
    ocrState.status,
    rememberJob,
  ]);

  const handleBookPageDetected = useCallback(
    (matchedBookId: string, matchedPage: ReadingPageDTO) => {
      if (
        !actorUserId ||
        !childReadyId ||
        !matchedBookId ||
        (bookId && bookId !== matchedBookId) ||
        !matchedPage.page_id ||
        !matchedPage.page_revision_id ||
        !matchedPage.text?.trim()
      )
        return;
      setCameraMode(null);
      // A page ID alone can silently select a replacement edition. Reuse
      // the text-only reader and keep both the revision and accents pinned.
      setQuiet({
        actorGeneration,
        ownerId: actorUserId,
        book: {
          id: matchedBookId,
          title: t("scanner.openMatchedPage", {
            page: formatNumber(matchedPage.page_number),
          }),
        },
        singlePage: {
          page_id: matchedPage.page_id,
          page_number: matchedPage.page_number,
          current_verified_revision_id: matchedPage.page_revision_id,
        },
        matchedText: matchedPage.text,
      });
    },
    [actorGeneration, actorUserId, bookId, childReadyId, formatNumber, t],
  );

  const runLocalOcrUpload = useCallback(
    async (rawFile: File, idempotencyKey: string, childId: string) => {
      ocrAbortRef.current?.abort();
      const controller = new AbortController();
      ocrAbortRef.current = controller;
      const generation = ++ocrGenerationRef.current;

      setCameraMode(null);
      setOcrState({
        status: "processing",
        stage: "optimizing",
        fileName: rawFile.name,
        file: rawFile,
        idempotencyKey,
      });

      let uploadFile = rawFile;
      let wasOptimized = false;
      try {
        const prepared = await prepareScanForUpload(rawFile, {
          signal: controller.signal,
        });
        if (
          generation !== ocrGenerationRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        uploadFile = prepared.file;
        wasOptimized = prepared.wasTransformed;

        if (uploadFile.size > MAX_SCAN_FILE_BYTES) {
          setOcrState({
            status: "error",
            fileName: rawFile.name,
            file: null,
            idempotencyKey: null,
            message: t("scanner.errorTooLargeAfterOptimize"),
            authExpired: false,
            retryable: false,
          });
          return;
        }

        setOcrState({
          status: "processing",
          stage: "uploading",
          fileName: uploadFile.name,
          file: uploadFile,
          idempotencyKey,
        });

        let job: LocalOcrPageScanJobDTO | null = null;
        try {
          job = await enqueueScanPageOcrJob(uploadFile, {
            fileName: uploadFile.name,
            bookId,
            childId,
            idempotencyKey,
            signal: controller.signal,
          });
        } catch (enqueueError) {
          if (
            generation !== ocrGenerationRef.current ||
            controller.signal.aborted ||
            (enqueueError instanceof Error &&
              enqueueError.name === "AbortError")
          ) {
            return;
          }
          const shouldFallbackToSync =
            isServiceError(enqueueError) &&
            (enqueueError.status === 404 ||
              enqueueError.status === 405 ||
              enqueueError.status === 501);
          if (!shouldFallbackToSync) {
            throw enqueueError;
          }
        }

        if (
          generation !== ocrGenerationRef.current ||
          controller.signal.aborted
        ) {
          return;
        }

        if (!job) {
          // Graceful sync fallback when backend does not expose async `/jobs`.
          const result = await scanPageImageWithLocalOcr(uploadFile, {
            fileName: uploadFile.name,
            bookId,
            childId,
            idempotencyKey,
            signal: controller.signal,
          });
          if (
            generation !== ocrGenerationRef.current ||
            controller.signal.aborted
          ) {
            return;
          }
          setOcrState({
            status: "succeeded",
            fileName: uploadFile.name,
            file: uploadFile,
            wasOptimized,
            result,
          });
          return;
        }

        dispatchTasksChanged();

        await pollScanJobLoop(job, {
          generation,
          controller,
          fileName: uploadFile.name,
          file: uploadFile,
          wasOptimized,
          idempotencyKey,
        });
      } catch (error) {
        if (
          generation !== ocrGenerationRef.current ||
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          return;
        }
        if (error instanceof ScanImagePreparationError) {
          setOcrState({
            status: "error",
            fileName: rawFile.name,
            file: null,
            idempotencyKey: null,
            message: t(
              error instanceof UnsafeScanSourceError
                ? "scanner.errorStaticPage"
                : "scanner.errorGeneric",
            ),
            authExpired: false,
            retryable: false,
          });
          return;
        }
        const authExpired =
          isServiceError(error) && error.code === "AUTH_REQUIRED";
        const retryable = isServiceError(error)
          ? error.retryable || error.status === 504 || error.status === 0
          : true;
        const message = authExpired
          ? t("scanner.errorSessionExpired")
          : isServiceError(error)
            ? error.message
            : t("scanner.errorSubmitFailed");
        setOcrState({
          status: "error",
          fileName: uploadFile.name,
          file: uploadFile,
          idempotencyKey,
          message,
          authExpired,
          retryable,
        });
      } finally {
        if (ocrAbortRef.current === controller) {
          ocrAbortRef.current = null;
        }
        setCheckingQueueNow(false);
      }
    },
    [bookId, pollScanJobLoop, t],
  );

  const handleCheckQueuedNow = useCallback(() => {
    setCheckingQueueNow(true);
    void ocrWorker.recheckNow();
    if (pollWakeRef.current) {
      pollWakeRef.current();
      void refreshQueuedJobs();
    } else {
      void refreshQueuedJobs().finally(() => setCheckingQueueNow(false));
    }
  }, [ocrWorker, refreshQueuedJobs]);

  const handleCancelSpecificQueuedJob = useCallback(
    (jobId: string) => {
      const remaining = queuedJobsRef.current.filter(
        (item) => item.job_id !== jobId,
      );
      setQueuedJobs(remaining);
      taskCenterRef.current?.markTaskAlertSeen(jobId);
      void cancelScanPageOcrJob(jobId)
        .catch(() => undefined)
        .finally(() => {
          dispatchTasksChanged();
        });
      if (activeJobIdRef.current === jobId) {
        ocrGenerationRef.current += 1;
        ocrAbortRef.current?.abort();
        ocrAbortRef.current = null;
        pollWakeRef.current = null;
        activeJobIdRef.current = null;
        rememberJob(null);
        if (remaining.length > 0) {
          startPollingQueuedJob(remaining[0]);
        } else {
          setOcrState({ status: "idle" });
        }
      }
    },
    [rememberJob, startPollingQueuedJob],
  );

  const handleCancelOcr = useCallback(() => {
    ocrGenerationRef.current += 1;
    ocrAbortRef.current?.abort();
    ocrAbortRef.current = null;
    pollWakeRef.current = null;
    const jobIdToCancel = activeJobIdRef.current;
    activeJobIdRef.current = null;
    rememberJob(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (nativeCameraInputRef.current) nativeCameraInputRef.current.value = "";
    if (jobIdToCancel) {
      const remaining = queuedJobsRef.current.filter(
        (item) => item.job_id !== jobIdToCancel,
      );
      setQueuedJobs(remaining);
      taskCenterRef.current?.markTaskAlertSeen(jobIdToCancel);
      void cancelScanPageOcrJob(jobIdToCancel)
        .catch(() => undefined)
        .finally(() => {
          dispatchTasksChanged();
        });
      if (remaining.length > 0) {
        startPollingQueuedJob(remaining[0]);
        return;
      }
    }
    setOcrState({ status: "idle" });
  }, [rememberJob, startPollingQueuedJob]);

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>, childId: string) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) {
        return;
      }
      // A selected file abandons the previous watcher, even if validation
      // fails. A late restore must not replace the new selection, and the
      // previous server-side job remains intact in history.
      ocrGenerationRef.current += 1;
      ocrAbortRef.current?.abort();
      ocrAbortRef.current = null;
      pollWakeRef.current = null;
      activeJobIdRef.current = null;
      setCheckingQueueNow(false);
      rememberJob(null);
      const mime = (file.type || "").toLowerCase();
      const lowerName = file.name.toLowerCase();
      const validExt =
        lowerName.endsWith(".jpg") ||
        lowerName.endsWith(".jpeg") ||
        lowerName.endsWith(".png") ||
        lowerName.endsWith(".webp");
      if (mime && !ALLOWED_SCAN_MIME_TYPES.has(mime) && !validExt) {
        setOcrState({
          status: "error",
          fileName: file.name,
          file: null,
          idempotencyKey: null,
          message: t("scanner.errorUnsupportedFormat"),
          authExpired: false,
          retryable: false,
        });
        return;
      }
      if (file.size <= 0 || file.size > MAX_RAW_CAMERA_FILE_BYTES) {
        setOcrState({
          status: "error",
          fileName: file.name,
          file: null,
          idempotencyKey: null,
          message:
            file.size <= 0
              ? t("scanner.errorEmptyFile")
              : t("scanner.errorFileTooLarge"),
          authExpired: false,
          retryable: false,
        });
        return;
      }
      void runLocalOcrUpload(file, createIdempotencyKey(), childId);
    },
    [rememberJob, runLocalOcrUpload, t],
  );

  // Queue position and worker availability are not evidence of OCR progress.
  const isClaimedOrRunning =
    isScanQueued &&
    (ocrState.jobStatus === "CLAIMED" || ocrState.jobStatus === "RUNNING");
  const showQueuePosition =
    isScanQueued &&
    (ocrState.jobStatus === "QUEUED" ||
      ocrState.jobStatus === "FAILED_RETRYABLE");

  if (childState.status === "loading" || childState.status === "redirecting") {
    return (
      <section
        aria-busy="true"
        className="mx-auto w-full max-w-[960px] px-4 py-8"
      >
        <span className="sr-only" role="status">
          {tc("verification.loading")}
        </span>
      </section>
    );
  }

  if (childState.status === "error") {
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-4 px-4 py-8">
        <StatusMessage title={tc("verification.errorTitle")} tone="error">
          {tc("verification.errorBody")}
        </StatusMessage>
        <Button
          className="w-full sm:w-auto"
          onClick={retryChild}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {tc("verification.retry")}
        </Button>
      </section>
    );
  }

  const child = childState.child;
  const readPrevious = actorUserId
    ? (target: ResumeReadingPage) => {
        if (target.child_id !== child.id) return;
        if (!cameraSending) setCameraMode(null);
        setQuiet({
          actorGeneration,
          ownerId: actorUserId,
          resumeChildId: child.id,
          book: {
            id: target.book_id,
            title: tRoot("scanInstant.continueLast"),
            visibility_scope: target.visibility_scope,
          },
          singlePage: {
            page_id: target.page_id,
            page_number: target.page_number,
            current_verified_revision_id: target.page_revision_id,
          },
        });
      }
    : undefined;
  const hideOfflineBannerForActiveQueuedCard =
    ocrState.status === "queued" && !ocrState.workerOnline;
  const listedQueuedJobs =
    ocrState.status === "queued"
      ? queuedJobs.filter((item) => item.job_id !== ocrState.jobId)
      : queuedJobs;
  const queuedJobsTotalPages = Math.max(
    1,
    Math.ceil(listedQueuedJobs.length / QUEUED_JOBS_PAGE_SIZE),
  );
  const safeQueuedJobsPage = Math.min(
    Math.max(1, queuedJobsPage),
    queuedJobsTotalPages,
  );
  const visibleListedQueuedJobs = listedQueuedJobs.slice(
    (safeQueuedJobsPage - 1) * QUEUED_JOBS_PAGE_SIZE,
    safeQueuedJobsPage * QUEUED_JOBS_PAGE_SIZE,
  );

  return (
    <section
      ref={scanner}
      className={cn(
        "mx-auto flex w-full flex-col gap-2 sm:gap-5",
        cameraStarted ? "max-w-[1120px]" : "max-w-[960px]",
      )}
    >
      <header className="flex items-start justify-between gap-2 pb-0.5 sm:pb-1">
        <div className="min-w-0 break-words">
          <p className="text-label font-semibold text-muted">
            {child.alias} · {tc("switcher.gradeLabel", { grade: child.grade })}
          </p>
          <h1 className="mt-1 text-2xl font-extrabold text-ink sm:text-heading">
            {cameraStarted ? t("scanner.heading") : reading("paper.title")}
          </h1>
          {cameraStarted ? (
            <p className="mt-1.5 max-w-[720px] text-sm leading-6 text-muted sm:mt-2 sm:text-body sm:leading-7">
              {t("scanner.guide")}
            </p>
          ) : null}
        </div>
        {!childScan ? (
          <button
            type="button"
            data-scanner-assistant=""
            aria-label={tCommon("assistant.openAria")}
            title={tCommon("assistant.openAria")}
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-control border border-border bg-white px-2 text-sm font-bold text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-primary sm:px-3"
            onClick={openViReadAssistant}
          >
            <Bot aria-hidden="true" className="size-5" />
            <span className="hidden sm:inline">
              {tCommon("assistant.launcherLabel")}
            </span>
          </button>
        ) : null}
      </header>

      <input
        ref={fileInputRef}
        accept={SCAN_ACCEPT_ATTRIBUTE}
        aria-label={t("scanner.uploadAria")}
        className="sr-only"
        data-testid="local-ocr-file-input"
        disabled={childScan}
        onChange={(event) => handleFileChange(event, child.id)}
        type="file"
      />

      <input
        ref={nativeCameraInputRef}
        accept="image/jpeg"
        aria-label={t("scanner.captureAria")}
        capture="environment"
        className="sr-only"
        data-testid="native-camera-ocr-input"
        disabled={childScan}
        onChange={(event) => handleFileChange(event, child.id)}
        type="file"
      />

      {calmWait ? (
        <ReadingWaitStatus
          testId="scan-review-wait"
          label={
            isReviewing
              ? tRoot("scanInstant.reviewing")
              : tRoot("scanInstant.preparing")
          }
        />
      ) : null}
      {childFailed ? (
        <div
          role="status"
          data-testid="scan-unavailable"
          className="space-y-1 rounded-card border border-border bg-white p-4 sm:p-6"
        >
          <h2 className="text-lg font-extrabold text-ink">
            {tRoot("scanInstant.held")}
          </h2>
          <p className="text-base leading-relaxed text-ink">
            {tRoot("scanInstant.unavailable")}
          </p>
        </div>
      ) : null}
      {offerReading ? (
        <ContinueReviewedReading
          key={child.id}
          childId={child.id}
          onRead={readPrevious}
          keepUploadOpen={isScanProcessing || cameraSending}
        />
      ) : null}
      {calmWait && !locked && !cameraSending ? (
        <Button
          variant="quiet"
          className="min-h-12 self-start"
          data-testid="cancel-queued-ocr-job"
          onClick={handleCancelOcr}
        >
          <X aria-hidden="true" className="size-5" />
          {t("scanner.cancelScan")}
        </Button>
      ) : null}

      {!locked &&
      !calmWait &&
      !(hideOfflineBannerForActiveQueuedCard && !ocrWorker.justRecovered) ? (
        <OcrServiceStatusBanner
          isChecking={ocrWorker.isChecking}
          justRecovered={ocrWorker.justRecovered}
          onDismissRecovered={ocrWorker.dismissRecoveredNotice}
          onRecheck={handleCheckQueuedNow}
          queuedCount={
            queuedJobs.length > 0 ? queuedJobs.length : ocrWorker.queueDepth
          }
          status={ocrWorker.status}
          variant="parent"
        />
      ) : null}

      {!calmWait && ocrState.status === "processing" ? (
        <div
          aria-live="polite"
          className="flex flex-col gap-4 rounded-card border border-border bg-white p-4 sm:p-6"
          role="status"
        >
          <div className="flex items-start gap-3">
            <Sparkles
              aria-hidden="true"
              className="mt-0.5 size-6 shrink-0 animate-spin text-primary"
            />
            <div className="min-w-0 flex-1">
              <span className="inline-flex rounded-full bg-sky px-2.5 py-0.5 text-xs font-bold text-primary">
                {ocrState.stage === "optimizing"
                  ? t("scanner.step1Title")
                  : t("scanner.step2Title")}
              </span>
              <p className="mt-1.5 text-base font-extrabold text-ink">
                {ocrState.stage === "optimizing"
                  ? t("scanner.step1Body")
                  : t("scanner.step2Body")}
              </p>
              <p className="truncate text-sm text-muted">{ocrState.fileName}</p>
            </div>
          </div>
          <ReadingWaitStatus
            label={
              ocrState.stage === "optimizing"
                ? tCommon("aiProgress.preparing")
                : tCommon("aiProgress.uploading")
            }
            testId="scanner-processing-progress"
          />
          <Button
            className="min-h-12 w-full sm:w-auto sm:self-start"
            onClick={handleCancelOcr}
            variant="secondary"
          >
            <X aria-hidden="true" className="size-5" />
            {t("scanner.cancelScan")}
          </Button>
        </div>
      ) : null}

      {!calmWait && ocrState.status === "queued" ? (
        <div
          aria-live="polite"
          className={cn(
            "flex flex-col gap-4 rounded-card border bg-white p-4 sm:p-6",
            ocrState.workerOnline
              ? "border-primary/30"
              : "border-amber-300 bg-amber-50/40",
          )}
          data-ocr-job-status={ocrState.jobStatus}
          data-testid="async-ocr-job-card"
          role="status"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              {ocrState.jobStatus === "CLAIMED" ||
              ocrState.jobStatus === "RUNNING" ? (
                <Sparkles
                  aria-hidden="true"
                  className="mt-0.5 size-6 shrink-0 animate-spin text-primary"
                />
              ) : (
                <Clock3
                  aria-hidden="true"
                  className="mt-0.5 size-6 shrink-0 text-amber-600"
                />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex rounded-full bg-sky px-2.5 py-0.5 text-xs font-bold text-primary">
                    {ocrState.jobStatus === "CLAIMED"
                      ? tCommon("aiProgress.preparing")
                      : ocrState.jobStatus === "RUNNING"
                        ? t("scanner.jobStatusRunning")
                        : ocrState.jobStatus === "FAILED_RETRYABLE"
                          ? t("scanner.jobStatusRetrying")
                          : t("scanner.jobStatusQueued")}
                  </span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-bold",
                      ocrState.workerOnline
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-amber-300 bg-amber-100 text-amber-950",
                    )}
                    data-testid="ocr-worker-online-badge"
                  >
                    {ocrState.workerOnline ? (
                      <>
                        <Wifi aria-hidden="true" className="size-3.5" />
                        {t("scanner.workerOnline")}
                      </>
                    ) : (
                      <>
                        <WifiOff aria-hidden="true" className="size-3.5" />
                        {t("scanner.workerOffline")}
                      </>
                    )}
                  </span>
                </div>
                <p className="mt-2 text-base font-extrabold text-ink">
                  {ocrState.jobStatus === "CLAIMED"
                    ? tCommon("aiProgress.preparing")
                    : ocrState.jobStatus === "RUNNING"
                      ? t("scanner.jobHeadlineRunning")
                      : ocrState.jobStatus === "FAILED_RETRYABLE"
                        ? t("scanner.jobHeadlineRetrying")
                        : ocrState.workerOnline
                          ? t("scanner.jobHeadlineQueuedOnline")
                          : t("scanner.jobHeadlineQueuedOffline")}
                </p>
                {!ocrState.workerOnline &&
                (ocrState.jobStatus === "QUEUED" ||
                  ocrState.jobStatus === "FAILED_RETRYABLE") ? (
                  <p className="mt-1 text-sm text-amber-900/90">
                    {t("scanner.jobSubtitleQueuedOffline")}
                  </p>
                ) : null}
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium text-muted">
                  {showQueuePosition && ocrState.queuePosition ? (
                    <span data-testid="ocr-queue-position">
                      {t("scanner.queuePositionLabel", {
                        position: formatNumber(ocrState.queuePosition),
                      })}
                    </span>
                  ) : null}
                  {formatQueuedTimeLabel(ocrState.createdAt, formatTime) ? (
                    <span data-testid="ocr-queue-created-at">
                      {t("scanner.savedAtLabel", {
                        time: formatQueuedTimeLabel(
                          ocrState.createdAt,
                          formatTime,
                        )!,
                      })}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 truncate text-sm text-muted">
                  {ocrState.fileName}
                </p>
              </div>
            </div>
          </div>
          {isClaimedOrRunning ? (
            <ReadingWaitStatus
              label={
                ocrState.jobStatus === "CLAIMED"
                  ? tCommon("aiProgress.preparing")
                  : tCommon("aiProgress.ocrExtracting")
              }
              testId="scanner-queued-progress"
            />
          ) : null}
          <div className="flex flex-wrap gap-2.5">
            <Button
              className="min-h-12 w-full sm:w-auto"
              data-testid="check-queued-ocr-now"
              disabled={checkingQueueNow}
              onClick={handleCheckQueuedNow}
              variant="secondary"
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-4", checkingQueueNow && "animate-spin")}
              />
              {t("scanner.checkQueueNow")}
            </Button>
            {!ocrState.workerOnline ? (
              <Button
                className="min-h-12 w-full sm:w-auto"
                data-testid="scan-another-while-queued"
                onClick={() => fileInputRef.current?.click()}
                variant="secondary"
              >
                <FileImage aria-hidden="true" className="size-4" />
                {t("scanner.scanAnotherPageQueued")}
              </Button>
            ) : null}
            <Button
              className="min-h-12 w-full sm:w-auto"
              data-testid="cancel-queued-ocr-job"
              onClick={handleCancelOcr}
              variant="secondary"
            >
              <X aria-hidden="true" className="size-5" />
              {ocrState.workerOnline
                ? t("scanner.cancelScan")
                : t("scanner.cancelQueuedTask")}
            </Button>
          </div>
        </div>
      ) : null}

      {!calmWait && !locked && listedQueuedJobs.length > 0 ? (
        <div
          className="flex flex-col gap-3 rounded-card border border-amber-300/90 bg-amber-50/50 p-4"
          data-testid="queued-scan-jobs-list"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-bold text-ink">
              {ocrState.status === "queued"
                ? t("scanner.queuedListHeading", {
                    count: formatNumber(queuedJobs.length),
                  })
                : t(
                    "scanner.queuedListStandaloneHeading",
                    {
                      count: formatNumber(listedQueuedJobs.length),
                    },
                    "Các trang đang lưu trong hàng chờ ({count} trang)",
                  )}
            </p>
            {ocrState.status !== "queued" ? (
              <Button
                className="min-h-11 sm:min-h-9 sm:w-auto"
                data-testid="check-queued-list-now"
                disabled={checkingQueueNow}
                onClick={handleCheckQueuedNow}
                size="compact"
                variant="secondary"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn("size-3.5", checkingQueueNow && "animate-spin")}
                />
                {t("scanner.checkQueueNow")}
              </Button>
            ) : null}
          </div>
          <ul className="space-y-1.5">
            {visibleListedQueuedJobs.map((item) => {
              const qTime = formatQueuedTimeLabel(item.created_at, formatTime);
              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-white/90 px-3 py-2 text-xs"
                  key={item.job_id}
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-semibold text-ink">
                      {item.file_name || "book-page.jpg"}
                    </span>
                    {item.queue_position ? (
                      <span className="ms-2 text-muted">
                        {t("scanner.queuePositionLabel", {
                          position: formatNumber(item.queue_position),
                        })}
                      </span>
                    ) : null}
                    {qTime ? (
                      <span className="ms-2 text-muted">· {qTime}</span>
                    ) : null}
                  </div>
                  <button
                    className="inline-flex min-h-11 items-center gap-1 rounded-control border border-border px-3 font-semibold text-muted hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 sm:min-h-8 sm:px-2.5"
                    onClick={() => handleCancelSpecificQueuedJob(item.job_id)}
                    type="button"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                    {t("scanner.cancelQueuedTask")}
                  </button>
                </li>
              );
            })}
          </ul>
          <PaginationBar
            compact
            onPageChange={setQueuedJobsPage}
            page={safeQueuedJobsPage}
            pageSize={QUEUED_JOBS_PAGE_SIZE}
            total={listedQueuedJobs.length}
          />
        </div>
      ) : null}

      {!locked && ocrState.status === "error" ? (
        <div className="flex flex-col gap-3">
          <StatusMessage title={t("scanner.scanFailedTitle")} tone="error">
            {ocrState.message}
          </StatusMessage>
          <div className="flex flex-wrap gap-3">
            {ocrState.authExpired ? (
              <ButtonLink
                data-scan-reading-action=""
                className="min-h-12 w-full sm:w-auto"
                href="/login"
              >
                {t("scanner.relogin")}
              </ButtonLink>
            ) : null}
            {!ocrState.authExpired &&
            ocrState.retryable &&
            ocrState.file &&
            ocrState.idempotencyKey ? (
              <Button
                className="min-h-12 w-full sm:w-auto"
                onClick={() =>
                  void runLocalOcrUpload(
                    ocrState.file!,
                    ocrState.idempotencyKey!,
                    child.id,
                  )
                }
              >
                <RotateCcw aria-hidden="true" className="size-5" />
                {t("scanner.retryWithSameImage")}
              </Button>
            ) : null}
            <Button
              className="min-h-12 w-full sm:w-auto"
              onClick={handleCancelOcr}
              variant="secondary"
            >
              {t("scanner.chooseAnotherImage")}
            </Button>
          </div>
        </div>
      ) : null}

      {ocrState.status === "succeeded" ? (
        <ReviewedScanResult
          key={ocrState.result.scan_job_id}
          initial={ocrState.result}
          bookId={bookId}
          file={ocrState.file}
          fileName={ocrState.fileName}
          child={child}
          actorId={actorUserId}
          onRead={readPrevious}
          openPage={handleBookPageDetected}
          scanAgain={() => fileInputRef.current?.click()}
          retakePage={() => nativeCameraInputRef.current?.click()}
          retry={() => {
            if (ocrState.file) {
              rememberJob(null);
              void runLocalOcrUpload(
                ocrState.file,
                createIdempotencyKey(),
                child.id,
              );
            }
          }}
        />
      ) : null}

      {showScanner && cameraUnavailable ? (
        <StatusMessage title={t("scanner.cameraNotReadyTitle")} tone="error">
          {t("scanner.cameraNotReadyBody")}
        </StatusMessage>
      ) : null}

      {!showScanner || isScanProcessing ? null : cameraStarted ? (
        <CameraPreview
          actorId={actorUserId}
          childId={child.id}
          bookId={bookId}
          enableScanner
          manualCaptureOnly={manualCaptureOnly}
          pauseForReading={!!quiet}
          onScanPending={setCameraSending}
          onCameraUnavailable={handleCameraUnavailable}
          onScanSubmitted={handleCameraSubmission}
          onScanUnavailable={handleCameraScanError}
          onBookPageDetected={handleBookPageDetected}
          onPickDeviceImage={() => fileInputRef.current?.click()}
        />
      ) : (
        <section
          aria-label={reading("paper.recognize")}
          className="flex flex-col gap-2 rounded-card border border-border bg-white p-3 sm:gap-4 sm:p-4"
        >
          <div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <FileImage
                aria-hidden="true"
                className="size-5 shrink-0 text-primary"
              />
              <h2 className="text-lg font-extrabold text-ink">
                {reading("paper.recognize")}
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-sky px-2 py-1 text-xs font-bold text-primary-hover">
                <Camera aria-hidden="true" className="size-4" />
                {t("scanner.cameraOffTitle")}
              </span>
            </div>
            <p className="mt-1 text-sm leading-5 text-ink sm:leading-relaxed">
              {reading("paper.upload")}
            </p>
          </div>
          <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-3">
            <Button
              className="min-h-14 w-full"
              variant="outline"
              onClick={() => {
                previewChosen.current = true;
                if (ocrState.status === "succeeded") rememberJob(null);
                // Stop watching the previous card, leaving its job intact in
                // the queue. Its late review cannot unmount the new preview.
                if (isScanQueued) {
                  ocrGenerationRef.current += 1;
                  ocrAbortRef.current?.abort();
                  ocrAbortRef.current = null;
                  pollWakeRef.current = null;
                  activeJobIdRef.current = null;
                  setCheckingQueueNow(false);
                  setOcrState({ status: "idle" });
                }
                setCameraUnavailable(false);
                setCameraMode(currentMode);
              }}
            >
              <Camera aria-hidden="true" className="size-5" />
              {t("scanner.enableCameraToScan")}
            </Button>
            <Button
              className="min-h-14 w-full"
              disabled={isScanQueued && ocrState.workerOnline}
              onClick={() => nativeCameraInputRef.current?.click()}
              variant="secondary"
            >
              <Camera aria-hidden="true" className="size-5" />
              {t("scanner.captureNativeCamera")}
            </Button>
            <Button
              className="min-h-14 w-full"
              disabled={isScanQueued && ocrState.workerOnline}
              onClick={() => fileInputRef.current?.click()}
              variant="secondary"
            >
              <FileImage aria-hidden="true" className="size-5" />
              {ocrWorker.status === "unavailable"
                ? t(
                    "scanner.selectImageOfflineQueue",
                    undefined,
                    "Chụp / Tải ảnh vào hàng chờ OCR",
                  )
                : t("scanner.selectImageButton")}
            </Button>
          </div>
        </section>
      )}

      {showScanner && cameraStarted && !cameraUnavailable ? (
        <div className="rounded-card bg-sky p-4">
          <h2 className="font-extrabold text-ink">
            {t("scanner.afterMatchTitle")}
          </h2>
          <p className="mt-2 text-sm text-muted sm:text-body">
            {t("scanner.afterMatchBody")}
          </p>
        </div>
      ) : null}

      {showScanner && !offerReading && (!cameraStarted || cameraUnavailable) ? (
        <ButtonLink
          className="min-h-14 sm:max-w-[400px]"
          href="/books"
          variant="secondary"
        >
          {t("scanner.chooseBookFromLibrary")}
        </ButtonLink>
      ) : null}
      {quiet ? (
        <QuietBookDialog
          context={quiet}
          childId={child.id}
          onExit={closeQuiet}
        />
      ) : null}
    </section>
  );
}

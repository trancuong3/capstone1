import { z } from "zod";
import { requestApi } from "@/lib/api/api-client";
import {
  createLinkedAttemptController,
  raceWithSignal,
} from "@/lib/api/cold-start-retry";
import {
  readingPageDtoSchema,
  sessionPageProgressSchema,
} from "@/lib/api/reading-service";
import { isServiceError } from "@/lib/api/service-error";
import { getApiBaseUrl } from "@/lib/supabase/config";
import type {
  ReadingPageDTO,
  ReadingSessionPageProgressDTO,
} from "@/types/reading";

interface ReadingPageSelection {
  readonly page: ReadingPageDTO;
  readonly progress: ReadingSessionPageProgressDTO;
}

export interface PageMatchService {
  retryCurrentPage(sessionId: string): Promise<ReadingPageDTO>;
  selectPage(
    sessionId: string,
    selectedPageId: string,
  ): Promise<ReadingPageDTO>;
  prefetchPage?(
    sessionId: string,
    pageId: string,
    revisionId: string,
    signal: AbortSignal,
  ): Promise<ReadingPageDTO>;
  selectPageWithProgress?(
    sessionId: string,
    selectedPageId: string,
    prefetch?: { readonly page: ReadingPageDTO | null },
  ): Promise<ReadingPageSelection>;
}

export const cameraSpotlightPointSchema = z.tuple([z.number(), z.number()]);

export const cameraSpotlightLineSchema = z.object({
  line_index: z.number().int().nonnegative(),
  text: z.string(),
  word_count: z.number().int().positive(),
  points: z.array(cameraSpotlightPointSchema).length(4),
});

export type CameraSpotlightLineDTO = z.infer<typeof cameraSpotlightLineSchema>;

export const cameraPageMatchSchema = z.object({
  framing_valid: z.boolean(),
  matched: z.boolean(),
  exact_image: z.boolean().optional(),
  scan_job: z.lazy(() => localOcrPageScanJobSchema).nullish(),
  review_status: z.literal("VERIFIED_LIBRARY_PAGE").nullish(),
  book_id: z.string().optional().nullable(), // Hỗ trợ book_id trả về khi quét tổng quát
  status_code: z.enum([
    "INVALID_IMAGE",
    "TOO_DARK",
    "TOO_BLURRY",
    "OUT_OF_FRAME",
    "FRAME_OK",
    "MATCHED",
    "LOW_CONFIDENCE",
    "SCAN_SUBMITTED",
  ]),
  message: z.string(),
  confidence: z.number().min(0).max(1),
  matched_page: readingPageDtoSchema.nullable(),
  homography_matrix: z.array(z.number()).length(9).nullable().optional(),
  page_quad: z
    .array(cameraSpotlightPointSchema)
    .length(4)
    .nullable()
    .optional(),
  spotlight_lines: z.array(cameraSpotlightLineSchema).optional(),
});

export type CameraPageMatchDTO = z.infer<typeof cameraPageMatchSchema>;

export const localOcrWordSchema = z.object({
  word_index: z.number().int().nonnegative(),
  line_index: z.number().int().nonnegative(),
  text: z.string(),
  normalized_text: z.string(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  ocr_confidence: z.number().min(0).max(1).nullable().optional(),
  accent_alternative: z.string().min(1).max(12).nullish(),
});

export const localOcrProvenanceSchema = z.object({
  engine: z.string(),
  device: z.enum(["cuda", "cpu", "unknown"]),
  engine_statuses: z.record(z.string(), z.string()),
  model_profile: z.string().nullable().optional(),
  checkpoint_sha256: z.string().nullable().optional(),
  model_load_status: z.string().nullable().optional(),
  cloud_ocr_used: z.boolean(),
  elapsed_ms: z.number().int().nonnegative(),
});

export const localOcrPageScanSchema = z.object({
  scan_job_id: z.string(),
  request_id: z.string(),
  idempotency_key: z.string().nullable().optional(),
  status: z.literal("SUCCEEDED"),
  ocr_text: z.string(),
  word_count: z.number().int().nonnegative(),
  words: z.array(localOcrWordSchema),
  provenance: localOcrProvenanceSchema,
  // Older servers provide no review evidence. Treat their result as a draft.
  review_status: z
    .enum(["APPROVED", "VERIFIED_IMAGE", "REVIEW_REQUIRED", "UNAVAILABLE"])
    .optional(),
  review_hint: z.enum(["RETAKE_WITH_MARGIN", "RETAKE_CLEAR_PRINT"]).nullish(),
  parent_draft: z
    .object({ text: z.string(), words: z.array(localOcrWordSchema) })
    .nullish(),
  matched: z.boolean(),
  matched_book_id: z.string().nullable().optional(),
  matched_book_title: z.string().nullable().optional(),
  match_confidence: z.number().min(0).max(1),
  matched_page: readingPageDtoSchema.nullable(),
  message: z.string(),
});

export type LocalOcrPageScanDTO = z.infer<typeof localOcrPageScanSchema>;

export const localOcrScanJobStatusSchema = z.enum([
  "QUEUED",
  "CLAIMED",
  "RUNNING",
  "FAILED_RETRYABLE",
  "SUCCEEDED",
  "DEAD_LETTER",
  "CANCELLED",
]);

export type LocalOcrScanJobStatus = z.infer<typeof localOcrScanJobStatusSchema>;

export const localOcrPageScanJobSchema = z.object({
  job_id: z.string(),
  child_id: z.string().nullish(),
  book_id: z.string().nullish(),
  status: localOcrScanJobStatusSchema,
  worker_online: z.boolean(),
  progress_pct: z.number().min(0).max(100).nullable().optional(),
  worker_phase: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  file_name: z.string().nullable().optional(),
  queue_position: z.number().int().positive().nullable().optional(),
  error_code: z.string().nullable().optional(),
  error_message: z.string().nullable().optional(),
  result: localOcrPageScanSchema.nullable().optional(),
});

export type LocalOcrPageScanJobDTO = z.infer<typeof localOcrPageScanJobSchema>;

export const localOcrPageScanJobListSchema = z.object({
  worker_online: z.boolean(),
  jobs: z.array(localOcrPageScanJobSchema),
});

export type LocalOcrPageScanJobListDTO = z.infer<
  typeof localOcrPageScanJobListSchema
>;

export type OcrWorkerHealthStatus = "ready" | "unavailable" | "unreachable";

export interface OcrWorkerHealthSnapshot {
  readonly status: OcrWorkerHealthStatus;
  readonly mode: string | null;
  readonly ready: boolean;
  readonly workerOnline: boolean;
  readonly queuedCount: number;
  readonly queueDepth: number;
  readonly probeDegraded: boolean;
}

function makeUnreachableSnapshot(): OcrWorkerHealthSnapshot {
  return {
    status: "unreachable",
    mode: null,
    ready: false,
    workerOnline: false,
    queuedCount: 0,
    queueDepth: 0,
    probeDegraded: false,
  };
}

export async function fetchOcrWorkerHealth(
  signal?: AbortSignal,
): Promise<OcrWorkerHealthSnapshot> {
  if (typeof fetch !== "function" || signal?.aborted) {
    return makeUnreachableSnapshot();
  }
  const attemptHandle = createLinkedAttemptController(8_000, signal);
  try {
    const response = await raceWithSignal(
      fetch(`${getApiBaseUrl()}/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: attemptHandle.signal,
      }),
      attemptHandle.signal,
    );
    if (!response.ok) {
      return makeUnreachableSnapshot();
    }
    const raw: unknown = await raceWithSignal(
      response.json(),
      attemptHandle.signal,
    );
    if (!raw || typeof raw !== "object") {
      return makeUnreachableSnapshot();
    }
    const ocr = (raw as Record<string, unknown>).ocr;
    if (!ocr || typeof ocr !== "object" || Array.isArray(ocr)) {
      return makeUnreachableSnapshot();
    }
    const rec = ocr as Record<string, unknown>;
    const mode =
      typeof rec.mode === "string" && rec.mode.trim() ? rec.mode.trim() : null;
    const ready = rec.ready === true;
    const hasExplicitReady = typeof rec.ready === "boolean";
    const probeDegraded = rec.probe_degraded === true;
    const workers = Array.isArray(rec.workers) ? rec.workers : [];
    const anyReadyWorkerOnline = workers.some((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return false;
      }
      const worker = item as Record<string, unknown>;
      if (!worker.online || worker.ready === false) {
        return false;
      }
      const workerStatus =
        typeof worker.status === "string"
          ? worker.status.trim().toUpperCase()
          : "";
      if (
        workerStatus === "DEGRADED" ||
        workerStatus === "STARTING" ||
        workerStatus === "OFFLINE"
      ) {
        return false;
      }
      return true;
    });
    const workerOnline = hasExplicitReady
      ? ready
      : mode === "remote_worker"
        ? anyReadyWorkerOnline
        : false;
    const queueObj =
      rec.queue && typeof rec.queue === "object"
        ? (rec.queue as Record<string, unknown>)
        : null;
    const queueDepth =
      typeof queueObj?.queued === "number" && Number.isFinite(queueObj.queued)
        ? Math.max(0, Math.floor(queueObj.queued))
        : 0;
    const status: OcrWorkerHealthStatus = probeDegraded
      ? "unreachable"
      : workerOnline
        ? "ready"
        : "unavailable";
    return {
      status,
      mode,
      ready,
      workerOnline,
      queuedCount: queueDepth,
      queueDepth,
      probeDegraded,
    };
  } catch {
    return makeUnreachableSnapshot();
  } finally {
    attemptHandle.cleanup();
  }
}

// A local enqueue can include up to 120 s of OCR before a job ID exists.
// A synchronous review also checks the whole page and overlapping details.
// Allow the same bounded wait as the job screen, with the caller's abort
// signal still active. Neither a timeout nor a missed response retries a POST.
const SCAN_ENQUEUE_MS = 150_000;
const SCAN_REVIEW_MS = 12 * 60_000;

export async function enqueueScanPageOcrJob(
  file: Blob,
  options: {
    readonly fileName?: string;
    readonly bookId?: string;
    readonly childId?: string;
    readonly idempotencyKey?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<LocalOcrPageScanJobDTO> {
  const formData = new FormData();
  formData.append("file", file, options.fileName || "book-page.jpg");
  if (options.bookId) formData.append("book_id", options.bookId);
  if (options.childId) formData.append("child_id", options.childId);
  if (options.idempotencyKey) {
    formData.append("idempotency_key", options.idempotencyKey);
  }
  return requestApi(
    "/reading/scan-page-ocr/jobs",
    localOcrPageScanJobSchema,
    options.signal,
    {
      method: "POST",
      body: formData,
      timeoutMs: SCAN_ENQUEUE_MS,
    },
  );
}

export async function lastReviewedScanPage(
  childId: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ child_id: childId });
  return requestApi(
    `/reading/scan-page-ocr/last-reviewed?${params.toString()}`,
    z
      .object({
        child_id: z.string().min(1),
        page_id: z.string().min(1),
        book_id: z.string().min(1),
        page_revision_id: z.guid(),
        page_number: z.number().int().positive(),
        visibility_scope: z.enum(["CATALOG", "PARENT_PRIVATE"]),
      })
      .nullable(),
    signal,
    { method: "GET", bypassCache: true },
  );
}

export async function reviewEditedScan(
  jobId: string,
  file: File,
  text: string,
  signal: AbortSignal,
): Promise<LocalOcrPageScanDTO> {
  const body = new FormData();
  body.append("file", file, file.name);
  body.append("text", text);
  return requestApi(
    `/reading/scan-page-ocr/jobs/${encodeURIComponent(jobId)}/review`,
    localOcrPageScanSchema,
    signal,
    { method: "POST", body, timeoutMs: SCAN_REVIEW_MS },
  );
}

export async function listScanPageOcrJobs(
  options: {
    readonly childId?: string;
    readonly bookId?: string;
    readonly activeOnly?: boolean;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<LocalOcrPageScanJobListDTO> {
  const params = new URLSearchParams();
  params.set("active_only", options.activeOnly === false ? "false" : "true");
  if (options.childId) params.set("child_id", options.childId);
  if (options.bookId) params.set("book_id", options.bookId);
  if (typeof options.limit === "number" && Number.isFinite(options.limit)) {
    params.set(
      "limit",
      String(Math.max(1, Math.min(20, Math.floor(options.limit)))),
    );
  }
  return requestApi(
    `/reading/scan-page-ocr/jobs?${params.toString()}`,
    localOcrPageScanJobListSchema,
    options.signal,
    { method: "GET", bypassCache: true },
  );
}

export async function getScanPageOcrJob(
  jobId: string,
  signal?: AbortSignal,
): Promise<LocalOcrPageScanJobDTO> {
  return requestApi(
    `/reading/scan-page-ocr/jobs/${encodeURIComponent(jobId)}`,
    localOcrPageScanJobSchema,
    signal,
    { method: "GET", bypassCache: true },
  );
}

export async function cancelScanPageOcrJob(
  jobId: string,
  signal?: AbortSignal,
): Promise<LocalOcrPageScanJobDTO> {
  return requestApi(
    `/reading/scan-page-ocr/jobs/${encodeURIComponent(jobId)}`,
    localOcrPageScanJobSchema,
    signal,
    { method: "DELETE" },
  );
}

export async function scanPageImageWithLocalOcr(
  file: Blob,
  options: {
    readonly fileName?: string;
    readonly bookId?: string;
    readonly childId?: string;
    readonly idempotencyKey?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<LocalOcrPageScanDTO> {
  const formData = new FormData();
  formData.append("file", file, options.fileName || "book-page.jpg");
  if (options.bookId) formData.append("book_id", options.bookId);
  if (options.childId) formData.append("child_id", options.childId);
  if (options.idempotencyKey) {
    formData.append("idempotency_key", options.idempotencyKey);
  }
  return requestApi(
    "/reading/scan-page-ocr",
    localOcrPageScanSchema,
    options.signal,
    {
      method: "POST",
      body: formData,
      timeoutMs: SCAN_REVIEW_MS,
    },
  );
}

export function getCameraScanSubmission(
  submissionId: string,
  childId: string,
  bookId?: string,
  signal?: AbortSignal,
): Promise<LocalOcrPageScanJobDTO> {
  const query = new URLSearchParams({ child_id: childId });
  if (bookId) query.set("book_id", bookId);
  return requestApi(
    `/reading/scan-page-ocr/submissions/${encodeURIComponent(submissionId)}?${query}`,
    localOcrPageScanJobSchema,
    signal,
    { method: "GET", bypassCache: true, maxRetries: 0, timeoutMs: 8_000 },
  );
}

interface CameraReviewRequest {
  readonly childId: string;
  readonly submissionId: string;
}

/**
 * Gửi frame ảnh chụp từ camera lên ViRead Vision Backend để kiểm tra khung
 * và nhận diện trang sách thuộc cuốn `bookId`.
 */
export async function scanCameraFrameForBook(
  bookId: string,
  imageBlob: Blob,
  signal?: AbortSignal,
  review?: CameraReviewRequest,
): Promise<CameraPageMatchDTO> {
  return submitCameraFrame(
    `/reading/books/${encodeURIComponent(bookId)}/match-page`,
    imageBlob,
    signal,
    review,
    bookId,
  );
}

export async function scanCameraFrameGlobal(
  imageBlob: Blob,
  signal?: AbortSignal,
  review?: CameraReviewRequest,
): Promise<CameraPageMatchDTO> {
  return submitCameraFrame("/reading/match-page", imageBlob, signal, review);
}

async function submitCameraFrame(
  path: string,
  imageBlob: Blob,
  signal?: AbortSignal,
  review?: CameraReviewRequest,
  bookId?: string,
): Promise<CameraPageMatchDTO> {
  const formData = new FormData();
  formData.append("file", imageBlob, "camera-frame.jpg");
  const reviewChildId = review?.childId;
  const submissionId = review?.submissionId;
  if (reviewChildId && submissionId) {
    formData.append("child_id", reviewChildId);
    formData.append("idempotency_key", submissionId);
  }

  try {
    return await requestApi(path, cameraPageMatchSchema, signal, {
      method: "POST",
      body: formData,
      ...(reviewChildId ? { timeoutMs: SCAN_ENQUEUE_MS } : {}),
    });
  } catch (error) {
    // A dropped response leaves the upload outcome unknown. Look up this
    // submission once. Never resubmit pixels or guess from the latest job.
    if (
      !submissionId ||
      !reviewChildId ||
      signal?.aborted ||
      !isServiceError(error) ||
      ![0, 408, 502, 504].includes(error.status)
    )
      throw error;
    const job = await getCameraScanSubmission(
      submissionId,
      reviewChildId,
      bookId,
      signal,
    );
    if (
      job.child_id !== reviewChildId ||
      (job.book_id ?? null) !== (bookId ?? null)
    )
      throw new Error("Camera receipt does not match this reader");
    return {
      status_code: "SCAN_SUBMITTED",
      scan_job: job,
      framing_valid: true,
      matched: false,
      matched_page: null,
      confidence: 0,
      message: "",
    };
  }
}

export function createPageMatchService(): PageMatchService {
  const getCurrentPage = (sessionId: string) =>
    requestApi(
      `/reading/sessions/${encodeURIComponent(sessionId)}/page`,
      readingPageDtoSchema,
      undefined,
      { bypassCache: true },
    );

  async function selectPageWithProgress(
    sessionId: string,
    selectedPageId: string,
    prefetch?: { readonly page: ReadingPageDTO | null },
  ): Promise<ReadingPageSelection> {
    // Lưu trang đích trên máy chủ trước khi đổi nội dung. Chỉ dùng trang đã tải trước khi
    // cả mã trang và phiên bản trùng với tiến độ vừa nhận.
    const progress = await requestApi(
      `/reading/sessions/${encodeURIComponent(sessionId)}/navigate`,
      sessionPageProgressSchema,
      undefined,
      {
        method: "POST",
        body: { target_page_id: selectedPageId },
      },
    );
    const selected = progress.pages[progress.current_index];
    const prefetchedPage = prefetch?.page;
    const page =
      prefetchedPage &&
      selected?.page_id === selectedPageId &&
      progress.current_page_id === selectedPageId &&
      prefetchedPage.page_id === selectedPageId &&
      prefetchedPage.page_revision_id === selected.page_revision_id
        ? prefetchedPage
        : await getCurrentPage(sessionId);
    return { page, progress };
  }

  return {
    retryCurrentPage: getCurrentPage,
    selectPage: async (sessionId, selectedPageId) => {
      const { page } = await selectPageWithProgress(sessionId, selectedPageId);
      return page;
    },
    prefetchPage: (sessionId, pageId, revisionId, signal) => {
      const query = new URLSearchParams({
        session_id: sessionId,
        revision_id: revisionId,
      });
      return requestApi(
        `/reading/pages/${encodeURIComponent(pageId)}?${query}`,
        readingPageDtoSchema,
        signal,
        { bypassCache: true, maxRetries: 0 },
      );
    },
    selectPageWithProgress,
  };
}

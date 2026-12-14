import { apiQuery, requestApi } from "@/lib/api/api-client";
import { isServiceError } from "@/lib/api/service-error";
import { translateRuntime } from "@/lib/i18n/runtime";
import {
  adminKaraokeDetailSchema,
  adminKaraokeListSchema,
  karaokePreviewSchema,
  type AudioRole,
  karaokeValidationSchema,
  type KaraokeSongCreate,
  type KaraokeDraftWrite,
} from "@/types/karaoke";
import { z } from "zod";
import {
  draftReferencePreviewSchema,
  fingerprintSchema,
  processingCapabilitiesSchema,
  processingCancelSchema,
  processingDraftRequestSchema,
  processingJobListSchema,
  processingJobSchema,
  processingPreviewSchema,
  processingRetrySchema,
  processingReviewRequestSchema,
  processingStartSchema,
  type ProcessingDraftRequest,
  type ProcessingJob,
  type ProcessingRetry,
  type ProcessingReviewRequest,
  type ProcessingStart,
} from "@/types/karaoke-processing";

const root = "/karaoke/admin/songs";
function path(id: string) {
  return `${root}/${z.guid().parse(id)}`;
}
const detail = (id: string) =>
  adminKaraokeDetailSchema.refine((value) => value.song_id === id);
function jobPath(id: string, jobId?: string) {
  return `${path(id)}/processing-jobs${jobId ? `/${z.guid().parse(jobId)}` : ""}`;
}
// Kiểm tra cả bài, nháp và mã tác vụ để một phản hồi cũ không được hiển thị khi quản trị viên
// đã chuyển sang bài khác.
const jobResponse = (songId: string, draftId: string, jobId?: string) =>
  processingJobSchema.refine(
    (job) =>
      job.song_id === songId &&
      job.draft_version_id === draftId &&
      (!jobId || job.id === jobId),
  );

/**
 * API cho admin quản lý bài, bản nháp, tệp media, xử lý tự động và xuất bản.
 * Các thay đổi gửi revision để server phát hiện chỉnh sửa đồng thời.
 */
export function createAdminKaraokeService() {
  return {
    getProcessingCapabilities(signal?: AbortSignal) {
      return requestApi(
        "/karaoke/admin/processing-capabilities",
        processingCapabilitiesSchema,
        signal,
      );
    },
    uploadReference(
      id: string,
      file: File,
      revision: number,
      draftId: string,
      signal?: AbortSignal,
    ) {
      const body = new FormData();
      body.set("file", file);
      body.set("expected_revision", String(revision));
      body.set("draft_version_id", z.guid().parse(draftId));
      return requestApi(
        `${path(id)}/draft/reference-audio`,
        detail(id),
        signal,
        { method: "POST", body },
      );
    },
    removeReference(
      id: string,
      body: ProcessingDraftRequest,
      signal?: AbortSignal,
    ) {
      return requestApi(
        `${path(id)}/draft/reference-audio`,
        detail(id),
        signal,
        { method: "DELETE", body: processingDraftRequestSchema.parse(body) },
      );
    },
    startProcessing(id: string, body: ProcessingStart, signal?: AbortSignal) {
      const parsed = processingStartSchema.parse(body);
      return requestApi(
        jobPath(id),
        jobResponse(id, parsed.draft_version_id).refine(
          (job) =>
            job.base_revision === parsed.expected_revision &&
            job.mode === parsed.mode &&
            job.source_kind === parsed.source_kind,
        ),
        signal,
        { method: "POST", body: parsed },
      );
    },
    listProcessing(
      id: string,
      query: { limit?: number; offset?: number } = {},
      signal?: AbortSignal,
    ) {
      const limit = z
        .number()
        .int()
        .min(1)
        .max(50)
        .parse(query.limit ?? 10);
      const offset = z
        .number()
        .int()
        .nonnegative()
        .parse(query.offset ?? 0);
      return requestApi(
        `${jobPath(id)}${apiQuery({ limit, offset })}`,
        processingJobListSchema.refine(
          (list) =>
            list.limit === limit &&
            list.offset === offset &&
            list.items.every((job) => job.song_id === id),
        ),
        signal,
      );
    },
    getProcessing(
      id: string,
      jobId: string,
      draftId: string,
      signal?: AbortSignal,
    ) {
      return requestApi(
        jobPath(id, jobId),
        jobResponse(id, z.guid().parse(draftId), jobId),
        signal,
      );
    },
    cancelProcessing(
      id: string,
      jobId: string,
      draftId: string,
      signal?: AbortSignal,
    ) {
      const body = processingCancelSchema.parse({ draft_version_id: draftId });
      return requestApi(
        `${jobPath(id, jobId)}/cancel`,
        jobResponse(id, draftId, jobId),
        signal,
        { method: "POST", body },
      );
    },
    retryProcessing(
      id: string,
      jobId: string,
      body: ProcessingRetry,
      signal?: AbortSignal,
    ) {
      const parsed = processingRetrySchema.parse(body);
      return requestApi(
        `${jobPath(id, jobId)}/retry`,
        jobResponse(id, parsed.draft_version_id).refine(
          (job) =>
            job.base_revision === parsed.expected_revision && job.id !== jobId,
        ),
        signal,
        { method: "POST", body: parsed },
      );
    },
    getProcessingPreview(job: ProcessingJob, signal?: AbortSignal) {
      return requestApi(
        `${jobPath(job.song_id, job.id)}/preview`,
        processingPreviewSchema.refine(
          (preview) =>
            preview.job_id === job.id &&
            preview.song_id === job.song_id &&
            preview.draft_version_id === job.draft_version_id &&
            preview.base_revision === job.base_revision &&
            preview.input_fingerprint === job.input_fingerprint,
        ),
        signal,
      );
    },
    getDraftReferencePreview(
      id: string,
      revision: number,
      draftId: string,
      fingerprint: string,
      signal?: AbortSignal,
    ) {
      z.guid().parse(draftId);
      fingerprintSchema.parse(fingerprint);
      return requestApi(
        `${path(id)}/draft/reference-preview`,
        draftReferencePreviewSchema.refine(
          (preview) =>
            preview.song_id === id &&
            preview.draft_version_id === draftId &&
            preview.revision === revision &&
            preview.content_fingerprint === fingerprint,
        ),
        signal,
      );
    },
    applyProcessing(
      id: string,
      jobId: string,
      body: ProcessingDraftRequest,
      signal?: AbortSignal,
    ) {
      const parsed = processingDraftRequestSchema.parse(body);
      return requestApi(
        `${jobPath(id, jobId)}/apply`,
        detail(id).refine(
          (value) => value.draft?.id === parsed.draft_version_id,
        ),
        signal,
        { method: "POST", body: parsed },
      );
    },
    confirmReview(
      id: string,
      body: ProcessingReviewRequest,
      signal?: AbortSignal,
    ) {
      // Khi xác nhận nghe, chỉ chấp nhận phản hồi đã duyệt đúng dấu nội dung vừa gửi. Mọi thay
      // đổi sau đó cần được kiểm tra lại.
      const parsed = processingReviewRequestSchema.parse(body);
      return requestApi(
        `${path(id)}/draft/review`,
        detail(id).refine(
          (value) =>
            value.draft?.id === parsed.draft_version_id &&
            value.processing_review?.reviewed === true &&
            value.processing_review.current_content_fingerprint ===
              parsed.content_fingerprint,
        ),
        signal,
        { method: "POST", body: parsed },
      );
    },
    list(
      query: {
        search?: string;
        status?: "DRAFT" | "PUBLISHED" | "HIDDEN";
        offset?: number;
      },
      signal?: AbortSignal,
    ) {
      return requestApi(
        `${root}${apiQuery({ ...query, limit: 12 })}`,
        adminKaraokeListSchema,
        signal,
      );
    },
    get(id: string, signal?: AbortSignal) {
      return requestApi(path(id), detail(id), signal);
    },
    create(body: KaraokeSongCreate, signal?: AbortSignal) {
      return requestApi(root, adminKaraokeDetailSchema, signal, {
        method: "POST",
        body,
      });
    },
    createDraft(id: string, revision: number, signal?: AbortSignal) {
      return requestApi(`${path(id)}/draft`, detail(id), signal, {
        method: "POST",
        body: { expected_revision: revision },
      });
    },
    save(id: string, body: KaraokeDraftWrite, signal?: AbortSignal) {
      return requestApi(`${path(id)}/draft`, detail(id), signal, {
        method: "PUT",
        body,
      });
    },
    upload(
      id: string,
      kind: "audio" | "cover",
      file: File,
      revision: number,
      draftId: string,
      signal?: AbortSignal,
      role?: AudioRole,
      keepExistingAsGuide = false,
    ) {
      const body = new FormData();
      if (role) {
        body.set(
          "audio_role",
          keepExistingAsGuide ? "INSTRUMENTAL_KEEP_GUIDE" : role,
        );
      }
      body.set("file", file);
      body.set("expected_revision", String(revision));
      body.set("draft_version_id", draftId);
      // Backend cũ có thể bỏ qua trường mới. Chỉ báo lưu đúng loại khi response xác nhận.
      const schema = role
        ? detail(id).refine(
            (value) =>
              value.draft?.audio_layout === "PAIR" ||
              (!keepExistingAsGuide && value.draft?.audio_layout === role),
          )
        : detail(id);
      return requestApi(`${path(id)}/draft/${kind}`, schema, signal, {
        method: "POST",
        body,
      });
    },
    validate(
      id: string,
      revision: number,
      draftId: string,
      signal?: AbortSignal,
    ) {
      return requestApi(
        `${path(id)}/draft/validation`,
        karaokeValidationSchema.refine(
          (v) => v.revision === revision && v.draft_version_id === draftId,
        ),
        signal,
      );
    },
    preview(
      id: string,
      revision: number,
      draftId: string,
      signal?: AbortSignal,
    ) {
      return requestApi(
        `${path(id)}/draft/preview`,
        karaokePreviewSchema.refine(
          (v) =>
            v.song_id === id &&
            v.revision === revision &&
            v.version_id === draftId,
        ),
        signal,
      );
    },
    // Xuất bản gắn với lần lưu cuối cùng và thông tin đã nghe. Thao tác hiện hoặc ẩn bên dưới
    // chỉ đổi khả năng tìm thấy bản đã phát hành.
    publish(
      id: string,
      revision: number,
      draftId: string,
      signal?: AbortSignal,
      review?: {
        confirmed_listened: boolean;
        confirmed_shared_timing: boolean;
      },
    ) {
      return requestApi(`${path(id)}/publish`, detail(id), signal, {
        method: "POST",
        body: {
          expected_revision: revision,
          draft_version_id: draftId,
          ...review,
        },
      });
    },
    visibility(
      id: string,
      revision: number,
      visible: boolean,
      signal?: AbortSignal,
    ) {
      return requestApi(`${path(id)}/visibility`, detail(id), signal, {
        method: "PATCH",
        body: { expected_revision: revision, visible },
      });
    },
  };
}
export type AdminKaraokeService = ReturnType<typeof createAdminKaraokeService>;

export function karaokeErrorMessage(error: unknown) {
  if (isServiceError(error)) {
    switch (error.status) {
      case 401:
        return translateRuntime("admin.karaoke.errors.status401");
      case 403:
        return translateRuntime("admin.karaoke.errors.status403");
      case 404:
        return translateRuntime("admin.karaoke.errors.status404");
      case 409:
        return translateRuntime("admin.karaoke.errors.status409");
      case 413:
        return translateRuntime("admin.karaoke.errors.status413");
      case 415:
        return translateRuntime("admin.karaoke.errors.status415");
      case 422:
        return translateRuntime("admin.karaoke.errors.status422");
      case 424:
        return "Cơ sở dữ liệu Karaoke thiếu bảng hoặc cột cần thiết. Quản trị hệ thống cần kiểm tra các migration Karaoke trước khi thử lại.";
      case 429:
        return translateRuntime("admin.karaoke.errors.status429");
      case 503:
        return translateRuntime("admin.karaoke.errors.status503");
    }
  }
  return translateRuntime("admin.karaoke.errors.fallback");
}

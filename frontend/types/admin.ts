import type { BookLifecycleStatus, BookListItemDTO } from "@/types/book";
import type { ISODateTime, UUID } from "@/types/profile";
import type { PageRevisionVerificationStatus } from "@/types/reading";

/** Thông tin đăng nhập quản trị; sau xác thực còn phải kiểm tra hồ sơ admin đang hoạt động. */
export interface AdminLoginRequest {
  readonly email: string;
  readonly password: string;
}

/** Danh tính đã xác nhận cho UI admin; trường role ở UI không thay kiểm tra quyền trên server. */
export interface AdminSessionUI {
  readonly actor_id: UUID;
  readonly role: "admin";
  readonly display_name: string;
}

export interface AdminParentProfileItemDTO {
  readonly id: UUID;
  readonly display_name: string | null;
  readonly created_at: ISODateTime;
  readonly children_count: number;
}

export interface AdminParentDirectoryDTO {
  readonly items: readonly AdminParentProfileItemDTO[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface AdminParentDetailChildDTO {
  readonly id: UUID;
  readonly alias: string;
  readonly grade: number;
  readonly created_at: ISODateTime;
}

export type AdminParentContactInfoStatus =
  "available" | "not_configured" | "user_not_found" | "lookup_failed";

export interface AdminParentDetailDTO {
  readonly id: UUID;
  readonly display_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly created_at: ISODateTime;
  readonly children: readonly AdminParentDetailChildDTO[];
  readonly contact_info_status: AdminParentContactInfoStatus;
}

// Các trường metadata mà form quản trị được phép ghi khi tạo hoặc sửa sách.
export interface AdminBookCreateDTO {
  readonly name: string;
  readonly title: string;
  readonly author: string | null;
  readonly min_grade: number;
  readonly max_grade: number;
}

export type AdminBookUpdateDTO = AdminBookCreateDTO;

// Bộ lọc kho quản trị kết hợp từ khóa, vòng đời sách và trạng thái duyệt nội dung.
export interface AdminBookQueryUI {
  readonly search?: string;
  readonly lifecycle_status?: BookLifecycleStatus;
  readonly verification_status?: PageRevisionVerificationStatus;
}

export interface AdminBookListItemUI {
  readonly book: AdminBookDTO;
  readonly page_count: number;
  readonly processing_count: number;
  readonly needs_review_count: number;
  readonly verified_count: number;
  readonly parent_catalog_eligible: boolean;
}

export interface AdminPageProcessingDTO {
  readonly page_id: UUID;
  readonly page_revision_id: UUID;
  readonly revision_no: number;
  readonly verification_status: PageRevisionVerificationStatus;
  readonly lifecycle_status: BookLifecycleStatus;
  readonly ocr_preview_metadata: Record<string, unknown>;
  readonly verified_at: ISODateTime | null;
  readonly current_verified_revision_id: UUID | null;
}

export interface AdminPageListItemUI {
  readonly book_id: UUID;
  readonly page_number: number;
  readonly processing: AdminPageProcessingDTO;
  readonly text_preview?: string | null;
}

export interface AdminPageLifecycleDTO {
  readonly page_id: UUID;
  readonly book_id: UUID;
  readonly page_number: number;
  readonly lifecycle_status: "RETIRED";
}

export type AdminOcrReviewStatus =
  | "matched"
  | "suspect"
  | "needs_review"
  | "engine_agreement"
  | "engine_disagreement"
  | "reference_match"
  | "confirmed_mismatch"
  | "verified";

export type AdminOcrScoreSource =
  | "tesseract_raw_word_score_v1"
  | "dual_engine_consensus_v1"
  | "paddle_line_score_v1"
  | "ocr_calibrated_word_accuracy_v1";

export type AdminOcrEngineStatus =
  | "not_installed"
  | "not_initialized"
  | "not_run"
  | "processing"
  | "success"
  | "no_result"
  | "error"
  | "disabled";

export interface AdminOcrWordEvidenceDTO {
  readonly contract:
    | "dual_engine_agreement_v2"
    | "hybrid_ocr_evidence_v3"
    | "hybrid_ocr_evidence_v4"
    | "tesseract_raw_word_score_v1"
    | "ocr_calibrated_word_accuracy_v1";
  readonly engine_outputs: Readonly<Record<string, string | null>>;
  readonly engine_statuses?: Readonly<Record<string, AdminOcrEngineStatus>>;
  readonly engine_errors?: Readonly<Record<string, string>>;
  readonly paddle_token_index?: number | null;
  readonly vietocr_token_index?: number | null;
  readonly source_text?: string | null;
  readonly alignment: string;
  readonly engine_agreement_score: number | null;
  readonly calibrated_word_accuracy: number | null;
  readonly verification_source: "admin" | "verified_revision" | null;
  readonly reference_text: string | null;
  readonly reference_alignment?: string | null;
  readonly selected_engine?: "paddleocr" | "vietocr" | "tesseract" | null;
  readonly selection_reason?: string | null;
  readonly bbox_quality?: string | null;
  readonly crop_quality?: string | null;
  readonly crop_evidence?: Readonly<Record<string, unknown>> | null;
  readonly review_reason: string;
}

export interface AdminRevisionWordDTO {
  readonly word_index: number;
  readonly line_index: number;
  readonly text: string;
  readonly normalized_text: string;
  readonly bbox: readonly [number, number, number, number];
  readonly ocr_confidence: number | null;
  readonly review_color_group?: "green" | "yellow" | "red";
  /** Box quality, independent of the text color. */
  readonly geometry_quality?: "good" | "weak" | "invalid" | "not_assessed";
  /** Punctuation verdict, independent of the text color. */
  readonly punctuation_status?:
    "correct" | "incorrect" | "uncertain" | "consistent" | "not_assessed";
  readonly ocr_review_status?: AdminOcrReviewStatus;
  readonly ocr_score_source?: AdminOcrScoreSource | null;
  readonly ocr_evidence?: AdminOcrWordEvidenceDTO | null;
}

export interface AdminPageRevisionDetailDTO {
  readonly page_id: UUID;
  readonly page_revision_id: UUID;
  readonly revision_no: number;
  readonly verification_status: PageRevisionVerificationStatus;
  readonly lifecycle_status: BookLifecycleStatus;
  readonly original_ocr_text?: string | null;
  readonly draft_text: string | null;
  readonly words: readonly AdminRevisionWordDTO[];
  readonly ocr_metadata: Record<string, unknown>;
  readonly created_at: ISODateTime;
  readonly verified_at: ISODateTime | null;
  readonly verified_by: UUID | null;
}

export interface AdminRevisionSummaryUI {
  readonly page_revision_id: UUID;
  readonly revision_no: number;
  readonly verification_status: PageRevisionVerificationStatus;
  readonly created_at: ISODateTime;
  readonly is_current_verified: boolean;
}

export interface AdminPageImageUI {
  readonly page_id: UUID;
  readonly page_revision_id?: UUID | null;
  readonly page_number: number;
  readonly preview_url: string;
  readonly width: number;
  readonly height: number;
}

export type AdminImageUploadMimeType =
  "image/jpeg" | "image/png" | "image/webp";

export type AdminDocumentUploadMimeType =
  | "image/bmp"
  | "image/x-ms-bmp"
  | "image/tiff"
  | "application/pdf"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export type AdminUploadMimeType =
  AdminImageUploadMimeType | AdminDocumentUploadMimeType;

export interface AdminPageUploadInputUI {
  readonly client_id: string;
  readonly file_name: string;
  readonly mime_type: AdminUploadMimeType;
  readonly size_bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly upload_kind?: "image" | "document";
  /** Browser File is sent as multipart/form-data; the server validates actual bytes and dimensions. */
  readonly file: File;
}

export interface AdminPageUploadProgressUI {
  readonly client_id: string;
  /** Server jobs for this file only. A document can produce multiple pages. */
  readonly ocr_job_ids?: readonly string[];
  readonly file_name?: string;
  readonly progress_percent: number;
  readonly status:
    "QUEUED" | "QUEUED_OFFLINE" | "UPLOADING" | "PROCESSING" | "FAILED";
  readonly queued_offline?: boolean;
  readonly error_message?: string;
  readonly created_pages_count?: number;
  readonly skipped_empty_count?: number;
  readonly failed_pages_count?: number;
  readonly summary_message?: string;
}

export interface AdminDocumentPageResultDTO {
  readonly source_page: number;
  readonly status: "SUCCEEDED" | "SKIPPED_EMPTY" | "FAILED";
  readonly page_id: UUID | null;
  readonly page_number: number | null;
  readonly revision: AdminPageRevisionDetailDTO | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
}

export interface AdminDocumentUploadResponseDTO {
  readonly book_id: UUID;
  readonly file_name: string;
  readonly source_format:
    "JPEG" | "PNG" | "WEBP" | "BMP" | "TIFF" | "PDF" | "DOCX";
  readonly total_source_pages: number;
  readonly created_pages_count: number;
  readonly skipped_empty_count: number;
  readonly failed_pages_count: number;
  readonly pages: readonly AdminDocumentPageResultDTO[];
}

export interface AdminRevisionVerifyRequestDTO {
  readonly page_revision_id: UUID;
  readonly workflow_id?: UUID | null;
  readonly corrected_text: string;
  readonly words: readonly AdminRevisionWordDTO[];
  readonly proofread_audit: {
    readonly mode:
      "AI_CHECKED" | "AI_AUTO_VERIFIED" | "MANUAL_FALLBACK" | "ADMIN_EDITED";
    readonly checked_text: string;
    readonly suggestions: readonly {
      readonly word_index: number;
      readonly original: string;
      readonly proposed: string;
      readonly decision: "ACCEPTED" | "REJECTED";
    }[];
    readonly reason_code?: "AI_CHECK_UNAVAILABLE" | null;
  };
}

export interface StatusPatchDTO {
  readonly status: BookLifecycleStatus;
}

export interface AuditLogDTO {
  readonly id: UUID;
  readonly actor_id: UUID | null;
  readonly action: string;
  readonly resource_type: string;
  readonly resource_id: UUID | null;
  readonly request_id: string | null;
  readonly created_at: ISODateTime;
  readonly metadata: Record<string, unknown>;
}

export interface AuditLogQueryUI {
  readonly action?: string;
  readonly resource_type?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface AuditLogPageDTO {
  readonly items: readonly AuditLogDTO[];
  readonly next_cursor: string | null;
}

export type OperationalHealthStatusUI = "HEALTHY" | "DEGRADED" | "UNAVAILABLE";

export type HealthOperationalStateUI =
  | "Healthy"
  | "Degraded"
  | "Offline"
  | "Queued"
  | "Quota exhausted"
  | "Unsupported"
  | "Unknown"
  | "Standby"
  | "Scheduled"
  | "Local only";

export type RuntimeHealthDetailUI =
  | "installed"
  | "initialized"
  | "loaded"
  | "healthy"
  | "failed"
  | "unknown"
  | "disabled"
  | "standby"
  | "cached"
  | "client_side"
  | "cloud_ready"
  | "scheduled"
  | "remote_delegated"
  | "local_only";

export type HealthServiceGroupUI = "core" | "voice" | "ocr" | "workers";

export type HealthExecutionModeUI =
  | "always_on"
  | "in_process"
  | "on_demand"
  | "cron_scheduled"
  | "remote_worker"
  | "remote_delegated"
  | "precomputed_cache"
  | "browser_wasm"
  | "cloud_ai"
  | "local_only"
  | "disabled_opt_in";

export type HealthCriticalityUI = "core" | "important" | "optional";

export interface HealthServiceItemUI {
  readonly id: string;
  readonly label: string;
  readonly status: OperationalHealthStatusUI;
  readonly operational_state?: HealthOperationalStateUI | null;
  readonly checked_at: ISODateTime;
  readonly safe_message: string;
  readonly detail_status?: RuntimeHealthDetailUI | null;
  readonly last_success_at?: ISODateTime | null;
  readonly oldest_pending_job_age_seconds?: number | null;
  readonly queue_depth?: number | null;
  readonly last_error?: string | null;
  readonly service_group?: HealthServiceGroupUI | null;
  readonly execution_mode?: HealthExecutionModeUI | null;
  readonly criticality?: HealthCriticalityUI | null;
  readonly action_hint?: string | null;
  readonly can_wake?: boolean;
}

export interface AudioCacheHealthSummaryUI {
  readonly entry_count: number;
  readonly storage_used_bytes: number;
  readonly storage_quota_bytes: number;
  readonly daily_egress_bytes: number;
  readonly daily_egress_limit_bytes?: number | null;
  readonly cache_hit_ratio: number | null;
  readonly quota_exhausted?: boolean;
}

export interface HealthSnapshotUI {
  readonly overall_status: OperationalHealthStatusUI;
  readonly checked_at: ISODateTime;
  readonly services: readonly HealthServiceItemUI[];
  readonly audio_cache?: AudioCacheHealthSummaryUI | null;
  readonly audio_cache_error?: string | null;
}

export interface OcrWorkerWakeupResponseUI {
  readonly status: string;
  readonly woken: boolean;
  readonly detail: string;
}

export type AdminMockScenario =
  | "default"
  | "loading"
  | "empty"
  | "error"
  | "no-result"
  | "invalid-credentials"
  | "unauthenticated"
  | "forbidden"
  | "invalid-upload"
  | "upload-failure"
  | "invalid-lifecycle"
  | "ocr-reprocess-invalid-state"
  | "degraded"
  | "unavailable";

export type AdminBookDTO = BookListItemDTO & {
  readonly name: string | null;
  /** Next available page number, calculated from active pages only. */
  readonly next_page_number?: number;
};

import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";
import type { ISODateTime, UUID } from "@/types/profile";

export type ReadingSessionState =
  | "CREATED"
  | "PAGE_READY"
  | "LISTENING"
  | "PAUSED"
  | "RECONNECTING"
  | "QUESTIONING"
  | "FINISHED"
  | "ABORTED";

export interface ReadingSessionSummaryDTO {
  readonly id: UUID;
  readonly child_id: UUID;
  readonly book_id: UUID;
  readonly state: ReadingSessionState;
  readonly started_at: ISODateTime;
  readonly ended_at: ISODateTime | null;
  readonly duration_ms: number | null;
}

// Dữ liệu phiên trong lịch sử có thể kèm metadata sách để dựng danh sách.
export interface HistorySessionSummaryDTO extends Omit<
  ReadingSessionSummaryDTO,
  "state"
> {
  readonly state: ReadingSessionState | "IN_PROGRESS";
  readonly book?: BookDetailDTO | null;
}

export type ReadingSession = ReadingSessionSummaryDTO;

export interface ReadingSessionCreateDTO {
  readonly child_id: UUID;
  readonly book_id: UUID;
  readonly mode: "realtime";
  readonly selected_page_id?: UUID;
  readonly selected_page_revision_id?: UUID;
  /** Last page selected for this session; omitted requests remain one-page sessions. */
  readonly end_page_id?: UUID;
}

export type ReadingSessionPageStatus = "PENDING" | "IN_PROGRESS" | "COMPLETED";

// Mỗi dòng đại diện cho một bản trang trong phạm vi của phiên. Trạng thái đã xong giữ
// nguyên khi bé quay lại đọc thêm.
export interface ReadingSessionPageProgressItemDTO {
  readonly page_id: UUID;
  readonly page_revision_id: UUID;
  readonly page_number: number;
  readonly page_order: number;
  readonly status: ReadingSessionPageStatus;
  readonly started_at: ISODateTime | null;
  readonly completed_at: ISODateTime | null;
}

export interface ReadingSessionPageProgressDTO {
  readonly session_id: UUID;
  readonly persisted: boolean;
  readonly start_page_id: UUID;
  readonly end_page_id: UUID;
  readonly current_page_id: UUID;
  readonly start_page_number: number;
  readonly end_page_number: number;
  readonly current_page_number: number;
  readonly current_index: number;
  readonly total_pages: number;
  readonly completed_pages: number;
  readonly pages: readonly ReadingSessionPageProgressItemDTO[];
}

export interface ReadingSessionCreateResponseDTO {
  readonly session_id: UUID;
  readonly state: "PAGE_READY";
  readonly selected_page_id: UUID;
  readonly selected_page_revision_id: UUID;
  readonly started_at: ISODateTime;
}

export type WordBoundingBox = readonly [
  x: number,
  y: number,
  width: number,
  height: number,
];

export interface ReadingPageWordDTO {
  readonly word_id: UUID;
  readonly word_index: number;
  readonly text: string;
  readonly bbox: WordBoundingBox;
  /** Optional for compatibility with older cached/API fixtures. */
  readonly line_index?: number;
}

export interface ReadingPageWordTimingDTO {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

export interface ReadingDuetSegmentDTO {
  readonly turn_index: number;
  readonly role: "PARENT" | "CHILD";
  readonly block_type?: string;
  readonly line_indices: readonly number[];
  readonly word_indices: readonly number[];
  readonly text: string;
}

export interface ReadingPageDTO {
  readonly page_id: UUID;
  readonly page_revision_id: UUID;
  readonly page_number: number;
  readonly confidence: number | null;
  readonly width: number;
  readonly height: number;
  readonly image_url?: string | null;
  /** Precomputed public CDN MP3 URL strictly for verified public catalog pages. */
  readonly tts_audio_url?: string | null;
  /** Optional precomputed word timings matching `words` for instant Tier-1 synced playback. */
  readonly tts_word_timings?: readonly ReadingPageWordTimingDTO[] | null;
  readonly tts_voice_id?: string | null;
  readonly tts_cached_speed?: number | null;
  /** Missing/false means use OCR text; coordinates alone do not prove alignment. */
  readonly image_overlay_safe?: boolean;
  readonly illustration_url?: string | null;
  readonly illustration_text_free?: boolean;
  readonly page_kind?: string | null;
  readonly duet_segments?: readonly ReadingDuetSegmentDTO[];
  readonly text?: string;
  readonly words: readonly ReadingPageWordDTO[];
  /** Zero-based line indices that begin a new paragraph. */
  readonly paragraph_start_line_indices?: readonly number[];
  /** Zero-based line indices with image-derived first-line indentation. */
  readonly indented_line_indices?: readonly number[];
}

export type ReadingPage = ReadingPageDTO;
export type PageRevisionWord = ReadingPageWordDTO;
export type PageMatchResult = ReadingPageDTO;

export type PageRevisionVerificationStatus =
  "PROCESSING" | "NEEDS_REVIEW" | "VERIFIED";

export interface PageRevision {
  readonly id: UUID;
  readonly page_id: UUID;
  readonly revision_no: number;
  readonly verification_status: PageRevisionVerificationStatus;
  readonly lifecycle_status: "ACTIVE" | "RETIRED";
}

export interface SourceSpanDTO {
  readonly start_word_index: number;
  readonly end_word_index_exclusive: number;
  readonly sentence_index: number | null;
}

export type ComprehensionQuestionType = "FACTUAL" | "CLOZE" | "VOCABULARY";

export interface ComprehensionQuestionDTO {
  readonly id: UUID;
  readonly type: ComprehensionQuestionType;
  readonly prompt: string;
  readonly page_revision_id: UUID;
  readonly source_span: SourceSpanDTO;
  readonly difficulty: number;
  readonly answered: boolean;
}

export type ComprehensionQuestion = ComprehensionQuestionDTO;

export interface ComprehensionAnswerResultDTO {
  readonly answer_id: UUID;
  readonly question_id: UUID;
  readonly submitted_answer: string;
  readonly is_correct: boolean | null;
  readonly score: number | null;
  readonly feedback_code: string | null;
  readonly story_hint?: string | null;
  readonly correct_answer?: string | null;
}

export type AnswerResult = ComprehensionAnswerResultDTO;

export type TutorActionType =
  "NO_FEEDBACK" | "IMMEDIATE_FEEDBACK" | "DELAYED_FEEDBACK" | "READ_EXAMPLE";

export interface TutorAction {
  readonly action: TutorActionType;
  readonly page_revision_word_id?: UUID;
  readonly message_code?: string;
  readonly tts_text?: string;
  readonly action_id?: UUID;
}

export type ReadingControlAction =
  "start" | "pause" | "resume" | "finish" | "abort";

// The lowercase values below are local presentation states, not API wire values.
export type ReadingUiState =
  | "ready"
  | "reading"
  | "camera-denied"
  | "microphone-denied"
  | "page-confidence-low"
  | "paused"
  | "reconnecting"
  | "stt-error"
  | "tts-error"
  | "page-turn"
  | "finishing"
  | "preparing-questions"
  | "question-empty"
  | "question-error"
  | "question"
  | "complete";

export type ReadingConnectionState =
  "connected" | "reconnecting" | "recovered" | "timed-out";

export type ReadingReconnectDemoMode = "recover" | "timeout";
export type DeviceKind = "camera" | "microphone";
export type DevicePermissionUiState =
  | "checking"
  | "prompt"
  | "granted"
  | "denied"
  | "unavailable"
  | "unsupported"
  | "no_device"
  | "device_busy"
  | "error"
  | "unknown"
  /** Backward-compatible state used by the existing reading-ready screen. */
  | "ready";

export type MicrophonePermissionUiState =
  | "checking"
  | "granted"
  | "prompt"
  | "denied"
  | "unsupported"
  | "no_device"
  | "device_busy"
  | "error";

export interface DevicePermissionSnapshotUI {
  readonly camera: DevicePermissionUiState;
  readonly microphone: DevicePermissionUiState;
  readonly mediaDevicesSupported?: boolean;
  readonly mediaRecorderSupported?: boolean;
  readonly secureContext?: boolean;
}

export interface DevicePermissionCheckResult {
  readonly status: DevicePermissionUiState;
  /** True only after getUserMedia returned a live track for this device. */
  readonly verified: boolean;
  readonly message: string;
  readonly mediaRecorderSupported: boolean;
}

export interface ReadingRealtimeSnapshotUI {
  readonly connection: ReadingConnectionState;
  readonly scoring_active: boolean;
  readonly evidence_valid: boolean;
  readonly child_error_events: readonly [];
}

// Tách kết quả lần đầu, số từ tự sửa và số lần nhận dạng chưa rõ để các màn hình không tính
// nhầm lượt luyện vào điểm ban đầu.
export interface ReadingAssessmentMetricsDTO {
  readonly first_pass_correct: number;
  readonly first_pass_incorrect: number;
  readonly self_corrected_words: number;
  readonly unresolved_words: number;
  readonly retry_attempts: number;
  readonly skipped_after_retry_limit: number;
  readonly recognition_uncertain: number;
}

export interface ReadingCompletionSummaryUI {
  readonly assessment?: ReadingAssessmentMetricsDTO | null;
  readonly duration_minutes: number | null;
  readonly pages_explored: number | null;
  readonly selected_range_pages?: number | null;
  readonly practiced_words: number | null;
  readonly spoken_words?: readonly string[] | null;
  readonly transcripts?: readonly string[] | null;
  readonly correct_words?: readonly string[] | null;
  readonly mispronounced_words?: readonly string[] | null;
  readonly skipped_words?: readonly string[] | null;
  readonly score?: number | null;
}

// Dữ liệu để tiếp tục phiên gồm kết quả lần đầu trên từng trang và trạng thái luyện hiện
// tại của mỗi từ cần sửa.
export interface ReadingPracticeStateDTO {
  readonly session_id: string;
  readonly legacy_evidence_present: boolean;
  readonly pages: readonly {
    readonly page_id: string;
    readonly page_revision_id: string;
    readonly page_number: number;
    readonly transcript: string;
    readonly initial_assessment: readonly {
      readonly repeated?: boolean;
      readonly hesitated?: boolean;
      readonly word_id: string;
      readonly word_index: number;
      readonly text: string;
      readonly status:
        "CORRECT" | "MISPRONUNCIATION" | "OMISSION" | "UNCERTAIN";
      readonly assisted?: true;
      readonly self_corrected?: true;
    }[];
  }[];
  readonly words: readonly {
    readonly page_id: string;
    readonly page_revision_id: string;
    readonly word_id: string;
    readonly retry_attempt_count: number;
    readonly incorrect_retry_count: number;
    readonly resolution_status:
      "RETRYING" | "SELF_CORRECTED" | "ASSISTED" | "UNRESOLVED";
  }[];
}

export type ReadingEventType =
  | "OMISSION"
  | "REPETITION"
  | "LONG_PAUSE"
  | "SUBSTITUTION"
  | "SELF_CORRECTION"
  | "READ_EXAMPLE"
  | "WORD_RETRY";

export type ReadingEventStatus =
  "CANDIDATE" | "CONFIRMED" | "FAILED" | "UNCERTAIN" | "DISMISSED";

export interface ReadingEventDTO {
  readonly id: UUID;
  readonly session_id: UUID;
  readonly page_id: UUID;
  readonly page_revision_id: UUID;
  readonly page_revision_word_id: UUID | null;
  readonly type: ReadingEventType;
  readonly start_ms: number;
  readonly end_ms: number | null;
  readonly confidence: number | null;
  readonly status: ReadingEventStatus;
  readonly metadata: Record<string, unknown>;
}

export interface FluencyComponentMetricsDTO {
  readonly active_reading_ms: number;
  readonly reference_words_attempted: number;
  readonly confirmed_error_words: number;
  readonly accuracy_percent: number | null;
  readonly reading_wpm: number | null;
  readonly repetition_rate: number | null;
  readonly long_pause_rate: number | null;
  readonly mean_pause_ms: number | null;
  readonly median_pause_ms: number | null;
}

export interface FluencyAssessmentDTO {
  readonly metrics: FluencyComponentMetricsDTO;
  readonly score: number | null;
  readonly uncertainty: number | null;
  readonly model_version: string;
}

export interface SessionComprehensionResultDTO {
  readonly question: ComprehensionQuestionDTO;
  readonly answer: ComprehensionAnswerResultDTO | null;
}

export interface HistoryEventDTO extends Omit<
  ReadingEventDTO,
  "type" | "status"
> {
  readonly type: ReadingEventType | "MISPRONUNCIATION";
  readonly status:
    ReadingEventStatus | "DETECTED" | "FEEDBACK_GIVEN" | "IGNORED_BY_GATE";
}

export interface HistoryComprehensionResultDTO {
  readonly question: Omit<
    ComprehensionQuestionDTO,
    "difficulty" | "source_span"
  > & {
    readonly difficulty: number | string | null;
    readonly source_span: SourceSpanDTO | null;
  };
  readonly answer: ComprehensionAnswerResultDTO | null;
}

export type HistorySectionStatus =
  "absent" | "available" | "partial" | "unsupported";

export interface HistoryFluencyAssessmentDTO extends Omit<
  FluencyAssessmentDTO,
  "metrics"
> {
  readonly metrics: FluencyComponentMetricsDTO | null;
}

// Bổ sung bằng chứng và mức sẵn có của từng phần cho màn chi tiết phiên.
export interface ReadingSessionDetailDTO extends HistorySessionSummaryDTO {
  readonly assessment?: ReadingAssessmentMetricsDTO | null;
  readonly selected_range_pages?: number | null;
  readonly pages_completed?: number | null;
  readonly selected_page_revision_ids: readonly UUID[];
  readonly reference_page_revision_ids: readonly UUID[];
  readonly events: readonly HistoryEventDTO[];
  readonly fluency_assessment: HistoryFluencyAssessmentDTO | null;
  readonly comprehension: readonly HistoryComprehensionResultDTO[];
  readonly availability: {
    readonly events: HistorySectionStatus;
    readonly fluency: HistorySectionStatus;
    readonly comprehension: HistorySectionStatus;
  };
  readonly report_id: UUID | null;
}

export interface SessionHistoryResponseDTO {
  readonly sessions: readonly HistorySessionSummaryDTO[];
  readonly next_cursor: string | null;
  /** IDs on this page that the ownership-scoped book batch could not find. */
  readonly unavailable_book_ids?: readonly UUID[];
}

export interface ComprehensionChoiceUI {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

export interface ComprehensionQuestionViewModelUI {
  readonly question: ComprehensionQuestionDTO;
  readonly progress_label: string;
  readonly choices: readonly ComprehensionChoiceUI[];
  /** 1-based question number and question count; absent for single-question sources. */
  readonly position?: number;
  readonly total?: number;
}

export interface ManualPageOptionUI {
  readonly page: BookPagePreviewDTO;
  readonly book_id: UUID;
}

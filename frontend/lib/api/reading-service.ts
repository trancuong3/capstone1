import { z } from "zod";

import { requestApi } from "@/lib/api/api-client";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import { readingAssessmentSchema } from "@/lib/api/reading-assessment-schema";
import type {
  ReadingCompletionSummaryUI,
  ReadingPageDTO,
  ReadingSessionCreateDTO,
  ReadingSessionCreateResponseDTO,
  ReadingSessionSummaryDTO,
  ReadingSessionPageProgressDTO,
  ReadingPracticeStateDTO,
} from "@/types/reading";

export interface CreateRetryEventInput {
  sessionId: string;
  pageId: string;
  pageRevisionId: string;
  wordId: string;
  status: "CONFIRMED" | "FAILED" | "UNCERTAIN";
  startMs: number;
  endMs: number | null;
  metadata?: {
    retry_attempt?: number;
    incorrect_retry_count?: number;
    resolution_status?: "RETRYING" | "SELF_CORRECTED" | "UNRESOLVED";
    original_status?: "OMISSION" | "MISPRONUNCIATION";
    recognized_text?: string;
    target_word?: string;
    skip_reason?: "TECHNICAL_OR_MANUAL";
  };
}

export interface ReadingService {
  getPracticeState?(sessionId: string): Promise<ReadingPracticeStateDTO>;
  create(
    input: ReadingSessionCreateDTO,
  ): Promise<ReadingSessionCreateResponseDTO>;
  get(sessionId: string): Promise<ReadingSessionSummaryDTO>;
  getCurrentPage(
    sessionId: string,
    options?: { readonly bypassCache?: boolean },
  ): Promise<ReadingPageDTO>;
  getPageProgress(sessionId: string): Promise<ReadingSessionPageProgressDTO>;
  navigateToPage(
    sessionId: string,
    targetPageId: string,
  ): Promise<ReadingSessionPageProgressDTO>;
  completeCurrentPage(
    sessionId: string,
    pageId: string,
  ): Promise<ReadingSessionPageProgressDTO>;
  getCompletionSummary(sessionId: string): Promise<ReadingCompletionSummaryUI>;
  finish(sessionId: string): Promise<ReadingSessionSummaryDTO>;
  createRetryEvent(input: CreateRetryEventInput): Promise<void>;
}

const sessionCreateResponseSchema = z.object({
  Id: z.guid(),
  ChildId: z.guid().optional(),
  BookId: z.guid().optional(),
  State: z.literal("IN_PROGRESS"),
  SelectedPageId: z.guid(),
  SelectedPageRevisionId: z.guid(),
  StartPageId: z.guid().nullish(),
  EndPageId: z.guid().nullish(),
  CurrentPageId: z.guid().nullish(),
  EndedAt: z.null().optional(),
  StartedAt: z.iso.datetime({ offset: true }),
});

export const sessionPageProgressSchema = z.object({
  session_id: z.guid(),
  persisted: z.boolean(),
  start_page_id: z.guid(),
  end_page_id: z.guid(),
  current_page_id: z.guid(),
  start_page_number: z.number().int().positive(),
  end_page_number: z.number().int().positive(),
  current_page_number: z.number().int().positive(),
  current_index: z.number().int().nonnegative(),
  total_pages: z.number().int().positive(),
  completed_pages: z.number().int().nonnegative(),
  pages: z.array(
    z.object({
      page_id: z.guid(),
      page_revision_id: z.guid(),
      page_number: z.number().int().positive(),
      page_order: z.number().int().nonnegative(),
      status: z.enum(["PENDING", "IN_PROGRESS", "COMPLETED"]),
      started_at: z.iso.datetime({ offset: true }).nullable(),
      completed_at: z.iso.datetime({ offset: true }).nullable(),
    }),
  ),
});

const sessionSummarySchema = z.object({
  id: z.guid(),
  child_id: z.guid(),
  book_id: z.guid(),
  state: z.enum([
    "CREATED",
    "PAGE_READY",
    "LISTENING",
    "PAUSED",
    "RECONNECTING",
    "QUESTIONING",
    "FINISHED",
    "ABORTED",
  ]),
  started_at: z.string(),
  ended_at: z.string().nullable().optional(),
  duration_ms: z.number().nullable().optional(),
});

const wordBboxSchema = z.tuple([
  z.number(),
  z.number(),
  z.number(),
  z.number(),
]);

const wordDtoSchema = z.object({
  word_id: z.guid(),
  word_index: z.number().int(),
  text: z.string(),
  bbox: wordBboxSchema,
  line_index: z.number().int().nonnegative().optional(),
});

const wordTimingDtoSchema = z.object({
  index: z.number().int().nonnegative(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
});

const readingDuetSegmentSchema = z.object({
  turn_index: z.number().int().nonnegative(),
  role: z.enum(["PARENT", "CHILD"]),
  block_type: z.string().optional(),
  line_indices: z.array(z.number().int().nonnegative()),
  word_indices: z.array(z.number().int().nonnegative()),
  text: z.string(),
});

export const readingPageDtoSchema = z.object({
  page_id: z.guid(),
  page_revision_id: z.guid(),
  page_number: z.number().int(),
  confidence: z.number().min(0).max(1).nullable(),
  width: z.number(),
  height: z.number(),
  image_url: z.string().nullable().optional(),
  tts_audio_url: z.string().nullable().optional(),
  tts_word_timings: z.array(wordTimingDtoSchema).nullable().optional(),
  tts_voice_id: z.string().nullable().optional(),
  tts_cached_speed: z.number().positive().nullable().optional(),
  image_overlay_safe: z.boolean().optional(),
  illustration_url: z.string().nullable().optional(),
  illustration_text_free: z.boolean().optional(),
  page_kind: z.string().nullable().optional(),
  duet_segments: z.array(readingDuetSegmentSchema).optional(),
  text: z.string().optional(),
  words: z.array(wordDtoSchema),
  paragraph_start_line_indices: z
    .array(z.number().int().nonnegative())
    .optional(),
  indented_line_indices: z.array(z.number().int().nonnegative()).optional(),
});

const completionSummarySchema = z.object({
  assessment: readingAssessmentSchema.nullable().optional(),
  duration_minutes: z.number().int().nonnegative().nullable(),
  pages_explored: z.number().int().nonnegative().nullable(),
  selected_range_pages: z.number().int().nonnegative().nullable().optional(),
  practiced_words: z.number().int().nonnegative().nullable(),
  spoken_words: z.array(z.string()).nullable().optional(),
  transcripts: z.array(z.string()).nullable().optional(),
  correct_words: z.array(z.string()).nullable().optional(),
  mispronounced_words: z.array(z.string()).nullable().optional(),
  skipped_words: z.array(z.string()).nullable().optional(),
  score: z.number().min(0).max(100).nullable().optional(),
});

const practiceStateSchema = z
  .object({
    session_id: z.guid(),
    legacy_evidence_present: z.boolean(),
    pages: z.array(
      z.object({
        page_id: z.guid(),
        page_revision_id: z.guid(),
        page_number: z.number().int().positive(),
        transcript: z.string(),
        initial_assessment: z
          .array(
            z.object({
              word_id: z.guid(),
              repeated: z.boolean().optional(),
              hesitated: z.boolean().optional(),
              word_index: z.number().int().nonnegative(),
              text: z.string().min(1),
              status: z.enum([
                "CORRECT",
                "MISPRONUNCIATION",
                "OMISSION",
                "UNCERTAIN",
              ]),
              self_corrected: z
                .boolean()
                .transform((value) => value || undefined)
                .optional(),
            }),
          )
          .min(1),
      }),
    ),
    words: z.array(
      z.object({
        page_id: z.guid(),
        page_revision_id: z.guid(),
        word_id: z.guid(),
        retry_attempt_count: z.number().int().nonnegative(),
        incorrect_retry_count: z.number().int().min(0).max(3),
        resolution_status: z.enum(["RETRYING", "SELF_CORRECTED", "UNRESOLVED"]),
      }),
    ),
  })
  .refine((value) => {
    const expected = new Set(
      value.pages.flatMap((page) =>
        page.initial_assessment
          .filter((word) =>
            ["MISPRONUNCIATION", "OMISSION"].includes(word.status),
          )
          .map(
            (word) =>
              `${page.page_id}:${page.page_revision_id}:${word.word_id}`,
          ),
      ),
    );
    const actual = new Set(
      value.words.map(
        (word) => `${word.page_id}:${word.page_revision_id}:${word.word_id}`,
      ),
    );
    return (
      actual.size === value.words.length &&
      actual.size === expected.size &&
      [...actual].every((key) => expected.has(key)) &&
      value.words.every(
        (word) =>
          word.retry_attempt_count >= word.incorrect_retry_count &&
          (word.resolution_status !== "SELF_CORRECTED" ||
            word.retry_attempt_count > 0),
      )
    );
  });

const MAX_RETRY_EVENT_MS = 2_147_483_647;

export function createReadingService(): ReadingService {
  return {
    // Khi mở lại phiên, lấy bằng chứng từng trang và
    // số lần đã luyện trước khi bắt đầu một lượt mới.
    async getPracticeState(sessionId): Promise<ReadingPracticeStateDTO> {
      return requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/practice-state`,
        practiceStateSchema.refine((value) => value.session_id === sessionId),
      );
    },
    // Gửi hồ sơ, sách, bản trang đầu và trang cuối đã chọn. Dùng mã phiên do máy chủ cấp
    // cho toàn bộ thao tác tiếp theo.
    async create(
      input: ReadingSessionCreateDTO,
    ): Promise<ReadingSessionCreateResponseDTO> {
      const response = await requestApi(
        "/reading/sessions",
        sessionCreateResponseSchema.refine(
          (row) =>
            (!row.ChildId || row.ChildId === input.child_id) &&
            (!row.BookId || row.BookId === input.book_id) &&
            (!input.selected_page_id ||
              row.SelectedPageId === input.selected_page_id) &&
            (!input.selected_page_revision_id ||
              row.SelectedPageRevisionId === input.selected_page_revision_id) &&
            (!row.StartPageId || row.StartPageId === row.SelectedPageId) &&
            (!row.CurrentPageId || row.CurrentPageId === row.SelectedPageId) &&
            (!row.EndPageId ||
              row.EndPageId === (input.end_page_id ?? row.SelectedPageId)),
        ),
        undefined,
        {
          method: "POST",
          body: {
            child_id: input.child_id,
            book_id: input.book_id,
            mode: input.mode,
            state: "CREATED",
            selected_page_id: input.selected_page_id,
            selected_page_revision_id: input.selected_page_revision_id,
            end_page_id: input.end_page_id,
          },
          // Only a complete, server-confirmed new session is equivalent to
          // GET /sessions/:id. Older servers fall back to the normal GET.
          createdResource: (row) => {
            if (
              !row.ChildId ||
              !row.BookId ||
              !row.StartPageId ||
              !row.CurrentPageId ||
              !row.EndPageId ||
              row.EndedAt !== null
            )
              return null;
            const summary = sessionSummarySchema.safeParse({
              id: row.Id,
              child_id: row.ChildId,
              book_id: row.BookId,
              state: "PAGE_READY",
              started_at: row.StartedAt,
              ended_at: null,
              duration_ms: null,
            });
            return summary.success
              ? { id: row.Id, value: summary.data, ttlMs: 10_000 }
              : null;
          },
        },
      );
      return {
        session_id: response.Id,
        state: "PAGE_READY",
        selected_page_id: response.SelectedPageId,
        selected_page_revision_id: response.SelectedPageRevisionId,
        started_at: response.StartedAt,
      };
    },

    async get(sessionId: string): Promise<ReadingSessionSummaryDTO> {
      const summary = await requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}`,
        sessionSummarySchema,
      );
      return {
        id: summary.id,
        child_id: summary.child_id,
        book_id: summary.book_id,
        state: summary.state,
        started_at: summary.started_at,
        ended_at: summary.ended_at ?? null,
        duration_ms: summary.duration_ms ?? null,
      };
    },

    async getCurrentPage(sessionId, options): Promise<ReadingPageDTO> {
      return requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/page`,
        readingPageDtoSchema,
        undefined,
        options,
      );
    },

    // Đọc vị trí và trạng thái từng trang sau khi mở lại phiên. Dữ liệu này độc lập với
    // điểm đọc từng từ.
    async getPageProgress(
      sessionId: string,
    ): Promise<ReadingSessionPageProgressDTO> {
      return requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/progress`,
        sessionPageProgressSchema,
      );
    },

    // Chuyển trang qua máy chủ để thao tác đi tiếp và vị trí đọc mới được ghi cùng nhau.
    async navigateToPage(
      sessionId: string,
      targetPageId: string,
    ): Promise<ReadingSessionPageProgressDTO> {
      return requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/navigate`,
        sessionPageProgressSchema,
        undefined,
        {
          method: "POST",
          body: { target_page_id: targetPageId },
        },
      );
    },

    // Bé có thể xác nhận đã đọc xong trang hiện tại mà chưa chuyển trang, đặc biệt ở trang
    // cuối của phạm vi.
    async completeCurrentPage(
      sessionId: string,
      pageId: string,
    ): Promise<ReadingSessionPageProgressDTO> {
      return requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}/complete`,
        sessionPageProgressSchema,
        undefined,
        { method: "POST" },
      );
    },

    async getCompletionSummary(
      sessionId: string,
    ): Promise<ReadingCompletionSummaryUI> {
      return requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/completion-summary`,
        completionSummarySchema,
      );
    },

    // Chốt thời gian và trạng thái cả phiên. Báo cáo từng
    // trang phải được lưu trước khi gọi thao tác này.
    async finish(sessionId: string): Promise<ReadingSessionSummaryDTO> {
      const summary = await requestApi(
        `/reading/sessions/${encodeURIComponent(sessionId)}/finish`,
        sessionSummarySchema.refine(
          (summary) => summary.id === sessionId && summary.state === "FINISHED",
        ),
        undefined,
        { method: "POST" },
      );
      return {
        id: summary.id,
        child_id: summary.child_id,
        book_id: summary.book_id,
        state: summary.state,
        started_at: summary.started_at,
        ended_at: summary.ended_at ?? null,
        duration_ms: summary.duration_ms ?? null,
      };
    },
    // Giữ nguyên mã từ, cặp trang và phiên bản cùng số lần thử trong metadata. Chuẩn hóa
    // mốc thời gian trước khi gửi sự kiện đọc lại.
    async createRetryEvent(input: CreateRetryEventInput): Promise<void> {
      const rawStartMs = Number.isFinite(input.startMs)
        ? Math.floor(input.startMs)
        : 0;
      const startMs = Math.min(MAX_RETRY_EVENT_MS, Math.max(0, rawStartMs));
      const endMs =
        input.endMs === null
          ? null
          : Math.min(
              MAX_RETRY_EVENT_MS,
              Math.max(
                startMs,
                Number.isFinite(input.endMs)
                  ? Math.floor(input.endMs)
                  : startMs,
              ),
            );

      await withRequestDeadline(
        (signal) =>
          requestApi(
            "/reading/events",
            z.object({
              Id: z.guid(),
              SessionId: z.guid(),
              PageId: z.guid(),
              PageRevisionId: z.guid(),
              WordId: z.guid().nullable(),
              Type: z.string(),
              StartMs: z.number(),
              EndMs: z.number().nullable(),
              Confidence: z.number().nullable(),
              Status: z.string(),
              Metadata: z.record(z.string(), z.unknown()),
              CreatedAt: z.string(),
            }),
            signal,
            {
              method: "POST",
              body: {
                SessionId: input.sessionId,
                PageId: input.pageId,
                PageRevisionId: input.pageRevisionId,
                WordId: input.wordId,
                Type: "WORD_RETRY",
                StartMs: startMs,
                EndMs: endMs,
                Status: input.status,
                Metadata: input.metadata ?? {},
              },
            },
          ),
        undefined,
        15_000,
      );
    },
  };
}

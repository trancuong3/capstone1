import type {
  HistorySessionSummaryDTO,
  ReadingSessionDetailDTO,
  SessionHistoryResponseDTO,
} from "@/types/reading";
import { z } from "zod";
import { readingAssessmentSchema } from "@/lib/api/reading-assessment-schema";
import { apiQuery, requestApi } from "@/lib/api/api-client";
import { bookDtoSchema } from "@/lib/api/book-service";
import { isServiceError } from "@/lib/api/service-error";
import { historyPageFromCursor } from "@/lib/utils/report-mappers";
import type { BookDetailDTO } from "@/types/book";

export interface SessionHistoryQuery {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface SessionService {
  list(
    childId: string,
    query?: SessionHistoryQuery,
  ): Promise<SessionHistoryResponseDTO>;
  get(sessionId: string): Promise<ReadingSessionDetailDTO>;
  getBook(sessionId: string): Promise<BookDetailDTO>;
}

// Only metadata is optional. The session and its reports are authorized separately.
export async function resolveHistoryBook(
  service: SessionService,
  session: HistorySessionSummaryDTO,
): Promise<BookDetailDTO | null> {
  if (session.book?.id === session.book_id) return session.book;
  try {
    const book = await service.getBook(session.id);
    return book.id === session.book_id ? book : null;
  } catch (error) {
    // A broken preview must not hide an authorized session. Preserve access errors.
    // Lỗi lấy tên hoặc ảnh đại diện của sách có thể bỏ qua. Lỗi xác thực và thiếu quyền phải
    // chuyển lên màn hình xử lý.
    if (
      isServiceError(error) &&
      (error.status === 0 ||
        (error.status >= 200 && error.status < 300) ||
        [404, 408, 410, 429].includes(error.status) ||
        error.status >= 500)
    )
      return null;
    throw error;
  }
}

// History includes canonical PostgreSQL IDs from older books without RFC version bits.
const summarySchema = z.object({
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
    "IN_PROGRESS",
  ]),
  started_at: z.iso.datetime({ offset: true }),
  ended_at: z.iso.datetime({ offset: true }).nullable(),
  duration_ms: z.number().int().nonnegative().nullable(),
  // An incomplete book preview must not invalidate this child's entire history.
  book: bookDtoSchema.nullable().optional().catch(null),
});
// Kiểm tra các phần tùy chọn của phiên đã lưu và giữ tín hiệu sẵn có của từng nhóm trên giao diện.
const detailSchema = summarySchema.extend({
  assessment: readingAssessmentSchema.nullable().optional(),
  selected_range_pages: z.number().int().nonnegative().nullable().optional(),
  pages_completed: z.number().int().nonnegative().nullable().optional(),
  selected_page_revision_ids: z.array(z.guid()),
  reference_page_revision_ids: z.array(z.guid()),
  events: z.array(
    z.object({
      id: z.guid(),
      session_id: z.guid(),
      page_id: z.guid(),
      page_revision_id: z.guid(),
      page_revision_word_id: z.guid().nullable(),
      type: z.enum([
        "OMISSION",
        "REPETITION",
        "LONG_PAUSE",
        "SUBSTITUTION",
        "SELF_CORRECTION",
        "READ_EXAMPLE",
        "MISPRONUNCIATION",
        "WORD_RETRY",
      ]),
      status: z.enum([
        "CANDIDATE",
        "CONFIRMED",
        "FAILED",
        "UNCERTAIN",
        "DISMISSED",
        "DETECTED",
        "FEEDBACK_GIVEN",
        "IGNORED_BY_GATE",
      ]),
      start_ms: z.number().int().nonnegative(),
      end_ms: z.number().int().nonnegative().nullable(),
      confidence: z.number().min(0).max(1).nullable(),
      metadata: z.record(z.string(), z.unknown()),
    }),
  ),
  fluency_assessment: z
    .object({
      metrics: z
        .object({
          active_reading_ms: z.number().nonnegative(),
          reference_words_attempted: z.number().nonnegative(),
          confirmed_error_words: z.number().nonnegative(),
          accuracy_percent: z.number().nullable(),
          reading_wpm: z.number().nullable(),
          repetition_rate: z.number().nullable(),
          long_pause_rate: z.number().nullable(),
          mean_pause_ms: z.number().nullable(),
          median_pause_ms: z.number().nullable(),
        })
        .nullable(),
      score: z.number().nullable(),
      uncertainty: z.number().nullable(),
      model_version: z.string(),
    })
    .nullable(),
  comprehension: z.array(
    z.object({
      question: z.object({
        id: z.guid(),
        type: z.enum(["FACTUAL", "CLOZE", "VOCABULARY"]),
        prompt: z.string(),
        page_revision_id: z.guid(),
        source_span: z
          .object({
            start_word_index: z.number().int().nonnegative(),
            end_word_index_exclusive: z.number().int().nonnegative(),
            sentence_index: z.number().int().nullable(),
          })
          .nullable(),
        difficulty: z
          .union([z.number(), z.string().trim().min(1).max(120)])
          .nullable(),
        answered: z.boolean(),
      }),
      answer: z
        .object({
          answer_id: z.guid(),
          question_id: z.guid(),
          submitted_answer: z.string(),
          is_correct: z.boolean().nullable(),
          score: z.number().nullable(),
          feedback_code: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
  report_id: z.guid().nullable(),
  availability: z.object({
    events: z.enum(["absent", "available", "partial", "unsupported"]),
    fluency: z.enum(["absent", "available", "partial", "unsupported"]),
    comprehension: z.enum(["absent", "available", "partial", "unsupported"]),
  }),
});

// Đọc lịch sử qua API theo phiên, đối chiếu mã hồ sơ và phiên trong phản hồi trước khi chuyển dữ
// liệu cho màn hình.
export function createSessionService(): SessionService {
  return {
    list: (childId, query) =>
      requestApi(
        `/reading/history${apiQuery({ child_id: childId, cursor: query?.cursor, limit: query?.limit })}`,
        z.object({
          sessions: z.array(
            summarySchema.refine((session) => session.child_id === childId),
          ),
          next_cursor: z
            .string()
            .refine((cursor) => historyPageFromCursor(cursor) !== null)
            .nullable(),
          unavailable_book_ids: z
            .array(z.guid())
            .max(100)
            .optional()
            .catch(undefined),
        }),
      ),
    // Đối chiếu mã phiên, thứ tự thời gian sự kiện và quan hệ giữa câu hỏi với câu trả lời
    // trước khi dựng chi tiết lịch sử.
    get: (sessionId) =>
      requestApi(
        `/reading/history/${encodeURIComponent(sessionId)}`,
        detailSchema.refine(
          (detail) =>
            detail.id === sessionId &&
            detail.events.every(
              (event) =>
                event.session_id === sessionId &&
                (event.end_ms === null || event.end_ms >= event.start_ms),
            ) &&
            detail.comprehension.every(
              ({ question, answer }) =>
                answer === null || answer.question_id === question.id,
            ),
        ),
      ),
    getBook: (sessionId) =>
      requestApi(
        `/reading/history/${encodeURIComponent(sessionId)}/book`,
        bookDtoSchema,
      ),
  };
}

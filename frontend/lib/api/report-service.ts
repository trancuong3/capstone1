import type {
  ProgressReportDTO,
  ProgressPeriodsDTO,
  ReportDateWindow,
} from "@/types/reports";
import { z } from "zod";
import { readingAssessmentSchema } from "@/lib/api/reading-assessment-schema";
import { apiQuery, requestApi } from "@/lib/api/api-client";
import { difficultWordSchema } from "@/lib/api/difficult-word-service";

export interface ReportService {
  syncLatest(childId: string): Promise<ProgressReportDTO | null>;
  get(childId: string, window?: ReportDateWindow): Promise<ProgressReportDTO>;
  listPeriods(
    childId: string,
    options?: {
      readonly cursor?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ProgressPeriodsDTO>;
}

// Giữ null cho chỉ số chưa ghi nhận và kiểm tra miền giá trị của số lần, thời gian và tỷ lệ.
const periodSchema = z.object({
  completed_sessions: z.number().int().nonnegative().nullable(),
  reading_duration_ms: z.number().int().nonnegative().nullable(),
  omission_count: z.number().int().nonnegative().nullable(),
  repetition_count: z.number().int().nonnegative().nullable(),
  long_pause_count: z.number().int().nonnegative().nullable(),
  omission_rate: z.number().min(0).max(100).nullable(),
  repetition_rate: z.number().min(0).max(100).nullable(),
  long_pause_rate: z.number().min(0).max(100).nullable(),
  comprehension_accuracy: z.number().min(0).max(100).nullable(),
});
const availability = z.enum(["available", "absent", "partial", "unsupported"]);
const periodOptionSchema = z
  .object({
    id: z.guid(),
    child_id: z.guid(),
    period_start: z.iso.date(),
    period_end: z.iso.date(),
    generated_at: z.iso.datetime({ offset: true }),
  })
  .refine((item) => item.period_start <= item.period_end);
const reportSchema = periodSchema.extend({
  automatic: z.boolean().optional(),
  assessment: readingAssessmentSchema.nullable().optional(),
  assessment_coverage: z
    .object({
      assessed_sessions: z.number().int().nonnegative(),
      total_sessions: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  id: z.guid(),
  generated_at: z.iso.datetime({ offset: true }),
  child_id: z.guid(),
  period_start: z.iso.date(),
  period_end: z.iso.date(),
  difficult_words: z.array(difficultWordSchema).nullable(),
  previous_period: periodSchema.nullable(),
  trend_deltas: z
    .object({
      completed_sessions: z.number().nullable(),
      reading_duration_ms: z.number().nullable(),
      omission_rate: z.number().nullable(),
      repetition_rate: z.number().nullable(),
      long_pause_rate: z.number().nullable(),
      comprehension_accuracy: z.number().nullable(),
    })
    .nullable(),
  legacy: z
    .object({
      avg_fluency: z.number().nullable(),
      total_books: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
  data_status: z.enum(["complete", "partial", "unsupported"]),
  availability: z.object({
    metrics: availability,
    difficult_words: availability,
    comparison: availability,
  }),
});

// Cấp danh sách kỳ và báo cáo đã lưu. Xác nhận phản hồi thuộc đúng hồ sơ và đúng khoảng ngày được
// yêu cầu.
export function createReportService(): ReportService {
  return {
    // Gọi riêng POST khi cần dựng lại kỳ tự động từ các phiên đã hoàn tất. Máy chủ có thể
    // trả về trống nếu chưa có phiên hợp lệ.
    syncLatest: (childId) =>
      requestApi(
        `/system/progress/${encodeURIComponent(childId)}/sync`,
        reportSchema
          .refine(
            (report) =>
              report.child_id === childId &&
              report.period_start <= report.period_end,
          )
          .nullable(),
        undefined,
        { method: "POST" },
      ),
    // Xác minh các kỳ cùng thuộc một bé và không lặp khoảng ngày trước khi nối thêm lựa
    // chọn vào bộ lọc.
    listPeriods: (childId, options) =>
      requestApi(
        `/system/progress/${encodeURIComponent(childId)}/periods${apiQuery({ cursor: options?.cursor, limit: options?.limit })}`,
        z
          .object({
            needs_sync: z.boolean().optional(),
            items: z.array(periodOptionSchema),
            next_cursor: z
              .string()
              .regex(/^page-[1-9][0-9]{0,5}$/)
              .nullable(),
          })
          .refine(
            (page) =>
              page.items.every((item) => item.child_id === childId) &&
              new Set(
                page.items.map(
                  (item) => `${item.period_start}/${item.period_end}`,
                ),
              ).size === page.items.length &&
              (page.next_cursor === null ||
                Number(page.next_cursor.slice(5)) <= 100000),
          ),
        options?.signal,
      ),
    // Nếu người dùng chọn kỳ cụ thể, từ chối báo cáo
    // có ngày bắt đầu hoặc kết thúc khác yêu cầu. Khi
    // mở kỳ cũ, kiểm tra cả mã bé và hai mốc ngày để
    // tránh nhận nhầm bản mới nhất từ yêu cầu khác.
    get: (childId, window) =>
      requestApi(
        `/system/progress/${encodeURIComponent(childId)}${apiQuery({ period_start: window?.period_start, period_end: window?.period_end })}`,
        reportSchema.refine(
          (report) =>
            report.child_id === childId &&
            report.period_start <= report.period_end &&
            (!window ||
              (report.period_start === window.period_start &&
                report.period_end === window.period_end)),
        ),
      ),
  };
}

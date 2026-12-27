import { z } from "zod";

import { requestApi } from "@/lib/api/api-client";
import { readingAssessmentSchema } from "@/lib/api/reading-assessment-schema";
import type { WordTimestamp } from "@/lib/api/speech-service";

const alignmentSchema = z.object({
  book_word: z.string().nullable(),
  spoken_word: z.string().nullable(),
  book_index: z.number().nullable(),
  spoken_index: z.number().nullable(),
  status: z.enum(["MATCH", "DELETE", "INSERT", "SUBSTITUTE"]),
  regional_variant_word_id: z.guid().optional().catch(undefined),
});

const summarySchema = z.object({
  assessment_version: z.literal(1).optional(),
  initial_assessment: z
    .array(
      z.object({
        word_id: z.guid(),
        repeated: z.boolean().optional(),
        hesitated: z.boolean().optional(),
        word_index: z.number().int().nonnegative(),
        text: z.string(),
        status: z.enum([
          "CORRECT",
          "MISPRONUNCIATION",
          "OMISSION",
          "UNCERTAIN",
        ]),
        assisted: z
          .boolean()
          .transform((value) => value || undefined)
          .optional(),
        self_corrected: z
          .boolean()
          .transform((value) => value || undefined)
          .optional(),
      }),
    )
    .optional(),
  missing_words: z.array(z.string()),
  extra_words: z.array(z.string()),

  substitutions: z.array(
    z.object({
      book_word: z.string(),
      spoken_word: z.string(),
      book_index: z.number().nullable().optional(),
    }),
  ),

  repeated_count: z.number(),
  repeated_words: z.array(z.string()),

  repeated_book_indices: z.array(z.number()).optional(),

  repeated_items: z
    .array(
      z.object({
        word: z.string(),
        spoken_index: z.number(),
        book_index: z.number(),
      }),
    )
    .optional(),

  hesitations: z.array(
    z
      .object({
        after_word: z.string(),
        before_word: z.string(),
        after_spoken_index: z.number().optional(),
        before_spoken_index: z.number().optional(),
        after_book_index: z.number().nullable().optional(),
        before_book_index: z.number().nullable().optional(),
        pause: z.number(),
      })
      .passthrough(),
  ),

  hesitation_seconds: z.number().nonnegative().nullable(),
});

const comparisonSchema = z.object({
  session_id: z.string(),
  page_id: z.string(),
  page_revision_id: z.string(),
  distance: z.number(),
  alignment: z.array(alignmentSchema),
  summary: summarySchema,
  self_corrected_word_ids: z.array(z.string()).optional(),
  assisted_word_ids: z.array(z.string()).optional(),
});

const readingPageWordSchema = z.object({
  word_id: z.string(),
  word_index: z.number(),
  text: z.string(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  line_index: z.number().optional(),
});

const readingPageSchema = z.object({
  page_id: z.string(),
  page_revision_id: z.string(),
  page_number: z.number(),
  confidence: z.number().nullable(),
  width: z.number(),
  height: z.number(),
  image_url: z.string().nullable().optional(),
  text: z.string().optional(),
  words: z.array(readingPageWordSchema),
  paragraph_start_line_indices: z.array(z.number()).optional(),
  indented_line_indices: z.array(z.number()).optional(),
});

export type ReadingPage = z.infer<typeof readingPageSchema>;

export type ComparisonResult = z.infer<typeof comparisonSchema>;

export interface ComparisonPageReference {
  readonly page_id: string;
  readonly page_revision_id: string;
  readonly initial_assessment?: readonly {
    readonly word_id: string;
    readonly repeated?: boolean;
    readonly hesitated?: boolean;
    readonly status: "CORRECT" | "MISPRONUNCIATION" | "OMISSION" | "UNCERTAIN";
    readonly assisted?: true;
    readonly self_corrected?: true;
  }[];
}

// Khi gửi kết quả từng từ, đánh dấu chốt lần đầu cho đúng bản trang. Nếu chỉ có lời đọc,
// máy chủ vẫn hỗ trợ so sánh tạm thời.
export async function compareTranscript(
  sessionId: string,
  transcript: string,
  words?: readonly WordTimestamp[] | null,
  page?: ComparisonPageReference,
): Promise<ComparisonResult> {
  return requestApi(
    `/reading/sessions/${sessionId}/compare`,
    comparisonSchema.refine(
      (result) =>
        result.session_id === sessionId &&
        (!page ||
          (result.page_id === page.page_id &&
            result.page_revision_id === page.page_revision_id)),
    ),
    undefined,
    {
      method: "POST",
      body: {
        transcript,
        ...(words?.length ? { words } : {}),
        ...(page
          ? {
              page_id: page.page_id,
              page_revision_id: page.page_revision_id,
              ...(page.initial_assessment
                ? {
                    finalize: true,
                    initial_assessment: page.initial_assessment,
                  }
                : {}),
            }
          : {}),
      },
    },
  );
}

// Schema báo cáo đã lưu
const savedReportSchema = comparisonSchema.extend({
  session_id: z.string().optional(),
  report_id: z.string(),
  created_at: z.string(),
  transcript: z.string(),
});

const sessionReportsSchema = z.object({
  assessment: readingAssessmentSchema.nullable().optional(),
  session_id: z.string(),
  total: z.number(),
  reports: z.array(savedReportSchema),
});

export type SavedReadingReport = z.infer<typeof savedReportSchema>;

export type SessionReports = z.infer<typeof sessionReportsSchema>;

// Lấy tất cả báo cáo của một session
// Tải các báo cáo đã lưu của đúng phiên để màn lịch sử nhóm theo từng trang đọc.
export async function getSessionReports(
  sessionId: string,
): Promise<SessionReports> {
  return requestApi(
    `/reading/sessions/${sessionId}/reports`,
    sessionReportsSchema.refine(
      (result) =>
        result.session_id === sessionId &&
        result.reports.every(
          (report) =>
            report.session_id === undefined || report.session_id === sessionId,
        ),
    ),
  );
}

// Báo cáo chỉ cần chữ và bố cục của bản đã chấm, kể cả khi sách đã rời thư viện.
export async function getReadingPage(
  pageId: string,
  sessionId: string,
  revisionId: string,
): Promise<ReadingPage> {
  return requestApi(
    `/reading/history/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageId)}?revision_id=${encodeURIComponent(revisionId)}`,
    readingPageSchema.refine(
      (page) => page.page_id === pageId && page.page_revision_id === revisionId,
    ),
  );
}

// Gửi yêu cầu gỡ một báo cáo theo mã sau khi phụ huynh xác nhận trên giao diện.
export async function deleteReadingReport(reportId: string): Promise<void> {
  await requestApi(`/reading/reports/${reportId}`, z.unknown(), undefined, {
    method: "DELETE",
  });
}

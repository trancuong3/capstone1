import { z } from "zod";

import {
  ComprehensionCompletedError,
  type ComprehensionService,
} from "@/lib/api/comprehension-service";
import { requestApi } from "@/lib/api/api-client";
import { delayWithSignal } from "@/lib/api/cold-start-retry";
import { isServiceError, ServiceError } from "@/lib/api/service-error";
import type {
  ComprehensionAnswerResultDTO,
  ComprehensionQuestionViewModelUI,
} from "@/types/reading";

/**
 * AI tutor questions. The backend generates the questions after a session is
 * finished, grades answers on the server, never returns the expected answer on
 * GET /next, and only reveals `correct_answer` after submission on POST /answer.
 */

const questionSchema = z.object({
  id: z.string().uuid(),
  type: z.enum(["FACTUAL", "CLOZE", "VOCABULARY"]),
  prompt: z.string().min(1),
  page_revision_id: z.string().uuid(),
  source_span: z.object({
    start_word_index: z.number().int().nonnegative(),
    end_word_index_exclusive: z.number().int().nonnegative(),
    sentence_index: z.number().int().nullable(),
  }),
  difficulty: z.number().int().min(1).max(3),
  answered: z.boolean(),
});

const generateSchema = z.object({
  session_id: z.string().uuid(),
  total: z.number().int().nonnegative(),
  source: z.enum(["AI", "RULE_BASED"]).nullable(),
  created: z.boolean(),
  unavailable_reason: z.enum(["DISABLED", "INSUFFICIENT_SOURCE"]).nullish(),
});

const nextSchema = z.object({
  question: questionSchema.nullable(),
  choices: z.array(
    z.object({ id: z.string().min(1), label: z.string(), value: z.string() }),
  ),
  progress_label: z.string(),
  position: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  completed: z.boolean(),
});

const answerSchema = z.object({
  answer_id: z.string().uuid(),
  question_id: z.string().uuid(),
  submitted_answer: z.string(),
  is_correct: z.boolean(),
  score: z.number(),
  feedback_code: z.enum(["CORRECT", "TRY_AGAIN"]),
  story_hint: z.string().nullable().optional(),
  correct_answer: z.string().nullable().optional(),
});

function sessionPath(sessionId: string): string {
  return `/tutor/sessions/${encodeURIComponent(sessionId)}/questions`;
}

export function createComprehensionService(): ComprehensionService {
  return {
    /** Idempotent: returns how many questions exist for the finished session. */
    async prepareQuestions(sessionId, signal) {
      const generate = () =>
        requestApi(
          `${sessionPath(sessionId)}/generate`,
          generateSchema,
          signal,
          { method: "POST", timeoutMs: 45_000 },
        );
      const result = await generate().catch(async (error: unknown) => {
        if (
          signal?.aborted ||
          !isServiceError(error) ||
          !(
            (error.status === 0 && error.retryable) ||
            (error.status >= 500 && error.status < 600)
          )
        )
          throw error;

        await delayWithSignal(1_200, signal);
        return generate();
      });
      // Chỉ dùng bộ câu hỏi nếu máy chủ xác nhận đúng mã phiên vừa đọc. Hai yêu cầu mở báo
      // cáo có thể hoàn thành khác thứ tự.
      if (result.session_id.toLowerCase() !== sessionId.toLowerCase()) {
        throw new Error("Review response does not match the reading session.");
      }
      return {
        total: result.total,
        unavailableReason: result.unavailable_reason,
      };
    },

    async getQuestion(
      sessionId: string,
    ): Promise<ComprehensionQuestionViewModelUI> {
      const next = await requestApi(
        `${sessionPath(sessionId)}/next`,
        nextSchema,
        undefined,
        { bypassCache: true },
      );
      // Phân biệt bộ câu hỏi đã làm xong với trường hợp chưa có câu hỏi nào. Màn đọc chỉ tự
      // chuyển sang báo cáo trong trường hợp đầu.
      if (next.completed && next.total > 0 && next.question === null) {
        throw new ComprehensionCompletedError();
      }
      if (next.completed || next.question === null) {
        throw new ServiceError({
          code: "RESOURCE_NOT_FOUND",
          message: "Chưa tải được câu hỏi.",
          status: 404,
          request_id: "",
          retryable: false,
        });
      }
      return {
        question: next.question,
        progress_label: next.progress_label,
        choices: next.choices,
        position: next.position,
        total: next.total,
      };
    },

    async getClue(sessionId, questionId, revisionId, signal) {
      const result = await requestApi(
        `${sessionPath(sessionId)}/${encodeURIComponent(questionId)}/clue`,
        z
          .object({
            question_id: z.literal(questionId),
            page_revision_id: z.literal(revisionId),
            clue: z.string().trim().min(1).max(240).nullable(),
          })
          .strict(),
        signal,
        { bypassCache: true, maxRetries: 0, timeoutMs: 4_000 },
      );
      return result.clue;
    },

    async skipQuestion(sessionId, questionId) {
      await requestApi(
        `${sessionPath(sessionId)}/${encodeURIComponent(questionId)}/skip`,
        z.void(),
        undefined,
        { method: "POST" },
      );
    },

    async skipRemaining(sessionId) {
      await requestApi(`${sessionPath(sessionId)}/skip`, z.void(), undefined, {
        method: "POST",
      });
    },

    // Gửi lựa chọn cùng cả mã phiên và mã câu hỏi, sau đó dùng câu trả lời máy chủ đã ghi
    // để khôi phục khi mất phản hồi.
    async submitAnswer(
      sessionId: string,
      questionId: string,
      answer: string,
    ): Promise<ComprehensionAnswerResultDTO> {
      const result = await requestApi(
        `${sessionPath(sessionId)}/${encodeURIComponent(questionId)}/answer`,
        answerSchema,
        undefined,
        { method: "POST", body: { answer } },
      );
      return {
        answer_id: result.answer_id,
        question_id: result.question_id,
        submitted_answer: result.submitted_answer,
        is_correct: result.is_correct,
        score: result.score,
        feedback_code: result.feedback_code,
        story_hint: result.story_hint ?? null,
        correct_answer: result.correct_answer ?? null,
      };
    },
  };
}

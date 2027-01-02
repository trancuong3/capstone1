import type {
  ComprehensionAnswerResultDTO,
  ComprehensionQuestionViewModelUI,
} from "@/types/reading";
import { ServiceError } from "@/lib/api/service-error";

export interface ComprehensionPreparation {
  total: number;
  unavailableReason?: "DISABLED" | "INSUFFICIENT_SOURCE" | null;
}

/** The server confirmed that a persisted review has already been answered. */
export class ComprehensionCompletedError extends ServiceError {
  constructor() {
    super({
      code: "RESOURCE_NOT_FOUND",
      message: "Bé đã trả lời hết các câu hỏi.",
      status: 404,
      request_id: "",
      retryable: false,
    });
  }
}

// Phần đọc hiểu tiếp tục theo mã phiên đã chốt. Mỗi lần trả lời hoặc bỏ qua gắn với câu hỏi
// do máy chủ trả về.
export interface ComprehensionService {
  /** Creates the AI tutor questions for a finished session; resolves to the count. */
  prepareQuestions?(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ComprehensionPreparation>;
  skipQuestion(sessionId: string, questionId: string): Promise<void>;
  skipRemaining?(sessionId: string): Promise<void>;
  getQuestion(sessionId: string): Promise<ComprehensionQuestionViewModelUI>;
  getClue?(
    sessionId: string,
    questionId: string,
    revisionId: string,
    signal: AbortSignal,
  ): Promise<string | null>;
  submitAnswer(
    sessionId: string,
    questionId: string,
    answer: string,
  ): Promise<ComprehensionAnswerResultDTO>;
}

import type { ComprehensionService } from "@/lib/api/comprehension-service";

type PostFinishUiState =
  "question" | "question-empty" | "question-error" | "complete";

/** The generation API owns the request deadline and its bounded retry. */
// Chỉ chuẩn bị câu hỏi sau khi đã lưu phiên. Phân biệt bộ câu hỏi trống với lỗi tải để màn
// chuyển tiếp đưa ra lựa chọn phù hợp.
export async function resolvePostFinishUiState(
  service: Pick<ComprehensionService, "prepareQuestions"> | undefined,
  sessionId: string,
  signal?: AbortSignal,
): Promise<PostFinishUiState> {
  if (!service?.prepareQuestions) return "complete";
  try {
    const result = await service.prepareQuestions(sessionId, signal);
    if (result.total > 0) return "question";
    return result.unavailableReason === "DISABLED"
      ? "question-error"
      : "question-empty";
  } catch {
    return "question-error";
  }
}

/** Resume a review on reload while leaving historical session links alone. */
// Dấu chờ ôn tập chỉ giúp tab này mở lại đúng phần khi tải lại. Câu trả lời và điểm nằm
// trên máy chủ theo mã phiên.
export function hasPendingReadingReview(sessionId: string): boolean {
  try {
    return (
      sessionStorage.getItem(`viread:reading-review:${sessionId}`) === "pending"
    );
  } catch {
    return false;
  }
}

export function setPendingReadingReview(
  sessionId: string,
  pending: boolean,
): void {
  try {
    const key = `viread:reading-review:${sessionId}`;
    if (pending) sessionStorage.setItem(key, "pending");
    else sessionStorage.removeItem(key);
  } catch {
    // The current tab can complete the review even when storage is unavailable.
  }
}

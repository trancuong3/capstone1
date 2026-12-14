import type { TutorAction } from "@/types/reading";

export interface TutorService {
  requestReadExample(sessionId: string, wordId: string): Promise<TutorAction>;
  retryReadExample(action: TutorAction): Promise<TutorAction>;
}

export function createTutorService(): TutorService {
  return {
    async requestReadExample(
      _sessionId: string,
      wordId: string,
    ): Promise<TutorAction> {
      // Thao tác nghe mẫu chỉ tạo lệnh cho đúng từ trên bản trang. Việc lưu sự kiện và kết quả
      // đọc lại diễn ra ở màn đọc.
      return {
        action: "READ_EXAMPLE",
        page_revision_word_id: wordId,
      };
    },

    async retryReadExample(action: TutorAction): Promise<TutorAction> {
      return action;
    },
  };
}

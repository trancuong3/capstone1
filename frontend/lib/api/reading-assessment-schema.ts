import { z } from "zod";

// Dùng cùng hợp đồng đánh giá đọc cho chi tiết phiên và báo cáo tiến độ.
export const readingAssessmentSchema = z.object({
  first_pass_correct: z.number().int().nonnegative(),
  first_pass_incorrect: z.number().int().nonnegative(),
  self_corrected_words: z.number().int().nonnegative(),
  unresolved_words: z.number().int().nonnegative(),
  retry_attempts: z.number().int().nonnegative(),
  skipped_after_retry_limit: z.number().int().nonnegative(),
  // Từ chưa nghe rõ được giữ riêng để khi tính tỷ lệ không cộng nhầm vào số từ bé đọc sai.
  recognition_uncertain: z.number().int().nonnegative(),
});

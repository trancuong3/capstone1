import type { MessageTree } from "@/lib/i18n/types";

export const prosodyCoachVi = {
  barToggleLabel: "Nhịp thở & Ngắt dấu câu",
  barShowHint: "Hiện hướng dẫn",
  barHideHint: "Ẩn hướng dẫn",
  legendCommaPause: "Nghỉ hơi ngắn",
  legendPeriodPause: "Nghỉ hơi dài",
  legendRisingCue: "Lên giọng nhẹ",
  legendExpressiveCue: "Đọc diễn cảm",
  legendCommaSubLabel: "dấu phẩy",
  legendPeriodSubLabel: "dấu chấm",
  legendQuestionSubLabel: "dấu hỏi",
  legendExclaimSubLabel: "dấu chấm than",
  barEmptyHint: "Chưa có văn bản để hiển thị nhịp thở. Hãy bắt đầu đọc nhé!",
  barTipPrefix: "Bí kíp đọc hay:",
  barTipBody:
    "Khi thấy dấu • hãy nghỉ hơi ngắn, dấu •• thở dài hơn, dấu ↗ lên giọng hỏi nhẹ nhàng, dấu ✦ đọc thật vui và sinh động nhé!",
  cardTitle: "Huấn Luyện Viên Đọc Diễn Cảm",
  cardSubtitle: "Ngắt nhịp dấu câu & Ngữ điệu Lớp 2–5",
  cardOverallLabel: "Điểm diễn cảm",
  cardGradeRange: "Lớp 2–5",
  cardMeterComma: "Ngắt nhịp dấu phẩy (,)",
  cardMeterPeriod: "Ngắt nhịp dấu chấm (.)",
  cardMeterIntonation: "Ngữ điệu diễn cảm (↗ ✦)",
  clauseBreakdownTitle: "Chi tiết từng cụm câu",
  gradeBandExcellent: "Xuất sắc",
  gradeBandGood: "Tốt",
  gradeBandDeveloping: "Đang tiến bộ",
  gradeBandNeedsPractice: "Cần luyện thêm",
  insufficientAudio:
    "Chưa đủ dữ liệu âm thanh để chấm ngữ điệu. Con có thể xem cách ngắt nghỉ theo dấu câu bên dưới.",
  sessionCardHeading: "Nhịp đọc của bé",
  sessionCardPrompt: "Xem cách bé ngắt hơi và lên xuống giọng.",
  runSampleAction: "Xem nhịp đọc",
  analyzingAction: "Đang phân tích nhịp đọc...",
  retryAction: "Phân tích lại",
  errorNotice: "Chưa thể phân tích nhịp đọc lúc này, bé thử lại nhé!",
} as const satisfies MessageTree;

export type ProsodyCoachMessageKey = keyof typeof prosodyCoachVi;

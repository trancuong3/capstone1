import type { MessageTree } from "@/lib/i18n/types";

export const phonemeGardenVi = {
  pageTitle: "Vườn Chữ Âm Vị & Hộ Chiếu Đọc Sách",
  pageSubtitle:
    "7 luống hoa âm vị tiếng Việt và bộ sưu tập tem sách kỷ niệm lớn dần theo nhịp riêng của bé.",
  privacyBadge: "Riêng tư gia đình (PARENT_PRIVATE)",
  calmBanner:
    "Vườn chữ chỉ lớn dần — không có xu ảo, không xếp hạng thi đua và hoa không bao giờ héo khi bé nghỉ ngơi.",
  selectChildLabel: "Chọn hồ sơ của bé",
  childOptionLabel: "{alias} (Lớp {grade})",
  hubHeaderBadge: "Vườn Chữ & Hộ Chiếu",
  openFullGardenLink: "Mở toàn cảnh Vườn Chữ",
  viewPassportButton: "Mở Sổ Tem Sách ({count})",
  closePassportButton: "Đóng sổ tem",
  retryAction: "Tải lại nhẹ nhàng",
  loadingGarden: "Đang chăm tưới khu vườn âm vị của bé...",
  errorGarden: "Chưa tải được khu vườn lúc này. Ba mẹ thử tải lại nhé.",
  noChildrenTitle: "Chưa có hồ sơ của bé",
  noChildrenDescription:
    "Ba mẹ hãy tạo hồ sơ cho bé để bắt đầu gieo mầm 7 luống hoa âm vị tiếng Việt.",
  createChildAction: "Tạo hồ sơ cho bé",
  browseBooksAction: "Đọc sách cùng bé",
  practiceWordsAction: "Ôn từ khó",
  statsBloomedBeds: "{count}/7 luống nở hoa",
  statsMasteredWords: "{count} từ thành thạo",
  statsCompletedBooks: "{count} tem sách hoàn thành",
  statsCompletedSessions: "{count} buổi đọc tích lũy",
  bedsListAria: "7 luống hoa âm vị tiếng Việt",
  stageSeed: "Hạt giống",
  stageSprout: "Nảy mầm",
  stageBud: "Kết nụ",
  stageBloom: "Nở hoa",
  bedMasteredCount: "{count} từ vững vàng",
  bedPracticedCount: "Đã làm quen {count} từ",
  bedMasteredWordsLabel: "Từ đã nở hoa:",
  bedSeedWaitingHint: "Đang chờ gieo mầm qua trang sách",
  bedNextStageHint: "Thêm {count} từ thành thạo để sang giai đoạn tiếp theo",
  bedBloomedHint: "Luống hoa đã nở rộ bền vững",
  passportModalTitle: "Hộ Chiếu Đọc Sách & Sổ Tem Kỷ Niệm",
  passportModalSubtitle:
    "Lưu giữ từng cuốn sách {alias} đã đọc trọn vẹn và các cột mốc tích lũy êm đềm.",
  bookStampsHeading: "Tem Sách Đã Hoàn Thành ({count})",
  bookStampsEmpty:
    "Chưa có tem sách hoàn thành — mỗi cuốn sách đọc xong sẽ in dấu một con tem riêng tại đây.",
  bookStampSessionsBadge: "{count} lần đọc trọn vẹn",
  bookStampCompletedOn: "Hoàn thành: {date}",
  milestoneStampsHeading: "Dấu Ấn Hành Trình Tích Lũy",
  milestoneUnlockedBadge: "Đã đạt cột mốc",
  milestoneProgressBadge: "Tiến độ êm: {current}/{target}",
} as const satisfies MessageTree;

export type PhonemeGardenMessageKey = keyof typeof phonemeGardenVi;

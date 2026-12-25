import type { MessageTree } from "@/lib/i18n/types";

export const wordGlossaryVi = {
  tabPhonics: "Đánh vần",
  tabMeaning: "Nghĩa & Ví dụ",
  meaningTitle: "Nghĩa của từ “{word}”",
  tabsAria: "Chế độ học từ cho bé",
  loadingMeaning: "Đang tìm lời giải nghĩa dễ hiểu cho bé…",
  grade12Badge: "Giải nghĩa Lớp 1–2",
  grade35Badge: "Giải nghĩa Lớp 3–5",
  definitionLabel: "Nghĩa dễ hiểu",
  exampleLabel: "Câu ví dụ ấm áp",
  nuanceLabel: "Mẹo dùng từ hay",
  listenExplanation: "Nghe giải nghĩa & ví dụ",
  stopListeningExplanation: "Dừng nghe",
  saveToNotebook: "Lưu vào Sổ Từ Hay",
  savingToNotebook: "Đang lưu…",
  savedInNotebook: "Đã lưu vào Sổ Từ Hay",
  saveError: "Chưa lưu được từ này. Bé bấm lưu lại nhé!",
  openNotebookDrawer: "Mở Sổ Từ Hay",
  selectChildHint:
    "Hãy chọn hồ sơ bé để lưu từ yêu thích riêng tư vào Sổ Từ Hay.",
  explainError: "Tạm thời chưa tải được lời giải nghĩa. Bé thử lại nhé!",
  retryExplain: "Thử lại",
  drawerTitle: "Sổ Từ Hay của bé",
  drawerSubtitle:
    "Riêng tư trong gia đình • Nghe lại nghĩa hay mang từ sang trò chơi kể chuyện",
  privateBadge: "Riêng tư gia đình",
  loadingNotebook: "Đang tải Sổ Từ Hay…",
  notebookLoadError: "Chưa tải được Sổ Từ Hay. Bé thử lại nhé!",
  wordCountBadge: "{count} từ đã lưu",
  emptyTitle: "Sổ Từ Hay chưa có từ nào",
  emptyDescription:
    "Khi đọc sách, bé hãy chạm vào từ bất kỳ, chọn tab «Nghĩa & Ví dụ» rồi bấm «Lưu vào Sổ Từ Hay» nhé!",
  listenItem: "Nghe nghĩa & ví dụ",
  removeItem: "Xóa khỏi sổ",
  removingItem: "Đang xóa…",
  closeDrawer: "Đóng Sổ Từ Hay",
  storyPromptBanner: "Từ gợi ý kể chuyện hôm nay:",
  playPictureStoryCta: "Kể chuyện theo tranh với từ hay",
  playMemoryStoryCta: "Chơi Nhớ nhanh & Kể sáng tạo",
  hubNotebookButton: "Sổ Từ Hay ({count})",
  hubNotebookButtonEmpty: "Sổ Từ Hay",
  bonusStoryWordsLabel: "Từ hay trong Sổ của bé:",
  bonusStoryWordsHint:
    "Thử đưa 1–2 từ hay bé đã lưu vào câu chuyện để câu văn thật sinh động nhé!",
} as const satisfies MessageTree;

export type WordGlossaryMessageKey = keyof typeof wordGlossaryVi;

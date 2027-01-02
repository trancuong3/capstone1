// Pure translation objects — NO "use client", NO React hooks.
// Wired as `coReading` in all locale index.ts files.

export const coReadingVi = {
  panelTitle: "Đọc Cùng Con",
  turnOwnerAiParent: "Ba Mẹ / AI Đọc",
  turnOwnerChild: "Lượt Con",
  narratorLabel: "Người Dẫn Chuyện",
  characterALabel: "Nhân Vật A",
  characterBLabel: "Nhân Vật B",
  coachingPrompt: "Đến lượt con đọc câu tiếp theo nhé!",
  uploadNarration: "Tải Giọng Kể Của Ba Mẹ",
  narrationUploaded: "Giọng kể đã được lưu",
  deleteNarration: "Xóa Giọng Kể",
  postcardTitle: "Bưu Thiếp Tiến Bộ",
  createPostcard: "Tạo Bưu Thiếp Kỷ Niệm",
  postcardCreated: "Đã tạo bưu thiếp",
  listPostcards: "Xem Bộ Sưu Tập Bưu Thiếp",
  noPostcards:
    "Chưa có bưu thiếp nào. Hãy ghi lại khoảnh khắc đọc sách đáng nhớ của con!",
  uploadAudioClip: "Thêm Giọng Đọc Kỷ Niệm",
  parseScript: "Phân Tích Lượt Đọc",
  hasParentNarration: "Đã có giọng Ba Mẹ kể",
  recordButton: "Ghi âm",
  stopButton: "Dừng",
  playButton: "Nghe lại",
  deleteButton: "Xóa",
  saving: "Đang lưu...",
  errorUpload: "Không thể tải lên. Vui lòng thử lại.",
  errorLoad: "Không thể tải dữ liệu. Vui lòng thử lại.",
  narrationHint: "Nhấn để ghi âm giọng kể trang này",
  close: "Đóng",
  rolesTitle: "Phân Vai Nhân Vật",
  postcardPassageLabel: "Đoạn văn hay nhất",
  postcardTitleLabel: "Tiêu đề bưu thiếp",
  postcardEmojiLabel: "Huy hiệu",
  postcardSubmit: "Lưu Bưu Thiếp",
  deletePostcard: "Xóa bưu thiếp",
} as const;

export type CoReadingMessageKey = keyof typeof coReadingVi;

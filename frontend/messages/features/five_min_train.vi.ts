import type { MessageTree } from "@/lib/i18n/types";

export const fiveMinTrainVi: MessageTree = {
  pageTitle: "Chuyến tàu luyện đọc 5 phút",
  pageDescription:
    "Hành trình 3 toa cá nhân hóa khoảng 5 phút mỗi ngày giúp bé ôn từ khó, ghép câu và đọc trôi chảy nhẹ nhàng.",
  cta: {
    badge: "~5 phút · 3 toa cá nhân hóa",
    title: "Chuyến Tàu Luyện Đọc 5 Phút",
    descriptionWithChild: "{alias} ôn từ, ghép câu rồi đọc thành tiếng.",
    descriptionGeneric: "Ôn từ, ghép câu rồi đọc thành tiếng.",
    car1Chip: "Toa 1 · Khởi động từ khó (~90s)",
    car2Chip: "Toa 2 · Trò chơi ngữ cảnh (~120s)",
    car3Chip: "Toa 3 · Về đích trôi chảy (~90s)",
    focusWordsLabel: "Từ hôm nay",
    launchAction: "Luyện 5 phút",
    selectChildAction: "Mở chuyến tàu 5 phút",
  },
  header: {
    backToDashboard: "Về bàn đọc gia đình",
    backToReports: "Về báo cáo tiến độ",
    backToEntertainment: "Về góc giải trí",
    selectChildAria: "Chọn hồ sơ bé cho chuyến tàu 5 phút",
    childBadge: "{alias} · Lớp {grade}",
    completedTodayBadge: "Hôm nay đã hoàn thành {count} chuyến",
    coldStartBadge: "Lộ trình làm quen theo lớp",
    noMicToggle: "Tạm không tiện bật mic",
    noMicActiveBadge: "Đang bật Nghe & Chạm (không cần mic)",
    autoNoMicBanner:
      "Thiết bị hiện chưa sẵn sàng micro — chuyến tàu đã tự chuyển sang chế độ Nghe mẫu & Chạm chọn nhẹ nhàng để bé tiếp tục trọn vẹn.",
    manualNoMicBanner:
      'Chế độ "Tạm không tiện bật mic" đang bật: bé nghe giọng mẫu rồi chạm chọn từng bước mà không cần thu âm.',
  },
  progress: {
    ariaLabel: "Tiến trình 3 toa chuyến tàu luyện đọc 5 phút",
    car1Short: "Toa 1 · Từ khó",
    car2Short: "Toa 2 · Trò chơi",
    car3Short: "Toa 3 · Trôi chảy",
    finishShort: "Ga Về Đích",
    paceLabel: "Nhịp êm ~5 phút · Không đếm ngược gây áp lực",
  },
  car1: {
    listenWord: "Nghe mẫu",
    speakWord: "Đọc cùng AI",
    recordingWord: "Đang nghe · Bấm để dừng",
    retryReading:
      "Chưa nghe rõ phần bé đọc. Bé thử đọc lại hoặc chọn chế độ Nghe và Chạm nhé.",
    tapConfirmWord: "Đã nghe & chạm đọc từ này",
    wordPracticed: "Đã khởi động xong",
    sampleSentenceLabel: "Câu mẫu:",
    progressStatus: "Đã khởi động {done}/{total} từ",
    advanceToCar2: "Sang Toa 2: Vận dụng qua trò chơi",
  },
  car2: {
    seededWordsLabel: "Từ mang theo từ Toa 1:",
    listenSentence: "Nghe câu gợi ý",
    speakSentence: "Đọc to câu vừa ghép",
    tapInstruction:
      "Chạm lần lượt từng thẻ từ bên dưới để ghép thành câu hoàn chỉnh:",
    selectedSentenceLabel: "Câu của bé:",
    emptySlotsHint: "Chạm thẻ từ đầu tiên để bắt đầu ghép câu nhé...",
    resetSentence: "Xếp lại nhẹ nhàng",
    gentleHint:
      "Từ này chưa đúng vị trí kế tiếp — bé thử nhìn lại từ đầu câu nhé!",
    roundCompleted:
      "Tuyệt quá! Bé đã ghép trọn vẹn câu có các từ vừa khởi động.",
    advanceToCar3: "Sang Toa 3: Về đích trôi chảy",
  },
  car3: {
    speedBadge: "Nhịp chậm êm 0.85x",
    karaokeBadge: "Hát chậm 0.85x",
    passageBadge: "Đoạn đọc ngắn theo nhóm vần",
    listenSlow085: "Nghe mẫu chậm 0.85x",
    speakPassage: "Đọc / hát cùng AI",
    tapRhythmInstruction:
      "Chạm lần lượt từng nhịp câu bên dưới khi bé đọc nhẩm hoặc đọc theo giọng mẫu:",
    rhythmStepDone: "Đã đọc nhịp {index}",
    rhythmStepPrompt: "Chạm nhịp {index}",
    coachingLabel: "Gợi ý đồng hành:",
    readyToFinish: "Bé đã hoàn thành nhịp đọc Toa 3 — sẵn sàng cập bến!",
    finishTrainAction: "Cập bến & lưu hành trình 5 phút",
    completingAction: "Đang lưu kết quả...",
  },
  completed: {
    badge: "Ga Về Đích · Hoàn thành êm ái",
    evidenceSummary:
      "Đã ghi nhận {count} minh chứng kỹ năng vào hồ sơ học tập riêng tư của gia đình.",
    noMicEvidenceNote:
      "Lượt hoàn thành ở chế độ Nghe & Chạm được ghi nhận trung thực là ước lượng nhẹ nhàng, không tạo áp lực điểm số.",
    naturalBreakHeading: "Nghỉ mắt thư giãn sau 5 phút",
    restartOptional: "Xem lại lộ trình hôm nay",
  },
  states: {
    loadingTitle: "Đang chuẩn bị 3 toa tàu cá nhân hóa cho bé...",
    noChildrenTitle: "Chưa có hồ sơ bé",
    noChildrenDescription:
      "Ba mẹ hãy tạo hồ sơ bé trước để hệ thống thiết kế chuyến tàu luyện đọc 5 phút phù hợp với lớp của bé.",
    createChildAction: "Tạo hồ sơ bé",
    errorTitle: "Chưa tải được chuyến tàu hôm nay",
    errorDescription: "Vui lòng kiểm tra kết nối và thử tải lại nhẹ nhàng.",
    saveErrorTitle: "Chưa lưu được kết quả chuyến tàu",
    saveErrorDescription:
      "Kết quả vẫn còn trên màn hình này. Bé nhấn nút bên dưới để thử lưu lại nhé.",
    retryAction: "Thử lại",
  },
};

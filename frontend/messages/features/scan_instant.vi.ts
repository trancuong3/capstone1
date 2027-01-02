import type { MessageTree } from "@/lib/i18n/types";

export const scanInstantVi = {
  preparing: "ViRead đang chuẩn bị trang mới cho con.",
  reviewing: "ViRead đang kiểm tra chính tả, nội dung và hình ảnh…",
  stopWaiting: "Dừng chờ",
  stopped: "ViRead chưa có kết quả cho bản sửa. Con chọn bài đã duyệt nhé.",
  continueLast: "Đọc tiếp bài đã duyệt gần nhất",
  chooseApproved: "Chọn bài đã duyệt",
  held: "Trang này chưa mở cho bé",
  unavailable:
    "ViRead chưa kiểm tra được đầy đủ. Con có thể đọc bài khác trong lúc chờ.",
  editTooLong:
    "Bản sửa quá dài. Ba mẹ kiểm tra xem có đoạn nào bị lặp hoặc dán nhầm từ trang khác không. Hãy giữ đủ chữ của trang này.",
  editUnavailable:
    "ViRead chưa kiểm tra xong. Bản sửa vẫn ở tab này. Ba mẹ chọn “Kiểm tra lại với AI” để gửi lại bản sửa cùng ảnh đã chọn.",
  editConflict:
    "Lượt quét này đang được xử lý hoặc đã thay đổi. Ba mẹ mở kết quả để xem trạng thái mới nhất nhé.",
  viewResult: "Xem kết quả quét",
  holdHelp:
    "Trang này cần được rà soát thêm. Con hãy chọn một bài đã kiểm tra nhé.",
  retakeMargin:
    "Chữ sát mép ảnh có thể bị cắt. Ba mẹ chụp lại cả trang, chừa một khoảng trống quanh chữ nhé.",
  retakeClear:
    "ViRead chưa xác định được một số chữ hoặc dấu. Ba mẹ giữ máy thẳng, chạm vào chữ để lấy nét rồi chụp ở nơi đủ sáng. Nếu ảnh đã rõ mà vẫn gặp lỗi, hãy chọn bài đã duyệt cho bé đọc trước.",
  retakePage: "Chụp lại cả trang",
  checkPrint: "Ba mẹ hãy sửa những từ sai chính tả rồi gửi lại để kiểm tra.",
  parentReview: "Ba mẹ kiểm tra chữ",
  parentDraft:
    "Bản nháp dành cho ba mẹ. Mọi thay đổi cần được AI kiểm tra lại trước khi bé đọc.",
  recheck: "Kiểm tra lại với AI",
  retry: "Thử kiểm tra lại",
  approved: "Trang đã được duyệt cho bé đọc",
  readNowCta: "Đọc ngay cùng AI",
  saveToMyBooksCta: "Lưu vào Sách của tôi",
  autoOcrCalmNotice:
    "Ba mẹ có thể đề nghị sửa chữ. ViRead sẽ kiểm tra lại trước khi mở bản sửa cho bé.",
  compareAccent:
    "Ba mẹ so dấu với chữ trên ảnh nhé. Có thể bỏ qua nếu chưa rõ.",
  printedWord: "Chữ trên ảnh vừa quét",
  keepAccent: "Giữ",
  changeAccent: "Đổi thành",
  panel: {
    regionAria: "Bảng đọc ngay cùng AI trên trang vừa chụp",
    heading: "Mình cùng đọc nhé!",
    wordTapHint: "Chạm vào từ để nghe hoặc đánh vần.",
    listenPassage: "Nghe đọc mẫu",
    pausePassage: "Tạm dừng nghe",
    resumePassage: "Tiếp tục nghe",
    stopPassage: "Dừng đọc mẫu",
    startMic: "Con đọc",
    resumeMic: "Đọc tiếp",
    stopMic: "Tạm dừng đọc",
    starting: "Đang mở mic…",
    transcribing: "ViRead đang nghe lại…",
    resetAlignment: "Đọc lại từ đầu",
    closePanel: "Thu gọn",
    liveListeningHint: "Con cứ đọc theo nhịp của mình nhé.",
    summaryProgress: "ViRead nghe được {matched}/{total} từ",
    summaryGreat: "Mình đã đọc hết trang rồi!",
    summaryKeepGoing: "Con có thể chạm vào từ để nghe lại.",
    ttsError: "Chưa phát được giọng đọc mẫu lúc này. Vui lòng thử lại.",
    micPermissionError:
      "Chưa được cấp quyền micro. Vui lòng cho phép micro trên trình duyệt để luyện đọc.",
    sttEmptyNotice: "ViRead chưa nghe rõ. Con cứ đọc tiếp từ chỗ vừa dừng nhé.",
    sttError: "Không thể nhận diện giọng đọc lúc này. Vui lòng thử lại.",
  },
  saveModal: {
    dialogAria: "Lưu trang vừa chụp vào Sách của tôi",
    heading: "Lưu vào Sách của tôi",
    privacyBadge: "Riêng tư gia đình",
    privacyNotice:
      "Trang sách được lưu riêng tư trong Sách của tôi của gia đình bạn, không công khai và không tạo liên kết chia sẻ ra bên ngoài.",
    modeCreateTab: "Tạo sách riêng mới",
    modeAppendTab: "Thêm vào sách đã có",
    bookTitleLabel: "Tên cuốn sách",
    bookTitlePlaceholder: "Nhập tên sách dễ nhớ cho bé...",
    gradeLabel: "Khối lớp phù hợp",
    gradeOption: "Lớp {grade}",
    targetBookLabel: "Chọn sách trong Sách của tôi",
    targetBookPageCount: "{count} trang đã lưu",
    loadingBooks: "Đang tải danh sách Sách của tôi...",
    emptyBooksNotice:
      "Bạn chưa có cuốn sách riêng nào đang hoạt động. Hãy chọn “Tạo sách riêng mới” để lưu ngay trang đầu tiên.",
    missingFileError:
      "Tệp ảnh chụp không còn trong bộ nhớ sau khi tải lại trang. Vui lòng chọn lại ảnh trang sách để lưu.",
    attachedImageReady:
      "Sẵn sàng lưu ảnh “{fileName}” ({wordCount} từ) — không cần chọn lại tệp ảnh.",
    submitCreate: "Lưu thành sách mới",
    submitAppend: "Thêm làm trang tiếp theo",
    saving: "Đang lưu an toàn...",
    cancel: "Đóng",
    successTitle: "Đã lưu vào Sách của tôi!",
    successBody:
      "Trang {pageNumber} của sách “{title}” đã sẵn sàng để bé mở đọc bất cứ lúc nào.",
    openSavedPageCta: "Mở Trang {pageNumber} để đọc ngay",
    viewInMyBooksCta: "Xem trong Sách của tôi",
    saveErrorFallback: "Không thể lưu trang sách lúc này. Vui lòng thử lại.",
    defaultTitleFallback: "Trang chụp ngày {date}",
  },
} as const satisfies MessageTree;

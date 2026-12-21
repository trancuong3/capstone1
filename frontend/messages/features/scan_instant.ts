import type { MessageTree } from "@/lib/i18n/types";

export const scanInstantVi = {
  preparing: "ViRead đang chuẩn bị trang mới cho con.",
  reviewing: "Đang kiểm tra chính tả, nội dung và hình ảnh…",
  stopWaiting: "Dừng chờ",
  stopped: "ViRead chưa có kết quả cho bản sửa. Con chọn bài đã duyệt nhé.",
  continueLast: "Đọc tiếp bài đã duyệt gần nhất",
  chooseApproved: "Chọn bài đã duyệt",
  held: "Trang này chưa mở cho bé",
  unavailable:
    "ViRead chưa kiểm tra được đầy đủ. Con có thể đọc bài khác trong lúc chờ.",
  holdHelp:
    "Trang này cần được rà soát thêm. Con hãy chọn một bài đã kiểm tra nhé.",
  retakeMargin:
    "Chữ sát mép ảnh có thể bị cắt. Ba mẹ chụp lại cả trang, chừa một khoảng trống quanh chữ nhé.",
  retakeClear:
    "ViRead chưa đọc rõ một số chữ hoặc dấu. Ba mẹ đặt sách ở chỗ đủ sáng, giữ máy thẳng và chạm vào chữ để lấy nét nhé.",
  retakePage: "Chụp lại cả trang",
  checkPrint:
    "Ba mẹ hãy đối chiếu từng chữ và dấu với trang sách, rồi gửi lại cho AI kiểm tra.",
  parentReview: "Ba mẹ kiểm tra chữ",
  parentDraft:
    "Bản nháp dành cho ba mẹ. Mọi thay đổi cần được AI kiểm tra lại trước khi bé đọc.",
  recheck: "Kiểm tra lại với AI",
  retry: "Thử kiểm tra lại",
  approved: "Đã kiểm tra chính tả, nội dung và hình ảnh",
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

export const scanInstantEn = {
  preparing: "ViRead is getting your new page ready.",
  reviewing: "Checking spelling, content and images…",
  stopWaiting: "Stop waiting",
  stopped: "The edit has no confirmed result yet. Choose an approved book.",
  continueLast: "Continue your last approved reading",
  chooseApproved: "Choose an approved book",
  held: "This page is not ready to read",
  unavailable:
    "ViRead could not complete all checks. You can read another book while you wait.",
  holdHelp:
    "This page needs further review. Choose a book that has passed all checks.",
  retakeMargin:
    "Some letters may be cut off. Take a new photo of the whole page with a little space around the text.",
  retakeClear:
    "Some letters or accents are unclear. Place the page in good light, hold the camera level and tap the text to focus.",
  retakePage: "Retake the whole page",
  checkPrint:
    "Parents can compare the words and accents with the printed page and submit the text again for review.",
  parentReview: "Review text as a parent",
  parentDraft:
    "Parent draft. All changes must pass a new AI review before reading.",
  recheck: "Check again with AI",
  retry: "Try the checks again",
  approved: "Spelling, content and images checked",
  readNowCta: "Read along with AI now",
  saveToMyBooksCta: "Save to My Books",
  autoOcrCalmNotice:
    "Parents can suggest corrections. Each change needs a new review before reading.",
  compareAccent:
    "Compare the accent marks with the photo. Skip this if you are unsure.",
  printedWord: "Word on the scanned page",
  keepAccent: "Keep",
  changeAccent: "Change to",
  panel: {
    regionAria: "Instant AI Read-Along panel for scanned page",
    heading: "Let’s read together!",
    wordTapHint: "Tap a word to hear it or sound it out.",
    listenPassage: "Listen to the page",
    pausePassage: "Pause audio",
    resumePassage: "Resume audio",
    stopPassage: "Stop audio",
    startMic: "My turn",
    resumeMic: "Keep reading",
    stopMic: "Pause reading",
    starting: "Opening the mic…",
    transcribing: "ViRead is listening back…",
    resetAlignment: "Read again from the start",
    closePanel: "Collapse",
    liveListeningHint: "Read at your own pace.",
    summaryProgress: "ViRead heard {matched}/{total} words",
    summaryGreat: "We reached the end of the page!",
    summaryKeepGoing: "Tap a word to hear it again.",
    ttsError: "Unable to play AI model voice right now. Please try again.",
    micPermissionError:
      "Microphone permission was denied. Please allow microphone access to read aloud.",
    sttEmptyNotice:
      "ViRead couldn’t hear clearly. Keep reading where you left off.",
    sttError: "Unable to recognize speech right now. Please try again.",
  },
  saveModal: {
    dialogAria: "Save scanned page to My Books",
    heading: "Save to My Books",
    privacyBadge: "Household private",
    privacyNotice:
      "This page is saved strictly inside your household's private My Books — never published publicly or shared via external links.",
    modeCreateTab: "Create new private book",
    modeAppendTab: "Add to existing book",
    bookTitleLabel: "Book title",
    bookTitlePlaceholder: "Enter a memorable book title...",
    gradeLabel: "Grade level",
    gradeOption: "Grade {grade}",
    targetBookLabel: "Select a book in My Books",
    targetBookPageCount: "{count} saved pages",
    loadingBooks: "Loading your private books...",
    emptyBooksNotice:
      "You do not have any active private books yet. Choose 'Create new private book' to save your first page.",
    missingFileError:
      "The scanned image file is no longer in memory after reload. Please re-select the page image to save.",
    attachedImageReady:
      "Ready to save '{fileName}' ({wordCount} words) — no second upload needed.",
    submitCreate: "Save as new book",
    submitAppend: "Append as next page",
    saving: "Saving privately...",
    cancel: "Close",
    successTitle: "Saved to My Books!",
    successBody: "Page {pageNumber} of '{title}' is ready to read anytime.",
    openSavedPageCta: "Open Page {pageNumber} to read now",
    viewInMyBooksCta: "View in My Books",
    saveErrorFallback:
      "Unable to save scanned page right now. Please try again.",
    defaultTitleFallback: "Scanned page {date}",
  },
} as const satisfies MessageTree;

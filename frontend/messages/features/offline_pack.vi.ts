import type { MessageTree } from "@/lib/i18n/types";

export const offlinePackVi = {
  controls: {
    fullReaderHeading: "Luyện đọc ngoại tuyến theo hồ sơ bé",
    fullReaderDescription:
      "Lưu bài đọc đã duyệt cho hồ sơ bé, kèm ảnh và âm thanh mẫu nếu có. Bộ nhận diện giọng nói tải riêng.",
    fullReaderDownload: "Tải gói luyện đọc ngoại tuyến",
    quietHeading: "Đọc văn bản ngoại tuyến",
    quietDescription:
      "Lưu văn bản đã duyệt của cuốn sách theo tài khoản phụ huynh, không tải ảnh hay âm thanh. Bé đánh dấu tiến độ đọc thủ công.",
    textReviewNotice:
      "Văn bản đã được duyệt; ảnh của phiên bản này chưa được AI kiểm tra an toàn.",
    quietDownload: "Tải bản chữ ngoại tuyến",
    quietDownloadingText: "Đang tải văn bản đã duyệt…",
    downloadSingle: "Tải đọc ngoại tuyến",
    downloadingSingle: "Đang tải gói ngoại tuyến...",
    downloadedBadge: "Đã tải ngoại tuyến",
    redownloadSingle: "Cập nhật gói ngoại tuyến",
    deletePack: "Xóa gói ngoại tuyến",
    deletingPack: "Đang xóa...",
    openOfflineNow: "Đọc ngoại tuyến ngay",
    weeklyPlanTitle: "Gói đọc ngoại tuyến tuần này",
    weeklyPlanSubtitle:
      "Tải trước tối đa 3 cuốn trong kế hoạch tuần để bé đọc mượt khi không có mạng.",
    downloadWeeklyPack: "Tải gói đọc tuần này",
    downloadingWeeklyPack: "Đang tải gói tuần ({done}/{total})...",
    weeklyPackReadyCount: "Đã sẵn sàng {count}/{total} sách tuần này",
    noWeeklyBooksHint:
      "Chọn sách trong kế hoạch đọc để tải gói đọc tuần này (tối đa 3 cuốn).",
    sizeEstimate: "Ước tính ~{sizeMb} MB",
    storedSize: "Đã lưu {sizeMb} MB · {pages} trang",
    privateIsolationNote:
      "Lưu riêng theo tài khoản phụ huynh & hồ sơ bé; tự động xóa sạch khi đăng xuất.",
    childRequiredHint: "Chọn hồ sơ của bé để tải gói đọc ngoại tuyến.",
    downloadError:
      "Chưa tải được gói đọc ngoại tuyến. Ba mẹ kiểm tra kết nối mạng rồi thử lại nhé.",
  },
  wasmStt: {
    ready: "Nhận diện giọng nói ngoại tuyến (WASM): Sẵn sàng",
    cachedPartial: "Bộ nhận diện ngoại tuyến: Đã tải {done}/{total} tệp",
    notDownloaded: "Nhận diện ngoại tuyến (~34 MB): Chưa tải sẵn",
    warming: "Đang chuẩn bị bộ nhận diện giọng nói ngoại tuyến...",
    warmButton: "Tải sẵn nhận diện giọng nói",
    unsupported: "Thiết bị này dùng chế độ nghe & đánh vần ngoại tuyến",
  },
  outbox: {
    syncing: "Đang đồng bộ ({count})",
    synced: "Đã đồng bộ xong",
    pendingOffline: "Chờ mạng để đồng bộ ({count})",
    syncError: "Tạm chờ đồng bộ lại ({count})",
    syncNowButton: "Đồng bộ ngay",
  },
  reader: {
    offlineBannerTitle: "Chế độ đọc ngoại tuyến",
    offlineBannerBody:
      "Đang mở từ gói đọc đã tải cho {alias}. Lượt đọc và đánh vần sẽ tự đồng bộ khi có mạng lại.",
    offlineAudioUnavailable:
      "Trang này chưa có tiếng đọc mẫu ngoại tuyến. Bé vẫn có thể tự đọc và chạm từ để xem đánh vần nhé.",
    offlineAttemptSaved:
      "Đã lưu lượt đọc ngoại tuyến của con. Hệ thống sẽ tự đồng bộ khi có mạng.",
  },
} as const satisfies MessageTree;

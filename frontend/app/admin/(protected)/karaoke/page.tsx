import type { Metadata } from "next";
import { KaraokeLibraryScreen } from "@/components/admin/karaoke/karaoke-library-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerAdminI18n } from "@/lib/i18n/server";

/** Tạo metadata trang theo ngôn ngữ hiện tại, dùng từ điển dự phòng khi thiếu bản dịch. */
export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages, fallbackMessages } = await getServerAdminI18n();
  return {
    title: translateMessage(
      messages,
      fallbackMessages,
      locale,
      "admin.routes.karaokeTitle",
      undefined,
      "Quản lý bài hát",
    ),
  };
}

/** Điểm vào thư viện bài hát quản trị, nằm trong nhóm route yêu cầu role admin. */
export default function Page() {
  // Từ danh sách này có thể lọc bài, mở nháp hoặc ẩn bản đã phát hành. Việc xác nhận đổi trạng
  // thái nằm ở màn hình thư viện.
  return <KaraokeLibraryScreen />;
}

import type { Metadata } from "next";
import { KaraokeWorkspaceScreen } from "@/components/admin/karaoke/karaoke-workspace-screen";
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
      "admin.routes.karaokeNewTitle",
      undefined,
      "Tạo bài hát mới",
    ),
  };
}

/** Mở workspace tạo bài, mặc định nhập nhanh và luôn ưu tiên khôi phục lượt nhập đang dở. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    mode?: string | string[];
    upload?: string | string[];
  }>;
}) {
  // Tham số upload đưa quản trị viên về đúng lượt nhập đang dở. Nếu bỏ qua nó và mở trình sửa
  // trống, người dùng có thể tải lại cùng bài.
  const { mode, upload } = await searchParams;
  return (
    <KaraokeWorkspaceScreen
      key={typeof upload === "string" ? upload : "new"}
      advanced={mode === "advanced" && !upload}
    />
  );
}

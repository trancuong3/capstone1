import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { z } from "zod";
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
      "admin.routes.karaokeEditTitle",
      undefined,
      "Biên tập bài hát",
    ),
  };
}

/** Kiểm tra ID bài và mở workspace riêng theo songId để không giữ trạng thái của bài trước. */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ songId: string }>;
  searchParams: Promise<{ mode?: string | string[] }>;
}) {
  const { songId } = await params;
  if (!z.guid().safeParse(songId).success) notFound();
  // Chỉ khi yêu cầu sửa nâng cao mới đi thẳng vào trình chỉnh sửa. Các trường hợp khác để
  // workspace chọn theo nháp và tác vụ đang có.
  const { mode } = await searchParams;
  return (
    <KaraokeWorkspaceScreen
      key={songId}
      songId={songId}
      advanced={mode === "advanced"}
    />
  );
}

import type { Metadata } from "next";
import { AdminBooksScreen } from "@/components/admin/admin-books-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerAdminI18n } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages, fallbackMessages } = await getServerAdminI18n();
  return {
    title: translateMessage(
      messages,
      fallbackMessages,
      locale,
      "admin.routes.booksTitle",
    ),
  };
}

// Điểm vào kho quản trị để tìm sách, xem tình trạng duyệt và thực hiện thao tác vòng đời.
export default function Page() {
  return <AdminBooksScreen />;
}

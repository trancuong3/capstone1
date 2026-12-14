import type { Metadata } from "next";
import { AdminLoginScreen } from "@/components/admin/admin-login-screen";
import { AdminServicesProvider } from "@/components/providers/admin-services-provider";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerAdminI18n } from "@/lib/i18n/server";
import { resolveAdminAuthRuntime } from "@/lib/utils/admin-scenario";

/** Tạo metadata trang theo ngôn ngữ hiện tại, dùng từ điển dự phòng khi thiếu bản dịch. */
export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages, fallbackMessages } = await getServerAdminI18n();
  return {
    title: translateMessage(
      messages,
      fallbackMessages,
      locale,
      "admin.routes.loginTitle",
    ),
  };
}

/** Cấp service quản trị và đường dẫn quay lại; form kiểm tra role trước khi điều hướng. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    next?: string | string[];
    state?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const { mode, scenario } = resolveAdminAuthRuntime(query.state);
  // Giữ đích được yêu cầu cho tới khi xác minh xong quyền quản trị. Màn đăng nhập sẽ kiểm tra
  // lại đích trước khi điều hướng.
  const nextPath = Array.isArray(query.next) ? query.next[0] : query.next;

  return (
    <AdminServicesProvider authMode={mode} scenario={scenario}>
      <AdminLoginScreen nextPath={nextPath ?? null} scenario={scenario} />
    </AdminServicesProvider>
  );
}

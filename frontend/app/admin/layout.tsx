import type { ReactNode } from "react";
import { AdminI18nProvider } from "@/components/i18n/admin-i18n-provider";
import { AdminServicesProvider } from "@/components/providers/admin-services-provider";
import { getServerAdminI18n } from "@/lib/i18n/server";

/**
 * Cấp ngôn ngữ và service chung cho toàn khu vực admin, gồm trang đăng nhập.
 * Quyền truy cập các chức năng được kiểm tra tại app/admin/(protected)/layout.tsx, không dựa vào actorRole của UI.
 */
export default async function Layout({ children }: { children: ReactNode }) {
  const { locale, adminMessages, viAdminMessages } = await getServerAdminI18n();

  // Khung chung bao gồm cả trang đăng nhập. Việc kiểm tra quyền cho các màn hình nội bộ nằm ở
  // layout của nhóm được bảo vệ.
  return (
    <AdminI18nProvider
      initialAdminMessages={adminMessages}
      initialLocale={locale}
      viAdminMessages={viAdminMessages}
    >
      <AdminServicesProvider>{children}</AdminServicesProvider>
    </AdminI18nProvider>
  );
}

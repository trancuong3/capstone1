import type { ReactNode } from "react";

import { AuthServiceProvider } from "@/components/auth/auth-service-provider";
import { AppShell } from "@/components/layout/app-shell";
import { AppStoreProvider } from "@/components/providers/app-store-provider";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { requireAppRole } from "@/lib/auth/server-authorization";

/** Cổng truy cập khu vực phụ huynh: kiểm tra role trên server trước khi dựng giao diện và cấp ngữ cảnh tài khoản. */
export default async function ParentAppLayout({
  children,
}: {
  children: ReactNode;
}) {
  // ID đã xác minh được truyền xuống AuthServiceProvider để lần dựng đầu không lấy dữ liệu
  // của phiên cũ trong lúc trình duyệt khôi phục phiên.
  const identity = await requireAppRole("parent");

  return (
    <AuthServiceProvider
      initialUserId={identity.id}
      mode="supabase"
      scenario="default"
    >
      <AppServicesProvider>
        <AppStoreProvider>
          <AppShell>{children}</AppShell>
        </AppStoreProvider>
      </AppServicesProvider>
    </AuthServiceProvider>
  );
}

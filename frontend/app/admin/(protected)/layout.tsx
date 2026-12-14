import type { ReactNode } from "react";

import { AdminLayout } from "@/components/admin/admin-layout";
import { AiTaskCenterProvider } from "@/components/tasks/ai-task-center-provider";
import { requireAppRole } from "@/lib/auth/server-authorization";

// Admin routes require runtime auth — never statically pre-render
export const dynamic = "force-dynamic";

/** Cổng truy cập nhóm trang admin: chỉ dựng các chức năng quản trị sau khi requireAppRole xác nhận quyền admin. */
export default async function ProtectedAdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  const identity = await requireAppRole("admin");

  // Chỉ sau khi xác minh quyền mới đăng ký nhận tiến độ
  // công việc theo đúng tài khoản quản trị vừa xác định.
  return (
    <AiTaskCenterProvider
      actorId={identity.id}
      actorRole="admin"
      autoSyncOnMount
    >
      <AdminLayout>{children}</AdminLayout>
    </AiTaskCenterProvider>
  );
}

import type { Metadata } from "next";

import { DashboardScreen } from "@/components/dashboard/dashboard-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerI18n } from "@/lib/i18n/server";
import { viMessages } from "@/messages/vi";

export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages } = await getServerI18n();
  return {
    title: translateMessage(
      messages,
      viMessages,
      locale,
      "parent.dashboard.pageTitle",
    ),
  };
}

// Bảng điều khiển ghép từng hồ sơ với phiên đọc gần nhất để phụ huynh có thể mở lại lịch sử
// hoặc cho bé đọc tiếp.
export default function DashboardPage() {
  return <DashboardScreen />;
}

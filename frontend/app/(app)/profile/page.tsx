import type { Metadata } from "next";

import { ParentProfileScreen } from "@/components/profile/parent-profile-screen";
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
      "parent.profile.pageTitle",
    ),
  };
}

export default function ProfilePage() {
  // Thông tin liên hệ có trạng thái xác nhận riêng. Màn hình tải lại hồ sơ thay vì lấy email
  // trong phiên làm kết quả cuối cùng.
  return <ParentProfileScreen />;
}

import type { Metadata } from "next";

import { ChildrenListScreen } from "@/components/children/children-list-screen";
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
      "parent.children.listPageTitle",
    ),
  };
}

export default function ChildrenPage() {
  // Trang danh sách tải các bé thuộc tài khoản hiện tại. Đổi bé đang học và mở biểu mẫu sửa hồ
  // sơ là hai thao tác riêng.
  return <ChildrenListScreen />;
}

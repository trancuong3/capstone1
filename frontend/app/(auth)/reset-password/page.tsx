import type { Metadata } from "next";

import { AuthServiceProvider } from "@/components/auth/auth-service-provider";
import { ResetPasswordScreen } from "@/components/auth/reset-password-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerI18n } from "@/lib/i18n/server";
import { resolveAuthRuntime } from "@/lib/utils/auth-scenario";
import { viMessages } from "@/messages/vi";

/** Tạo metadata trang theo ngôn ngữ hiện tại, dùng từ điển dự phòng khi thiếu bản dịch. */
export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages } = await getServerI18n();
  return {
    title: translateMessage(
      messages,
      viMessages,
      locale,
      "auth.resetPassword.title",
    ),
  };
}

interface ResetPasswordPageProps {
  searchParams: Promise<{ state?: string | string[] }>;
}

/** Mở màn hình kiểm tra phiên recovery và nhập mật khẩu mới; service xác minh trước khi cập nhật. */
export default async function ResetPasswordPage({
  searchParams,
}: ResetPasswordPageProps) {
  const { mode, scenario } = resolveAuthRuntime((await searchParams).state);

  // Trang đặt lại cần bộ theo dõi sự kiện hoạt động trước khi đọc kết quả từ liên kết khôi
  // phục.
  return (
    <AuthServiceProvider mode={mode} scenario={scenario}>
      <ResetPasswordScreen scenario={scenario} />
    </AuthServiceProvider>
  );
}

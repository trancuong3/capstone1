import type { Metadata } from "next";

import { AuthServiceProvider } from "@/components/auth/auth-service-provider";
import { ForgotPasswordScreen } from "@/components/auth/forgot-password-screen";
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
      "auth.forgotPassword.title",
    ),
  };
}

interface ForgotPasswordPageProps {
  searchParams: Promise<{ state?: string | string[] }>;
}

/** Mở luồng yêu cầu email khôi phục mật khẩu với cùng AuthService của các trang xác thực. */
export default async function ForgotPasswordPage({
  searchParams,
}: ForgotPasswordPageProps) {
  // Mở trang chỉ dựng biểu mẫu. Việc gửi thư hoặc gửi lại liên kết diễn ra sau thao tác của
  // người dùng.
  const { mode, scenario } = resolveAuthRuntime((await searchParams).state);

  return (
    <AuthServiceProvider mode={mode} scenario={scenario}>
      <ForgotPasswordScreen scenario={scenario} />
    </AuthServiceProvider>
  );
}

import type { Metadata } from "next";

import { AuthServiceProvider } from "@/components/auth/auth-service-provider";
import { RegisterScreen } from "@/components/auth/register-screen";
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
      "auth.register.title",
    ),
  };
}

interface RegisterPageProps {
  searchParams: Promise<{ state?: string | string[] }>;
}

/** Cấp ngữ cảnh xác thực cho đăng ký; tham số state chỉ chọn trạng thái UI theo môi trường. */
export default async function RegisterPage({
  searchParams,
}: RegisterPageProps) {
  const { mode, scenario } = resolveAuthRuntime((await searchParams).state);

  // Biểu mẫu đăng ký dùng chung phiên với bộ theo dõi xác thực. Kết quả của lần gửi quyết định
  // mở hướng dẫn email hay tạo hồ sơ bé.
  return (
    <AuthServiceProvider mode={mode} scenario={scenario}>
      <RegisterScreen scenario={scenario} />
    </AuthServiceProvider>
  );
}

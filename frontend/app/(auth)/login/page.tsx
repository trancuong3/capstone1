import type { Metadata } from "next";

import { AuthServiceProvider } from "@/components/auth/auth-service-provider";
import { LoginScreen } from "@/components/auth/login-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerI18n } from "@/lib/i18n/server";
import { resolveAuthRuntime } from "@/lib/utils/auth-scenario";
import { viMessages } from "@/messages/vi";

/** Tạo metadata trang theo ngôn ngữ hiện tại, dùng từ điển dự phòng khi thiếu bản dịch. */
export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages } = await getServerI18n();
  return {
    title: translateMessage(messages, viMessages, locale, "auth.login.title"),
  };
}

interface LoginPageProps {
  searchParams: Promise<{
    auth_callback?: string | string[];
    next?: string | string[];
    state?: string | string[];
    oauth_error?: string | string[];
  }>;
}

/** Nhận callback, next và mã lỗi OAuth đã giới hạn rồi dựng màn hình đăng nhập. */
export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const { mode, scenario } = resolveAuthRuntime(params.state);
  // Liên kết xác nhận đăng ký mang auth_callback=signup. LoginForm vẫn chờ Supabase trả
  // phiên hợp lệ trước khi đọc vai trò và chuyển trang.
  const authCallback = Array.isArray(params.auth_callback)
    ? params.auth_callback[0]
    : params.auth_callback;
  const nextPath = Array.isArray(params.next) ? params.next[0] : params.next;
  const oauthErrorValue = Array.isArray(params.oauth_error)
    ? params.oauth_error[0]
    : params.oauth_error;
  const oauthError =
    oauthErrorValue === "email_required" || oauthErrorValue === "oauth_failed"
      ? oauthErrorValue
      : null;

  return (
    <AuthServiceProvider mode={mode} scenario={scenario}>
      <LoginScreen
        isAuthCallback={authCallback === "signup"}
        nextPath={nextPath ?? null}
        oauthError={oauthError}
        scenario={scenario}
      />
    </AuthServiceProvider>
  );
}

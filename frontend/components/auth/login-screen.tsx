"use client";

import { useEffect } from "react";

import { AuthLoadingState, AuthShell } from "@/components/auth/auth-shell";
import { LoginForm } from "@/components/auth/login-form";
import { ReadingOwl } from "@/components/common/reading-owl";
import { useTranslations } from "@/hooks/use-i18n";
import { registerCacheResetListener } from "@/lib/api/read-cache";
import { getApiBaseUrl } from "@/lib/supabase/config";
import type { AuthMockScenario } from "@/types/auth";

const HEALTH_WARMUP_COOLDOWN_MS = 60_000;
const HEALTH_WARMUP_TIMEOUT_MS = 55_000;
let lastHealthWarmupAt = 0;

registerCacheResetListener(() => {
  lastHealthWarmupAt = 0;
});

interface LoginScreenProps {
  isAuthCallback?: boolean;
  nextPath?: string | null;
  scenario: AuthMockScenario;
  oauthError?: "email_required" | "oauth_failed" | null;
}

/**
 * Màn hình đăng nhập nhận trạng thái callback OAuth và chuyển nghiệp vụ xác thực cho LoginForm.
 * Health warmup có giới hạn giúp giảm thời gian chờ API vừa khởi động, không chặn thao tác đăng nhập.
 */
export function LoginScreen({
  isAuthCallback = false,
  nextPath = null,
  oauthError = null,
  scenario,
}: LoginScreenProps) {
  const tAuth = useTranslations("auth");

  // Lời gọi kiểm tra máy chủ chạy nền và không mang thông tin đăng nhập. Lỗi hoặc quá hạn ở đây
  // không quyết định kết quả xác thực.
  useEffect(() => {
    if (scenario !== "default") return;

    const now = Date.now();
    if (
      lastHealthWarmupAt > 0 &&
      now - lastHealthWarmupAt < HEALTH_WARMUP_COOLDOWN_MS
    ) {
      return;
    }

    let apiBaseUrl: string;
    try {
      apiBaseUrl = getApiBaseUrl();
    } catch {
      return;
    }

    lastHealthWarmupAt = now;
    const controller = new AbortController();
    const timeoutId = globalThis.setTimeout(
      () => controller.abort(),
      HEALTH_WARMUP_TIMEOUT_MS,
    );

    try {
      void Promise.resolve(
        fetch(`${apiBaseUrl}/health`, {
          method: "GET",
          headers: { Accept: "application/json" },
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: controller.signal,
        }),
      )
        .catch(() => undefined)
        .finally(() => {
          globalThis.clearTimeout(timeoutId);
        });
    } catch {
      globalThis.clearTimeout(timeoutId);
    }

    return () => {
      globalThis.clearTimeout(timeoutId);
    };
  }, [scenario]);

  if (scenario === "loading") {
    return <AuthLoadingState />;
  }

  return (
    <AuthShell>
      <div className="flex w-full flex-col gap-5 sm:gap-4 sm:px-8 sm:py-6">
        <div>
          <ReadingOwl className="float-end ms-3 size-20 sm:size-24 lg:hidden" />
          <p className="inline-flex w-fit items-center rounded-full bg-sky px-3 py-1 text-xs font-bold text-primary-hover sm:rounded-none sm:bg-transparent sm:px-0 sm:py-0 sm:text-sm sm:font-semibold sm:text-primary">
            {tAuth("login.eyebrow")}
          </p>
          <h1 className="mt-2.5 text-heading font-extrabold leading-tight text-ink sm:mt-1">
            {tAuth("login.heading")}
          </h1>
          <p className="mt-2 text-body leading-6 text-muted">
            {tAuth("login.description")}
          </p>
        </div>
        <LoginForm
          isAuthCallback={isAuthCallback}
          nextPath={nextPath}
          oauthError={oauthError}
          scenario={scenario}
        />
      </div>
    </AuthShell>
  );
}

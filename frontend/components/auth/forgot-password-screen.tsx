"use client";

import { ArrowRight } from "lucide-react";
import { useRef, useState } from "react";

import { AuthLoadingState, AuthShell } from "@/components/auth/auth-shell";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useAuthService } from "@/hooks/use-auth-service";
import { useTranslations } from "@/hooks/use-i18n";
import type { AuthMockScenario } from "@/types/auth";

interface ForgotPasswordScreenProps {
  scenario: AuthMockScenario;
}

/** Điều phối yêu cầu khôi phục và màn hình kiểm tra email; giữ email vừa nhập cho thao tác gửi lại. */
export function ForgotPasswordScreen({ scenario }: ForgotPasswordScreenProps) {
  const tAuth = useTranslations("auth");
  const authService = useAuthService();
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(
    scenario === "submitted" ? "minhanh@example.com" : null,
  );
  const [resendState, setResendState] = useState<
    "idle" | "loading" | "success" | "error"
  >("idle");
  const resendPending = useRef(false);

  if (scenario === "loading") {
    return <AuthLoadingState />;
  }

  /** Gửi lại liên kết cho email đã nhập, chặn bấm lặp khi yêu cầu trước còn chạy. */
  async function handleResend() {
    if (!submittedEmail || resendPending.current) {
      return;
    }

    resendPending.current = true;
    setResendState("loading");

    try {
      await authService.requestPasswordReset({ email: submittedEmail });
      setResendState("success");
    } catch {
      setResendState("error");
    } finally {
      resendPending.current = false;
    }
  }

  // Giữ địa chỉ đã gửi khi thao tác gửi lại gặp lỗi. Phụ
  // huynh có thể thử lại mà không cần nhập lại từ đầu.
  if (submittedEmail) {
    return (
      <AuthShell>
        <div className="flex w-full flex-col gap-5 sm:gap-4 sm:px-8 sm:py-6">
          <div>
            <p className="inline-flex w-fit items-center rounded-full bg-sky px-3 py-1 text-xs font-bold text-primary-hover sm:rounded-none sm:bg-transparent sm:px-0 sm:py-0 sm:text-sm sm:font-semibold sm:text-primary">
              {tAuth("securityEyebrow")}
            </p>
            <h1 className="mt-2.5 text-heading font-extrabold text-ink sm:mt-2">
              {resendState === "success"
                ? tAuth("forgotPassword.resentTitle")
                : tAuth("forgotPassword.checkEmailTitle")}
            </h1>
            <p className="mt-3 text-body leading-relaxed text-muted">
              {tAuth("forgotPassword.checkEmailBody")}
            </p>
          </div>
          {resendState === "error" ? (
            <StatusMessage tone="error">
              {tAuth("errors.generic")}
            </StatusMessage>
          ) : null}
          <ButtonLink href="/login">
            {tAuth("forgotPassword.backToLogin")}
            <ArrowRight aria-hidden="true" className="size-5 viread-rtl-flip" />
          </ButtonLink>
          <Button
            disabled={resendState === "loading"}
            isLoading={resendState === "loading"}
            onClick={handleResend}
            variant="secondary"
          >
            {resendState === "loading"
              ? tAuth("forgotPassword.resending")
              : tAuth("forgotPassword.resend")}
          </Button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <div className="flex w-full flex-col gap-5 sm:gap-4 sm:px-8 sm:py-6">
        <div>
          <p className="inline-flex w-fit items-center rounded-full bg-sky px-3 py-1 text-xs font-bold text-primary-hover sm:rounded-none sm:bg-transparent sm:px-0 sm:py-0 sm:text-sm sm:font-semibold sm:text-primary">
            {tAuth("securityEyebrow")}
          </p>
          <h1 className="mt-2.5 text-heading font-extrabold text-ink sm:mt-2">
            {tAuth("forgotPassword.heading")}
          </h1>
          <p className="mt-3 text-body leading-relaxed text-muted">
            {tAuth("forgotPassword.subtitleShort")}
          </p>
        </div>
        <ForgotPasswordForm
          hasInitialError={scenario === "safe-error"}
          onSubmitted={setSubmittedEmail}
        />
      </div>
    </AuthShell>
  );
}

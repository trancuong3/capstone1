"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import {
  useAuthFormSubmit,
  useLocalizedAuthErrors,
} from "@/components/auth/use-auth-form";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { TextField } from "@/components/common/text-field";
import { useAuthService } from "@/hooks/use-auth-service";
import { useI18n } from "@/hooks/use-i18n";
import type { PasswordRecoveryRequest } from "@/types/auth";

interface ForgotPasswordFormProps {
  hasInitialError: boolean;
  onSubmitted: (email: string) => void;
}

/** Kiểm tra email trước khi gửi yêu cầu khôi phục, hiển thị lỗi an toàn từ service. */
export function ForgotPasswordForm({
  hasInitialError,
  onSubmitted,
}: ForgotPasswordFormProps) {
  const { locale, t } = useI18n();
  const authService = useAuthService();
  const [hasError, setHasError] = useState(hasInitialError);

  const forgotPasswordSchema = useMemo(
    () =>
      z.object({
        email: z
          .string()
          .trim()
          .min(1, t("validation.parentEmailRequired"))
          .email(t("validation.emailInvalidShort")),
      }),
    [t],
  );

  const {
    formState: { errors, isSubmitting },
    handleSubmit,
    register,
    trigger,
  } = useForm<PasswordRecoveryRequest>({
    defaultValues: { email: "" },
    resolver: zodResolver(forgotPasswordSchema),
  });
  useLocalizedAuthErrors(locale, errors, trigger);

  /** Gửi yêu cầu khôi phục và báo email về màn hình cha; thao tác này không tạo phiên đăng nhập. */
  const submitEmail = handleSubmit(async (values) => {
    setHasError(false);

    try {
      await authService.requestPasswordReset(values);
      // Chỉ chuyển sang hướng dẫn kiểm tra hộp thư sau khi yêu cầu đã được tiếp nhận. Màn hình
      // cha giữ email để gửi lại nếu cần.
      onSubmitted(values.email);
    } catch {
      setHasError(true);
    }
  });
  const { disabled, onSubmit } = useAuthFormSubmit(submitEmail, isSubmitting);

  return (
    <form
      className="flex w-full flex-col gap-5 sm:gap-6"
      noValidate
      onSubmit={onSubmit}
    >
      {hasError ? (
        <StatusMessage tone="error">{t("auth.errors.generic")}</StatusMessage>
      ) : null}
      <TextField
        autoComplete="email"
        error={errors.email?.message}
        label={t("auth.fields.parentEmail")}
        type="email"
        {...register("email")}
      />
      <Button disabled={disabled} isLoading={isSubmitting} type="submit">
        {isSubmitting
          ? t("auth.forgotPassword.sending")
          : t("auth.forgotPassword.sendSubmit")}
        {!isSubmitting ? (
          <ArrowRight aria-hidden="true" className="size-5 viread-rtl-flip" />
        ) : null}
      </Button>
      <ButtonLink href="/login" variant="quiet">
        <ArrowLeft aria-hidden="true" className="size-5 viread-rtl-flip" />
        {t("auth.forgotPassword.backToLogin")}
      </ButtonLink>
    </form>
  );
}

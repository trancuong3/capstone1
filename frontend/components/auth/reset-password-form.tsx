"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { PasswordField } from "@/components/auth/password-field";
import {
  useAuthFormSubmit,
  useLocalizedAuthErrors,
} from "@/components/auth/use-auth-form";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useAuthService } from "@/hooks/use-auth-service";
import { useI18n } from "@/hooks/use-i18n";
import { AuthServiceError } from "@/lib/api/auth-service";
import type { AuthMockScenario } from "@/types/auth";

interface ResetPasswordFormValues {
  newPassword: string;
  confirmPassword: string;
}

interface ResetPasswordFormProps {
  onRecoveryFailure: (reason: "invalid-token" | "expired-token") => void;
  onSuccess: () => void;
  scenario: AuthMockScenario;
}

/** Kiểm tra mật khẩu mới tối thiểu 8 ký tự và hai lần nhập khớp nhau trước khi gọi service. */
export function ResetPasswordForm({
  onRecoveryFailure,
  onSuccess,
  scenario,
}: ResetPasswordFormProps) {
  const { locale, t } = useI18n();
  const authService = useAuthService();
  const [hasError, setHasError] = useState(scenario === "safe-error");

  const resetPasswordSchema = useMemo(
    () =>
      z
        .object({
          newPassword: z
            .string()
            .min(8, t("validation.passwordMinLength", { min: 8 })),
          confirmPassword: z
            .string()
            .min(1, t("validation.confirmNewPasswordRequired")),
        })
        // So khớp hai lần nhập để báo lỗi sớm; service kiểm tra quyền đặt lại độc lập.
        .refine((values) => values.newPassword === values.confirmPassword, {
          message: t("validation.passwordMismatchShort"),
          path: ["confirmPassword"],
        }),
    [t],
  );

  const {
    formState: { errors, isSubmitting },
    handleSubmit,
    register,
    trigger,
  } = useForm<ResetPasswordFormValues>({
    defaultValues: { confirmPassword: "", newPassword: "" },
    resolver: zodResolver(resetPasswordSchema),
  });

  /** Gửi mật khẩu mới qua AuthService trong ngữ cảnh recovery; lỗi token được trả riêng để hướng dẫn xin liên kết khác. */
  const submitPassword = handleSubmit(async (values) => {
    setHasError(false);

    try {
      await authService.resetPassword({ newPassword: values.newPassword });
      onSuccess();
    } catch (error) {
      // Phân biệt liên kết sai với liên kết hết hạn để chuyển sang hướng dẫn xin lại. Lỗi khác
      // vẫn cho phép sửa trên biểu mẫu.
      if (error instanceof AuthServiceError) {
        if (error.reason === "invalid-recovery-context") {
          onRecoveryFailure("invalid-token");
          return;
        }

        if (error.reason === "expired-recovery-context") {
          onRecoveryFailure("expired-token");
          return;
        }
      }

      setHasError(true);
    }
  });
  useLocalizedAuthErrors(locale, errors, trigger);
  const { disabled, onSubmit } = useAuthFormSubmit(
    submitPassword,
    isSubmitting,
  );

  return (
    <form
      className="flex w-full flex-col gap-5 sm:gap-6"
      noValidate
      onSubmit={onSubmit}
    >
      {hasError ? (
        <StatusMessage tone="error">{t("auth.errors.generic")}</StatusMessage>
      ) : null}
      <PasswordField
        autoComplete="new-password"
        error={errors.newPassword?.message}
        label={t("auth.fields.newPassword")}
        placeholder={t("auth.placeholders.passwordMinLength", { min: 8 })}
        {...register("newPassword", { deps: "confirmPassword" })}
      />
      <PasswordField
        autoComplete="new-password"
        error={errors.confirmPassword?.message}
        label={t("auth.fields.reenterNewPassword")}
        {...register("confirmPassword")}
      />
      <Button disabled={disabled} isLoading={isSubmitting} type="submit">
        {isSubmitting
          ? t("common.actions.saving")
          : t("auth.resetPassword.submit")}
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

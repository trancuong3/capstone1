"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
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
import { TextField } from "@/components/common/text-field";
import { useAuthService } from "@/hooks/use-auth-service";
import { useI18n } from "@/hooks/use-i18n";
import { AuthServiceError } from "@/lib/api/auth-service";
import type { AuthMockScenario, ParentRegistrationInput } from "@/types/auth";

export type RegistrationDetails = Pick<
  ParentRegistrationInput,
  "displayName" | "email"
>;

interface RegisterFormProps {
  initialDetails?: RegistrationDetails;
  onEmailConfirmationRequired: (details: RegistrationDetails) => void;
  scenario: AuthMockScenario;
}

type RegisterValues = ParentRegistrationInput & { confirmPassword: string };

type RegisterErrorKind = "validation" | "safe";

/** Biểu mẫu tạo tài khoản phụ huynh, kiểm tra dữ liệu bằng Zod trước khi gọi AuthService. */
export function RegisterForm({
  initialDetails,
  onEmailConfirmationRequired,
  scenario,
}: RegisterFormProps) {
  const { locale, t } = useI18n();
  const authService = useAuthService();
  const router = useRouter();
  const [errorKind, setErrorKind] = useState<RegisterErrorKind | null>(() => {
    if (scenario === "validation-error") return "validation";
    if (scenario === "safe-error") return "safe";
    return null;
  });

  // Kiểm tra tên, định dạng email và mật khẩu tối thiểu 8 ký tự trước khi gọi dịch vụ xác thực.
  // Supabase vẫn kiểm tra độc lập ở phía nhà cung cấp; validation trên form giúp phản hồi sớm.
  const registerSchema = useMemo(
    () =>
      z
        .object({
          displayName: z
            .string()
            .trim()
            .min(1, t("validation.parentDisplayNameRequired")),
          email: z
            .string()
            .trim()
            .min(1, t("validation.parentEmailRequired"))
            .email(t("validation.emailInvalidShort")),
          password: z
            .string()
            .min(8, t("validation.passwordMinLengthShort", { min: 8 })),
          confirmPassword: z
            .string()
            .min(1, t("validation.confirmNewPasswordRequired")),
        })
        .refine((values) => values.password === values.confirmPassword, {
          path: ["confirmPassword"],
          message: t("validation.passwordMismatchShort"),
        }),
    [t],
  );

  const {
    formState: { errors, isSubmitting },
    handleSubmit,
    register,
    trigger,
  } = useForm<RegisterValues>({
    defaultValues: {
      displayName: initialDetails?.displayName ?? "",
      email: initialDetails?.email ?? "",
      password: "",
      confirmPassword: "",
    },
    resolver: zodResolver(registerSchema),
  });
  useLocalizedAuthErrors(locale, errors, trigger);

  /**
   * Đăng ký và xử lý hai nhánh xác nhận email/đã đăng nhập.
   * Chỉ mở bước tạo hồ sơ bé sau khi kiểm tra được vai trò parent.
   */
  const submitRegistration = handleSubmit(async (values) => {
    setErrorKind(null);
    let hasAuthenticated = false;

    try {
      // Chỉ gửi tên, email và mật khẩu. Trường nhập lại dùng để đối chiếu trên biểu mẫu.
      // Supabase tạo hồ sơ phụ huynh qua trigger khi tạo người dùng.
      const result = await authService.registerParent({
        displayName: values.displayName,
        email: values.email,
        password: values.password,
      });

      // Khi bật xác nhận email, hoàn tất đăng ký chưa đồng nghĩa đã có phiên đăng nhập.
      // Chưa có phiên thì dừng ở bước hướng dẫn kiểm tra hộp thư. Chỉ giữ tên và email để điền
      // lại, không chuyển mật khẩu sang màn tiếp theo.
      if (result.status === "email-confirmation-required") {
        onEmailConfirmationRequired({
          displayName: values.displayName,
          email: values.email,
        });
        return;
      }

      // Nhánh có phiên đi thẳng tới bước tạo hồ sơ bé. Nhánh chờ email ở trên quay về
      // LoginForm qua đường dẫn xác nhận.
      hasAuthenticated = true;
      const role = await authService.getCurrentRole();
      if (role !== "parent") {
        throw new Error("A new parent account has no parent profile role.");
      }

      router.replace("/children/new?from=register");
      router.refresh();
    } catch (error) {
      // Lỗi sau khi được cấp phiên khác lỗi nhập liệu. Cần đóng phiên vừa cấp nếu tài khoản
      // không qua bước xác nhận vai trò phụ huynh.
      if (hasAuthenticated) {
        try {
          await authService.signOut();
        } catch {
          // Giữ thông báo đăng ký an toàn ban đầu nếu dọn phiên gặp lỗi.
        }
      }

      if (
        error instanceof AuthServiceError &&
        error.reason === "registration-validation"
      ) {
        setErrorKind("validation");
        return;
      }

      setErrorKind("safe");
    }
  });

  const { disabled, onSubmit } = useAuthFormSubmit(
    submitRegistration,
    isSubmitting,
  );

  const errorMessage =
    errorKind === "validation"
      ? t("auth.register.errors.validation")
      : errorKind === "safe"
        ? t("auth.register.errors.safe")
        : null;

  return (
    <form
      className="flex w-full flex-col gap-5 sm:gap-6"
      noValidate
      onSubmit={onSubmit}
    >
      {errorMessage ? (
        <StatusMessage tone="error">{errorMessage}</StatusMessage>
      ) : null}
      <TextField
        autoComplete="name"
        error={errors.displayName?.message}
        label={t("auth.fields.parentDisplayName")}
        placeholder={t("auth.placeholders.parentDisplayName")}
        {...register("displayName")}
      />
      <TextField
        autoComplete="email"
        error={errors.email?.message}
        label={t("auth.fields.parentEmail")}
        placeholder={t("auth.placeholders.email")}
        type="email"
        {...register("email")}
      />
      <PasswordField
        autoComplete="new-password"
        error={errors.password?.message}
        label={t("auth.fields.password")}
        placeholder={t("auth.placeholders.passwordMinLength", { min: 8 })}
        {...register("password", { deps: "confirmPassword" })}
      />
      <PasswordField
        autoComplete="new-password"
        error={errors.confirmPassword?.message}
        label={t("auth.fields.reenterNewPassword")}
        {...register("confirmPassword")}
      />
      <Button disabled={disabled} isLoading={isSubmitting} type="submit">
        {isSubmitting
          ? t("auth.register.submitting")
          : t("auth.register.createSubmit")}
        {!isSubmitting ? (
          <ArrowRight aria-hidden="true" className="size-5 viread-rtl-flip" />
        ) : null}
      </Button>
      <ButtonLink href="/login" variant="secondary">
        {t("auth.register.haveAccountSignIn")}
      </ButtonLink>
    </form>
  );
}

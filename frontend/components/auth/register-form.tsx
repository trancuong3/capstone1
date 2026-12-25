"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRight, Eye, EyeOff } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { OAuthProviderButtons } from "@/components/auth/oauth-provider-buttons";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { TextField } from "@/components/common/text-field";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useAuthService } from "@/hooks/use-auth-service";
import { useHydrated } from "@/hooks/use-hydrated";
import { AUTH_NATIVE_SUBMIT_PATH } from "@/lib/auth/native-form-safety";
import { useI18n } from "@/hooks/use-i18n";
import { AuthServiceError, type OAuthProvider } from "@/lib/api/auth-service";
import { clearOAuthNextCookie } from "@/lib/auth/oauth-next-cookie";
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

type RegisterErrorKind = "validation" | "safe" | "oauth_start_failed";

/** Biểu mẫu tạo tài khoản phụ huynh, kiểm tra dữ liệu bằng Zod trước khi gọi AuthService. */
export function RegisterForm({
  initialDetails,
  onEmailConfirmationRequired,
  scenario,
}: RegisterFormProps) {
  const { locale, t } = useI18n();
  const authService = useAuthService();
  const authRuntime = useAuthRuntime();
  const isHydrated = useHydrated();
  const router = useRouter();
  const [showPassword, setShowPassword] = useState(false);
  const [socialLoading, setSocialLoading] = useState<OAuthProvider | null>(
    null,
  );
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
  const registrationPending = useRef(false);
  const registrationDisabled =
    !isHydrated ||
    authRuntime.status === "initializing" ||
    isSubmitting ||
    socialLoading !== null;

  // A provider signup is an OAuth sign-in. The existing callback validates
  // the account email and role. Stale redirect hints from login must not
  // change where a fresh registration lands.
  const handleSocialSignIn = async (provider: OAuthProvider) => {
    if (registrationDisabled || registrationPending.current) return;
    registrationPending.current = true;
    setErrorKind(null);
    setSocialLoading(provider);
    try {
      clearOAuthNextCookie();
      await authService.signInWithOAuth(provider);
    } catch {
      clearOAuthNextCookie();
      setErrorKind("oauth_start_failed");
    } finally {
      registrationPending.current = false;
      setSocialLoading(null);
    }
  };
  const prevLocaleRef = useRef(locale);
  const errorsRef = useRef(errors);

  useEffect(() => {
    errorsRef.current = errors;
  }, [errors]);

  useEffect(() => {
    if (prevLocaleRef.current === locale) {
      return;
    }
    prevLocaleRef.current = locale;
    const activeFields = Object.keys(errorsRef.current) as Array<
      keyof RegisterValues
    >;
    if (activeFields.length > 0) {
      void trigger(activeFields);
    }
  }, [locale, trigger]);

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

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Khóa ngay trước validation để hai lần submit cùng nhịp không khởi chạy hai luồng.
    if (registrationDisabled || registrationPending.current) return;
    registrationPending.current = true;
    try {
      await submitRegistration(event);
    } finally {
      registrationPending.current = false;
    }
  };

  const errorMessage =
    errorKind === "validation"
      ? t("auth.register.errors.validation")
      : errorKind === "safe"
        ? t("auth.register.errors.safe")
        : errorKind === "oauth_start_failed"
          ? t("auth.login.errors.oauthStartFailed")
          : null;

  return (
    <form
      action={AUTH_NATIVE_SUBMIT_PATH}
      method="post"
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
        disabled={!isHydrated}
        {...register("displayName")}
      />
      <TextField
        autoComplete="email"
        error={errors.email?.message}
        label={t("auth.fields.parentEmail")}
        placeholder={t("auth.placeholders.email")}
        type="email"
        disabled={!isHydrated}
        {...register("email")}
      />
      <TextField
        autoComplete="new-password"
        endAdornment={
          <button
            aria-label={
              showPassword
                ? t("auth.passwordToggle.hide")
                : t("auth.passwordToggle.show")
            }
            aria-pressed={showPassword}
            className="-me-1 inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-canvas hover:text-ink focus-visible:outline-2 focus-visible:outline-primary"
            onClick={() => setShowPassword((prev) => !prev)}
            type="button"
          >
            {showPassword ? (
              <EyeOff aria-hidden="true" className="size-5" />
            ) : (
              <Eye aria-hidden="true" className="size-5" />
            )}
          </button>
        }
        error={errors.password?.message}
        label={t("auth.fields.password")}
        placeholder={t("auth.placeholders.passwordMinLength", { min: 8 })}
        type={showPassword ? "text" : "password"}
        disabled={!isHydrated}
        {...register("password", { deps: "confirmPassword" })}
      />
      <TextField
        autoComplete="new-password"
        error={errors.confirmPassword?.message}
        label={t("auth.fields.reenterNewPassword")}
        type={showPassword ? "text" : "password"}
        disabled={!isHydrated}
        {...register("confirmPassword")}
      />
      <Button
        disabled={registrationDisabled}
        isLoading={isSubmitting}
        type="submit"
      >
        {isSubmitting
          ? t("auth.register.submitting")
          : t("auth.register.createSubmit")}
        {!isSubmitting ? (
          <ArrowRight aria-hidden="true" className="size-5 viread-rtl-flip" />
        ) : null}
      </Button>
      <OAuthProviderButtons
        disabled={registrationDisabled}
        socialLoading={socialLoading}
        onProvider={handleSocialSignIn}
      />
      <ButtonLink href="/login" variant="secondary">
        {t("auth.register.haveAccountSignIn")}
      </ButtonLink>
    </form>
  );
}

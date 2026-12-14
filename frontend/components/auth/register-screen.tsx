"use client";

import { ArrowRight } from "lucide-react";
import { useState } from "react";

import { AuthShell } from "@/components/auth/auth-shell";
import {
  RegisterForm,
  type RegistrationDetails,
} from "@/components/auth/register-form";
import { Button, ButtonLink } from "@/components/common/button";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { ReadingOwl } from "@/components/common/reading-owl";
import { useTranslations } from "@/hooks/use-i18n";
import type { AuthMockScenario } from "@/types/auth";

interface RegisterScreenProps {
  scenario: AuthMockScenario;
}

/** Giữ bố cục khi tải và báo aria-busy để trình đọc màn hình biết nội dung đang chuẩn bị. */
function RegisterLoadingState() {
  const tAuth = useTranslations("auth");
  const tCommon = useTranslations("common");

  return (
    <AuthShell>
      <div
        aria-busy="true"
        aria-label={tAuth("register.loadingAria")}
        className="flex w-full flex-col gap-5 sm:gap-4 sm:px-8 sm:py-6"
      >
        <span className="sr-only" role="status">
          {tCommon("states.loading")}
        </span>
        <Skeleton className="h-11 w-3/5" />
        <Skeleton className="h-7 w-4/5" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    </AuthShell>
  );
}

/** Chuyển giữa biểu mẫu đăng ký và thông báo kiểm tra email theo kết quả AuthService. */
export function RegisterScreen({ scenario }: RegisterScreenProps) {
  const tAuth = useTranslations("auth");
  const tCommon = useTranslations("common");
  // Giữ tên và email để điền lại nếu phụ huynh quay về biểu mẫu. Hai ô mật khẩu sẽ phải
  // nhập lại.
  // Khi người dùng chọn sửa email, biểu mẫu dùng lại thông tin hiển thị của lần gửi trước. Hai
  // ô mật khẩu được nhập mới.
  const [registration, setRegistration] = useState<
    { details: RegistrationDetails; confirming: boolean } | undefined
  >();

  if (scenario === "loading") {
    return <RegisterLoadingState />;
  }

  if (registration?.confirming) {
    return (
      <AuthShell>
        <div className="flex w-full flex-col gap-4 rounded-card border border-border bg-success-surface p-5 sm:rounded-none sm:border-0 sm:px-8 sm:py-6">
          <div>
            <h1 className="text-heading font-extrabold text-success-ink">
              {tAuth("register.checkEmailTitle")}
            </h1>
            <p className="mt-4 text-body leading-relaxed text-muted">
              {tAuth("register.checkEmailBody")}
            </p>
          </div>
          <StatusMessage tone="success">
            {tAuth("register.checkEmailSecurityNotice")}
          </StatusMessage>
          <ButtonLink href="/login">
            {tAuth("register.backToLogin")}
            <ArrowRight aria-hidden="true" className="size-5 viread-rtl-flip" />
          </ButtonLink>
          <Button
            type="button"
            variant="secondary"
            onClick={() =>
              setRegistration({ ...registration, confirming: false })
            }
          >
            {tCommon("actions.back")}
          </Button>
        </div>
      </AuthShell>
    );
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
            {tAuth("register.heading")}
          </h1>
          <p className="mt-2 text-body leading-6 text-muted">
            {tAuth("register.description")}
          </p>
        </div>
        <RegisterForm
          initialDetails={registration?.details}
          onEmailConfirmationRequired={(details) =>
            setRegistration({ details, confirming: true })
          }
          scenario={scenario}
        />
      </div>
    </AuthShell>
  );
}

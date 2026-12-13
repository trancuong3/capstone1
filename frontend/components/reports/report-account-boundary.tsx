"use client";

import { Fragment, type ReactNode } from "react";
import { ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useTranslations } from "@/hooks/use-i18n";

// Đăng xuất hoặc đổi tài khoản từ tab khác không nhất thiết làm thay đổi URL.
// Bỏ toàn bộ trạng thái của báo cáo cũ trước khi đọc dữ liệu cho phụ huynh mới.
export function ReportAccountBoundary({
  children,
}: {
  readonly children: (userId: string | null) => ReactNode;
}) {
  const auth = useAuthRuntime();
  const userId = auth.session?.user?.id ?? auth.initialUserId ?? null;
  const tErrors = useTranslations("errors");
  const tAuth = useTranslations("auth");
  if (
    auth.lastEvent === "SIGNED_OUT" ||
    (auth.hasProvider &&
      auth.status === "ready" &&
      auth.lastEvent !== null &&
      !userId)
  )
    return (
      <div className="flex flex-col gap-4">
        <StatusMessage tone="error">
          {tErrors("clientRuntime.sessionExpiredParent")}
        </StatusMessage>
        <ButtonLink className="sm:w-auto sm:self-start" href="/login">
          {tAuth("register.backToLogin")}
        </ButtonLink>
      </div>
    );
  return <Fragment key={userId}>{children(userId)}</Fragment>;
}

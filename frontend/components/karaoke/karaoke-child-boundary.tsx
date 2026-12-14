"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useTranslations } from "@/hooks/use-i18n";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import type { ChildProfileDTO } from "@/types/child";

/**
 * Kiểm tra phiên đăng nhập trước khi mở karaoke cho trẻ.
 * Khi đổi tài khoản, unmount phiên phát cũ để không dùng nhầm dữ liệu hoặc mic của tài khoản trước.
 */
export function KaraokeChildBoundary({
  children,
}: {
  children: (child: ChildProfileDTO) => ReactNode;
}) {
  const t = useTranslations("entertainment");
  const auth = useAuthRuntime();
  const { replace } = useRouter();
  // Sự kiện INITIAL_SESSION có thể đến sau khi promise khởi tạo SDK đã xong.
  const restoring =
    auth.status === "initializing" ||
    (auth.status === "ready" && auth.lastEvent === null && !auth.session);
  const signedOut =
    auth.status === "ready" &&
    !restoring &&
    (!auth.session || auth.isPasswordRecovery);
  useEffect(() => {
    if (signedOut) replace("/login");
  }, [signedOut, replace]);
  if (restoring)
    return <p role="status">{t("karaoke.boundary.checkingSession")}</p>;
  if (auth.status === "error" || signedOut)
    return (
      <StatusMessage tone="warning">
        {t("karaoke.boundary.loginRequired")}
        <ButtonLink className="mt-3 sm:w-auto" href="/login">
          {t("karaoke.boundary.reloginAction")}
        </ButtonLink>
      </StatusMessage>
    );
  // Dọn player cũ khi đổi tài khoản/trẻ trước khi yêu cầu xác nhận hồ sơ mới hoàn tất.
  return (
    <ValidatedChild key={auth.session!.user.id}>{children}</ValidatedChild>
  );
}
/** Chờ xác nhận hồ sơ trẻ thuộc phụ huynh hiện tại rồi mới tải danh sách bài hoặc mở trình hát. */
function ValidatedChild({
  children,
}: {
  children: (child: ChildProfileDTO) => ReactNode;
}) {
  const t = useTranslations("entertainment");
  // Người dùng đã có phiên vẫn có thể chưa chọn bé hoặc không còn quyền trên hồ sơ cũ. Chỉ
  // chuyển hồ sơ đã kiểm tra cho màn hát.
  const { state, retry } = useValidatedSelectedChild();
  if (state.status === "loading" || state.status === "redirecting")
    return <p role="status">{t("karaoke.boundary.checkingChild")}</p>;
  if (state.status === "error")
    return (
      <StatusMessage tone="error">
        {t("karaoke.boundary.childError")}
        <Button className="mt-3 sm:w-auto" variant="secondary" onClick={retry}>
          {t("karaoke.boundary.retryChild")}
        </Button>
      </StatusMessage>
    );
  return children(state.child);
}

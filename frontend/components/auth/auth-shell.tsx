"use client";

import Image from "next/image";
import type { ReactNode } from "react";

import { ButtonSizeProvider } from "@/components/common/button";
import { Skeleton } from "@/components/common/skeleton";
import { SiteFooter } from "@/components/layout/site-footer";
import { SiteHeader } from "@/components/layout/site-header";
import { useTranslations } from "@/hooks/use-i18n";

interface AuthShellProps {
  children: ReactNode;
}

/**
 * Khung trình bày dùng chung cho đăng ký, đăng nhập và khôi phục mật khẩu.
 * Phần bố cục này không thay thế kiểm tra phiên hoặc quyền truy cập.
 */
export function AuthShell({ children }: AuthShellProps) {
  return (
    <div className="account-spread flex min-h-dvh w-full flex-col overflow-x-hidden bg-canvas">
      <SiteHeader />
      <main className="flex w-full min-w-0 flex-1 items-start justify-center px-5 pt-6 pb-8 sm:min-h-[640px] sm:items-center sm:px-12 sm:py-12">
        <ButtonSizeProvider size="compact">
          <div className="account-spread-inner grid w-full max-w-[560px] items-stretch sm:overflow-hidden sm:rounded-card sm:border sm:border-border sm:bg-white lg:max-w-[1088px] lg:grid-cols-[1.1fr_1fr]">
            <picture className="relative hidden overflow-hidden bg-cream lg:block">
              {/* Dưới mốc lg, ảnh 1×1 nội tuyến tránh tải hình minh họa bị ẩn. */}
              <source
                media="(width < 64rem)"
                srcSet="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
              />
              <Image
                alt=""
                src="/images/reading-studio.webp"
                fill
                loading="eager"
                fetchPriority="high"
                sizes="560px"
                className="object-cover object-[41%_center]"
              />
            </picture>
            <div className="mx-auto flex w-full max-w-[560px] flex-col justify-center">
              {children}
            </div>
          </div>
        </ButtonSizeProvider>
      </main>
      <SiteFooter variant="public" />
    </div>
  );
}

/** Hiển thị skeleton có thông báo hỗ trợ tiếp cận khi trạng thái xác thực chưa sẵn sàng. */
export function AuthLoadingState() {
  const tA11y = useTranslations("accessibility");
  const tCommon = useTranslations("common");

  return (
    <AuthShell>
      <div
        aria-busy="true"
        aria-label={tA11y("loadingContent")}
        className="flex w-full flex-col gap-5 sm:gap-4 sm:px-8 sm:py-6"
      >
        <span className="sr-only" role="status">
          {tCommon("states.loading")}
        </span>
        <Skeleton className="h-11 w-3/5" />
        <Skeleton className="h-7 w-4/5" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    </AuthShell>
  );
}

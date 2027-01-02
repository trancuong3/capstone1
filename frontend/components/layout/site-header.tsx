"use client";

import { usePathname } from "next/navigation";

import { ButtonLink } from "@/components/common/button";
import { ViReadLogo } from "@/components/common/viread-logo";
import { LanguageSelector } from "@/components/i18n/language-selector";
import { AssistantHeaderSlot } from "@/components/layout/assistant-header-slot";
import { useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";

interface SiteHeaderProps {
  readonly className?: string;
  readonly variant?: "auth" | "admin-login";
}

/** Public branding only. Parent/Admin navigation stays in its existing layout. */
export function SiteHeader({ className, variant = "auth" }: SiteHeaderProps) {
  const tAuth = useTranslations("auth");
  const tNav = useTranslations("navigation");
  const pathname = usePathname();
  const isAdminLogin = variant === "admin-login";
  const isLoginActive = pathname === "/login";
  const isRegisterActive = pathname === "/register";

  return (
    <header
      className={cn(
        "w-full shrink-0 border-b border-border bg-white",
        className,
      )}
    >
      <div className="mx-auto flex min-h-14 w-full max-w-[1376px] flex-wrap items-center justify-between gap-2 px-3 py-2 sm:min-h-20 sm:px-8 sm:py-4 md:flex-nowrap md:gap-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <ViReadLogo
            className="max-[360px]:min-w-11 max-[360px]:justify-center max-[360px]:[&>span:last-child]:sr-only"
            ariaLabel={
              isAdminLogin
                ? tAuth("adminLogin.logoAria")
                : tAuth("login.logoAria")
            }
            href={isAdminLogin ? "/admin/login" : "/login"}
            size="md"
          />
          {isAdminLogin ? (
            <span className="rounded-full bg-sky px-2.5 py-1 text-xs font-semibold tracking-wide text-primary-hover sm:px-3">
              {tAuth("adminLogin.badge")}
            </span>
          ) : null}
        </div>

        {isAdminLogin ? (
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <p className="hidden truncate text-xs font-medium text-muted sm:block sm:text-label">
              {tAuth("adminLogin.areaLabel")}
            </p>
            <AccountTools />
          </div>
        ) : (
          <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2 sm:gap-3 md:flex-nowrap">
            <nav
              aria-label={tNav("accountMenu.accountNavAria")}
              className="flex flex-wrap items-center justify-end gap-2 sm:gap-3"
            >
              {!isLoginActive && (
                <ButtonLink
                  fullWidth={false}
                  href="/login"
                  size="compact"
                  variant="quiet"
                  className="min-h-11 whitespace-nowrap rounded-full border border-border px-3 py-2 text-sm leading-5 sm:min-h-12 sm:min-w-32 sm:px-4 sm:py-2.5 sm:text-label"
                >
                  {tAuth("login.submit")}
                </ButtonLink>
              )}
              {!isRegisterActive && (
                <ButtonLink
                  fullWidth={false}
                  href="/register"
                  size="compact"
                  variant={isLoginActive ? "quiet" : "primary"}
                  className="min-h-11 whitespace-nowrap rounded-full border border-border px-3 py-2 text-sm leading-5 sm:min-h-12 sm:min-w-32 sm:px-4 sm:py-2.5 sm:text-label"
                >
                  {tAuth("register.submit")}
                </ButtonLink>
              )}
            </nav>
            <AccountTools />
          </div>
        )}
      </div>
    </header>
  );
}

function AccountTools() {
  return (
    <div className="flex shrink-0 items-center gap-2 sm:gap-3">
      <LanguageSelector variant="compact" iconOnMobile />
      <span className="grid size-11 shrink-0 place-items-center">
        <AssistantHeaderSlot />
      </span>
    </div>
  );
}

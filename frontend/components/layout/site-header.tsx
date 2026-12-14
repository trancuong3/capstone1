"use client";

import { usePathname } from "next/navigation";

import { ButtonLink } from "@/components/common/button";
import { ViReadLogo } from "@/components/common/viread-logo";
import { LanguageSelector } from "@/components/i18n/language-selector";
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
  const isRecovery =
    pathname === "/forgot-password" || pathname === "/reset-password";

  return (
    <header
      className={cn(
        "w-full shrink-0 border-b border-border bg-white",
        className,
      )}
    >
      <a
        className="sr-only focus:fixed focus:start-4 focus:top-4 focus:z-[100] focus:not-sr-only focus:rounded-control focus:bg-white focus:px-4 focus:py-3 focus:font-semibold focus:text-primary focus:shadow-lg"
        href="#account-content"
      >
        {tNav("parent.skipToContent")}
      </a>
      <div className="mx-auto flex min-h-14 w-full max-w-[1376px] flex-wrap items-center justify-between gap-2 px-3 py-2 sm:min-h-20 sm:flex-nowrap sm:gap-6 sm:px-8 sm:py-4">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <ViReadLogo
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
            <LanguageSelector
              className="sm:[&>button]:min-h-12"
              variant="compact"
            />
          </div>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:flex-nowrap sm:gap-3">
            <nav
              aria-label={tNav("accountMenu.accountNavAria")}
              className="flex shrink-0 items-center gap-2 sm:gap-3"
            >
              <span
                className={
                  isLoginActive || isRecovery
                    ? "hidden sm:inline-flex"
                    : undefined
                }
              >
                <ButtonLink
                  aria-current={isLoginActive ? "page" : undefined}
                  fullWidth={false}
                  href="/login"
                  size="compact"
                  variant={isLoginActive ? "primary" : "quiet"}
                  className={cn(
                    "min-h-11 whitespace-nowrap px-3 py-2 text-sm leading-5 sm:min-h-12 sm:min-w-32 sm:px-4 sm:py-2.5 sm:text-label",
                    !isLoginActive && "border border-border",
                  )}
                >
                  {tAuth("login.submit")}
                </ButtonLink>
              </span>
              <span
                className={
                  isRegisterActive ? "hidden sm:inline-flex" : undefined
                }
              >
                <ButtonLink
                  aria-current={isRegisterActive ? "page" : undefined}
                  fullWidth={false}
                  href="/register"
                  size="compact"
                  variant={isLoginActive ? "quiet" : "primary"}
                  className={cn(
                    "min-h-11 whitespace-nowrap px-3 py-2 text-sm leading-5 sm:min-h-12 sm:min-w-32 sm:px-4 sm:py-2.5 sm:text-label",
                    isLoginActive && "border border-border",
                  )}
                >
                  {tAuth("register.submit")}
                </ButtonLink>
              </span>
            </nav>
            <LanguageSelector
              className="sm:[&>button]:min-h-12"
              variant="compact"
            />
          </div>
        )}
      </div>
    </header>
  );
}

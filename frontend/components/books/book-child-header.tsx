"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";

import { useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import { ViReadLogo } from "@/components/common/viread-logo";

interface BookChildHeaderProps {
  backHref?: string;
  child: ChildProfileDTO | null;
  fullBleedDesktop?: boolean;
  mobileLabel?: string;
}

export function BookChildHeader({
  backHref = "/dashboard",
  child,
  fullBleedDesktop = false,
  mobileLabel,
}: BookChildHeaderProps) {
  const t = useTranslations("books");
  const contextLabel = mobileLabel ?? t("childHeader.defaultMobileLabel");

  return (
    <header
      className={cn(
        "catalog-header sticky top-0 z-20 -mx-3.5 flex min-h-14 w-auto items-center justify-between gap-2 bg-white/95 px-3 py-1.5 backdrop-blur-sm md:static md:h-auto md:min-h-20 md:gap-4 lg:min-h-24 lg:gap-8 md:rounded-card md:bg-white md:px-8 md:py-3 md:backdrop-blur-none",
        fullBleedDesktop
          ? "md:-mx-8 md:-mt-8 md:w-auto lg:px-10"
          : "md:mx-0 md:w-full",
      )}
    >
      {!backHref ? (
        <span className="md:hidden">
          <ViReadLogo href="/dashboard" compact />
        </span>
      ) : null}
      <span className="hidden md:block">
        <ViReadLogo href="/dashboard" />
      </span>
      <Link
        aria-label={t("childHeader.backAria", { context: contextLabel })}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 rounded-control px-1 text-start font-semibold text-primary focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary md:min-h-12 md:gap-2"
        href={backHref}
      >
        <ArrowLeft
          aria-hidden="true"
          className="viread-rtl-flip size-5 shrink-0 text-ink"
        />
        <span className="hidden shrink-0 text-body text-ink md:block">
          {t("childHeader.back")}
        </span>
        <span className="min-w-0 text-sm font-extrabold text-ink [overflow-wrap:anywhere] md:ms-3 md:line-clamp-2 md:text-lg lg:ms-8 lg:text-xl">
          {contextLabel}
        </span>
      </Link>
      {child ? (
        <Link
          href="/dashboard?focus=child-selection"
          aria-label={t("childHeader.switchChildAria", {
            alias: child.alias,
            grade: child.grade,
          })}
          className="inline-flex min-h-11 max-w-[132px] shrink-0 items-center truncate rounded-full border border-border/70 bg-sky/80 px-2.5 py-1 text-xs font-bold text-primary-hover focus-visible:outline-3 focus-visible:outline-primary sm:min-h-12 md:max-w-[180px] lg:max-w-[220px] md:rounded-control md:border-0 md:bg-sky md:px-3 md:py-2 md:text-sm md:font-semibold md:text-primary"
        >
          <span className="truncate">
            {t("childHeader.childMeta", {
              alias: child.alias,
              grade: child.grade,
            })}
          </span>
        </Link>
      ) : null}
    </header>
  );
}

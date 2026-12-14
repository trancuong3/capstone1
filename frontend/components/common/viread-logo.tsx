import Image from "next/image";
import Link from "next/link";

import { cn } from "@/lib/utils/cn";

export function ViReadMark({ className }: { readonly className: string }) {
  return (
    <Image
      alt=""
      src="/icon.svg"
      width={40}
      height={40}
      unoptimized
      loading="eager"
      className={cn("shrink-0 rounded-full shadow-xs", className)}
    />
  );
}

interface ViReadLogoProps {
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly compact?: boolean | "narrow";
  readonly href?: string;
  readonly prefetch?: boolean;
  readonly size?: "sm" | "md";
}

/** The single official ViRead wordmark used by public, parent and admin layouts. */
export function ViReadLogo({
  ariaLabel = "ViRead",
  className,
  compact = false,
  href = "/dashboard",
  prefetch,
  size = "md",
}: ViReadLogoProps) {
  const isSmall = size === "sm";

  return (
    <Link
      aria-label={ariaLabel}
      className={cn(
        "group inline-flex min-h-11 shrink-0 items-center gap-2 rounded-control text-primary transition-opacity hover:opacity-85 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary",
        compact && "min-w-11 justify-center",
        className,
      )}
      href={href}
      prefetch={prefetch}
    >
      <ViReadMark className={isSmall ? "size-9" : "size-10"} />
      <span
        className={cn(
          "font-semibold tracking-tight",
          isSmall ? "text-base" : "text-xl",
          compact === true && "sr-only",
          compact === "narrow" && "max-[360px]:sr-only",
        )}
      >
        ViRead
      </span>
    </Link>
  );
}

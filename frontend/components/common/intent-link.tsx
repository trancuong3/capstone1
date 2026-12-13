"use client";

import Link from "next/link";
import { useState, type ComponentPropsWithRef } from "react";

import { canPrefetchReadingData } from "@/lib/reading/reading-prefetch";

type IntentLinkProps = Omit<
  ComponentPropsWithRef<typeof Link>,
  "prefetch" | "href"
> & {
  href: string;
};

// Every protected route runs its own role check. Keep those requests out
// of the way of the selected book until a secondary link is actually used.
export function IntentLink({
  href,
  onFocus,
  onMouseEnter,
  onPointerDown,
  ...props
}: IntentLinkProps) {
  const [destination, setDestination] = useState<string | null>(null);
  const warm = () => {
    if (canPrefetchReadingData()) setDestination(href);
  };
  return (
    <Link
      {...props}
      href={href}
      prefetch={destination === href ? null : false}
      onFocus={(event) => {
        warm();
        onFocus?.(event);
      }}
      onMouseEnter={(event) => {
        warm();
        onMouseEnter?.(event);
      }}
      onPointerDown={(event) => {
        warm();
        onPointerDown?.(event);
      }}
    />
  );
}

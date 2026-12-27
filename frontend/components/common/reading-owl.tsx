import Image from "next/image";

import { cn } from "@/lib/utils/cn";

export function ReadingOwl({
  className,
  account = false,
}: {
  className?: string;
  account?: boolean;
}) {
  return (
    <Image
      alt=""
      src="/images/reading-owl.webp"
      width={480}
      height={480}
      unoptimized={!account}
      sizes={
        account
          ? "(max-width: 767px) 80px, (max-width: 1023px) 96px, 360px"
          : undefined
      }
      loading="eager"
      className={cn("object-contain", className)}
    />
  );
}

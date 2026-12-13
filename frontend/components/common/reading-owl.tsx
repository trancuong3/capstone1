import Image from "next/image";

import { cn } from "@/lib/utils/cn";

export function ReadingOwl({ className }: { className?: string }) {
  return (
    <Image
      alt=""
      src="/images/reading-owl.webp"
      width={480}
      height={480}
      unoptimized
      loading="eager"
      className={cn("object-contain", className)}
    />
  );
}

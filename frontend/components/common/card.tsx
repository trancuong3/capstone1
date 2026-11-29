import type { HTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils/cn";

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  overflow?: "hidden" | "visible";
  tone?: "default" | "success";
}

export function Card({
  children,
  className,
  overflow = "hidden",
  tone = "default",
  ...props
}: CardProps) {
  return (
    <div
      className={cn(
        "flex w-full flex-col gap-4 rounded-card border border-border p-4 sm:p-6",
        overflow === "visible" ? "overflow-visible" : "overflow-hidden",
        tone === "success" ? "bg-success-surface" : "bg-white",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

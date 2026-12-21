"use client";

import { useCallback, useState } from "react";

import { AuthenticatedImage } from "@/components/common/authenticated-image";
import { useTranslations } from "@/hooks/use-i18n";
import { reviewedPagePath } from "@/lib/api/reviewed-page-image";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import { withholdEdition } from "@/lib/offline/reviewed-edition";
import { cn } from "@/lib/utils/cn";
import type { BookPagePreviewDTO } from "@/types/book";

interface BookPageThumbnailProps {
  bookId: string;
  ownerId: string;
  isSelected: boolean;
  onSelect: (page: BookPagePreviewDTO) => void;
  page: BookPagePreviewDTO;
}

// Hiển thị ảnh thu nhỏ theo thứ tự trang để phụ huynh chọn trang xem trước hoặc bắt đầu đọc.
export function BookPageThumbnail({
  bookId,
  ownerId,
  isSelected,
  onSelect,
  page,
}: BookPageThumbnailProps) {
  const t = useTranslations("books");
  const src = reviewedPagePath(
    bookId,
    page.page_id,
    page.current_verified_revision_id,
    page.preview_url,
  );
  const key = `${ownerId}:${src}`;
  const [loaded, setLoaded] = useState<string | null>(null);
  const [nearby, setNearby] = useState(false);
  // The bearer request happens before an <img> exists. Native loading="lazy"
  // cannot stop it from competing with the child's first reading request.
  const observe = useCallback((node: HTMLSpanElement | null) => {
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearby(true);
      return;
    }
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!active || !entry) return;
        setNearby(entry.isIntersecting);
        if (!entry.isIntersecting) setLoaded(null);
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, []);
  return (
    <button
      aria-label={t("detail.thumbnailSelectAria", { page: page.page_number })}
      aria-pressed={isSelected}
      className={cn(
        "flex h-[176px] w-40 shrink-0 flex-col gap-2.5 rounded-card border bg-white p-3 text-start transition-colors focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary sm:h-[200px] sm:w-48 sm:gap-3 sm:p-4",
        isSelected
          ? "border-primary ring-2 ring-primary/20"
          : "border-border hover:border-primary",
      )}
      onClick={() => onSelect(page)}
      type="button"
    >
      <span
        ref={observe}
        className="relative h-[96px] w-full overflow-hidden rounded-lg bg-cream shadow-sm sm:h-[107px] sm:w-40"
      >
        {nearby && src ? (
          <AuthenticatedImage
            key={key}
            alt={t("detail.thumbnailAlt", { page: page.page_number })}
            className="h-full w-full object-contain px-4 py-2"
            src={src}
            onImageLoad={() => setLoaded(key)}
            onImageError={(error) => {
              setLoaded(null);
              if (ownerId && invalidatesOfflineCopy(error))
                withholdEdition(ownerId, bookId);
            }}
          />
        ) : null}
        {nearby && src && loaded === key ? (
          <span className="absolute inset-x-1.5 bottom-1.5 z-10 truncate rounded bg-white/85 px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-ink">
            {t("detail.thumbnailVerifiedTooltip")}
          </span>
        ) : null}
      </span>
      <span className="text-sm font-semibold text-ink sm:text-body">
        {t("detail.pageNumberOption", { page: page.page_number })}
      </span>
    </button>
  );
}

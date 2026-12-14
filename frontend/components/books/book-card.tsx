"use client";

import { Bookmark, Heart, LoaderCircle } from "lucide-react";
import { useLinkStatus } from "next/link";
import { useEffect, useRef } from "react";

import { BookCover } from "@/components/books/book-cover";
import { ButtonLink } from "@/components/common/button";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import {
  OfflinePackControls,
  type OfflinePackSingleProps,
} from "@/components/offline/offline-pack-controls";
import { useTranslations } from "@/hooks/use-i18n";
import { translateMessage } from "@/lib/i18n/formatter";
import { DEFAULT_LOCALE } from "@/lib/i18n/locales";
import { cn } from "@/lib/utils/cn";
import { viMessages } from "@/messages/vi";
import type { BookListItemDTO } from "@/types/book";
import type { BookCollectionType } from "@/types/reading-management";

// Gom khoảng lớp thành nhãn ngắn để phụ huynh so sánh nhanh các kết quả tìm kiếm.
export function formatGradeRange(
  book: BookListItemDTO,
  t?: (key: string, params?: Record<string, string | number>) => string,
): string {
  const translate =
    t ??
    ((key: string, params?: Record<string, string | number>) =>
      translateMessage(
        viMessages,
        viMessages,
        DEFAULT_LOCALE,
        `books.${key}`,
        params,
      ));
  return book.min_grade === book.max_grade
    ? translate("card.gradeSingle", { grade: book.min_grade })
    : translate("card.gradeRange", {
        min: book.min_grade,
        max: book.max_grade,
      });
}

interface BookCardProps {
  book: BookListItemDTO;
  onOpenIntent?: () => void;
  offlineReader?: Pick<
    OfflinePackSingleProps,
    "onOpenOffline" | "prepareOfflineReader"
  >;
  savedTypes?: readonly BookCollectionType[];
  onToggleCollection?: (type: BookCollectionType) => void;
  collectionBusy?: boolean;
  pendingFavorite?: boolean;
  pendingWantToRead?: boolean;
}

// Keep the label's size and the link's accessible name during a slow route
// change. Next resets the indicator if another navigation wins.
function ViewBookLabel({ text }: { text: string }) {
  const { pending } = useLinkStatus();
  return (
    <span aria-busy={pending || undefined} className="relative">
      <span className={pending ? "invisible" : undefined}>{text}</span>
      {pending ? (
        <LoaderCircle
          aria-hidden="true"
          className="absolute inset-0 m-auto size-5 motion-safe:animate-spin"
        />
      ) : null}
    </span>
  );
}

// Trình bày ảnh bìa, metadata và lối mở chi tiết từ danh sách sách.
export function BookCard({
  book,
  onOpenIntent,
  offlineReader,
  savedTypes = [],
  onToggleCollection,
  collectionBusy = false,
  pendingFavorite,
  pendingWantToRead,
}: BookCardProps) {
  const t = useTranslations("books");
  const isMobile = useIsMobileViewport();
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastIntentAt = useRef(-Infinity);
  const cancelHover = () => clearTimeout(hoverTimer.current);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const warmNow = () => {
    cancelHover();
    // A single tap can dispatch pointerdown, focus and a synthetic hover.
    const now = performance.now();
    if (now - lastIntentAt.current < 1000) return;
    lastIntentAt.current = now;
    onOpenIntent?.();
  };
  const intentHandlers = {
    // The library already prefetches the route and preview together on intent.
    prefetch: onOpenIntent ? false : undefined,
    onFocus: warmNow,
    onPointerDown: warmNow,
    onMouseEnter: () => {
      cancelHover();
      hoverTimer.current = setTimeout(warmNow, 100);
    },
    onMouseLeave: cancelHover,
  };

  const downloads = (
    <OfflinePackControls
      bookId={book.id}
      bookTitle={book.title}
      compact
      {...offlineReader}
    />
  );

  if (isMobile) {
    return (
      <article className="group/book flex min-w-0 flex-col gap-3.5 rounded-card border border-border bg-white p-4 shadow-xs">
        <div className="flex items-start gap-3.5">
          <BookCover
            book={book}
            className="shrink-0 rounded-card border border-border/60"
            showTitle={false}
            size="medium"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            {book.visibility_scope === "PARENT_PRIVATE" ? (
              <span className="inline-flex w-fit items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                {t("card.privateFamilyBadge")}
              </span>
            ) : null}
            <h2
              className="book-title viread-learning-content line-clamp-3 break-words text-lg font-extrabold leading-snug text-ink"
              dir="ltr"
              lang="vi"
            >
              {book.title}
            </h2>
            <p className="line-clamp-2 text-sm leading-relaxed text-muted">
              {book.author ? (
                <span className="viread-learning-content" dir="ltr" lang="vi">
                  {book.author}
                </span>
              ) : (
                t("card.authorPending")
              )}{" "}
              · {formatGradeRange(book, t)}
            </p>
          </div>
        </div>
        <div className="flex w-full items-center gap-2 border-t border-border/60 pt-3">
          <ButtonLink
            aria-label={t("card.readBookAria", { title: book.title })}
            className="min-w-0 flex-1 group-has-[[data-offline-ready]]/book:hidden"
            fullWidth={false}
            href={`/books/${encodeURIComponent(book.id)}`}
            {...intentHandlers}
            size="touch"
          >
            <ViewBookLabel text={t("card.viewBook")} />
          </ButtonLink>
          {onToggleCollection ? (
            <div className="flex shrink-0 items-center gap-2">
              {(["FAVORITE", "WANT_TO_READ"] as const).map((type) => {
                const pending =
                  type === "FAVORITE" ? pendingFavorite : pendingWantToRead;
                const saved = pending ?? savedTypes.includes(type);
                const label =
                  type === "FAVORITE"
                    ? t("card.favorite")
                    : t("card.wantToRead");
                const ariaLabel =
                  type === "FAVORITE"
                    ? saved
                      ? t("card.removeFavoriteAria", { title: book.title })
                      : t("card.addFavoriteAria", { title: book.title })
                    : saved
                      ? t("card.removeReadingListAria", { title: book.title })
                      : t("card.addReadingListAria", { title: book.title });
                const Icon = type === "FAVORITE" ? Heart : Bookmark;
                return (
                  <button
                    aria-label={ariaLabel}
                    aria-busy={pending !== undefined}
                    aria-pressed={saved}
                    className={cn(
                      "flex size-11 shrink-0 items-center justify-center rounded-control transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
                      saved
                        ? "bg-sky text-primary"
                        : "border border-border bg-white text-ink hover:bg-canvas",
                    )}
                    disabled={collectionBusy || pending !== undefined}
                    key={type}
                    onClick={() => onToggleCollection(type)}
                    type="button"
                  >
                    <Icon
                      aria-hidden="true"
                      className={cn("size-5 shrink-0", saved && "fill-current")}
                    />
                    <span className="sr-only">
                      {saved ? "✓ " : ""}
                      {label}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
        {downloads}
      </article>
    );
  }

  return (
    <article className="catalog-volume group group/book flex h-full min-w-0 flex-row items-stretch gap-3 rounded-card border border-border bg-white p-2.5 sm:flex-col sm:items-start sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0">
      <BookCover
        book={book}
        hero
        className="catalog-jacket h-[104px] w-[76px] shrink-0 sm:h-[208px] sm:w-full"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:w-full sm:gap-3">
        {book.visibility_scope === "PARENT_PRIVATE" ? (
          <span className="inline-flex w-fit items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-bold text-emerald-800 sm:px-2.5 sm:text-xs">
            {t("card.privateFamilyBadge")}
          </span>
        ) : null}
        <h2
          className="book-title viread-learning-content line-clamp-2 text-base font-extrabold text-ink sm:line-clamp-none sm:text-2xl"
          dir="ltr"
          lang="vi"
        >
          {book.title}
        </h2>
        <p className="w-full max-sm:truncate text-xs text-muted sm:text-sm">
          {book.author ? (
            <span className="viread-learning-content" dir="ltr" lang="vi">
              {book.author}
            </span>
          ) : (
            t("card.authorPending")
          )}{" "}
          · {formatGradeRange(book, t)}
        </p>
        <div className="mt-auto flex w-full items-center gap-1.5 pt-1 sm:flex-col sm:items-stretch sm:gap-2 sm:pt-0">
          <ButtonLink
            aria-label={t("card.readBookAria", { title: book.title })}
            className="min-h-11 w-auto flex-1 px-3 py-1.5 text-xs group-has-[[data-offline-ready]]/book:hidden sm:order-last sm:min-h-12 sm:w-full sm:flex-none sm:px-4 sm:py-2 sm:text-button"
            href={`/books/${encodeURIComponent(book.id)}`}
            {...intentHandlers}
          >
            <ViewBookLabel text={t("card.viewBook")} />
          </ButtonLink>
          {onToggleCollection ? (
            <div className="flex shrink-0 items-center gap-1.5 sm:w-full sm:flex-row sm:flex-wrap sm:gap-2">
              {(["FAVORITE", "WANT_TO_READ"] as const).map((type) => {
                const pending =
                  type === "FAVORITE" ? pendingFavorite : pendingWantToRead;
                const saved = pending ?? savedTypes.includes(type);
                const label =
                  type === "FAVORITE"
                    ? t("card.favorite")
                    : t("card.wantToRead");
                const ariaLabel =
                  type === "FAVORITE"
                    ? saved
                      ? t("card.removeFavoriteAria", { title: book.title })
                      : t("card.addFavoriteAria", { title: book.title })
                    : saved
                      ? t("card.removeReadingListAria", { title: book.title })
                      : t("card.addReadingListAria", { title: book.title });
                const Icon = type === "FAVORITE" ? Heart : Bookmark;
                return (
                  <button
                    aria-label={ariaLabel}
                    aria-busy={pending !== undefined}
                    aria-pressed={saved}
                    className={cn(
                      "flex size-11 shrink-0 items-center justify-center gap-1 rounded-control px-2 text-label font-semibold sm:h-auto sm:min-h-11 sm:w-auto sm:flex-1",
                      saved
                        ? "bg-sky text-primary"
                        : "border border-border text-ink hover:bg-canvas",
                    )}
                    disabled={collectionBusy || pending !== undefined}
                    key={type}
                    onClick={() => onToggleCollection(type)}
                    type="button"
                  >
                    <Icon
                      aria-hidden="true"
                      className={cn(
                        "size-4 shrink-0 sm:hidden",
                        saved && "fill-current",
                      )}
                    />
                    <span className="sr-only sm:not-sr-only sm:inline">
                      {saved ? "✓ " : ""}
                      {label}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
        {downloads}
      </div>
    </article>
  );
}

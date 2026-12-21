"use client";

import {
  ChevronLeft,
  ChevronRight,
  AArrowDown,
  AArrowUp,
  RotateCcw,
} from "lucide-react";
import type { ReactNode } from "react";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";

export const FOCUS_SIZES = [
  "text-[24px] sm:text-[30px]",
  "text-[30px] sm:text-[38px]",
  "text-[36px] sm:text-[46px]",
] as const;

const controlShape =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-full border focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-40";
const control = cn(
  controlShape,
  "border-primary/25 bg-white text-primary-hover enabled:hover:bg-sky",
);
const quietBack = cn(
  controlShape,
  "border-transparent bg-sky text-primary-hover enabled:hover:bg-border",
);
const quietForward = cn(
  controlShape,
  "border-primary bg-primary text-white enabled:hover:bg-primary-hover",
);

/** Only the unscored reader may cross a page boundary from a phrase button. */
export interface QuietPageNavigation {
  readonly openAtEnd: boolean;
  readonly previous?: () => void;
  readonly next?: () => void;
  readonly restart?: () => void;
}

interface FocusToolsProps {
  current: number;
  total: number;
  following?: boolean;
  size: number;
  onBrowse: (index: number) => void;
  onSize: (index: number) => void;
  onReturn?: () => void;
  settings?: ReactNode;
  quietNavigation?: QuietPageNavigation;
}

export function ReadingFocusTools({
  current,
  total,
  following,
  size,
  onBrowse,
  onSize,
  onReturn,
  settings,
  quietNavigation,
}: FocusToolsProps) {
  const t = useTranslations("reading");
  const { formatNumber } = useI18n();
  const first = current === 0;
  const last = current + 1 === total;
  const restart =
    last && !quietNavigation?.next ? quietNavigation?.restart : undefined;
  const showArrows =
    !following &&
    (total > 1 || quietNavigation?.previous || quietNavigation?.next);
  const backLabel =
    first && quietNavigation?.previous
      ? t("session.previousPage")
      : t("pageViewer.previousPhrase");
  const forwardLabel = restart
    ? t("phonics.readAgain")
    : last && quietNavigation?.next
      ? t("session.nextPage")
      : t("pageViewer.nextPhrase");
  return (
    <div
      data-focus-tools="true"
      className="mx-auto flex w-full max-w-[44rem] flex-wrap items-center justify-between gap-1.5 pb-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1 sm:gap-2">
        {showArrows ? (
          <button
            type="button"
            className={quietNavigation ? quietBack : control}
            disabled={first && !quietNavigation?.previous}
            aria-label={backLabel}
            title={quietNavigation ? backLabel : undefined}
            onClick={(event) => {
              if (quietNavigation && event.detail > 1) return;
              if (first) quietNavigation?.previous?.();
              else onBrowse(current - 1);
            }}
          >
            <ChevronLeft
              className="viread-rtl-flip size-5"
              aria-hidden="true"
            />
          </button>
        ) : null}
        <span
          className="text-center text-sm font-bold text-primary-hover tabular-nums"
          aria-live={following ? "off" : "polite"}
          aria-atomic="true"
        >
          {t("pageViewer.focusPosition", {
            current: formatNumber(current + 1),
            total: formatNumber(total),
          })}
        </span>
        {showArrows ? (
          <button
            type="button"
            className={quietNavigation ? quietForward : control}
            disabled={last && !quietNavigation?.next && !restart}
            aria-label={forwardLabel}
            title={quietNavigation ? forwardLabel : undefined}
            onClick={(event) => {
              if (quietNavigation && event.detail > 1) return;
              if (restart) restart();
              else if (last) quietNavigation?.next?.();
              else onBrowse(current + 1);
            }}
          >
            {restart ? (
              <RotateCcw className="size-5" aria-hidden="true" />
            ) : (
              <ChevronRight
                className="viread-rtl-flip size-5"
                aria-hidden="true"
              />
            )}
          </button>
        ) : null}
      </div>
      {!following ? (
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={control}
            disabled={size === 0}
            aria-label={t("pageViewer.decreaseText")}
            onClick={() => onSize(size - 1)}
          >
            <AArrowDown className="size-5" aria-hidden="true" />
          </button>
          <button
            type="button"
            className={control}
            disabled={size === FOCUS_SIZES.length - 1}
            aria-label={t("pageViewer.increaseText")}
            onClick={() => onSize(size + 1)}
          >
            <AArrowUp className="size-5" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {!following && settings}
      {onReturn ? (
        <button
          type="button"
          className={cn(
            control,
            "h-auto min-h-11 w-auto px-3 text-sm font-semibold",
          )}
          onClick={onReturn}
        >
          {t("pageViewer.scrollToCurrentWord")}
        </button>
      ) : null}
    </div>
  );
}

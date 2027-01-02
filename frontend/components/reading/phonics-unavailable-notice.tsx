"use client";

import { X } from "lucide-react";
import type { ReactNode } from "react";

import { useTranslations } from "@/hooks/use-i18n";
import type { UnsupportedPhonicsLessonPlan } from "@/lib/reading/phonics-lesson";
import { cn } from "@/lib/utils/cn";

// Keep the silent fallback independent of the audio player and glossary bundle.
export function PhonicsUnavailableNotice({
  lesson,
  onClose,
  compact,
  isAnalyzingAi,
  isAutoHiding,
  autoHideDurationMs,
  children,
}: {
  readonly lesson: UnsupportedPhonicsLessonPlan;
  readonly onClose?: () => void;
  readonly compact?: boolean;
  readonly isAnalyzingAi?: boolean;
  readonly isAutoHiding?: boolean;
  readonly autoHideDurationMs?: number;
  readonly children?: ReactNode;
}) {
  const t = useTranslations("reading");
  return (
    <section
      aria-label={t("phonics.regionAria")}
      className={cn(
        "relative overflow-hidden rounded-2xl border-2 border-amber-200 bg-amber-50/90 p-4",
        compact && "border p-2.5 shadow-sm",
      )}
      data-phonics-auto-hiding={isAutoHiding ? "true" : undefined}
      data-testid="phonics-lesson-unsupported"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1" aria-live="polite">
          <p className="text-sm font-bold text-amber-950">
            {isAnalyzingAi
              ? "AI đang phân tích cách đánh vần..."
              : lesson.message}
          </p>
          <p className="text-xs text-amber-900/80">
            {isAnalyzingAi
              ? `Đang tách vần và dấu cho từ “${lesson.cleanPhrase || lesson.rawText}”...`
              : !lesson.canPlayWholeWord
                ? t("tutor.audioUnavailable")
                : isAutoHiding
                  ? t("phonics.autoHideHint")
                  : t("phonics.unsupportedNotice", {
                      word: lesson.cleanPhrase || lesson.rawText,
                    })}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {children}
          {onClose ? (
            <button
              type="button"
              aria-label={t("phonics.closeAria")}
              onClick={onClose}
              className={cn(
                "inline-flex shrink-0 items-center justify-center rounded-control border border-amber-300 bg-white px-2 text-xs font-semibold text-amber-950 hover:bg-amber-100 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
                "min-h-11 min-w-11",
              )}
            >
              <X aria-hidden="true" className="size-4" />
              <span className="sr-only">{t("phonics.closeSr")}</span>
            </button>
          ) : null}
        </div>
      </div>
      {isAutoHiding ? (
        <div
          aria-hidden="true"
          className="mt-2 h-1 w-full overflow-hidden rounded-full bg-amber-200/70"
          data-testid="phonics-auto-hide-bar"
        >
          <div
            className="phonics-auto-hide-progress h-full origin-left bg-amber-500"
            style={{ animationDuration: `${autoHideDurationMs}ms` }}
          />
        </div>
      ) : null}
    </section>
  );
}

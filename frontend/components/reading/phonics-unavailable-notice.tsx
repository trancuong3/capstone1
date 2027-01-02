"use client";

import { Square, Volume2, X } from "lucide-react";
import { useEffect } from "react";

import { Button } from "@/components/common/button";

import { useTranslations } from "@/hooks/use-i18n";
import type { UnsupportedPhonicsLessonPlan } from "@/lib/reading/phonics-lesson";
import { cn } from "@/lib/utils/cn";

// Keep the fallback and its parent-owned audio controls independent of the
// audio player and glossary bundle. Rendering this notice never starts audio.
export function PhonicsUnavailableNotice({
  lesson,
  onClose,
  compact,
  isAnalyzingAi,
  isAutoHiding,
  autoHideDurationMs,
  isPlayingWord = false,
  isPlayingPhonics = false,
  isListeningRetry = false,
  practicePending = false,
  onPlayWord,
  onStopAudio,
  onUserInteract,
  onAutoHideReady,
}: {
  readonly lesson: UnsupportedPhonicsLessonPlan;
  readonly onClose?: () => void;
  readonly compact?: boolean;
  readonly isAnalyzingAi?: boolean;
  readonly isAutoHiding?: boolean;
  readonly autoHideDurationMs?: number;
  readonly isPlayingWord?: boolean;
  readonly isPlayingPhonics?: boolean;
  readonly isListeningRetry?: boolean;
  readonly practicePending?: boolean;
  readonly onPlayWord?: () => void;
  readonly onStopAudio?: () => void;
  readonly onUserInteract?: () => void;
  readonly onAutoHideReady?: (lesson: UnsupportedPhonicsLessonPlan) => void;
}) {
  const t = useTranslations("reading");
  const canStopWord = isPlayingWord && Boolean(onStopAudio);
  const WordAudioIcon = canStopWord ? Square : Volume2;
  useEffect(() => {
    if (isAutoHiding) onAutoHideReady?.(lesson);
  }, [isAutoHiding, lesson, onAutoHideReady]);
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
          {lesson.canPlayWholeWord && onPlayWord ? (
            <Button
              aria-pressed={isPlayingWord}
              className="w-auto!"
              disabled={
                isListeningRetry ||
                practicePending ||
                (isPlayingWord && !onStopAudio)
              }
              onClick={() => {
                onUserInteract?.();
                if (canStopWord) onStopAudio?.();
                else onPlayWord();
              }}
              size="compact"
              variant="secondary"
            >
              <WordAudioIcon aria-hidden="true" className="size-4" />
              {canStopWord
                ? t("session.stopSelfRecording")
                : t("phonics.listenWord")}
            </Button>
          ) : null}
          {onStopAudio && isPlayingPhonics ? (
            <Button
              aria-label={t("phonics.stopPhonics")}
              className="size-11! shrink-0 p-0!"
              onClick={onStopAudio}
              size="compact"
              variant="secondary"
            >
              <Square aria-hidden="true" className="size-4" />
            </Button>
          ) : null}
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

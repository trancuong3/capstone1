"use client";

import { useEffect } from "react";

import type { TutorAction } from "@/types/reading";

import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button } from "@/components/common/button";
import { ReadingStatusDialog } from "@/components/reading/reading-status-dialog";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useTranslations } from "@/hooks/use-i18n";

interface TutorMessageProps {
  action: TutorAction | null;
  errorMessage?: string | null;
  interrupted?: boolean;
  isPlaying?: boolean;
  isRetrying: boolean;
  nonBlocking?: boolean;
  onClose: () => void;
  onRetry: () => void;
  ttsFailed?: boolean;
  word: string | null | undefined;
}

export function TutorMessage({
  action,
  errorMessage = null,
  interrupted = false,
  isPlaying = false,
  isRetrying,
  nonBlocking = false,
  onClose,
  onRetry,
  ttsFailed = false,
  word,
}: TutorMessageProps) {
  const t = useTranslations("reading");
  const speech = useTranslations("speech");
  const failedMessage = interrupted
    ? speech("playback.partialPlayback")
    : (errorMessage ?? t("tutor.audioUnavailable"));
  const retryLabel = interrupted
    ? t("comprehension.replayAudio")
    : t("tutor.retryListenAction");
  const tCommon = useTranslations("common");
  const normalizedWord = word?.trim() ?? "";
  const voiceSynthProgress = useAiProgress({
    active: isRetrying,
    expectedDurationMs: 4_500,
    stages: [
      { atPct: 0, label: tCommon("aiProgress.connecting") },
      { atPct: 35, label: tCommon("aiProgress.synthesizingVoice") },
      { atPct: 80, label: tCommon("aiProgress.finalizing") },
    ],
  });

  useEffect(() => {
    // Gợi ý không chặn màn đọc tự quản lý phím đóng. Dọn bộ lắng nghe khi đổi chế độ để tránh
    // đóng nhầm lần sau.
    if (!nonBlocking) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [nonBlocking, onClose]);

  if (nonBlocking && interrupted) {
    return (
      <div
        aria-live="polite"
        className="mx-auto flex w-full max-w-[1008px] flex-col items-stretch gap-2 rounded-card border border-primary/25 bg-paper p-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-4"
        data-testid="tts-error-banner"
        role="status"
      >
        <p className="text-base font-medium leading-snug text-ink">
          {failedMessage}
        </p>
        <div className="grid grid-cols-2 gap-2 sm:shrink-0">
          <Button
            disabled={isPlaying}
            isLoading={isRetrying}
            onClick={onRetry}
            size="touch"
          >
            {retryLabel}
          </Button>
          <Button onClick={onClose} size="touch" variant="quiet">
            {t("tutor.continueReading")}
          </Button>
        </div>
      </div>
    );
  }

  if (nonBlocking) {
    return (
      <div
        aria-live="polite"
        className="mx-auto w-full max-w-[1008px]"
        data-testid="tts-error-banner"
        role="status"
      >
        <div className="w-full rounded-card border border-amber-300 bg-paper p-3 shadow-xs sm:p-4">
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-label font-semibold text-ink">
                {t("tutor.title")}
              </p>
              {word ? (
                <span
                  className="viread-learning-content text-sm font-semibold text-primary"
                  dir="ltr"
                  lang="vi"
                >
                  {word}
                </span>
              ) : null}
            </div>
            <p className="text-sm text-muted">
              {ttsFailed
                ? failedMessage
                : isPlaying
                  ? t("tutor.playingSample")
                  : t("tutor.listenHint")}
            </p>
            {isRetrying ? (
              <AiProgressBar
                active
                label={
                  voiceSynthProgress.stageLabel ??
                  tCommon("aiProgress.synthesizingVoice")
                }
                percent={voiceSynthProgress.percent}
                size="compact"
                testId="tutor-voice-progress"
              />
            ) : null}
            {action?.message_code === "READ_EXAMPLE_REPLAYED" ? (
              <p className="text-sm font-semibold text-success-ink">
                {t("tutor.retriedStatus")}
              </p>
            ) : null}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
            <Button
              disabled={isPlaying}
              fullWidth={false}
              isLoading={isRetrying}
              onClick={onRetry}
              size="touch"
              variant="secondary"
            >
              {isPlaying
                ? t("tutor.playingAction")
                : ttsFailed
                  ? retryLabel
                  : t("tutor.listenAction")}
            </Button>
            <Button
              fullWidth={false}
              onClick={onClose}
              size="touch"
              variant="quiet"
            >
              {t("tutor.continueReading")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ReadingStatusDialog
      body={
        <div className="space-y-3">
          {normalizedWord ? (
            <p
              className="viread-learning-content text-[32px] font-semibold text-primary"
              dir="ltr"
              lang="vi"
            >
              {normalizedWord}
            </p>
          ) : null}
          <p>
            {ttsFailed
              ? failedMessage
              : isPlaying
                ? t("tutor.playingSample")
                : t("tutor.listenHint")}
          </p>
          {isRetrying ? (
            <AiProgressBar
              active
              label={
                voiceSynthProgress.stageLabel ??
                tCommon("aiProgress.synthesizingVoice")
              }
              percent={voiceSynthProgress.percent}
              size="compact"
              testId="tutor-voice-dialog-progress"
            />
          ) : null}
          {action?.message_code === "READ_EXAMPLE_REPLAYED" ? (
            <p className="font-semibold text-success-ink" role="status">
              {t("tutor.retriedStatus")}
            </p>
          ) : null}
        </div>
      }
      closeOnEscape
      onClose={onClose}
      primaryAction={{
        disabled: isPlaying,
        isLoading: isRetrying,
        label: isPlaying
          ? t("tutor.playingAction")
          : ttsFailed
            ? retryLabel
            : t("tutor.listenAction"),
        onClick: onRetry,
        variant: "secondary",
      }}
      secondaryAction={{ label: t("tutor.continueReading"), onClick: onClose }}
      title={t("tutor.title")}
    />
  );
}

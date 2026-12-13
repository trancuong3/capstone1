"use client";

import { Mic } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";

// At the end of the page, scroll-margin alone cannot move the feedback
// above the floating assistant. Reserve real space for the measured nav too.
export const MAGIC_PANEL_LAYOUT =
  "mx-auto mb-[var(--viread-mobile-nav-height,0px)] flex w-full min-w-0 max-w-[1040px] flex-col gap-3 py-1 sm:gap-4 sm:px-6 sm:py-5";

export const MAGIC_STAGE_SCROLL =
  "scroll-mt-16 scroll-mb-[calc(var(--viread-mobile-nav-height,env(safe-area-inset-bottom))+11rem)] sm:scroll-mt-20";

// In landscape, put the meter alongside the controls to keep the hint in view.
export const MAGIC_VOICE_STAGE = cn(
  MAGIC_STAGE_SCROLL,
  "flex flex-col items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50/70 p-3 sm:p-4",
  "[@media(max-height:520px)]:flex-row [@media(max-height:520px)]:p-2",
  "[@media(max-height:520px)]:[&>[role=meter]]:basis-1/3 [@media(max-height:520px)]:[&>:last-child]:flex-1",
);

/** Reveal the new controls above the fixed navigation only on a step change. */
export function useMagicStageVisibility(step: string | null) {
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (step === null) return;
    stage.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [step]);
  return stage;
}

interface MagicVoiceFeedbackProps {
  listening: boolean;
  isSpeaking: boolean;
  audioLevel: number;
  heard: string;
}

export function MagicPracticeNotice() {
  const t = useTranslations("games");
  return (
    <p
      className="rounded-xl bg-amber-50 px-3 py-2 text-sm font-bold text-amber-950"
      role="status"
      data-testid="magic-practice-notice"
    >
      {t("wordPlay.practiceUnconfirmed")}
    </p>
  );
}

export function MagicHeard({ heard }: { heard: string }) {
  const t = useTranslations("difficultWords");
  return heard ? (
    <p
      className="min-w-0 max-w-full flex-1 self-center text-center text-sm font-bold text-ink"
      data-testid="magic-heard"
      role="status"
    >
      {t("practice.heardFinalPrefix")}
      <bdi
        className="wrap-anywhere text-base font-extrabold text-primary"
        lang="vi"
      >
        {heard}
      </bdi>
    </p>
  ) : null;
}

export function MagicVoiceFeedback({
  listening,
  isSpeaking,
  audioLevel,
  heard,
}: MagicVoiceFeedbackProps) {
  if (!listening) return <MagicHeard heard={heard} />;
  return <ActivityMicMeter audioLevel={audioLevel} isSpeaking={isSpeaking} />;
}

/** A live input level, only shown while an actual audio track is recording. */
export function ActivityMicMeter({
  audioLevel,
  isSpeaking,
}: Pick<MagicVoiceFeedbackProps, "audioLevel" | "isSpeaking">) {
  const t = useTranslations("difficultWords");
  const level = Number.isFinite(audioLevel)
    ? Math.max(0, Math.min(100, Math.round(audioLevel)))
    : 0;
  const displayLevel = Math.round(Math.sqrt(level) * 10);
  return (
    <div
      className="flex w-full max-w-xs items-center gap-3 rounded-full border border-sky-200 bg-white px-3 py-2 text-primary"
      role="meter"
      aria-label={t("practice.stageListening")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={displayLevel}
    >
      <Mic
        aria-hidden="true"
        className={cn("size-5 shrink-0", isSpeaking && "text-emerald-700")}
      />
      <div
        aria-hidden="true"
        className="h-2.5 flex-1 overflow-hidden rounded-full bg-sky-100"
      >
        <div
          className={cn(
            "h-full rounded-full motion-safe:transition-[width]",
            isSpeaking ? "bg-emerald-600" : "bg-sky-500",
          )}
          style={{ width: `${displayLevel}%` }}
        />
      </div>
    </div>
  );
}

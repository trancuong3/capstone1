"use client";

import { Mic } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";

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
      className="min-w-0 max-w-full flex-1 text-center text-sm font-bold text-ink"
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

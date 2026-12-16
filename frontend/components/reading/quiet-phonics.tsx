"use client";

import { Square, Volume2 } from "lucide-react";
import type { useQuietVoice } from "@/hooks/use-quiet-voice";
import { useTranslations } from "@/hooks/use-i18n";
import type { SupportedPhonicsLessonPlan } from "@/lib/reading/phonics-lesson";
import { cn } from "@/lib/utils/cn";

export function QuietPhonics({
  lesson,
  player,
}: {
  lesson: SupportedPhonicsLessonPlan;
  player: ReturnType<typeof useQuietVoice>;
}) {
  const t = useTranslations("reading");
  const { canListen, step, listen } = player;

  return (
    <div className="viread-learning-content">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <p role="status" className="text-sm font-bold">
          {t("phonics.titleAria", { syllable: lesson.focusSyllable })}
        </p>
        {canListen ? (
          <button
            type="button"
            className="inline-flex min-h-11 items-center gap-2 rounded-control bg-white px-3 text-base font-bold text-primary-hover focus-visible:outline-3 focus-visible:outline-primary"
            onClick={() => listen(lesson.steps)}
          >
            {step === null ? (
              <Volume2 aria-hidden="true" className="size-5" />
            ) : (
              <Square aria-hidden="true" className="size-4" />
            )}
            {step === null
              ? t("phonics.listenPhonics")
              : t("phonics.stopPhonics")}
          </button>
        ) : null}
      </div>
      <ol
        className="mt-1 flex flex-wrap gap-2"
        aria-label={t("phonics.stepsAria")}
        lang="vi"
        dir="ltr"
      >
        {lesson.steps.map((item, i) => (
          <li
            key={item.id}
            aria-current={i === step ? "step" : undefined}
            className={cn(
              "rounded-control px-3 py-1 text-xl font-bold leading-relaxed",
              i === step
                ? "bg-primary text-white underline decoration-2 underline-offset-4"
                : "bg-white text-ink",
            )}
          >
            {item.displayText}
          </li>
        ))}
      </ol>
    </div>
  );
}

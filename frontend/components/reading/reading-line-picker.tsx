"use client";

import { useEffect, useId, useState } from "react";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { ReadingLineChoice } from "@/lib/reading/realtime-alignment";

type LinePickerProps = {
  choice: ReadingLineChoice;
  listening: boolean;
  getIsSpeaking: () => boolean;
  onChoose: (wordId: string) => void;
};

// A recognizer may emit a final for part of a sentence while speech continues.
// The buttons are only available after a quiet gap or an explicit mic stop.
export function ReadingLinePicker({
  choice,
  listening,
  getIsSpeaking,
  onChoose,
}: LinePickerProps) {
  const t = useTranslations("reading");
  const { formatNumber } = useI18n();
  const heading = useId();
  const [settled, setSettled] = useState<ReadingLineChoice | null>(null);
  useEffect(() => {
    if (!listening) return;
    let quietSince = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      if (getIsSpeaking()) {
        quietSince = now;
        setSettled(null);
      } else if (now - quietSince >= 300) {
        setSettled(choice);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [choice, getIsSpeaking, listening]);
  if (listening && settled !== choice) return null;

  return (
    <section
      data-reading-line-picker="true"
      data-testid="reading-line-choice"
      role="group"
      aria-labelledby={heading}
      className="min-w-0 rounded-2xl border border-primary/30 bg-cream p-2.5 text-ink shadow-sm sm:p-3"
    >
      <p
        id={heading}
        role="status"
        className="mb-2 text-center text-base font-bold"
      >
        {t("lineChoice.question")}
      </p>
      <div className="grid max-h-[42dvh] gap-2 overflow-y-auto overscroll-contain p-1 sm:grid-cols-2">
        {choice.candidates.map((candidate) => (
          <button
            key={candidate.wordId}
            type="button"
            onClick={() => {
              if (!document.hidden && (!listening || !getIsSpeaking()))
                onChoose(candidate.wordId);
            }}
            className="flex min-h-14 min-w-0 items-center gap-3 rounded-xl border border-primary/35 bg-white px-3 py-2 text-start hover:border-primary hover:bg-sky/50 focus-visible:outline-3 focus-visible:outline-offset-1 focus-visible:outline-primary"
          >
            <span className="shrink-0 rounded-lg bg-sky/70 px-2 py-1.5 text-sm font-bold text-teal-900">
              {t("lineChoice.line", {
                number: formatNumber(candidate.lineNumber),
              })}
            </span>
            <span
              dir="ltr"
              lang="vi"
              className="min-w-0 text-left text-sm leading-snug text-ink/75 [overflow-wrap:anywhere]"
            >
              {candidate.before ? (
                <span className="block">… {candidate.before}</span>
              ) : null}
              <strong className="block text-lg leading-snug text-ink">
                {candidate.text}
              </strong>
              {candidate.after ? (
                <span className="block">{candidate.after} …</span>
              ) : null}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

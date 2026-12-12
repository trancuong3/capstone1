"use client";

import { useTranslations } from "@/hooks/use-i18n";
import {
  wordPresentationClasses,
  type WordPresentationState,
} from "@/lib/reading/word-presentation";
import type { ComparisonResult } from "@/lib/api/comparison-service";
import {
  REPORT_WORD_LEGEND,
  type ReportWordMetric,
} from "@/lib/utils/session-report-grouping";

type PageResult = Pick<ComparisonResult, "summary"> & {
  readonly self_corrected_word_ids?: readonly string[];
};

export function hasSavedWordPassage(result: PageResult): boolean {
  return (
    result.summary.assessment_version === 1 &&
    Boolean(result.summary.initial_assessment?.length)
  );
}

// A saved assessment contains the words as they were read, even if page media is no longer available.
export function SavedWordPassage({ result }: { readonly result: PageResult }) {
  const t = useTranslations("reading");
  const snapshot = result.summary.initial_assessment;
  if (!hasSavedWordPassage(result) || !snapshot) return null;
  const corrected = new Set(result.self_corrected_word_ids);
  const states = {
    CORRECT: "correct",
    MISPRONUNCIATION: "incorrect",
    OMISSION: "omission",
    UNCERTAIN: "uncertain",
  } as const satisfies Record<string, WordPresentationState>;
  return (
    <div
      data-reading-panel="text"
      data-reading-report="true"
      className="rounded-2xl bg-white p-3 sm:p-4"
    >
      <p
        className="viread-learning-content flex flex-wrap gap-x-1.5 gap-y-2 break-words font-bold text-ink"
        lang="vi"
        dir="ltr"
      >
        {[...snapshot]
          .sort((a, b) => a.word_index - b.word_index)
          .map((word) => {
            const state =
              corrected.has(word.word_id) || word.self_corrected
                ? "self-corrected"
                : states[word.status];
            const fluency = [
              word.repeated && "repeated",
              word.hesitated && "hesitation",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <span
                className={`inline-block max-w-full rounded-control border-b-4 px-1.5 leading-relaxed ${wordPresentationClasses[state]}`}
                key={word.word_id}
                data-reading-state={state}
                data-word-id={word.word_id}
                data-report-fluency={fluency || undefined}
                title={t(`wordStates.${state}`)}
              >
                {word.text}
              </span>
            );
          })}
      </p>
    </div>
  );
}

export function ReportLegend({
  result,
  metrics,
}: {
  readonly result: PageResult;
  readonly metrics: readonly ReportWordMetric[];
}) {
  const t = useTranslations("reports");
  const readingT = useTranslations("reading");
  const snapshot = result.summary.initial_assessment;
  const visible = REPORT_WORD_LEGEND.filter(({ key }) => {
    if (key === "self-corrected")
      return Boolean(
        result.self_corrected_word_ids?.length ||
        snapshot?.some((word) => word.self_corrected),
      );
    if (key === "uncertain")
      return snapshot?.some((word) => word.status === "UNCERTAIN");
    return metrics.some(
      (metric) =>
        metric.count > 0 &&
        (metric.key === key ||
          (key === "missing" && metric.key === "substitution")),
    );
  });
  if (!visible.length) return null;
  return (
    <ul
      aria-label={t("sessions.readingReports.legendAria")}
      className="flex flex-wrap gap-2 text-base font-bold"
    >
      {visible.map((legend) => (
        <li
          key={legend.key}
          className={`rounded-control border px-3 py-1 ${legend.swatchClassName}`}
        >
          {legend.key === "repeated" || legend.key === "hesitation"
            ? readingT(`wordStates.${legend.key}`)
            : t(`sessions.readingReports.legend.${legend.key}`)}
        </li>
      ))}
    </ul>
  );
}

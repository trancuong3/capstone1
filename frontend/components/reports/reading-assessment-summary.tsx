"use client";

import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";
import type { ReadingAssessmentMetricsDTO } from "@/types/reading";

export function ReadingAssessmentSummary({
  assessment,
  scopeLabel,
  embedded = false,
  compact = false,
  collapsible = false,
  coverageNote,
}: {
  readonly assessment?: ReadingAssessmentMetricsDTO | null;
  readonly scopeLabel?: string;
  readonly embedded?: boolean;
  readonly compact?: boolean;
  readonly collapsible?: boolean;
  readonly coverageNote?: string;
}) {
  const { formatNumber } = useI18n();
  const t = useTranslations("reports");
  if (!assessment) return null;

  // Mẫu số của tỷ lệ đúng lần đầu chỉ gồm từ đã được chấm đúng hoặc sai. Lượt đọc lại và
  // kết quả chưa chắc chắn có chỉ số riêng.
  const firstPassTotal =
    assessment.first_pass_correct + assessment.first_pass_incorrect;
  const firstPassCorrectPct =
    firstPassTotal > 0
      ? Math.round((assessment.first_pass_correct / firstPassTotal) * 100)
      : null;

  const retryMetrics = [
    {
      label: t("overview.firstPassSummary.selfCorrected"),
      value: assessment.self_corrected_words,
      valueClass: "text-success-ink",
    },
    {
      label: t("overview.firstPassSummary.stillNeedsPractice"),
      value: assessment.unresolved_words,
      valueClass: assessment.unresolved_words > 0 ? "text-danger" : "text-ink",
    },
    {
      label: t("overview.firstPassSummary.recognizedRetries"),
      value: assessment.retry_attempts,
      valueClass: "text-ink",
    },
    {
      label: t("overview.firstPassSummary.maxRetriesReached"),
      value: assessment.skipped_after_retry_limit,
      valueClass: "text-ink",
    },
  ] as const;

  const metrics = (
    <div
      className={cn(
        "grid divide-y divide-border",
        !compact &&
          "lg:grid-cols-[minmax(0,4.5fr)_minmax(0,7.5fr)] lg:divide-x lg:divide-y-0",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-col justify-between p-3 sm:p-4",
          compact ? "gap-1.5 p-2.5 sm:p-2.5" : "gap-2",
        )}
      >
        <div>
          <h4 className="text-base font-extrabold text-primary">
            {t("overview.firstPassSummary.firstPassTitle")}
          </h4>
          <dl className="mt-1.5 grid grid-cols-2 gap-1.5">
            <div className="flex flex-col justify-between rounded-control bg-canvas/70 px-2.5 py-1.5">
              <dt className="text-sm font-semibold leading-snug text-muted">
                {t("overview.firstPassSummary.firstPassCorrect")}
              </dt>
              <dd className="mt-0.5 text-lg font-extrabold tabular-nums text-success-ink">
                {formatNumber(assessment.first_pass_correct)}
              </dd>
            </div>
            <div className="flex flex-col justify-between rounded-control bg-canvas/70 px-2.5 py-1.5">
              <dt className="text-sm font-semibold leading-snug text-muted">
                {t("overview.firstPassSummary.firstPassNeedsPractice")}
              </dt>
              <dd className="mt-0.5 text-lg font-extrabold tabular-nums text-ink">
                {formatNumber(assessment.first_pass_incorrect)}
              </dd>
            </div>
          </dl>
        </div>
        {firstPassCorrectPct !== null ? (
          <div className="space-y-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-semibold text-muted">
              <span>{t("overview.firstPassSummary.firstPassAccuracy")}</span>
              <span className="font-extrabold tabular-nums text-ink">
                {firstPassCorrectPct}%{" "}
                {t("overview.firstPassSummary.firstPassWordsCount", {
                  correct: formatNumber(assessment.first_pass_correct),
                  total: formatNumber(firstPassTotal),
                })}
              </span>
            </div>
            <div
              aria-hidden="true"
              className="flex h-1.5 w-full overflow-hidden rounded-full bg-danger-surface"
            >
              <div
                className="h-full bg-primary"
                style={{ width: `${firstPassCorrectPct}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>

      <div
        className={cn(
          "flex min-w-0 flex-col justify-between p-3 sm:p-4",
          compact ? "gap-1.5 p-2.5 sm:p-2.5" : "gap-2",
        )}
      >
        <div>
          <h4 className="text-base font-extrabold text-primary">
            {t("overview.firstPassSummary.retrySectionTitle")}
          </h4>
          <dl className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {retryMetrics.map(({ label, value, valueClass }) => (
              <div
                className="flex flex-col justify-between rounded-control bg-canvas/70 px-2.5 py-1.5"
                key={label}
              >
                <dt className="text-sm font-semibold leading-snug text-muted">
                  {label}
                </dt>
                <dd
                  className={`mt-0.5 text-lg font-extrabold tabular-nums ${valueClass}`}
                >
                  {formatNumber(value)}
                </dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-control bg-canvas/70 px-2.5 py-1.5 text-sm">
          <span className="font-semibold text-muted">
            {t("overview.firstPassSummary.uncertainLabel")}
          </span>
          <span className="font-extrabold tabular-nums text-ink">
            {formatNumber(assessment.recognition_uncertain)}
          </span>
          {assessment.recognition_uncertain > 0 ? (
            <span className="text-xs text-muted">
              {t("overview.firstPassSummary.uncertainNote")}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );

  return (
    <section
      aria-label={t("overview.firstPassSummary.regionAria")}
      className={cn(
        "border border-border",
        embedded ? "rounded-control bg-canvas/55" : "rounded-card bg-white",
      )}
    >
      {collapsible ? (
        <details>
          <summary className="min-h-12 cursor-pointer px-4 py-3 text-lg font-extrabold text-ink">
            {t("overview.firstPassSummary.heading")}
          </summary>
          <p className="px-4 pb-2 text-base text-muted">
            {t("overview.firstPassSummary.subtitle")}
          </p>
          {coverageNote ? (
            <p className="px-4 pb-2 text-base text-muted">{coverageNote}</p>
          ) : null}
          {metrics}
        </details>
      ) : (
        <>
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 border-b border-border px-3",
              compact ? "py-2" : "px-4 py-3",
            )}
          >
            <div className="min-w-0 space-y-0.5">
              <h3 className="text-lg font-extrabold text-ink">
                {t("overview.firstPassSummary.heading")}
              </h3>
              {!compact ? (
                <p className="text-sm text-muted">
                  {t("overview.firstPassSummary.subtitle")}
                </p>
              ) : null}
            </div>
            {scopeLabel ? (
              <span className="rounded-control bg-canvas px-2 py-0.5 text-xs font-bold tabular-nums text-muted">
                {scopeLabel}
              </span>
            ) : null}
          </div>

          {metrics}
        </>
      )}
    </section>
  );
}

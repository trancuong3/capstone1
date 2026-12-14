"use client";

import { BookOpen, CheckCircle2, Clock3 } from "lucide-react";

import { ButtonLink } from "@/components/common/button";
import { ReadingAssessmentSummary } from "@/components/reports/reading-assessment-summary";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { MetricViewModelUI, ProgressReportDTO } from "@/types/reports";

// Automatic reports contain session totals and saved word assessments only.
export function AutomaticProgressSummary({
  report,
  metrics,
}: {
  readonly report: ProgressReportDTO;
  readonly metrics: readonly MetricViewModelUI[];
}) {
  const { formatDate, formatNumber } = useI18n();
  const t = useTranslations("reports");
  // Luôn trình bày số buổi và thời lượng đã lưu. Chỉ thêm tỷ lệ đúng lần đầu khi có ít nhất
  // một từ đã chấm chắc chắn.
  const assessment = report.assessment;
  const assessed = assessment
    ? assessment.first_pass_correct + assessment.first_pass_incorrect
    : 0;
  const totals = metrics
    .filter((metric) => metric.id === "sessions" || metric.id === "duration")
    .map((metric) => ({
      icon: metric.id === "sessions" ? BookOpen : Clock3,
      label: metric.label,
      value: metric.value,
    }));
  // Tính trên tổng số từ chấm được của các phiên trong kỳ. Một buổi ngắn không có trọng số bằng
  // cả một buổi đọc dài.
  if (assessment && assessed > 0) {
    totals.push({
      icon: CheckCircle2,
      label: t("overview.firstPassSummary.firstPassAccuracy"),
      value: `${formatNumber(Math.round((assessment.first_pass_correct / assessed) * 100))}%`,
    });
  }

  return (
    <section className="rounded-card border border-border bg-white p-4 sm:p-6">
      <h2 className="text-lg font-extrabold text-ink">
        {t("overview.periodBannerRange", {
          start: formatDate(report.period_start, {
            dateStyle: "short",
            timeZone: "UTC",
          }),
          end: formatDate(report.period_end, {
            dateStyle: "short",
            timeZone: "UTC",
          }),
        })}
      </h2>
      <dl className="mt-4 grid grid-cols-2 gap-3 sm:flex">
        {totals.map(({ icon: Icon, label, value }, index) => (
          <div
            key={label}
            className={`min-w-0 flex-1 rounded-2xl bg-sky/50 p-4 ${index === 2 ? "col-span-2 bg-success-surface" : ""}`}
          >
            <dt className="flex flex-wrap items-center gap-2 text-base font-bold text-ink">
              <Icon aria-hidden="true" className="size-5 text-primary" />
              {label}
            </dt>
            <dd className="mt-2 text-2xl font-extrabold leading-tight text-ink tabular-nums sm:text-3xl">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {assessment ? (
        <div className="mt-4">
          <ReadingAssessmentSummary
            assessment={assessment}
            collapsible
            embedded
            coverageNote={
              report.assessment_coverage &&
              report.assessment_coverage.assessed_sessions <
                report.assessment_coverage.total_sessions
                ? t("overview.assessmentCoverageNote", {
                    covered: report.assessment_coverage.assessed_sessions,
                    total: report.assessment_coverage.total_sessions,
                  })
                : undefined
            }
          />
        </div>
      ) : null}
      <ButtonLink
        className="mt-3 w-full text-base sm:w-auto"
        href={`/reports/difficult-words?childId=${encodeURIComponent(report.child_id)}`}
        variant="secondary"
      >
        {t("overview.openDifficultWordsAction")}
      </ButtonLink>
    </section>
  );
}

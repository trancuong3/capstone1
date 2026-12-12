"use client";

import { useEffect, useMemo, useState } from "react";

import { BookPageContent } from "@/components/reading/book-page-content";
import {
  hasSavedWordPassage,
  ReportLegend,
  SavedWordPassage,
} from "@/components/reports/report-passage";
import { Skeleton } from "@/components/common/skeleton";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import {
  getReadingPage,
  type ComparisonResult,
  type ReadingPage,
} from "@/lib/api/comparison-service";
import { buildReportWordMetrics } from "@/lib/utils/session-report-grouping";

type Props = {
  result: Pick<
    ComparisonResult,
    "alignment" | "summary" | "page_id" | "page_revision_id"
  > & {
    self_corrected_word_ids?: readonly string[];
    transcript?: string;
  };
  sessionId: string;
};

type Hesitation = {
  after_word: string;
  before_word: string;
  pause: number;
};

function isHesitation(value: unknown): value is Hesitation {
  if (typeof value !== "object" || value === null) return false;

  const item = value as Record<string, unknown>;

  return (
    typeof item.after_word === "string" &&
    typeof item.before_word === "string" &&
    typeof item.pause === "number"
  );
}

export function ReadingReport(props: Props) {
  const { sessionId, result } = props;
  return (
    <ReadingReportContent
      key={`${sessionId}:${result.page_id}:${result.page_revision_id}`}
      {...props}
    />
  );
}

function ReadingReportContent({ result, sessionId }: Props) {
  const { formatNumber } = useI18n();
  const t = useTranslations("reading");
  const tp = useTranslations("reports");
  const [page, setPage] = useState<ReadingPage | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function loadPage() {
      try {
        setPageError(null);
        const data = await getReadingPage(
          result.page_id,
          sessionId,
          result.page_revision_id,
        );
        if (!cancelled) {
          if (
            data.page_id !== result.page_id ||
            data.page_revision_id !== result.page_revision_id
          ) {
            setPageError(t("report.versionLoadError"));
            setPage(null);
            return;
          }
          setPage(data);
        }
      } catch {
        if (!cancelled) {
          setPageError(t("report.pageLoadError"));
        }
      }
    }

    void loadPage();

    return () => {
      cancelled = true;
    };
  }, [result.page_id, result.page_revision_id, sessionId, t]);

  const metrics = buildReportWordMetrics(result);
  const snapshot = result.summary.initial_assessment;
  const missingCount =
    metrics.find((metric) => metric.key === "missing")?.count ?? 0;
  const wrongCount =
    metrics.find((metric) => metric.key === "substitution")?.count ?? 0;
  const uncertainCount =
    snapshot?.filter((word) => word.status === "UNCERTAIN").length ?? 0;

  const repeatedWordCounts = (
    metrics.find((metric) => metric.key === "repeated")?.words ?? []
  ).reduce<Record<string, number>>((counts, word) => {
    counts[word] = (counts[word] ?? 0) + 1;
    return counts;
  }, {});
  const repeatedWords = Object.entries(repeatedWordCounts);
  const repeatedCount =
    metrics.find((metric) => metric.key === "repeated")?.count ?? 0;

  const hesitations = result.summary.hesitations.filter(isHesitation);
  const pauseWords =
    metrics
      .find((metric) => metric.key === "hesitation")
      ?.words.slice(hesitations.length) ?? [];
  const hesitationSeconds = result.summary.hesitation_seconds;
  const selfCorrectedWordIds = useMemo(
    () => new Set(result.self_corrected_word_ids ?? []),
    [result.self_corrected_word_ids],
  );

  return (
    <div className="space-y-3.5 rounded-card border border-border bg-white p-3.5 sm:p-4">
      <div className="grid min-w-0 grid-cols-1 gap-4">
        <div className="space-y-2.5">
          <div className="rounded-card border border-border bg-cream p-2.5 sm:p-3.5">
            {pageError && hasSavedWordPassage(result) ? (
              <SavedWordPassage result={result} />
            ) : pageError ? (
              <p className="rounded-control bg-white/80 p-3.5 text-base text-muted">
                {pageError}
              </p>
            ) : !page ? (
              <div
                aria-busy="true"
                aria-label={t("report.loadingAria")}
                className="space-y-2.5 p-2"
              >
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-28 rounded-control" />
              </div>
            ) : (
              <article
                className="relative flex min-h-[140px] w-full flex-col rounded-control bg-[#fffdfa] p-3 sm:min-h-[175px] sm:p-4"
                data-page-id={page.page_id}
                data-page-revision-id={page.page_revision_id}
              >
                <header className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-control bg-success-surface px-2 py-0.5 text-base font-bold text-success-ink">
                    <span className="size-1.5 rounded-full bg-success-ink" />
                    {t("report.verifiedContentTitle")}
                  </span>
                  <span className="text-lg font-extrabold tabular-nums text-ink">
                    {t("progress.pageLabel", {
                      page: formatNumber(page.page_number),
                    })}
                  </span>
                </header>

                <BookPageContent
                  comparisonResult={result}
                  page={page}
                  readOnly
                  selfCorrectedWordIds={selfCorrectedWordIds}
                />
              </article>
            )}
          </div>

          <ReportLegend result={result} metrics={metrics} />
        </div>

        <div className="space-y-3">
          {metrics.some((metric) => metric.count > 0) ? (
            <details className="rounded-2xl border border-border px-4">
              <summary className="min-h-12 cursor-pointer py-3 text-lg font-extrabold text-ink">
                {tp("sessions.readingReports.wordBreakdownTitle")}
              </summary>
              <dl className="grid grid-cols-2 gap-2 pb-3 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]">
                {metrics
                  .filter((metric) => metric.count > 0)
                  .map((metric) => (
                    <div
                      className="flex flex-col justify-between rounded-control border border-border bg-canvas/50 p-2.5"
                      key={metric.key}
                    >
                      <dt
                        className={`text-base font-bold leading-snug ${metric.accentClassName}`}
                      >
                        {metric.key === "correct"
                          ? t("report.correctLabel")
                          : metric.key === "substitution"
                            ? t("report.substitutionLabel")
                            : tp(
                                `sessions.readingReports.wordMetrics.${metric.key}`,
                              )}
                      </dt>
                      <dd className="mt-1 text-2xl font-extrabold tabular-nums text-ink">
                        {formatNumber(metric.count)}
                      </dd>
                    </div>
                  ))}
              </dl>
            </details>
          ) : null}

          {result.transcript?.trim() ? (
            <details className="rounded-2xl border border-border px-4">
              <summary className="min-h-12 cursor-pointer py-3 text-lg font-extrabold text-ink">
                {t("report.recordedTranscriptLabel")}
              </summary>
              <p
                className="viread-learning-content pb-4 text-xl font-semibold leading-relaxed break-words text-ink sm:text-2xl"
                dir="ltr"
                lang="vi"
              >
                {result.transcript.trim()}
              </p>
            </details>
          ) : null}
        </div>
      </div>

      {repeatedWords.length > 0 ||
      hesitations.length > 0 ||
      pauseWords.length > 0 ? (
        <div className="grid gap-4 border-t border-border pt-4 sm:grid-cols-2">
          {repeatedWords.length > 0 ? (
            <div className="space-y-1.5 text-base">
              <h3 className="font-extrabold text-ink">
                {t("report.repetitionsTitle", {
                  count: formatNumber(repeatedCount),
                })}
              </h3>
              <ul className="list-disc space-y-1 ps-5 text-muted">
                {repeatedWords.map(([word, count]) => (
                  <li key={word}>
                    <span
                      className="viread-learning-content font-bold text-ink"
                      dir="ltr"
                      lang="vi"
                    >
                      {word}
                    </span>{" "}
                    — {formatNumber(count)} {t("report.timesUnit")}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {hesitations.length > 0 || pauseWords.length > 0 ? (
            <div className="space-y-1.5 text-base">
              <h3 className="font-extrabold text-ink">
                {t("report.hesitationsTitle", {
                  count: formatNumber(hesitations.length + pauseWords.length),
                })}
              </h3>
              {hesitationSeconds != null ? (
                <p className="text-base font-semibold text-muted tabular-nums">
                  {t("report.totalPauseSummary", {
                    seconds: hesitationSeconds.toFixed(1),
                  })}
                </p>
              ) : null}
              <ul className="list-disc space-y-1 ps-5 text-muted">
                {pauseWords.map((word, i) => (
                  <li key={i}>{word}</li>
                ))}
                {hesitations.map((item, index) => (
                  <li key={`${item.after_word}-${item.before_word}-${index}`}>
                    <span
                      className="viread-learning-content"
                      dir="ltr"
                      lang="vi"
                    >
                      {item.after_word}
                    </span>{" "}
                    →{" "}
                    <span
                      className="viread-learning-content font-bold text-ink"
                      dir="ltr"
                      lang="vi"
                    >
                      {item.before_word}
                    </span>
                    :{" "}
                    {t("report.pauseDetail", {
                      seconds: item.pause.toFixed(1),
                    })}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      <p className="border-t border-border pt-3 text-lg font-bold text-ink">
        {uncertainCount > 0
          ? t("report.uncertainSummary")
          : missingCount === 0 && wrongCount === 0
            ? t("report.allCorrectSummary")
            : t("report.partialSummary")}
      </p>
    </div>
  );
}

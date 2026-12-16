"use client";

import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import {
  hasSavedWordPassage,
  ReportLegend,
  ReportPassage,
} from "@/components/reports/report-passage";
import { ReadingAssessmentSummary } from "@/components/reports/reading-assessment-summary";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import {
  deleteReadingReport,
  getReadingPage,
  getSessionReports,
  type ReadingPage,
  type SavedReadingReport,
} from "@/lib/api/comparison-service";
import { isServiceError } from "@/lib/api/service-error";
import { cn } from "@/lib/utils/cn";
import { REPORT_TIMEZONE } from "@/lib/utils/report-state";
import {
  buildReportWordMetrics,
  groupSessionReportsByPageRevision,
  isImmutableFirstPassReport,
  type ReportWordMetricKey,
  type SessionPageReportGroup,
} from "@/lib/utils/session-report-grouping";
import type { ReadingAssessmentMetricsDTO } from "@/types/reading";

type PageLoadEntry =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly page: ReadingPage }
  | { readonly status: "error" };

type ReportsState =
  | { readonly status: "loading" }
  | {
      readonly status: "empty";
      readonly assessment?: ReadingAssessmentMetricsDTO | null;
    }
  | {
      readonly status: "ready";
      readonly rawReports: readonly SavedReadingReport[];
      readonly totalFromServer: number;
      readonly assessment?: ReadingAssessmentMetricsDTO | null;
    }
  | { readonly status: "unavailable" }
  | { readonly status: "error" };

const COMPARISONS_PER_PAGE = 5;
const METRIC_WORDS_PAGE_SIZE = 24;

type PageSlot = number | "ellipsis-start" | "ellipsis-end";

function buildVisiblePageSlots(total: number, activeIndex: number): PageSlot[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx);
  }
  const safeActive = Math.min(Math.max(0, activeIndex), total - 1);
  if (safeActive <= 3) {
    return [0, 1, 2, 3, 4, "ellipsis-end", total - 1];
  }
  if (safeActive >= total - 4) {
    return [
      0,
      "ellipsis-start",
      total - 5,
      total - 4,
      total - 3,
      total - 2,
      total - 1,
    ];
  }
  return [
    0,
    "ellipsis-start",
    safeActive - 1,
    safeActive,
    safeActive + 1,
    "ellipsis-end",
    total - 1,
  ];
}

function ReportCard({
  group,
  activeReport,
  pageEntry,
  pageNumber,
  pageCount,
  selectedMetric,
  onSelectMetric,
  onSelectReport,
  onRequestDelete,
  deletingId,
  onPrevious,
  onNext,
  groups,
  pageCache,
  onSelectPageIndex,
  activeIndex,
  isMobile,
  collapseTranscript,
  showRegionalNotes,
}: {
  readonly group: SessionPageReportGroup;
  readonly activeReport: SavedReadingReport;
  readonly pageEntry: PageLoadEntry;
  readonly pageNumber: number;
  readonly pageCount: number;
  readonly selectedMetric: ReportWordMetricKey | null;
  readonly onSelectMetric: (key: ReportWordMetricKey) => void;
  readonly onSelectReport: (reportId: string) => void;
  readonly onRequestDelete?: (reportId: string) => void;
  readonly deletingId: string | null;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly groups: readonly SessionPageReportGroup[];
  readonly pageCache: ReadonlyMap<string, PageLoadEntry>;
  readonly onSelectPageIndex: (index: number) => void;
  readonly activeIndex: number;
  readonly isMobile: boolean;
  readonly collapseTranscript: boolean;
  readonly showRegionalNotes: boolean;
}) {
  const { formatDateTime } = useI18n();
  const t = useTranslations("reports");
  const [comparisonsPageState, setComparisonsPageState] = useState<{
    readonly key: string;
    readonly page: number;
  }>({ key: group.key, page: 1 });
  const metricScopeKey = `${activeReport.report_id}:${selectedMetric ?? ""}`;
  const [metricWordsPageState, setMetricWordsPageState] = useState<{
    readonly key: string;
    readonly page: number;
  }>({ key: metricScopeKey, page: 1 });
  const metrics = buildReportWordMetrics(activeReport);
  const activeMetric = metrics.find((metric) => metric.key === selectedMetric);
  const rawComparisonsPage =
    comparisonsPageState.key === group.key ? comparisonsPageState.page : 1;
  const totalComparisonPages = Math.max(
    1,
    Math.ceil(group.allReports.length / COMPARISONS_PER_PAGE),
  );
  const safeComparisonsPage = Math.min(
    Math.max(1, rawComparisonsPage),
    totalComparisonPages,
  );
  const comparisonsStart = (safeComparisonsPage - 1) * COMPARISONS_PER_PAGE;
  const visibleComparisons = group.allReports.slice(
    comparisonsStart,
    comparisonsStart + COMPARISONS_PER_PAGE,
  );
  const activeMetricWords = activeMetric?.words ?? [];
  const rawMetricWordsPage =
    metricWordsPageState.key === metricScopeKey ? metricWordsPageState.page : 1;
  const totalMetricWordPages = Math.max(
    1,
    Math.ceil(activeMetricWords.length / METRIC_WORDS_PAGE_SIZE),
  );
  const safeMetricWordsPage = Math.min(
    Math.max(1, rawMetricWordsPage),
    totalMetricWordPages,
  );
  const metricWordsStart = (safeMetricWordsPage - 1) * METRIC_WORDS_PAGE_SIZE;
  const visibleMetricWords = activeMetricWords.slice(
    metricWordsStart,
    metricWordsStart + METRIC_WORDS_PAGE_SIZE,
  );
  const visiblePageSlots = buildVisiblePageSlots(groups.length, activeIndex);
  const resolvedPage =
    pageEntry.status === "ready" ? pageEntry.page : undefined;
  const isPrimary = activeReport.report_id === group.primaryReport.report_id;
  const isImmutable = isImmutableFirstPassReport(activeReport);
  const formatReportDateTime = (isoValue: string): string =>
    formatDateTime(isoValue, {
      dateStyle: "short",
      timeStyle: "short",
      timeZone: REPORT_TIMEZONE,
    });
  const activeTranscript = activeReport.transcript.trim();
  const transcriptLabel = t("sessions.readingReports.recordedSpeechLabel");
  const transcript = activeTranscript ? (
    <p
      className="viread-learning-content mt-2 break-words text-xl font-semibold leading-relaxed text-ink sm:text-2xl"
      dir="ltr"
      lang="vi"
    >
      {activeTranscript}
    </p>
  ) : (
    <p className="mt-1 text-sm text-muted">
      {t("sessions.readingReports.notRecorded")}
    </p>
  );

  return (
    <article
      className="flex flex-col gap-3"
      data-active-report-id={activeReport.report_id}
      data-report-group={group.key}
    >
      <div className="flex flex-col justify-between gap-2 border-b border-border/80 pb-2 sm:flex-row sm:items-center">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xl font-extrabold text-ink sm:text-2xl">
              {resolvedPage
                ? t("sessions.readingReports.pageLabel", {
                    page: resolvedPage.page_number,
                  })
                : t("sessions.readingReports.readPageLabel", {
                    page: pageNumber,
                  })}
            </h3>
            <span className="rounded-control bg-canvas px-2 py-0.5 text-xs font-bold text-muted ring-1 ring-inset ring-border">
              {isImmutable
                ? t("sessions.readingReports.firstPassTag")
                : isPrimary
                  ? t("sessions.readingReports.primaryTag")
                  : t("sessions.readingReports.otherTag")}
            </span>
          </div>
          <p
            className={
              collapseTranscript
                ? "sr-only"
                : "mt-0.5 text-sm font-semibold text-muted tabular-nums"
            }
          >
            {t("sessions.readingReports.pageProgressMeta", {
              current: pageNumber,
              total: pageCount,
            })}
            {formatReportDateTime(activeReport.created_at)}
          </p>
        </div>

        {pageCount > 1 ? (
          <nav
            aria-label={t("sessions.readingReports.switchPageAria")}
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              aria-label={t("sessions.readingReports.prevReportAria")}
              className="inline-flex min-h-11 items-center justify-center gap-1 rounded-control border border-border bg-white px-3 text-base font-bold text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40"
              disabled={pageNumber <= 1}
              onClick={onPrevious}
              type="button"
            >
              <ChevronLeft
                aria-hidden="true"
                className="viread-rtl-flip size-4"
              />{" "}
              {t("sessions.readingReports.prevShort")}
            </button>
            <div className="flex flex-wrap items-center gap-1">
              {visiblePageSlots.map((slot) => {
                if (typeof slot !== "number") {
                  return (
                    <span
                      aria-hidden="true"
                      className="inline-flex h-9 min-w-7 items-center justify-center px-1 text-xs font-bold text-muted select-none"
                      key={slot}
                    >
                      …
                    </span>
                  );
                }
                const item = groups[slot];
                const cached = pageCache.get(item.key);
                const pageNum =
                  cached?.status === "ready"
                    ? cached.page.page_number
                    : slot + 1;
                const isSelected = slot === activeIndex;
                return (
                  <button
                    aria-current={isSelected ? "page" : undefined}
                    aria-label={t("sessions.readingReports.pageLabel", {
                      page: pageNum,
                    })}
                    className={cn(
                      "min-h-11 min-w-11 rounded-control px-2.5 text-xs font-bold tabular-nums transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:h-9 sm:min-h-9 sm:min-w-9",
                      isSelected
                        ? "bg-primary text-white"
                        : "border border-border bg-white text-ink hover:bg-canvas",
                    )}
                    key={item.key}
                    onClick={() => onSelectPageIndex(slot)}
                    type="button"
                  >
                    {pageNum}
                  </button>
                );
              })}
            </div>
            <button
              aria-label={t("sessions.readingReports.nextReportAria")}
              className="inline-flex min-h-11 items-center justify-center gap-1 rounded-control border border-border bg-white px-3 text-base font-bold text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40"
              disabled={pageNumber >= pageCount}
              onClick={onNext}
              type="button"
            >
              {t("sessions.readingReports.nextShort")}{" "}
              <ChevronRight
                aria-hidden="true"
                className="viread-rtl-flip size-4"
              />
            </button>
          </nav>
        ) : null}
      </div>

      <div
        className={cn(
          "grid min-w-0 items-start gap-4",
          !collapseTranscript &&
            "lg:grid-cols-[minmax(0,1.5fr)_minmax(280px,1fr)]",
        )}
      >
        <div className="flex flex-col gap-2">
          <div
            className={
              isMobile
                ? "rounded-2xl border border-border bg-cream p-2"
                : "rounded-card border border-border bg-cream p-2.5 sm:p-3.5"
            }
          >
            {pageEntry.status === "loading" ? (
              <div
                aria-busy="true"
                aria-label={t("sessions.readingReports.loadingPageAria")}
                className="space-y-2.5 p-2.5"
              >
                <Skeleton className="h-5 w-44" />
                <Skeleton className="h-28 rounded-control" />
              </div>
            ) : resolvedPage ? (
              <article
                className={
                  isMobile
                    ? "relative mx-auto flex min-h-[140px] w-full flex-col rounded-control bg-[#fffdfa] p-2.5"
                    : "relative mx-auto flex min-h-[140px] w-full flex-col rounded-control bg-[#fffdfa] p-3 sm:min-h-[170px] sm:p-4"
                }
                data-page-id={resolvedPage.page_id}
                data-page-revision-id={resolvedPage.page_revision_id}
              >
                <header className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-control bg-success-surface px-2 py-0.5 text-xs font-bold text-success-ink">
                    <span className="size-1.5 rounded-full bg-success-ink" />
                    {t("sessions.readingReports.verifiedPageTitle")}
                  </span>
                  <span className="text-xs font-bold tabular-nums text-muted">
                    {t("sessions.readingReports.pageLabel", {
                      page: resolvedPage.page_number,
                    })}
                  </span>
                </header>
                <ReportPassage
                  result={activeReport}
                  page={resolvedPage}
                  showRegionalNotes={showRegionalNotes}
                />
                {(activeReport.self_corrected_word_ids?.length ?? 0) > 0 ? (
                  <p className="mt-2.5 inline-flex items-center gap-1.5 self-start rounded-control border border-green-600/30 bg-green-100 px-2.5 py-0.5 text-xs font-bold text-green-900">
                    <span aria-hidden="true">↺</span>
                    {t("sessions.readingReports.selfCorrectedCount", {
                      count: activeReport.self_corrected_word_ids?.length ?? 0,
                    })}
                  </p>
                ) : null}
              </article>
            ) : hasSavedWordPassage(activeReport) ? (
              <ReportPassage result={activeReport} />
            ) : (
              <div className="flex min-h-24 items-center justify-center rounded-control bg-white/80 p-4 text-center text-base text-muted">
                {t("sessions.readingReports.pageMissingContentNote")}
              </div>
            )}
          </div>

          <ReportLegend result={activeReport} metrics={metrics} />
        </div>

        <div className="flex flex-col gap-3">
          {metrics.some((metric) => metric.count > 0) ? (
            <details
              key={activeReport.report_id}
              open={!collapseTranscript}
              className="rounded-2xl border border-border px-4"
            >
              <summary className="min-h-12 cursor-pointer py-3 text-lg font-extrabold text-ink">
                {t("sessions.readingReports.wordBreakdownTitle")}
              </summary>
              <div className="grid grid-cols-2 gap-2 pb-3">
                {metrics
                  .filter((metric) => metric.count > 0)
                  .map((metric) => {
                    const isSelected = selectedMetric === metric.key;
                    const metricLabel = t(
                      `sessions.readingReports.wordMetrics.${metric.key}`,
                    );
                    return (
                      <button
                        aria-expanded={isSelected}
                        className={cn(
                          "flex min-h-14 flex-col justify-between rounded-control border p-2.5 text-start transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
                          isSelected
                            ? "border-primary bg-sky"
                            : "border-border bg-white hover:bg-canvas",
                        )}
                        key={metric.key}
                        onClick={() => onSelectMetric(metric.key)}
                        type="button"
                      >
                        <span
                          className={`block text-base font-bold leading-snug ${metric.accentClassName}`}
                        >
                          {metricLabel}
                        </span>
                        <span className="mt-1 block text-2xl font-extrabold tabular-nums text-ink">
                          {metric.count}
                        </span>
                      </button>
                    );
                  })}
              </div>

              {activeMetric ? (
                <section
                  aria-live="polite"
                  className="rounded-control border border-primary/30 bg-cream p-3.5"
                >
                  <h4
                    className={`text-base font-extrabold ${activeMetric.accentClassName}`}
                  >
                    {t(
                      `sessions.readingReports.wordMetrics.${activeMetric.key}`,
                    )}{" "}
                    · {activeMetric.count}
                  </h4>
                  {activeMetric.words.length > 0 ? (
                    <>
                      <ul className="mt-2.5 flex flex-wrap gap-1.5">
                        {visibleMetricWords.map((word, index) => (
                          <li
                            className="viread-learning-content max-w-full rounded-control border border-border bg-white px-2.5 py-1 text-xl font-bold break-words text-ink"
                            dir="ltr"
                            key={`${word}-${metricWordsStart + index}`}
                            lang="vi"
                          >
                            {word}
                          </li>
                        ))}
                      </ul>
                      <PaginationBar
                        ariaLabel={t(
                          `sessions.readingReports.wordMetrics.${activeMetric.key}`,
                        )}
                        className="mt-2.5"
                        compact
                        onPageChange={(nextPage) =>
                          setMetricWordsPageState({
                            key: metricScopeKey,
                            page: nextPage,
                          })
                        }
                        page={safeMetricWordsPage}
                        pageSize={METRIC_WORDS_PAGE_SIZE}
                        total={activeMetricWords.length}
                      />
                    </>
                  ) : (
                    <p className="mt-1.5 text-sm text-muted">
                      {t("sessions.readingReports.noWordsInCategory")}
                    </p>
                  )}
                </section>
              ) : null}
            </details>
          ) : null}
          {collapseTranscript ? (
            <details
              key={`transcript-${activeReport.report_id}`}
              className="group rounded-2xl border border-border bg-white px-4 py-1"
            >
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-lg font-extrabold text-ink [&::-webkit-details-marker]:hidden">
                {transcriptLabel}
                <ChevronDown
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
                />
              </summary>
              <div className="pb-2">{transcript}</div>
            </details>
          ) : (
            <div className="rounded-control bg-canvas/70 p-3">
              <p className="text-sm font-bold text-muted">{transcriptLabel}</p>
              {transcript}
            </div>
          )}
        </div>
      </div>

      {group.additionalReports.length > 0 ? (
        <details className="group rounded-control border border-border bg-canvas/60 px-3 py-2">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-sm font-bold text-ink sm:min-h-9 [&::-webkit-details-marker]:hidden">
            <span>
              {t("sessions.readingReports.otherComparisonsTitle", {
                count: group.additionalReports.length,
              })}
            </span>
            <ChevronDown
              aria-hidden="true"
              className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
            />
          </summary>
          <ul className="mt-2 divide-y divide-border rounded-control border border-border bg-white">
            {visibleComparisons.map((entry, localIdx) => {
              const idx = comparisonsStart + localIdx;
              const selected = entry.report_id === activeReport.report_id;
              const entryImmutable = isImmutableFirstPassReport(entry);
              const entryTranscript = entry.transcript.trim();
              return (
                <li
                  className="flex flex-col justify-between gap-2.5 px-3.5 py-3 sm:flex-row sm:items-center"
                  key={entry.report_id}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-ink">
                        {entryImmutable
                          ? t("sessions.readingReports.firstPassSavedTitle")
                          : idx === 0
                            ? t(
                                "sessions.readingReports.primaryComparisonTitle",
                              )
                            : t(
                                "sessions.readingReports.additionalComparisonTitle",
                                { index: idx },
                              )}
                      </span>
                      <span className="text-xs text-muted tabular-nums">
                        {formatReportDateTime(entry.created_at)}
                      </span>
                      {selected ? (
                        <span className="rounded-control bg-sky px-2 py-0.5 text-xs font-bold text-primary-hover">
                          {t("sessions.readingReports.viewingBadge")}
                        </span>
                      ) : null}
                    </div>
                    {entryTranscript ? (
                      <p
                        className="viread-learning-content mt-1 line-clamp-2 break-words text-xs text-muted"
                        dir="ltr"
                        lang="vi"
                      >
                        {entryTranscript}
                      </p>
                    ) : (
                      <p className="mt-1 line-clamp-2 break-words text-xs text-muted">
                        {t("sessions.readingReports.noTranscript")}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {!selected ? (
                      <Button
                        className="min-h-11 px-3! py-0! text-base!"
                        fullWidth={false}
                        onClick={() => onSelectReport(entry.report_id)}
                        size="admin"
                        type="button"
                        variant="secondary"
                      >
                        {t("sessions.readingReports.viewThisPass")}
                      </Button>
                    ) : null}
                    {entryImmutable ? (
                      <span className="text-xs font-semibold text-muted">
                        {t("sessions.readingReports.retainedBadge")}
                      </span>
                    ) : onRequestDelete ? (
                      <Button
                        className="min-h-11 px-3! py-0! text-base!"
                        disabled={deletingId !== null}
                        fullWidth={false}
                        isLoading={deletingId === entry.report_id}
                        onClick={() => onRequestDelete(entry.report_id)}
                        size="admin"
                        type="button"
                        variant="destructive"
                      >
                        <Trash2 aria-hidden="true" className="size-3.5" />
                        {t("sessions.readingReports.deleteReportAction")}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
          <PaginationBar
            ariaLabel={t("sessions.readingReports.additionalPaginationAria")}
            className="mt-3"
            compact
            itemLabel={t("sessions.readingReports.additionalPaginationItem")}
            onPageChange={(nextPage) =>
              setComparisonsPageState({ key: group.key, page: nextPage })
            }
            page={safeComparisonsPage}
            pageSize={COMPARISONS_PER_PAGE}
            total={group.allReports.length}
          />
        </details>
      ) : null}
    </article>
  );
}

// Tải báo cáo của phiên và nhóm theo trang cùng bản sửa đã dùng để phụ huynh xem lại đúng lần đọc.
export function SessionReadingReports({
  sessionId,
  showAssessment = true,
  fallbackAssessment,
  allowDelete = true,
  collapseTranscript = false,
  showRegionalNotes = false,
}: {
  readonly sessionId: string;
  readonly showAssessment?: boolean;
  readonly fallbackAssessment?: ReadingAssessmentMetricsDTO | null;
  readonly allowDelete?: boolean;
  readonly collapseTranscript?: boolean;
  readonly showRegionalNotes?: boolean;
}) {
  const t = useTranslations("reports");
  const isMobile = useIsMobileViewport();
  const [requestKey, setRequestKey] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedReportIdByGroup, setSelectedReportIdByGroup] = useState<
    Readonly<Record<string, string>>
  >({});
  const [selectedMetric, setSelectedMetric] =
    useState<ReportWordMetricKey | null>(null);
  const [state, setState] = useState<ReportsState>({ status: "loading" });
  const [pageCache, setPageCache] = useState<
    ReadonlyMap<string, PageLoadEntry>
  >(() => new Map());
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const requestedPageKeysRef = useRef<Set<string>>(new Set());
  const loadGenerationRef = useRef(0);

  useEffect(() => {
    let active = true;
    const generation = ++loadGenerationRef.current;
    requestedPageKeysRef.current = new Set();

    async function load(): Promise<void> {
      setState({ status: "loading" });
      setSelectedIndex(0);
      setSelectedReportIdByGroup({});
      setSelectedMetric(null);
      setPageCache(new Map());
      setDeleteError(null);
      try {
        // Đối chiếu lượt tải sau khi nhận báo cáo để kết
        // quả của phiên cũ không thay danh sách đang mở.
        const result = await getSessionReports(sessionId);
        if (!active || loadGenerationRef.current !== generation) return;
        if (result.reports.length === 0) {
          setState({ status: "empty", assessment: result.assessment });
          return;
        }
        setState({
          status: "ready",
          assessment: result.assessment,
          rawReports: result.reports,
          totalFromServer: result.total,
        });
      } catch (error) {
        if (!active || loadGenerationRef.current !== generation) return;
        setState({
          status:
            isServiceError(error) &&
            (error.status === 501 || error.status === 503)
              ? "unavailable"
              : "error",
        });
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [requestKey, sessionId]);

  const groups = useMemo(
    () =>
      state.status === "ready"
        ? groupSessionReportsByPageRevision(state.rawReports)
        : [],
    [state],
  );

  const activeIndex =
    groups.length > 0 ? Math.min(selectedIndex, groups.length - 1) : 0;
  const activeGroup = groups[activeIndex] ?? null;

  // Lazy-load ONLY the currently active page revision on demand and cache it
  // for this session, avoiding eager N-page Promise.all bursts.
  useEffect(() => {
    if (!activeGroup) return;
    // Chỉ tải bản nội dung của trang đang xem. Nhớ cặp trang và phiên bản đã yêu cầu để
    // không gọi lại khi đổi qua lại giữa các lần đọc.
    const key = activeGroup.key;
    if (requestedPageKeysRef.current.has(key)) return;
    requestedPageKeysRef.current.add(key);

    const generation = loadGenerationRef.current;
    setPageCache((prev) => {
      if (prev.has(key)) return prev;
      const next = new Map(prev);
      next.set(key, { status: "loading" });
      return next;
    });

    void getReadingPage(
      activeGroup.pageId,
      sessionId,
      activeGroup.pageRevisionId,
    )
      .then((page) => {
        if (loadGenerationRef.current !== generation) return;
        // Kiểm tra lại hai mã trước khi lưu nội dung trang vào bộ
        // nhớ của phiên. Báo cáo cần khớp phiên bản tại thời điểm
        // bé đọc. So sánh cả mã trang và mã bản sửa để đoạn tô
        // màu không bị lệch khi sách được cập nhật sau buổi đọc.
        const revisionMatches =
          page.page_id === activeGroup.pageId &&
          page.page_revision_id === activeGroup.pageRevisionId;
        setPageCache((prev) => {
          const next = new Map(prev);
          next.set(
            key,
            revisionMatches ? { status: "ready", page } : { status: "error" },
          );
          return next;
        });
      })
      .catch(() => {
        if (loadGenerationRef.current !== generation) return;
        setPageCache((prev) => {
          const next = new Map(prev);
          next.set(key, { status: "error" });
          return next;
        });
      });
  }, [activeGroup, requestKey, sessionId]);

  // Xóa báo cáo đã được chọn sau xác nhận và đồng bộ lại các nhóm báo cáo đang hiển thị.
  async function confirmDeleteReport(): Promise<void> {
    if (!pendingDeleteId || deletingId) return;
    const targetId = pendingDeleteId;
    setDeletingId(targetId);
    setDeleteError(null);
    try {
      // Chỉ loại bản so sánh khỏi giao diện sau khi máy chủ cho
      // phép xóa. Khi không còn báo cáo nào, chuyển sang trạng
      // thái trống. Chờ máy chủ chấp nhận xóa rồi mới bỏ bản so
      // sánh khỏi nhóm. Bản chốt lần đầu được bảo vệ ở API.
      await deleteReadingReport(targetId);
      setState((current) => {
        if (current.status !== "ready") return current;
        const remaining = current.rawReports.filter(
          (item) => item.report_id !== targetId,
        );
        if (remaining.length === 0) {
          return { status: "empty", assessment: current.assessment };
        }
        return {
          ...current,
          rawReports: remaining,
          totalFromServer: Math.max(
            remaining.length,
            current.totalFromServer - 1,
          ),
        };
      });
      setPendingDeleteId(null);
    } catch (error) {
      setDeleteError(
        error instanceof Error
          ? error.message
          : t("sessions.readingReports.deleteFailedFallback"),
      );
      setPendingDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  }

  function selectMetric(key: ReportWordMetricKey): void {
    setSelectedMetric((current) => (current === key ? null : key));
  }

  const activePageEntry: PageLoadEntry = activeGroup
    ? (pageCache.get(activeGroup.key) ?? { status: "loading" })
    : { status: "loading" };

  const activeReport = activeGroup
    ? (activeGroup.allReports.find(
        (item) => item.report_id === selectedReportIdByGroup[activeGroup.key],
      ) ?? activeGroup.primaryReport)
    : null;

  const hasPartialWarning =
    state.status === "ready" &&
    (state.totalFromServer > state.rawReports.length ||
      (activePageEntry.status === "error" &&
        !(activeReport && hasSavedWordPassage(activeReport))));

  const assessment =
    (state.status === "empty" || state.status === "ready"
      ? state.assessment
      : null) ?? fallbackAssessment;

  // The completion screen already displays its own assessment in this case.
  if (state.status === "empty" && !showAssessment) return null;

  return (
    <section
      aria-labelledby="session-reading-reports-title"
      className={
        isMobile
          ? "flex flex-col gap-3 rounded-3xl border border-border bg-white p-3.5 shadow-2xs"
          : "flex flex-col gap-3 rounded-card border border-border bg-white p-3.5 sm:p-4"
      }
      data-testid="session-primary-reading-report"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          className="book-title text-2xl text-ink"
          id="session-reading-reports-title"
        >
          {t("sessions.readingReports.pageHeading")}
        </h2>
        {state.status !== "loading" &&
        (state.status !== "ready" ||
          !collapseTranscript ||
          hasPartialWarning) ? (
          <Button
            className="min-h-11 px-3! py-0! text-base!"
            fullWidth={false}
            onClick={() => setRequestKey((key) => key + 1)}
            size="admin"
            variant="quiet"
          >
            <RefreshCw aria-hidden="true" className="size-3.5" />
            {t("sessions.readingReports.retryLoadReport")}
          </Button>
        ) : null}
      </div>

      {deleteError ? (
        <StatusMessage
          title={t("sessions.readingReports.deleteErrorTitle")}
          tone="error"
        >
          {deleteError}
        </StatusMessage>
      ) : null}

      {state.status === "loading" ? (
        <div aria-busy="true" className="space-y-4">
          <Skeleton className="h-24 rounded-control" />
          <Skeleton className="h-56 rounded-control" />
        </div>
      ) : null}

      {state.status === "empty" && !assessment ? (
        <p className="rounded-control bg-canvas px-4 py-4 text-lg text-muted">
          {t("sessions.readingReports.noComparisonSaved")}
        </p>
      ) : null}

      {state.status === "unavailable" ? (
        <StatusMessage
          title={t("sessions.readingReports.unavailableTitle")}
          tone="info"
        >
          {t("sessions.readingReports.unavailableDesc")}
        </StatusMessage>
      ) : null}

      {state.status === "error" ? (
        <StatusMessage
          title={t("sessions.readingReports.loadErrorTitle")}
          tone="error"
        >
          {t("sessions.readingReports.loadErrorDesc")}
        </StatusMessage>
      ) : null}

      {state.status === "ready" && activeGroup && activeReport ? (
        <>
          {hasPartialWarning ? (
            <StatusMessage
              title={t("sessions.readingReports.partialTitle")}
              tone="warning"
            >
              {t("sessions.readingReports.partialDesc")}
            </StatusMessage>
          ) : null}

          <ReportCard
            activeIndex={activeIndex}
            activeReport={activeReport}
            collapseTranscript={collapseTranscript}
            showRegionalNotes={showRegionalNotes}
            deletingId={deletingId}
            group={activeGroup}
            groups={groups}
            isMobile={isMobile}
            onNext={() => {
              setSelectedIndex((index) =>
                Math.min(index + 1, groups.length - 1),
              );
              setSelectedMetric(null);
            }}
            onPrevious={() => {
              setSelectedIndex((index) => Math.max(index - 1, 0));
              setSelectedMetric(null);
            }}
            onRequestDelete={
              allowDelete
                ? (reportId) => {
                    setDeleteError(null);
                    setPendingDeleteId(reportId);
                  }
                : undefined
            }
            onSelectMetric={selectMetric}
            onSelectPageIndex={(index) => {
              setSelectedIndex(index);
              setSelectedMetric(null);
            }}
            onSelectReport={(reportId) => {
              setSelectedReportIdByGroup((prev) => ({
                ...prev,
                [activeGroup.key]: reportId,
              }));
              setSelectedMetric(null);
            }}
            pageCache={pageCache}
            pageCount={groups.length}
            pageEntry={activePageEntry}
            pageNumber={activeIndex + 1}
            selectedMetric={selectedMetric}
          />
        </>
      ) : null}

      {showAssessment && state.status !== "loading" ? (
        <ReadingAssessmentSummary
          assessment={assessment}
          embedded
          collapsible={state.status === "ready"}
        />
      ) : null}

      <Modal
        closeOnBackdropClick={deletingId === null}
        closeOnEscape={deletingId === null}
        footer={
          <div className="flex flex-col-reverse gap-2.5 sm:flex-row sm:justify-end sm:gap-3">
            <Button
              className="w-full sm:w-auto"
              disabled={deletingId !== null}
              onClick={() => setPendingDeleteId(null)}
              type="button"
              variant="secondary"
            >
              {t("sessions.readingReports.cancel")}
            </Button>
            <Button
              className="w-full sm:w-auto"
              disabled={deletingId !== null}
              isLoading={deletingId !== null}
              onClick={() => void confirmDeleteReport()}
              type="button"
              variant="destructive"
            >
              {t("sessions.readingReports.confirmDelete")}
            </Button>
          </div>
        }
        isOpen={pendingDeleteId !== null}
        onClose={() => {
          if (deletingId === null) setPendingDeleteId(null);
        }}
        role="alertdialog"
        showCloseButton={deletingId === null}
        title={t("sessions.readingReports.deleteModalTitle")}
        tone="paper"
      >
        <p className="text-body text-ink">
          {t("sessions.readingReports.deleteModalBody")}
        </p>
      </Modal>
    </section>
  );
}

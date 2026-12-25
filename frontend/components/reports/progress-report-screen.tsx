"use client";

import {
  ArrowRight,
  Award,
  ChevronDown,
  Printer,
  RefreshCw,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { FiveMinuteTrainCtaCard } from "@/components/adaptive/five-minute-train-cta-card";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { PaginationBar } from "@/components/common/pagination-bar";
import { SegmentedFilterBar } from "@/components/common/segmented-filter-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { EntertainmentLearningSummary } from "@/components/reports/entertainment-learning-summary";
import {
  MetricCard,
  type MetricCardDelta,
} from "@/components/reports/metric-card";
import { AutomaticProgressSummary } from "@/components/reports/automatic-progress-summary";
import { MobileProgressReport } from "@/components/reports/mobile-progress-report";
import { ProgressReportFilters } from "@/components/reports/progress-report-filters";
import { ReportAccountBoundary } from "@/components/reports/report-account-boundary";
import { ReadingAssessmentSummary } from "@/components/reports/reading-assessment-summary";
import { ReadingHubSubNav } from "@/components/reports/reading-hub-subnav";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useReportServices } from "@/hooks/use-report-services";
import { invalidateApiReadCacheByPrefix } from "@/lib/api/read-cache";
import { isServiceError } from "@/lib/api/service-error";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import {
  downloadMilestoneCertificatePng,
  triggerPrintA4Report,
} from "@/lib/reports/milestone-certificate-canvas";
import { formatPercent, mapReportMetrics } from "@/lib/utils/report-mappers";
import {
  parseProgressPeriod,
  progressHref,
} from "@/lib/utils/progress-report-state";
import { REPORT_TIMEZONE } from "@/lib/utils/report-state";
import type { ChildProfileDTO } from "@/types/child";
import type {
  DifficultWordPracticeStatus,
  ProgressPeriodOptionDTO,
  ProgressPeriodsDTO,
  ProgressReportDTO,
} from "@/types/reports";

const ChildProgressAssessmentCard = dynamic(
  () =>
    import("@/components/reports/child-progress-assessment").then(
      (mod) => mod.ChildProgressAssessmentCard,
    ),
  {
    loading: () => <Skeleton className="h-44 w-full rounded-card" />,
  },
);

const ProgressChart = dynamic(
  () =>
    import("@/components/reports/progress-chart").then(
      (mod) => mod.ProgressChart,
    ),
  {
    loading: () => <Skeleton className="h-44 w-full rounded-card" />,
  },
);

type TranslateFn = ReturnType<typeof useTranslations>;

type ReportFocus = "ALL" | "ASSESSMENT" | "SIGNALS" | "WORDS" | "ENTERTAINMENT";

interface Props {
  readonly requestedChildId?: string;
  readonly requestedPeriodStart?: string | string[];
  readonly requestedPeriodEnd?: string | string[];
}
type Loaded = {
  children: readonly ChildProfileDTO[];
  child: ChildProfileDTO;
  report: ProgressReportDTO | null;
  reportStatus: "ready" | "empty" | "unavailable" | "error";
  periods: ProgressPeriodsDTO;
  periodsError: boolean;
};
type State =
  | { status: "loading" | "no-children" | "not-found" | "error" }
  | ({ status: "loaded" } & Loaded);

const PRACTICE_STATUS_KEYS: Record<
  DifficultWordPracticeStatus,
  { readonly key: string; readonly className: string }
> = {
  NOT_PRACTICED: {
    key: "difficultWords:item.notPracticed",
    className: "bg-white text-muted",
  },
  IN_PROGRESS: {
    key: "difficultWords:item.inProgress",
    className: "bg-sky text-primary-hover",
  },
  NEEDS_MORE_PRACTICE: {
    key: "difficultWords:item.needsMorePractice",
    className: "bg-warning-surface text-warning",
  },
  COMPLETED: {
    key: "difficultWords:item.completed",
    className: "bg-success-surface text-success-ink",
  },
};

function formatDeltaNumber(value: number): string {
  const rounded = Number(value.toFixed(1));
  return `${rounded > 0 ? "+" : ""}${rounded}`;
}

function metricDeltaFor(
  report: ProgressReportDTO,
  metricId: string,
  t: TranslateFn,
): MetricCardDelta | null {
  // Chỉ hiển thị chênh lệch khi máy chủ có kỳ so sánh hợp lệ. Thiếu dữ liệu không đồng nghĩa
  // với không thay đổi.
  if (
    report.availability.comparison !== "available" ||
    !report.previous_period ||
    !report.trend_deltas
  ) {
    return null;
  }

  const deltas = report.trend_deltas;
  if (
    metricId === "sessions" &&
    typeof deltas.completed_sessions === "number"
  ) {
    const val = deltas.completed_sessions;
    return {
      label: t("overview.deltaSessions", { value: formatDeltaNumber(val) }),
      tone: val > 0 ? "positive" : val < 0 ? "negative" : "neutral",
    };
  }
  if (
    metricId === "duration" &&
    typeof deltas.reading_duration_ms === "number"
  ) {
    const minutes = deltas.reading_duration_ms / 60_000;
    return {
      label: t("overview.deltaMinutes", { value: formatDeltaNumber(minutes) }),
      tone: minutes > 0 ? "positive" : minutes < 0 ? "negative" : "neutral",
    };
  }
  if (
    metricId === "comprehension" &&
    typeof deltas.comprehension_accuracy === "number"
  ) {
    const val = deltas.comprehension_accuracy;
    return {
      label: t("overview.deltaPoints", { value: formatDeltaNumber(val) }),
      tone: val > 0 ? "positive" : val < 0 ? "negative" : "neutral",
    };
  }
  if (metricId === "omission" && typeof deltas.omission_rate === "number") {
    const val = deltas.omission_rate;
    // Lower omission rate is positive.
    return {
      label: t("overview.deltaPoints", { value: formatDeltaNumber(val) }),
      tone: val < 0 ? "positive" : val > 0 ? "negative" : "neutral",
    };
  }
  return null;
}

function clearProgressReads(childId: string) {
  invalidateApiReadCacheByPrefix(
    `/system/progress/${encodeURIComponent(childId)}`,
  );
}

// /periods và /sync trả danh sách rỗng hoặc null nếu chưa có dữ liệu.
// Với hai API này, 404 có nghĩa là hồ sơ không còn truy cập được.
function childAccessError(error: unknown) {
  return isServiceError(error) && [401, 403, 404].includes(error.status)
    ? error
    : null;
}

// Báo cáo theo kỳ có thể chưa tồn tại (404) dù vẫn được phép xem hồ sơ.
function checkReportAccess(childId: string, error: unknown) {
  if (isServiceError(error) && [401, 403].includes(error.status)) {
    clearProgressReads(childId);
    throw error;
  }
}

// Kỳ mới nhất được xếp theo ngày kết thúc, ngày bắt đầu rồi thời điểm tạo lại.
function isNewerPeriod(
  latest: ProgressPeriodOptionDTO,
  report: ProgressReportDTO,
) {
  if (latest.period_end !== report.period_end)
    return latest.period_end > report.period_end;
  if (latest.period_start !== report.period_start)
    return latest.period_start > report.period_start;
  return Date.parse(latest.generated_at) > Date.parse(report.generated_at);
}

// Đổi hồ sơ từ thanh điều hướng cũng phải bỏ dữ liệu cũ dù URL chưa đổi.
export function ProgressReportScreen(props: Props) {
  const appStore = useContext(AppStoreContext);
  const preferredChildId =
    props.requestedChildId ?? appStore?.selectedChildId ?? undefined;
  return (
    <ReportAccountBoundary>
      {(userId) => (
        <ProgressReportContent
          key={JSON.stringify([props, preferredChildId])}
          {...props}
          userId={userId}
          preferredChildId={preferredChildId}
        />
      )}
    </ReportAccountBoundary>
  );
}

// Tải các kỳ đã lưu và báo cáo của một hồ sơ. Giữ kết quả rỗng, dữ liệu chưa sẵn có và lỗi tải
// thành các trạng thái riêng.
function ProgressReportContent({
  userId,
  preferredChildId,
  requestedChildId,
  requestedPeriodStart,
  requestedPeriodEnd,
}: Props & {
  readonly preferredChildId?: string;
  readonly userId: string | null;
}) {
  const { formatDateTime } = useI18n();
  const t = useTranslations("reports");
  const isMobile = useIsMobileViewport();
  const tCommon = useTranslations("common");
  const tNav = useTranslations("navigation");
  const appStore = useContext(AppStoreContext);
  const readValidatedChildId = useEffectEvent(() => {
    const child = appStore?.validatedSelectedChild;
    return userId &&
      child?.parent_id === userId &&
      child.id === preferredChildId
      ? child.id
      : undefined;
  });
  const { childService, reportService } = useReportServices();
  const [state, setState] = useState<State>({ status: "loading" });
  const loadedChild = state.status === "loaded" ? state.child : null;
  useEffect(() => {
    if (loadedChild) {
      hydrateTeacherVoiceFromChildProfile(loadedChild);
    }
  }, [loadedChild]);
  const [retry, setRetry] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [difficultWordsPage, setDifficultWordsPage] = useState(1);
  const [showAllDifficultWords, setShowAllDifficultWords] = useState(false);
  const [focus, setFocus] = useState<ReportFocus>("ALL");
  const DIFFICULT_WORDS_PAGE_SIZE = 6;
  const paging = useRef<AbortController | null>(null);
  const selected = parseProgressPeriod(
    requestedPeriodStart,
    requestedPeriodEnd,
  );

  useEffect(() => {
    let active = true;
    if (
      parseProgressPeriod(requestedPeriodStart, requestedPeriodEnd) ===
      "invalid"
    )
      return;
    async function load() {
      setState({ status: "loading" });
      setLoadingMore(false);
      try {
        const window = parseProgressPeriod(
          requestedPeriodStart,
          requestedPeriodEnd,
        );
        if (window === "invalid") return;

        // Read independent data concurrently, but only synchronize a validated child.
        const requestedWindow = window ?? undefined;
        function loadReport(childId: string, period = requestedWindow) {
          return reportService.get(childId, period).then(
            (value) => ({ ok: true as const, value }),
            (failure: unknown) => ({ ok: false as const, failure }),
          );
        }
        // Tải danh sách kỳ và số liệu báo cáo độc lập. Chờ xác minh hồ sơ trước khi cho
        // phép thao tác ghi đồng bộ.
        function loadProgress(childId: string) {
          if (retry > 0) clearProgressReads(childId);
          return {
            periods: reportService.listPeriods(childId).catch(childAccessError),
            report: loadReport(childId),
          };
        }

        const childrenRequest = childService.list();
        // The ordinary navigation link has no childId query. Reuse only a
        // selection already validated for this account to overlap the read
        // requests; the fresh child list still gates presentation and sync.
        const knownChildId = requestedChildId ?? readValidatedChildId();
        const prefetched = knownChildId ? loadProgress(knownChildId) : null;
        const children = await childrenRequest;
        if (!active) return;
        if (userId && children.some((entry) => entry.parent_id !== userId)) {
          setState({ status: "not-found" });
          return;
        }
        if (!children.length) {
          setState({ status: "no-children" });
          return;
        }
        const matched = children.find((item) => item.id === preferredChildId);
        const child =
          matched ??
          (requestedChildId
            ? await childService.get(requestedChildId)
            : children[0]);
        if (!active) return;
        if (
          (requestedChildId && child.id !== requestedChildId) ||
          !children.some((item) => item.id === child.id)
        ) {
          setState({ status: "not-found" });
          return;
        }

        const requests =
          child.id === knownChildId && prefetched
            ? prefetched
            : loadProgress(child.id);
        const periods = await requests.periods;
        if (!active) return;
        if (isServiceError(periods)) {
          clearProgressReads(child.id);
          throw periods;
        }
        let report: ProgressReportDTO | null = null;
        let reportStatus: Loaded["reportStatus"] = "empty";
        let periodsValue: ProgressPeriodsDTO = periods ?? {
          items: [],
          next_cursor: null,
        };
        // Chỉ tính lại khi đang xem kỳ mới nhất và máy chủ báo thiếu dữ liệu. Mở một kỳ cụ
        // thể phải giữ nguyên khoảng ngày đó.
        if (!window && periods?.needs_sync) {
          try {
            report = await reportService.syncLatest(child.id);
          } catch (error) {
            if (childAccessError(error)) {
              clearProgressReads(child.id);
              throw error;
            }
            // Giữ bản đã lưu trong lúc lỗi tạm thời và cho phép thử lại.
            reportStatus = "error";
          }
          if (!active) return;
          // Đưa kỳ vừa đồng bộ lên đầu và loại mục cùng
          // khoảng ngày để bộ lọc không hiển thị hai lần.
          if (report) {
            const { id, child_id, period_start, period_end, generated_at } =
              report;
            periodsValue = {
              ...periods,
              needs_sync: false,
              items: [
                { id, child_id, period_start, period_end, generated_at },
                ...periods.items.filter(
                  (item) =>
                    item.period_start !== period_start ||
                    item.period_end !== period_end,
                ),
              ],
            };
            reportStatus = "ready";
          } else {
            // Khi đồng bộ không trả được bản mới, thử giữ bản đã tải và vẫn phân biệt lỗi làm
            // mới với kỳ chưa có dữ liệu.
            const previous = await requests.report;
            if (previous.ok) {
              report = previous.value;
              if (reportStatus !== "error") reportStatus = "ready";
            } else {
              checkReportAccess(child.id, previous.failure);
              reportStatus = "error";
            }
          }
        } else {
          let outcome = await requests.report;
          const latest = periods?.items[0];
          if (!active) return;
          // A simultaneous GET can return a 404 or a valid snapshot from before the last save.
          // Hai yêu cầu đọc có thể hoàn thành ở hai phía của một lần lưu. Khi danh sách kỳ
          // mới hơn, tải lại báo cáo theo đúng hai mốc ngày.
          if (
            !window &&
            latest &&
            (outcome.ok
              ? isNewerPeriod(latest, outcome.value)
              : isServiceError(outcome.failure) &&
                outcome.failure.status === 404)
          ) {
            const latestWindow = parseProgressPeriod(
              latest.period_start,
              latest.period_end,
            );
            if (latestWindow && latestWindow !== "invalid") {
              clearProgressReads(child.id);
              if (outcome.ok) report = outcome.value;
              outcome = await loadReport(child.id, latestWindow);
            }
          }
          if (outcome.ok) {
            report = outcome.value;
            reportStatus =
              !window && latest && isNewerPeriod(latest, report)
                ? "error"
                : "ready";
          } else {
            const error = outcome.failure;
            checkReportAccess(child.id, error);
            // Kỳ chỉ định chưa có bản lưu có thể hiện trạng thái trống. Nếu danh sách nói đã có
            // kỳ mới mà đọc không ra, cần cho thử lại.
            reportStatus =
              isServiceError(error) && error.status === 404
                ? window || (periods && !latest)
                  ? "empty"
                  : "error"
                : isServiceError(error) &&
                    (error.status === 501 || error.status === 503)
                  ? "unavailable"
                  : "error";
          }
        }
        if (!active) return;
        setState({
          status: "loaded",
          children,
          child,
          report,
          reportStatus,
          periods: periodsValue,
          periodsError: periods === null,
        });
      } catch (error) {
        if (active)
          setState({
            status:
              isServiceError(error) && error.status === 404
                ? "not-found"
                : "error",
          });
      }
    }
    void load();
    return () => {
      active = false;
      paging.current?.abort();
      paging.current = null;
    };
  }, [
    childService,
    preferredChildId,
    reportService,
    requestedChildId,
    requestedPeriodStart,
    requestedPeriodEnd,
    retry,
    userId,
  ]);

  // Nạp trang kỳ tiếp theo theo con trỏ và khóa thao tác đến khi yêu cầu hiện tại hoàn tất.
  async function loadMore() {
    if (
      state.status !== "loaded" ||
      !state.periods.next_cursor ||
      paging.current
    )
      return;
    const { child, periods } = state;
    const request = new AbortController();
    paging.current = request;
    setLoadingMore(true);
    try {
      const page = await reportService.listPeriods(child.id, {
        cursor: periods.next_cursor ?? undefined,
        signal: request.signal,
      });
      if (!request.signal.aborted)
        setState((current) => {
          if (current.status !== "loaded") return current;
          // Loại kỳ trùng theo hai mốc ngày khi nối danh sách. Một lần đồng bộ có thể đẩy
          // kỳ đã xem sang trang kế tiếp.
          const keys = new Set(
            current.periods.items.map(
              (item) => `${item.period_start}/${item.period_end}`,
            ),
          );
          return {
            ...current,
            periodsError: false,
            periods: {
              items: [
                ...current.periods.items,
                ...page.items.filter(
                  (item) =>
                    !keys.has(`${item.period_start}/${item.period_end}`),
                ),
              ],
              next_cursor: page.next_cursor,
            },
          };
        });
    } catch (error) {
      if (request.signal.aborted) return;
      const denied = childAccessError(error);
      if (denied) {
        clearProgressReads(child.id);
        setState({ status: denied.status === 404 ? "not-found" : "error" });
      } else {
        setState((current) =>
          current.status === "loaded"
            ? { ...current, periodsError: true }
            : current,
        );
      }
    } finally {
      if (paging.current === request) {
        paging.current = null;
        setLoadingMore(false);
      }
    }
  }

  const retryButton = (
    <Button
      className="sm:w-auto sm:self-start"
      variant="secondary"
      onClick={() => setRetry((value) => value + 1)}
    >
      <RefreshCw aria-hidden="true" className="size-4" />
      {t("overview.retry")}
    </Button>
  );

  if (selected === "invalid")
    return (
      <section className="mx-auto flex max-w-[1120px] flex-col gap-4">
        <StatusMessage title={t("overview.invalidPeriodTitle")} tone="error">
          {t("overview.invalidPeriodDesc")}
        </StatusMessage>
        <ButtonLink
          className="sm:w-auto sm:self-start"
          href={requestedChildId ? progressHref(requestedChildId) : "/reports"}
        >
          {t("overview.viewLatestReport")}
        </ButtonLink>
      </section>
    );

  if (state.status === "loading")
    return (
      <section
        aria-busy="true"
        aria-label={t("overview.loadingAria")}
        className="mx-auto flex w-full max-w-[1120px] flex-col gap-3"
      >
        <Skeleton className="h-14 rounded-card" />
        <Skeleton className="h-10 rounded-card" />
        <Skeleton className="h-28 rounded-card" />
        <Skeleton className="h-56 rounded-card" />
        <div className="grid gap-2.5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <Skeleton className="h-44 rounded-card" />
          <Skeleton className="h-44 rounded-card" />
        </div>
      </section>
    );

  if (state.status === "no-children")
    return (
      <EmptyState
        headingLevel={1}
        title={t("overview.noChildTitle")}
        description={t("overview.noChildDescription")}
        action={
          <ButtonLink href="/children/new">
            {t("overview.createChildAction")}
          </ButtonLink>
        }
      />
    );

  if (state.status !== "loaded")
    return (
      <section className="mx-auto flex max-w-[1120px] flex-col gap-4">
        <StatusMessage
          title={
            state.status === "not-found"
              ? t("overview.notFoundTitle")
              : t("overview.loadErrorTitle")
          }
          tone="error"
        >
          {state.status === "not-found"
            ? t("overview.notFoundDescription")
            : t("overview.loadErrorDescription")}
        </StatusMessage>
        {retryButton}
      </section>
    );

  const { child, children, report, periods } = state;
  // A certificate is a factual record of a completed reading session, not
  // a reward invented from an empty, unavailable or different child's report.
  const certificateReport =
    state.reportStatus === "ready" &&
    report?.child_id === child.id &&
    (!selected ||
      (report.period_start === selected.period_start &&
        report.period_end === selected.period_end)) &&
    report.availability.metrics === "available" &&
    report.data_status !== "unsupported" &&
    typeof report.completed_sessions === "number" &&
    Number.isInteger(report.completed_sessions) &&
    report.completed_sessions > 0
      ? report
      : null;
  const allDifficultWords = report?.difficult_words ?? [];
  const totalDifficultWordPages = Math.max(
    1,
    Math.ceil(allDifficultWords.length / DIFFICULT_WORDS_PAGE_SIZE),
  );
  const safeDifficultWordsPage = Math.min(
    Math.max(1, difficultWordsPage),
    totalDifficultWordPages,
  );
  const difficultWordsStart =
    (safeDifficultWordsPage - 1) * DIFFICULT_WORDS_PAGE_SIZE;
  const visibleDifficultWords = allDifficultWords.slice(
    difficultWordsStart,
    difficultWordsStart + DIFFICULT_WORDS_PAGE_SIZE,
  );
  const mobileVisibleDifficultWords = showAllDifficultWords
    ? allDifficultWords
    : allDifficultWords.slice(0, 8);
  const localizedMetrics = report
    ? mapReportMetrics(report).map((metric) => {
        if (metric.id === "sessions") {
          return {
            ...metric,
            label: t("overview.metrics.sessions"),
            value:
              report.completed_sessions === null
                ? t("overview.chart.noData")
                : t("overview.metricCards.sessionsValue", {
                    count: report.completed_sessions,
                  }),
            hint: "",
          };
        }
        if (metric.id === "duration") {
          const durationValue = (() => {
            const ms = report.reading_duration_ms;
            if (ms === null) return t("overview.chart.noData");
            const totalSeconds = Math.max(0, Math.floor(ms / 1000));
            if (totalSeconds < 60) {
              return t("sessions.durationSeconds", { seconds: totalSeconds });
            }
            const mins = Math.floor(totalSeconds / 60);
            const secs = totalSeconds % 60;
            return secs === 0
              ? t("sessions.durationMinutes", { minutes: mins })
              : t("sessions.durationMinutesSeconds", {
                  minutes: mins,
                  seconds: secs,
                });
          })();
          return {
            ...metric,
            label: t("overview.metrics.reading_minutes"),
            value: durationValue,
            hint: "",
          };
        }
        if (metric.id === "comprehension") {
          return {
            ...metric,
            label: t("overview.metricCards.comprehensionLabel"),
            value:
              report.comprehension_accuracy === null
                ? t("overview.notEnoughData")
                : formatPercent(report.comprehension_accuracy),
            hint: t("overview.metricCards.comprehensionHint"),
          };
        }
        if (metric.id === "omission") {
          return {
            ...metric,
            label: t("overview.metricCards.omissionLabel"),
            value:
              report.omission_rate === null
                ? t("overview.notEnoughData")
                : formatPercent(report.omission_rate),
            hint:
              report.omission_count === null
                ? t("overview.metricCards.omissionNoDataHint")
                : t("overview.metricCards.omissionCountHint", {
                    count: report.omission_count,
                  }),
          };
        }
        return metric;
      })
    : [];

  const focusOptions = [
    {
      value: "ALL" as const,
      label: tCommon("taskCenter.filters.all"),
    },
    {
      value: "ASSESSMENT" as const,
      label: t("overview.focusAssessment"),
    },
    {
      value: "SIGNALS" as const,
      label: t("overview.focusSignals"),
    },
    {
      value: "WORDS" as const,
      label: tNav("parent.difficultWords"),
      count: report?.difficult_words ? allDifficultWords.length : undefined,
    },
    {
      value: "ENTERTAINMENT" as const,
      label: t("overview.focusEntertainment"),
    },
  ] as const;

  const showSignals = Boolean(
    report && !report.automatic && (focus === "ALL" || focus === "SIGNALS"),
  );
  const showAssessment = focus === "ALL" || focus === "ASSESSMENT";
  const showWords = Boolean(
    report && !report.automatic && (focus === "ALL" || focus === "WORDS"),
  );
  const showEntertainment = focus === "ALL" || focus === "ENTERTAINMENT";

  const legacySection = report?.legacy ? (
    <section className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-cream/70 px-3 py-2">
      <h2 className="text-xs font-extrabold text-ink sm:text-sm">
        {t("overview.legacyMetricsTitle")}
      </h2>
      <dl className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {report.legacy.total_books !== null ? (
          <div className="flex items-baseline gap-1.5">
            <dt className="font-semibold text-muted">
              {t("overview.legacyTotalBooks")}
            </dt>
            <dd className="font-extrabold tabular-nums text-ink">
              {report.legacy.total_books}
            </dd>
          </div>
        ) : null}
        {report.legacy.avg_fluency !== null ? (
          <div className="flex items-baseline gap-1.5">
            <dt className="font-semibold text-muted">
              {t("overview.legacyAvgFluency")}
            </dt>
            <dd className="font-extrabold tabular-nums text-ink">
              {report.legacy.avg_fluency}
            </dd>
          </div>
        ) : null}
      </dl>
    </section>
  ) : null;

  const signalsSection = report ? (
    report.assessment ? (
      <div className="grid gap-2.5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-stretch">
        <div className="flex min-w-0 flex-col gap-2.5">
          <ProgressChart className="flex-1" report={report} />
          {legacySection}
        </div>
        <ReadingAssessmentSummary
          assessment={report.assessment}
          compact
          scopeLabel={`${report.period_start} → ${report.period_end}`}
        />
      </div>
    ) : (
      <div className="flex w-full min-w-0 flex-col gap-2.5 self-start">
        <ProgressChart horizontal report={report} />
        {legacySection}
      </div>
    )
  ) : null;

  return (
    <section
      data-print-report="progress"
      className={
        isMobile
          ? "viread-print-sheet flex w-full flex-col gap-4 pb-2"
          : "viread-print-sheet mx-auto flex w-full max-w-[1120px] flex-col gap-2.5 pb-2"
      }
    >
      <div className="hidden border-b-2 border-primary pb-3 print:flex print:items-center print:justify-between">
        <div>
          <p className="text-xs font-extrabold uppercase tracking-wider text-primary">
            ViRead · {t("printCertificate.brandTagline")}
          </p>
          <p className="text-2xl font-extrabold text-ink">
            {t("overview.childTitle", { alias: child.alias })} (Lớp{" "}
            {child.grade})
          </p>
        </div>
        <p className="text-xs font-semibold text-muted">
          {new Intl.DateTimeFormat("vi-VN").format(new Date())}
        </p>
      </div>

      {isMobile ? (
        <>
          <MobileProgressReport
            child={child}
            childrenProfiles={children}
            loadingMore={loadingMore}
            metricItems={
              report
                ? localizedMetrics.map((metric) => ({
                    metric,
                    delta: metricDeltaFor(report, metric.id, t),
                  }))
                : []
            }
            onLoadMore={() => void loadMore()}
            onToggleAllDifficultWords={() =>
              setShowAllDifficultWords((current) => !current)
            }
            periods={periods}
            periodsError={state.periodsError}
            practiceStatusStyles={PRACTICE_STATUS_KEYS}
            report={report}
            reportStatus={state.reportStatus}
            retryButton={retryButton}
            selectedPeriod={selected}
            showAllDifficultWords={showAllDifficultWords}
            visibleDifficultWords={mobileVisibleDifficultWords}
          />
          <FiveMinuteTrainCtaCard
            childAlias={child.alias}
            childId={child.id}
            compact
            focusWords={allDifficultWords
              .slice(0, 3)
              .map((w) => w.display_text)}
            sourceSurface="reports"
          />
        </>
      ) : (
        <>
          <header className="viread-no-print flex flex-col gap-2 border-b border-border pb-2.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
              <h1 className="book-title text-heading text-ink">
                {t("overview.childTitle", { alias: child.alias })}
              </h1>
              <ReadingHubSubNav active="reports" childId={child.id} />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="viread-no-print flex flex-wrap items-center gap-2">
                <Button
                  className="w-auto"
                  data-testid="print-progress-report-btn"
                  fullWidth={false}
                  onClick={() => triggerPrintA4Report()}
                  size="compact"
                  type="button"
                  variant="secondary"
                >
                  <Printer aria-hidden="true" className="size-4" />
                  {t("printCertificate.printA4Action")}
                </Button>
                <Button
                  className="w-auto"
                  data-testid="download-progress-certificate-btn"
                  disabled={!certificateReport}
                  aria-describedby={
                    certificateReport
                      ? undefined
                      : "progress-certificate-unavailable"
                  }
                  fullWidth={false}
                  onClick={() => {
                    // Keep the same eligibility guard inside the export action.
                    const reportData = certificateReport;
                    if (!reportData || !reportData.completed_sessions) return;
                    const sessionsCount = reportData.completed_sessions;
                    const correct = reportData.assessment?.first_pass_correct;
                    const incorrect =
                      reportData.assessment?.first_pass_incorrect;
                    const wordsScored =
                      typeof correct === "number" &&
                      Number.isInteger(correct) &&
                      correct >= 0 &&
                      typeof incorrect === "number" &&
                      Number.isInteger(incorrect) &&
                      incorrect >= 0
                        ? correct + incorrect
                        : 0;
                    const accuracyText =
                      wordsScored > 0 && typeof correct === "number"
                        ? `${Math.round((correct / wordsScored) * 100)}%`
                        : "—";
                    void downloadMilestoneCertificatePng({
                      brandLabel: "VIREAD · HỘ CHIẾU ĐỌC SÁCH",
                      heading: t("printCertificate.certificateHeading"),
                      subtitle: t(
                        "printCertificate.progressCertificateSubtitle",
                      ),
                      awardedToLabel: t("printCertificate.awardedTo"),
                      childName: child.alias,
                      gradeLabel: `Lớp ${child.grade}`,
                      achievementLine: t(
                        "printCertificate.progressAchievement",
                        {
                          alias: child.alias,
                          sessions: sessionsCount,
                          start: reportData.period_start,
                          end: reportData.period_end,
                        },
                      ),
                      statsLine: t("printCertificate.progressStatsLine", {
                        sessions: sessionsCount,
                        words: wordsScored > 0 ? wordsScored : "—",
                        accuracy: accuracyText,
                      }),
                      issuedDateLabel: t("printCertificate.issuedOn", {
                        date: new Intl.DateTimeFormat("vi-VN").format(
                          new Date(),
                        ),
                      }),
                      encouragementFooter: t(
                        "printCertificate.encouragementFooter",
                      ),
                      fileNameSlug: child.alias,
                    });
                  }}
                  size="compact"
                  type="button"
                  variant="secondary"
                >
                  <Award aria-hidden="true" className="size-4" />
                  {t("printCertificate.downloadCertificateAction")}
                </Button>
                {!certificateReport ? (
                  <p
                    className="basis-full text-xs text-muted"
                    id="progress-certificate-unavailable"
                  >
                    {t("printCertificate.certificateUnavailableHint")}
                  </p>
                ) : null}
              </div>

              <ProgressReportFilters
                childrenProfiles={children}
                childId={child.id}
                hasMore={periods.next_cursor !== null}
                loadingMore={loadingMore}
                onLoadMore={() => void loadMore()}
                periods={periods.items}
                selectedPeriod={selected}
              />
            </div>
          </header>

          <FiveMinuteTrainCtaCard
            childAlias={child.alias}
            childId={child.id}
            compact
            focusWords={allDifficultWords
              .slice(0, 3)
              .map((w) => w.display_text)}
            sourceSurface="reports"
          />

          {state.periodsError && state.reportStatus !== "error" ? (
            <StatusMessage
              title={t("overview.periodListErrorTitle")}
              tone="error"
            >
              {t("overview.periodListErrorDesc")}
            </StatusMessage>
          ) : null}

          {state.reportStatus === "empty" ? (
            <EmptyState
              description={t("overview.noReportDescription")}
              title={
                selected
                  ? t("overview.noPeriodReportTitle")
                  : t("overview.noSavedReportTitle")
              }
            />
          ) : null}

          {state.reportStatus === "unavailable" ? (
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-extrabold text-ink sm:text-lg">
                {t("overview.pendingReportTitle")}
              </h2>
              <StatusMessage>{t("overview.pendingReportDesc")}</StatusMessage>
            </section>
          ) : null}

          {state.reportStatus === "error" ? (
            <StatusMessage title={t("overview.loadErrorTitle")} tone="error">
              {t("overview.loadErrorDescription")}
            </StatusMessage>
          ) : null}

          {state.periodsError ||
          state.reportStatus === "error" ||
          state.reportStatus === "unavailable"
            ? retryButton
            : null}

          {report?.automatic ? (
            <AutomaticProgressSummary
              report={report}
              metrics={localizedMetrics}
            />
          ) : report ? (
            <div className="flex flex-col gap-1.5 lg:flex-row lg:items-center lg:justify-between">
              <SegmentedFilterBar
                className="viread-no-print"
                ariaLabel={t("overview.focusAria")}
                onChange={setFocus}
                options={focusOptions}
                value={focus}
              />
              <p className="text-xs leading-snug text-muted tabular-nums lg:text-end">
                <span className="font-bold text-ink">
                  {t("overview.periodBannerRange", {
                    start: report.period_start,
                    end: report.period_end,
                  })}
                </span>
                {" · "}
                <span>
                  {t("overview.periodGeneratedAt", {
                    dateTime: formatDateTime(report.generated_at, {
                      dateStyle: "short",
                      timeStyle: "short",
                      timeZone: REPORT_TIMEZONE,
                    }),
                  })}
                </span>
              </p>
            </div>
          ) : null}

          {report && !report.automatic && report.data_status !== "complete" ? (
            <StatusMessage
              title={
                report.data_status === "unsupported"
                  ? t("overview.unsupportedFormatTitle")
                  : t("overview.partialDataTitle")
              }
            >
              {t("overview.partialDataDesc")}
            </StatusMessage>
          ) : null}

          {!report?.automatic &&
          report?.assessment_coverage &&
          report.assessment_coverage.assessed_sessions <
            report.assessment_coverage.total_sessions ? (
            <StatusMessage tone="info">
              {t("overview.assessmentCoverageNote", {
                covered: report.assessment_coverage.assessed_sessions,
                total: report.assessment_coverage.total_sessions,
              })}
            </StatusMessage>
          ) : null}

          {report && showSignals ? (
            <div className="overflow-hidden rounded-card border border-border bg-white">
              <div className="report-metrics grid grid-cols-2 lg:grid-cols-4">
                {localizedMetrics.map((metric, index) => (
                  <div
                    className={[
                      "min-w-0 border-border",
                      index % 2 === 0 ? "border-e" : "",
                      index >= 2 ? "border-t lg:border-t-0" : "",
                      index < 3 ? "lg:border-e" : "lg:border-e-0",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    key={metric.id}
                  >
                    <MetricCard
                      delta={metricDeltaFor(report, metric.id, t)}
                      metric={metric}
                    />
                  </div>
                ))}
              </div>

              <section
                aria-labelledby="comparison-title"
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border bg-canvas/55 px-3 py-1.5 text-xs"
              >
                <h2
                  className="shrink-0 text-xs font-extrabold text-ink"
                  id="comparison-title"
                >
                  {t("overview.comparisonTitle")}
                </h2>
                {report.availability.comparison === "available" &&
                report.previous_period &&
                report.trend_deltas ? (
                  <p className="text-muted">
                    {t("overview.comparisonSubtitle")}
                  </p>
                ) : (
                  <p className="text-xs text-muted">
                    <span className="font-bold text-ink">
                      {t("overview.comparisonUnavailableTitle")}
                    </span>
                    {" · "}
                    <span>{t("overview.comparisonUnavailableDesc")}</span>
                  </p>
                )}
              </section>
            </div>
          ) : null}
        </>
      )}

      {report?.automatic ? (
        <details className="rounded-card border border-border bg-white px-4 py-2">
          <summary className="cursor-pointer py-2 text-lg font-extrabold text-ink">
            {t("overview.focusAssessment")}
          </summary>
          <ChildProgressAssessmentCard
            childId={child.id}
            childName={child.alias}
            showReadingAssessment={!report.assessment}
          />
        </details>
      ) : showAssessment ? (
        <ChildProgressAssessmentCard
          childId={child.id}
          childName={child.alias}
          showReadingAssessment={!report?.assessment}
        />
      ) : null}
      {!isMobile && showSignals ? signalsSection : null}

      {!isMobile && report && showWords ? (
        <section className="rounded-card border border-border bg-white p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h2 className="text-sm font-extrabold text-ink sm:text-base">
                {t("overview.difficultWordsTitle")}
              </h2>
              {report.difficult_words?.length ? (
                <span className="text-xs font-semibold tabular-nums text-muted">
                  {t("overview.difficultWordsTotalSummary", {
                    count: report.difficult_words.length,
                  })}
                </span>
              ) : null}
            </div>
            <ButtonLink
              className="h-8 min-h-8! shrink-0 px-2.5! py-0! text-xs! sm:w-auto"
              href={`/reports/difficult-words?childId=${encodeURIComponent(child.id)}`}
              size="admin"
              variant="secondary"
            >
              {t("overview.openDifficultWordsAction")}
              <ArrowRight
                aria-hidden="true"
                className="viread-rtl-flip size-3.5"
              />
            </ButtonLink>
          </div>

          {report.availability.difficult_words !== "available" ? (
            <StatusMessage className="mt-2">
              {t("overview.difficultWordsPartialNotice")}
            </StatusMessage>
          ) : null}

          {report.difficult_words?.length ? (
            <>
              <ul className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {visibleDifficultWords.map((word, index) => {
                  const statusStyle = word.practice_status
                    ? PRACTICE_STATUS_KEYS[word.practice_status]
                    : null;
                  const noteParts: string[] = [];
                  if (word.session_count > 0) {
                    noteParts.push(
                      t("overview.difficultWordSessions", {
                        count: word.session_count,
                      }),
                    );
                  }
                  if ((word.mispronunciation_count ?? 0) > 0) {
                    noteParts.push(
                      t("overview.difficultWordMispronounced", {
                        count: word.mispronunciation_count ?? 0,
                      }),
                    );
                  }
                  if (word.omission_count > 0) {
                    noteParts.push(
                      t("overview.difficultWordOmitted", {
                        count: word.omission_count,
                      }),
                    );
                  }
                  if (word.repetition_count > 0) {
                    noteParts.push(
                      t("overview.difficultWordRepeated", {
                        count: word.repetition_count,
                      }),
                    );
                  }

                  return (
                    <li
                      className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 rounded-control bg-canvas/65 px-2.5 py-1.5"
                      key={`${word.normalized_word}-${difficultWordsStart + index}`}
                    >
                      <div className="min-w-0">
                        <span
                          className="viread-learning-content text-sm font-extrabold text-ink"
                          dir="ltr"
                          lang="vi"
                        >
                          {word.display_text}
                        </span>
                        {noteParts.length > 0 ? (
                          <span className="ms-1.5 text-xs text-muted">
                            {noteParts.join(" · ")}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <span className="text-xs font-bold tabular-nums text-muted">
                          {t("overview.difficultWordScore", {
                            score: word.difficulty_score,
                          })}
                        </span>
                        {statusStyle ? (
                          <span
                            className={`rounded-full px-1.5 py-0.5 text-xs font-bold ${statusStyle.className}`}
                          >
                            {t(statusStyle.key)}
                          </span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <PaginationBar
                ariaLabel={t("overview.difficultWordsTitle")}
                className="mt-2"
                compact
                onPageChange={setDifficultWordsPage}
                page={safeDifficultWordsPage}
                pageSize={DIFFICULT_WORDS_PAGE_SIZE}
                total={allDifficultWords.length}
              />
            </>
          ) : report.availability.difficult_words === "available" ? (
            <p className="mt-2 text-xs text-muted sm:text-sm">
              {t("overview.noDifficultWordsInPeriod")}
            </p>
          ) : null}

          <p className="mt-1.5 text-xs leading-snug text-muted">
            {t("overview.difficultWordsWindowNote")}
          </p>
        </section>
      ) : null}

      {showEntertainment ? (
        <details
          className="group rounded-card border border-border bg-white px-3 py-2.5"
          key={focus === "ENTERTAINMENT" ? "ent-open" : "ent-default"}
          open={focus === "ENTERTAINMENT" ? true : undefined}
        >
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-sm font-extrabold text-primary sm:min-h-8 [&::-webkit-details-marker]:hidden">
            <span>{t("overview.entertainmentSummaryHeading")}</span>
            <ChevronDown
              aria-hidden="true"
              className="size-4 shrink-0 transition-transform group-open:rotate-180"
            />
          </summary>
          <div className="mt-3 border-t border-border pt-3">
            <EntertainmentLearningSummary
              childId={child.id}
              childName={child.alias}
            />
          </div>
        </details>
      ) : null}
    </section>
  );
}

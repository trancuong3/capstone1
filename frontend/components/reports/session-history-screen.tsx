"use client";

import { History, RefreshCw, Search, X } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
} from "react";

import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { MobileSessionHistory } from "@/components/reports/mobile-session-history";
import { ReportAccountBoundary } from "@/components/reports/report-account-boundary";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { SegmentedFilterBar } from "@/components/common/segmented-filter-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { ChildSelector } from "@/components/reports/child-selector";
import { ReadingHubSubNav } from "@/components/reports/reading-hub-subnav";
import { SessionHistoryItem } from "@/components/reports/session-history-item";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useLinkedReportChild } from "@/hooks/use-linked-report-child";
import { useReportServices } from "@/hooks/use-report-services";
import { isServiceError } from "@/lib/api/service-error";
import { resolveHistoryBook } from "@/lib/api/session-service";
import {
  DEFAULT_USER_CACHE_TTL_MS,
  PERSISTENT_USER_CACHE_MAX_STALE_MS,
  invalidateSessionHistoryCache,
  invalidateUserCacheKey,
  readUserCacheWithStale,
  sanitizeChildProfileForCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import { getLocaleMetadata } from "@/lib/i18n/locales";
import {
  groupSessionHistoryByDay,
  historyDayKey,
  historyPageFromCursor,
  mapSessionHistoryItem,
} from "@/lib/utils/report-mappers";
import { REPORT_TIMEZONE } from "@/lib/utils/report-state";
import type { BookDetailDTO } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";
import type { SessionHistoryItemViewModelUI } from "@/types/reports";

type HistoryStatusFilter = "ALL" | "COMPLETED" | "INCOMPLETE";

type ScreenState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly refreshFailed?: boolean;
      readonly fromCache?: boolean;
      readonly children: readonly ChildProfileDTO[];
      readonly child: ChildProfileDTO;
      readonly items: readonly SessionHistoryItemViewModelUI[];
      readonly nextCursor: string | null;
    }
  | { readonly status: "no-children" }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" }
  | { readonly status: "error" };

interface CachedSessionHistoryPayload {
  readonly child: ChildProfileDTO;
  readonly items: readonly SessionHistoryItemViewModelUI[];
  readonly nextCursor: string | null;
}

interface SessionHistoryScreenProps {
  readonly page: number;
  readonly requestedChildId?: string;
}

// Tìm theo tên sách cho phép bỏ dấu, gồm cả đ và d. Quy tắc này chỉ phục vụ tìm kiếm, không áp
// dụng khi chấm tiếng Việt.
function normalizeTitle(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase("vi")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/g, "d");
}

// Kiểm tra từng dòng trong bản lưu tạm, kể cả quan hệ giữa bé, phụ huynh, phiên và sách. Bỏ
// cả trang nếu phát hiện dữ liệu ghép sai.
function matchesCachedChild(
  history: CachedSessionHistoryPayload,
  child: ChildProfileDTO,
) {
  return (
    history.child?.id === child.id &&
    history.child.parent_id === child.parent_id &&
    Array.isArray(history.items) &&
    history.items.every(
      (item) =>
        item?.child?.id === child.id &&
        item.child.parent_id === child.parent_id &&
        item.session?.child_id === child.id &&
        typeof item.session.id === "string" &&
        Number.isFinite(Date.parse(item.session.started_at)) &&
        (!item.book ||
          (item.book.id === item.session.book_id &&
            typeof item.book.title === "string")),
    )
  );
}

// Hiển thị lịch sử của bé theo từng trang, ưu tiên hồ sơ được chỉ định và đồng bộ lại dữ liệu khi
// đổi trang.
export function SessionHistoryScreen(props: SessionHistoryScreenProps) {
  const appStore = useContext(AppStoreContext);
  const preferredChildId =
    props.requestedChildId ?? appStore?.selectedChildId ?? undefined;
  return (
    <ReportAccountBoundary>
      {(userId) => (
        <SessionHistoryContent
          key={JSON.stringify([props.requestedChildId, preferredChildId])}
          {...props}
          userId={userId}
          preferredChildId={preferredChildId}
        />
      )}
    </ReportAccountBoundary>
  );
}

function SessionHistoryContent({
  page,
  requestedChildId,
  preferredChildId,
  userId,
}: SessionHistoryScreenProps & {
  readonly userId: string | null;
  readonly preferredChildId?: string;
}) {
  const { formatDate, formatNumber, locale } = useI18n();
  const t = useTranslations("reports");
  const tCommon = useTranslations("common");
  const isMobile = useIsMobileViewport();
  const appStore = useContext(AppStoreContext);
  const readValidatedChildId = useEffectEvent(() => {
    const child = appStore?.validatedSelectedChild;
    return child?.parent_id === userId && child?.id === preferredChildId
      ? child?.id
      : undefined;
  });
  const { childService, sessionService } = useReportServices();
  const currentPage =
    Number.isSafeInteger(page) && page >= 1 && page <= 100000 ? page : 1;
  const [requestKey, setRequestKey] = useState(0);
  const [state, setState] = useState<ScreenState>({ status: "loading" });
  const activeChild =
    state.status === "ready" && !state.fromCache ? state.child : null;
  useLinkedReportChild(activeChild, requestedChildId, userId);
  const [statusFilter, setStatusFilter] = useState<HistoryStatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    let active = true;
    const canUseSwrCache = Boolean(userId) && process.env.NODE_ENV !== "test";

    // Dùng cache theo tài khoản, bé và trang để hiển thị sớm, sau đó làm mới dữ liệu từ API.
    async function load(): Promise<void> {
      let cachedChildId: string | undefined;
      let knownChildId = readValidatedChildId();
      if (canUseSwrCache && userId) {
        const cachedChildren = readUserCacheWithStale<ChildProfileDTO[]>(
          userId,
          "children",
          DEFAULT_USER_CACHE_TTL_MS,
          PERSISTENT_USER_CACHE_MAX_STALE_MS,
        )?.data;
        const cachedChild =
          Array.isArray(cachedChildren) &&
          cachedChildren.every((entry) => entry?.parent_id === userId)
            ? preferredChildId
              ? cachedChildren.find((item) => item.id === preferredChildId)
              : cachedChildren[0]
            : undefined;

        if (cachedChildren && cachedChild) {
          if (cachedChild.id === preferredChildId)
            knownChildId = cachedChild.id;
          const cachedHistory =
            readUserCacheWithStale<CachedSessionHistoryPayload>(
              userId,
              `session-history:${cachedChild.id}:p${currentPage}`,
              DEFAULT_USER_CACHE_TTL_MS,
              PERSISTENT_USER_CACHE_MAX_STALE_MS,
            )?.data;
          if (
            cachedHistory &&
            !matchesCachedChild(cachedHistory, cachedChild)
          ) {
            invalidateSessionHistoryCache(userId, cachedChild.id);
          } else if (cachedHistory && active) {
            cachedChildId = cachedChild.id;
            setState({
              status: "ready",
              fromCache: true,
              children: cachedChildren,
              child: cachedChild,
              items: cachedHistory.items,
              nextCursor: cachedHistory.nextCursor,
            });
          }
        }
      }

      if (!cachedChildId) {
        setState({ status: "loading" });
      }

      try {
        // Màn hình chủ động xin mười phiên mỗi trang. Không dùng số mặc định của API để tính vị
        // trí trang tiếp theo.
        const historyQuery = {
          cursor: currentPage > 1 ? `page-${currentPage}` : undefined,
          limit: 10,
        };
        // Có thể bắt đầu tải lịch sử sớm nếu đã biết mã bé. Chỉ dùng phản hồi đó sau khi
        // đối chiếu với danh sách hồ sơ hiện tại.
        const childrenRequest = childService.list();
        // A profile already known for this account can load history alongside the profile refresh.
        const prefetchedHistory = knownChildId
          ? sessionService.list(knownChildId, historyQuery)
          : undefined;
        // The matching selection still receives this rejection when it awaits the request below.
        void prefetchedHistory?.catch(() => {});

        const children = await childrenRequest;
        if (!active) return;
        if (userId && children.some((entry) => entry.parent_id !== userId)) {
          if (cachedChildId)
            invalidateSessionHistoryCache(userId, cachedChildId);
          invalidateUserCacheKey(userId, "children");
          setState({ status: "not-found" });
          return;
        }
        if (
          cachedChildId &&
          !children.some((entry) => entry.id === cachedChildId)
        ) {
          invalidateSessionHistoryCache(userId, cachedChildId);
          invalidateUserCacheKey(userId, "children");
          cachedChildId = undefined;
          setState({ status: "loading" });
        }
        if (children.length === 0) {
          setState({ status: "no-children" });
          return;
        }
        const matchedChild = preferredChildId
          ? children.find((item) => item.id === preferredChildId)
          : children[0];
        const child = matchedChild
          ? matchedChild
          : requestedChildId
            ? await childService.get(requestedChildId)
            : children[0];
        if (!active) return;
        if (
          (requestedChildId && child.id !== requestedChildId) ||
          !children.some((entry) => entry.id === child.id) ||
          (userId && child.parent_id !== userId)
        ) {
          setState({ status: "not-found" });
          return;
        }
        if (cachedChildId && child.id !== cachedChildId) {
          cachedChildId = undefined;
          setState({ status: "loading" });
        }
        const history = await (child.id === knownChildId && prefetchedHistory
          ? prefetchedHistory
          : sessionService.list(child.id, historyQuery));
        if (!active) return;

        // Ưu tiên metadata sách đi kèm phiên. Khi cần tải riêng, dùng chung yêu cầu cho các phiên
        // tham chiếu cùng sách.
        const bookPromises = new Map<string, Promise<BookDetailDTO | null>>();
        const unavailableBookIds = new Set(history.unavailable_book_ids);
        const items = await Promise.all(
          history.sessions.map(async (session) => {
            if (session.book && session.book.id === session.book_id) {
              return mapSessionHistoryItem(session, child, session.book);
            }
            // The authorized history response explicitly confirmed that this book
            // was absent from its ownership-scoped batch. No duplicate GET is needed.
            if (
              session.book === null &&
              unavailableBookIds.has(session.book_id)
            ) {
              return mapSessionHistoryItem(session, child, null);
            }
            // A removed book must not hide this child's other sessions.
            let bookPromise = bookPromises.get(session.book_id);
            if (!bookPromise) {
              bookPromise = resolveHistoryBook(sessionService, session);
              bookPromises.set(session.book_id, bookPromise);
            }
            return mapSessionHistoryItem(session, child, await bookPromise);
          }),
        );
        if (active) {
          setState({
            status: "ready",
            children,
            child,
            items,
            nextCursor: history.next_cursor,
          });
          if (canUseSwrCache && userId) {
            writeUserCache(
              userId,
              "children",
              children.map((entry) => sanitizeChildProfileForCache(entry)),
              { persist: "session" },
            );
            // Không lưu lại liên kết ảnh bìa trong bản tạm dài hạn. Khi làm mới, lấy thông tin
            // sách từ phiên đã kiểm tra quyền.
            writeUserCache<CachedSessionHistoryPayload>(
              userId,
              `session-history:${child.id}:p${currentPage}`,
              {
                child: sanitizeChildProfileForCache(child),
                items: items.map((entry) => ({
                  ...entry,
                  session: { ...entry.session, book: undefined },
                  child: sanitizeChildProfileForCache(entry.child),
                  book: entry.book ? { ...entry.book, cover_url: null } : null,
                })),
                nextCursor: history.next_cursor,
              },
              { persist: "session" },
            );
          }
        }
      } catch (error) {
        if (!active) return;
        // Xóa dữ liệu tạm nếu mất quyền hoặc không còn hồ sơ. Khi chỉ lỗi kết nối, vẫn giữ
        // lịch sử đã xác minh và báo chưa làm mới được.
        const denied =
          isServiceError(error) && [401, 403, 404].includes(error.status);
        if (denied) {
          const childId = cachedChildId ?? preferredChildId;
          if (childId) invalidateSessionHistoryCache(userId, childId);
          invalidateUserCacheKey(userId, "children");
        }
        if (cachedChildId && !denied) {
          setState((current) =>
            current.status === "ready"
              ? { ...current, refreshFailed: true }
              : current,
          );
        } else {
          setState({
            status:
              isServiceError(error) && error.status === 404
                ? "not-found"
                : isServiceError(error) &&
                    (error.status === 501 || error.status === 503)
                  ? "unavailable"
                  : "error",
          });
        }
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [
    childService,
    currentPage,
    preferredChildId,
    requestKey,
    requestedChildId,
    sessionService,
    userId,
  ]);

  // Khi thiếu thời lượng, tổng đã biết chỉ là mức tối thiểu của trang này.
  const summary = useMemo(() => {
    if (state.status !== "ready") {
      return {
        totalCount: 0,
        completedCount: 0,
        totalDurationMs: 0,
        missingDuration: false,
      };
    }
    let completedCount = 0;
    let totalDurationMs = 0;
    let missingDuration = false;
    for (const item of state.items) {
      if (item.session.state === "FINISHED") {
        completedCount += 1;
      }
      // Chỉ cộng các phiên có thời lượng vào tổng của trang đang xem. Số liệu cả kỳ do màn
      // Tiến bộ truy vấn riêng.
      if (typeof item.session.duration_ms === "number") {
        totalDurationMs += item.session.duration_ms;
      } else {
        missingDuration = true;
      }
    }
    return {
      totalCount: state.items.length,
      completedCount,
      totalDurationMs,
      missingDuration,
    };
  }, [state]);

  // Áp dụng tên sách và trạng thái cho các phiên đang có trên trang.
  const filteredItems = useMemo(() => {
    if (state.status !== "ready") return [];
    const normalizedQuery = normalizeTitle(searchQuery);
    return state.items.filter((item) => {
      const isFinished = item.session.state === "FINISHED";
      if (statusFilter === "COMPLETED" && !isFinished) return false;
      if (statusFilter === "INCOMPLETE" && isFinished) return false;
      if (
        normalizedQuery &&
        !normalizeTitle(
          item.book?.title ?? t("sessions.detail.savedSessionTitle"),
        ).includes(normalizedQuery)
      ) {
        return false;
      }
      return true;
    });
  }, [searchQuery, state, statusFilter, t]);

  if (state.status === "loading") {
    return (
      <section
        aria-busy="true"
        aria-label={t("sessions.loadingHistoryAria")}
        className="mx-auto flex w-full max-w-[1120px] flex-col gap-3.5"
      >
        <Skeleton className="h-14 rounded-card" />
        <Skeleton className="h-12 rounded-card" />
        <Skeleton className="h-64 rounded-card" />
      </section>
    );
  }

  if (state.status === "no-children") {
    return (
      <EmptyState
        headingLevel={1}
        action={
          <ButtonLink href="/children/new">
            {t("sessions.createChildAction")}
          </ButtonLink>
        }
        description={t("sessions.noChildDesc")}
        icon={<History aria-hidden="true" className="size-10 text-primary" />}
        title={t("sessions.noChildTitle")}
      />
    );
  }

  if (state.status === "unavailable")
    return (
      <section className="mx-auto flex w-full max-w-[960px] flex-col gap-4">
        <h1 className="text-heading font-extrabold text-ink">
          {t("sessions.pendingDataTitle")}
        </h1>
        <StatusMessage tone="info">
          {t("sessions.pendingHistoryDesc")}
        </StatusMessage>
        <Button
          className="sm:w-auto sm:self-start sm:px-8"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-4" />{" "}
          {t("sessions.retry")}
        </Button>
        <ButtonLink
          className="sm:w-auto sm:self-start"
          href="/children"
          variant="secondary"
        >
          {t("sessions.manageChildren")}
        </ButtonLink>
      </section>
    );

  if (state.status === "not-found") {
    return (
      <StatusMessage title={t("sessions.notFoundTitle")} tone="error">
        {t("sessions.notFoundDesc")}
      </StatusMessage>
    );
  }

  if (state.status === "error") {
    return (
      <div className="mx-auto flex max-w-[960px] flex-col gap-4">
        <StatusMessage title={t("sessions.loadErrorTitle")} tone="error">
          {t("sessions.loadErrorDesc")}
        </StatusMessage>
        <Button
          className="sm:w-auto sm:self-start sm:px-8"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-4" />
          {t("sessions.retry")}
        </Button>
      </div>
    );
  }

  const childQuery = `childId=${encodeURIComponent(state.child.id)}`;
  const nextPage =
    state.nextCursor === null ? null : historyPageFromCursor(state.nextCursor);
  const dayGroups = groupSessionHistoryByDay(filteredItems);
  const todayKey = historyDayKey(new Date());
  const todayUtcNoon = new Date(`${todayKey}T12:00:00.000Z`);
  todayUtcNoon.setUTCDate(todayUtcNoon.getUTCDate() - 1);
  const yesterdayKey = todayUtcNoon.toISOString().slice(0, 10);
  const currentYear = Number(todayKey.slice(0, 4));
  const formatGroupHeading = (dayKey: string, defaultHeading: string) => {
    if (locale === "vi") return defaultHeading;
    try {
      const rtf = new Intl.RelativeTimeFormat(getLocaleMetadata(locale).bcp47, {
        numeric: "auto",
      });
      if (dayKey === todayKey) return rtf.format(0, "day");
      if (dayKey === yesterdayKey) return rtf.format(-1, "day");
    } catch {
      // Fallback to formatted date below.
    }
    const [yearStr] = dayKey.split("-");
    const year = Number(yearStr);
    if (!year) return defaultHeading;
    return formatDate(`${dayKey}T12:00:00.000Z`, {
      day: "numeric",
      month: "long",
      ...(year !== currentYear ? { year: "numeric" } : {}),
      timeZone: REPORT_TIMEZONE,
    });
  };

  const formattedTotalDuration = (() => {
    if (summary.totalDurationMs === 0)
      return summary.missingDuration
        ? t("overview.chart.noData")
        : t("sessions.summaryDurationZero");
    const totalSeconds = Math.floor(summary.totalDurationMs / 1000);
    if (totalSeconds < 60) {
      return t("sessions.durationSeconds", { seconds: totalSeconds });
    }
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0
      ? t("sessions.durationMinutes", { minutes })
      : t("sessions.durationMinutesSeconds", { minutes, seconds });
  })();

  const hasActiveFilter = statusFilter !== "ALL" || searchQuery.trim() !== "";
  const statusFilterOptions: readonly {
    readonly value: HistoryStatusFilter;
    readonly label: string;
  }[] = [
    { value: "ALL", label: t("sessions.filterAll") },
    { value: "COMPLETED", label: t("sessions.filterCompleted") },
    { value: "INCOMPLETE", label: t("sessions.filterIncomplete") },
  ];
  const statusControl = (
    <SegmentedFilterBar
      className={
        isMobile
          ? "[&>button]:min-h-11 [&>button]:flex-1 [&>button]:justify-center [&>button]:whitespace-normal [&>button]:px-2"
          : undefined
      }
      ariaLabel={t("sessions.filterAria")}
      onChange={setStatusFilter}
      options={statusFilterOptions}
      value={statusFilter}
    />
  );
  const searchControl = (
    <div className="relative w-full md:w-72">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted"
      />
      <input
        aria-label={t("sessions.searchAria")}
        className={`h-11 w-full rounded-control border border-border bg-canvas/50 ps-8 text-base text-ellipsis text-ink placeholder:text-sm placeholder:text-muted focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary md:h-8 md:text-xs md:placeholder:text-xs ${
          searchQuery ? "pe-12 md:pe-8" : "pe-3"
        }`}
        onChange={(event) => setSearchQuery(event.target.value)}
        placeholder={t("sessions.searchPlaceholder")}
        type="search"
        value={searchQuery}
      />
      {searchQuery ? (
        <button
          aria-label={tCommon("taskCenter.clearSearch")}
          className="absolute end-0 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full text-muted hover:bg-canvas hover:text-ink md:end-1 md:size-6"
          onClick={() => setSearchQuery("")}
          type="button"
        >
          <X aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
  const noMatches =
    filteredItems.length === 0 && hasActiveFilter ? (
      <EmptyState
        action={
          <Button
            className="min-h-11 sm:w-auto sm:px-6"
            onClick={() => {
              setStatusFilter("ALL");
              setSearchQuery("");
            }}
            variant="secondary"
          >
            {t("sessions.clearFilterAction")}
          </Button>
        }
        description={t("sessions.filterEmptyDesc")}
        icon={<History aria-hidden="true" className="size-10 text-primary" />}
        title={t("sessions.filterEmptyTitle")}
      />
    ) : null;
  const refreshNotice = state.refreshFailed ? (
    <div className="flex flex-wrap items-center gap-2">
      <StatusMessage title={t("sessions.loadErrorTitle")} tone="error">
        {t("sessions.loadErrorDesc")}
      </StatusMessage>
      <Button
        variant="secondary"
        onClick={() => setRequestKey((key) => key + 1)}
      >
        <RefreshCw aria-hidden="true" className="size-4" />
        {t("sessions.retry")}
      </Button>
    </div>
  ) : null;

  if (isMobile) {
    return (
      <>
        {refreshNotice}
        <MobileSessionHistory
          child={state.child}
          childrenProfiles={state.children}
          filters={
            <>
              {statusControl}
              {searchControl}
            </>
          }
          noMatches={noMatches}
          currentPage={currentPage}
          dayGroups={dayGroups}
          formatGroupHeading={formatGroupHeading}
          items={state.items}
          nextPage={nextPage}
        />
      </>
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-[1120px] flex-col gap-3.5 pb-4">
      <header className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="book-title text-xl tracking-[-0.02em] text-ink sm:text-2xl">
            {t("sessions.title")}
          </h1>
          <ReadingHubSubNav active="sessions" childId={state.child.id} />
        </div>
        <ChildSelector
          childrenProfiles={state.children}
          className="w-full sm:w-auto sm:min-w-48 sm:max-w-60"
          compact
          selectedChildId={state.child.id}
        />
      </header>

      {refreshNotice}
      {state.items.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-white px-3 py-2">
          {statusControl}

          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
            <dl className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs tabular-nums text-muted">
              <div className="flex items-baseline gap-1">
                <dt className="font-semibold">
                  {t("sessions.summarySessions")}
                </dt>
                <dd className="font-extrabold text-ink">
                  {formatNumber(summary.totalCount)}
                </dd>
              </div>
              <div className="flex items-baseline gap-1">
                <dt className="font-semibold">
                  {t("sessions.summaryDuration")}
                </dt>
                <dd className="font-extrabold text-ink">
                  {summary.missingDuration && summary.totalDurationMs > 0
                    ? "≥ "
                    : null}
                  {formattedTotalDuration}
                </dd>
              </div>
              <div className="flex items-baseline gap-1">
                <dt className="font-semibold">
                  {t("sessions.summaryCompleted")}
                </dt>
                <dd className="font-extrabold text-success-ink">
                  {formatNumber(summary.completedCount)}
                </dd>
              </div>
            </dl>
            <span
              className="hidden shrink-0 items-center rounded-full bg-canvas px-2 py-0.5 text-xs font-bold text-muted tabular-nums sm:inline-flex"
              title={t("sessions.showingPageSummary", {
                count: state.items.length,
                page: currentPage,
              })}
            >
              {t("sessions.readingReports.pageLabel", { page: currentPage })}
            </span>
          </div>

          {searchControl}
        </div>
      ) : null}

      {state.items.length === 0 ? (
        <EmptyState
          action={
            <ButtonLink href={`/books?${childQuery}`}>
              {t("sessions.chooseBookAction")}
            </ButtonLink>
          }
          description={t("sessions.emptyHistoryDesc")}
          icon={<History aria-hidden="true" className="size-10 text-primary" />}
          title={
            currentPage > 1
              ? t("sessions.emptyPageTitle")
              : t("sessions.emptyHistoryTitle")
          }
        />
      ) : noMatches ? (
        noMatches
      ) : (
        <div className="flex flex-col gap-3.5">
          {dayGroups.map((group) => (
            <section
              aria-labelledby={`history-day-${group.dayKey}`}
              className="space-y-1.5"
              key={group.dayKey}
            >
              <div className="flex items-center gap-2.5 px-1">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full bg-primary"
                />
                <h2
                  className="text-xs font-extrabold text-ink"
                  id={`history-day-${group.dayKey}`}
                >
                  {formatGroupHeading(group.dayKey, group.heading)}
                </h2>
                <span aria-hidden="true" className="h-px flex-1 bg-border/80" />
                <span className="shrink-0 text-xs font-bold text-muted tabular-nums">
                  {t("sessions.groupCount", { count: group.items.length })}
                </span>
              </div>
              <div className="divide-y divide-border/80 overflow-hidden rounded-card border border-border bg-white">
                {group.items.map((item) => (
                  <SessionHistoryItem
                    item={item}
                    key={item.session.id}
                    page={currentPage}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {currentPage > 1 || nextPage !== null ? (
        <nav
          aria-label={t("sessions.paginationAria")}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5"
        >
          {currentPage > 1 ? (
            <ButtonLink
              className="min-h-10 sm:h-9 sm:min-h-9 sm:min-w-28"
              fullWidth={false}
              href={`/sessions?${childQuery}&page=${currentPage - 1}`}
              size="admin"
              variant="outline"
            >
              {t("sessions.previousPage")}
            </ButtonLink>
          ) : (
            <span className="hidden sm:block sm:min-w-28" />
          )}
          <span
            aria-current="page"
            className="text-xs font-bold text-muted tabular-nums"
          >
            {t("sessions.readingReports.pageLabel", { page: currentPage })}
          </span>
          {nextPage !== null ? (
            <ButtonLink
              className="min-h-10 sm:h-9 sm:min-h-9 sm:min-w-28"
              fullWidth={false}
              href={`/sessions?${childQuery}&page=${nextPage}`}
              size="admin"
            >
              {t("sessions.nextPage")}
            </ButtonLink>
          ) : (
            <span className="hidden sm:block sm:min-w-28" />
          )}
        </nav>
      ) : null}
    </section>
  );
}

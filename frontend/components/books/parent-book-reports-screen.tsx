"use client";

import { useCallback, useEffect, useState } from "react";

import { RefreshCw } from "lucide-react";

import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useBookContentReportService } from "@/hooks/use-book-content-report-service";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { isServiceError } from "@/lib/api/service-error";
import type {
  BookContentReportDetailDTO,
  BookContentReportDTO,
} from "@/types/book-content-quality";

export function ParentBookReportsScreen() {
  const { formatDateTime } = useI18n();
  const t = useTranslations("books");
  const reportService = useBookContentReportService();
  const [items, setItems] = useState<BookContentReportDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<"auth" | "forbidden" | "safe" | null>(
    null,
  );
  const [selectedDetail, setSelectedDetail] =
    useState<BookContentReportDetailDTO | null>(null);
  const [detailError, setDetailError] = useState<{
    reportId: string;
    message: string;
  } | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const [historyPage, setHistoryPage] = useState(1);
  const limit = 10;
  const HISTORY_PAGE_SIZE = 5;

  async function toggleDetail(reportId: string) {
    if (selectedDetail?.id === reportId) {
      setSelectedDetail(null);
      setDetailError(null);
      setHistoryPage(1);
      return;
    }
    setLoadingDetailId(reportId);
    setDetailError(null);
    setHistoryPage(1);
    try {
      setSelectedDetail(await reportService.getMine(reportId));
    } catch {
      setDetailError({
        reportId,
        message: t("bookReports.detailLoadError"),
      });
    } finally {
      setLoadingDetailId(null);
    }
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await reportService.listMine({ limit, offset });
      if (page.total > 0 && offset >= page.total) {
        const lastPage = Math.max(1, Math.ceil(page.total / limit));
        setOffset((lastPage - 1) * limit);
        return;
      }
      setItems(page.items);
      setTotal(page.total);
    } catch (cause) {
      setItems([]);
      setTotal(0);
      setError(
        isServiceError(cause) && cause.code === "AUTH_REQUIRED"
          ? "auth"
          : isServiceError(cause) && cause.code === "FORBIDDEN"
            ? "forbidden"
            : "safe",
      );
    } finally {
      setLoading(false);
    }
  }, [offset, reportService]);

  useEffect(() => {
    // Defer the fetch kickoff so the effect does not synchronously schedule
    // state updates during the effect phase.
    const timer = globalThis.setTimeout(() => {
      void load();
    }, 0);
    return () => globalThis.clearTimeout(timer);
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.min(Math.floor(offset / limit) + 1, totalPages);

  return (
    <section className="mx-auto flex w-full max-w-[1120px] flex-col gap-4 pb-2 sm:gap-6 sm:pb-0">
      <header className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-4">
        <div className="flex flex-col gap-2.5 sm:block">
          <p className="inline-flex w-fit items-center rounded-full bg-sky px-3 py-1 text-xs font-extrabold tracking-wide text-primary sm:rounded-none sm:bg-transparent sm:px-0 sm:py-0 sm:text-label sm:font-bold sm:tracking-normal">
            {t("bookReports.eyebrow")}
          </p>
          <h1 className="book-title text-[26px] leading-tight text-ink sm:mt-1 sm:text-heading sm:font-extrabold">
            {t("bookReports.heading")}
          </h1>
          <p className="text-sm leading-relaxed text-muted sm:mt-2 sm:max-w-2xl sm:text-body">
            {t("bookReports.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            fullWidth={false}
            onClick={() => void load()}
            size="touch"
            variant="secondary"
          >
            <RefreshCw aria-hidden="true" className="size-4" />
            {t("bookReports.reload")}
          </Button>
          <ButtonLink fullWidth={false} href="/books" size="touch">
            {t("bookReports.libraryLink")}
          </ButtonLink>
        </div>
      </header>

      {loading ? (
        <div
          aria-busy="true"
          aria-label={t("bookReports.loading")}
          className="flex flex-col gap-3"
        >
          <span className="sr-only" role="status">
            {t("bookReports.loading")}
          </span>
          <Skeleton className="h-36 w-full rounded-3xl sm:rounded-card" />
          <Skeleton className="h-36 w-full rounded-3xl sm:rounded-card" />
        </div>
      ) : error ? (
        <StatusMessage
          tone="error"
          title={
            error === "auth"
              ? t("bookReports.errorExpired")
              : error === "forbidden"
                ? t("bookReports.errorForbidden")
                : t("bookReports.errorGeneric")
          }
        >
          {t("bookReports.errorHint")}
        </StatusMessage>
      ) : items.length === 0 ? (
        <EmptyState
          title={t("bookReports.emptyTitle")}
          description={t("bookReports.emptyDescription")}
        />
      ) : (
        <div className="grid gap-3.5 sm:gap-4">
          {items.map((item) => (
            <article
              className="flex flex-col gap-3 rounded-3xl border border-border bg-white p-4 shadow-2xs sm:block sm:rounded-card sm:p-5 sm:shadow-none"
              key={item.id}
            >
              <div className="flex flex-wrap items-start justify-between gap-2 sm:gap-3">
                <div className="min-w-0 flex-1">
                  <h2
                    className="viread-learning-content break-words text-base font-extrabold leading-snug text-ink sm:text-[18px] sm:font-semibold"
                    dir="ltr"
                    lang="vi"
                  >
                    {item.book_title}
                  </h2>
                  <p className="mt-1 text-xs font-semibold text-muted sm:text-sm sm:font-normal">
                    {t(`reportDialog.issueTypes.${item.issue_type}`)}
                    {item.page_number !== null
                      ? t("reportDialog.pageSuffix", { page: item.page_number })
                      : t("reportDialog.wholeBookSuffix")}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-sky px-3 py-1 text-xs font-extrabold text-primary sm:text-sm sm:font-semibold sm:text-primary-hover">
                  {t(`reportDialog.statuses.${item.status}`)}
                </span>
              </div>
              <p className="break-words whitespace-pre-wrap text-sm leading-relaxed text-ink sm:mt-3 sm:leading-6">
                {item.description}
              </p>
              {item.reported_text ? (
                <p className="break-words rounded-2xl border border-border bg-canvas/60 px-3 py-2 text-xs text-muted sm:mt-2 sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0 sm:text-sm">
                  {t("bookReports.suspectedPrefix")}
                  <span
                    className="viread-learning-content font-semibold text-ink"
                    dir="ltr"
                    lang="vi"
                  >
                    {item.reported_text}
                  </span>
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted sm:mt-4">
                <span className="break-all">
                  {t("bookReports.reportIdPrefix")}
                  <span className="font-mono">{item.id}</span>
                </span>
                <time
                  className="font-semibold tabular-nums sm:font-normal"
                  dateTime={item.created_at}
                >
                  {formatDateTime(item.created_at, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
              </div>
              {item.scan_run_id ? (
                <p className="break-all text-xs text-muted sm:mt-2">
                  {t("bookReports.wholeBookScanPrefix")}
                  <span className="font-mono">{item.scan_run_id}</span>
                </p>
              ) : null}
              <div className="sm:mt-3">
                <Button
                  disabled={loadingDetailId === item.id}
                  fullWidth={false}
                  onClick={() => void toggleDetail(item.id)}
                  size="touch"
                  type="button"
                  variant="secondary"
                >
                  {selectedDetail?.id === item.id
                    ? t("bookReports.hideAdminResponse")
                    : t("bookReports.showAdminResponse")}
                </Button>
              </div>
              {detailError?.reportId === item.id && loadingDetailId === null ? (
                <p
                  className="text-xs font-semibold text-danger sm:mt-2 sm:font-normal"
                  role="alert"
                >
                  {detailError.message}
                </p>
              ) : null}
              {selectedDetail?.id === item.id ? (
                <div
                  className="rounded-2xl border border-border bg-canvas/70 p-3.5 text-sm sm:mt-3 sm:rounded-control sm:bg-canvas sm:p-3"
                  data-testid="parent-report-detail"
                >
                  <p className="font-bold text-ink">
                    {t("bookReports.adminResponseTitle")}
                  </p>
                  <p className="mt-1 text-muted">
                    {selectedDetail.admin_resolution_note ??
                      t("bookReports.adminResponsePending")}
                  </p>
                  {selectedDetail.history.length
                    ? (() => {
                        const totalHistoryPages = Math.max(
                          1,
                          Math.ceil(
                            selectedDetail.history.length / HISTORY_PAGE_SIZE,
                          ),
                        );
                        const safeHistoryPage = Math.min(
                          Math.max(1, historyPage),
                          totalHistoryPages,
                        );
                        const historyOffset =
                          (safeHistoryPage - 1) * HISTORY_PAGE_SIZE;
                        const visibleHistory = selectedDetail.history.slice(
                          historyOffset,
                          historyOffset + HISTORY_PAGE_SIZE,
                        );
                        return (
                          <>
                            <ul className="mt-2 grid gap-1 border-t border-border pt-2 text-xs text-muted">
                              {visibleHistory.map((entry, idx) => (
                                <li
                                  key={`${entry.created_at}:${historyOffset + idx}`}
                                >
                                  <span className="font-semibold text-ink">
                                    {t(
                                      `reportDialog.statuses.${entry.to_status}`,
                                    )}
                                  </span>
                                  {entry.note ? ` · ${entry.note}` : ""}
                                </li>
                              ))}
                            </ul>
                            <PaginationBar
                              className="mt-2"
                              compact
                              onPageChange={setHistoryPage}
                              page={safeHistoryPage}
                              pageSize={HISTORY_PAGE_SIZE}
                              total={selectedDetail.history.length}
                            />
                          </>
                        );
                      })()
                    : null}
                </div>
              ) : null}
            </article>
          ))}
        </div>
      )}

      <PaginationBar
        ariaLabel={t("bookReports.paginationAria")}
        compact
        disabled={loading}
        itemLabel={t("bookReports.paginationItemLabel")}
        onPageChange={(nextPage) => setOffset((nextPage - 1) * limit)}
        page={currentPage}
        pageSize={limit}
        total={total}
      />
    </section>
  );
}

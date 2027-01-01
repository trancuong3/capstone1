"use client";

import {
  ArrowLeft,
  ArrowRight,
  BookX,
  MicOff,
  ClipboardList,
  RefreshCw,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

import { formatGradeRange } from "@/components/books/book-card";
import { BookChildHeader } from "@/components/books/book-child-header";
import { BookCover } from "@/components/books/book-cover";
import { BookPageThumbnail } from "@/components/books/book-page-thumbnail";
import { BookContentReportDialog } from "@/components/books/book-content-report-dialog";
import { OfflinePackAndQrPanel } from "@/components/books/offline-pack-and-qr-panel";
import { PrintableBookQr } from "@/components/books/printable-book-qr";
import { QuietReadingPreview } from "@/components/reading/quiet-reading-preview";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { ReadingScreen } from "@/components/reading/reading-screen";
import type { OfflineSessionDescriptor } from "@/lib/offline/reading-pack-store";
import { OfflinePackControls } from "@/components/offline/offline-pack-controls";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useBookService } from "@/hooks/use-book-service";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { isServiceError } from "@/lib/api/service-error";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import {
  watchCatalogAccess,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { verifiedReadingRange } from "@/lib/reading/quiet-reading";
import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";

const BOOK_DETAIL_DEADLINE_MS = 20_000;

type DetailState =
  | { status: "loading" }
  | {
      status: "ready";
      book: BookDetailDTO;
      child: ChildProfileDTO;
      pages: BookPagePreviewDTO[];
      previewUnavailable: boolean;
    }
  | { status: "not-found" }
  | { status: "unavailable" }
  | { status: "error" };

interface BookDetailScreenProps {
  bookId: string;
}

// Hiển thị metadata và các trang có thể đọc của cuốn sách cho hồ sơ bé đang được xác nhận.
export function BookDetailScreen({ bookId }: BookDetailScreenProps) {
  const { formatPercent } = useI18n();
  const t = useTranslations("books");
  const tReading = useTranslations("reading");
  const tc = useTranslations("child");
  const mobileViewport = useIsMobileViewport();
  // Printing from a phone switches matchMedia to the paper width. Keep the
  // originating layout mounted until the dialog closes, including its focus.
  const [qrLayout, setQrLayout] = useState<"mobile" | "desktop" | null>(null);
  const isMobile = qrLayout === null ? mobileViewport : qrLayout === "mobile";
  const authRuntime = useAuthRuntime();
  const currentUserId = authRuntime.session?.user?.id ?? "";
  const actorGeneration = useApiActorGeneration();
  const bookService = useBookService();
  const searchParams = useSearchParams();
  // A scan identifies a page, not the reader. Only a direct book link from the
  // family picker should ask to change the selected child.
  const isScannedPage =
    searchParams.get("qr") === "1" ||
    searchParams.get("pageId") !== null ||
    searchParams.get("confidence") !== null;
  const { state: childState, retry: retryChild } = useValidatedSelectedChild(
    BOOK_DETAIL_DEADLINE_MS,
    isScannedPage ? null : searchParams.get("childId"),
  );
  const router = useRouter();
  const targetPageId = searchParams.get("pageId");
  const confidenceParam = searchParams.get("confidence");
  const targetConfidenceValue =
    confidenceParam === null ? Number.NaN : Number(confidenceParam);
  const targetConfidence = Number.isFinite(targetConfidenceValue)
    ? targetConfidenceValue
    : null;

  const [offlineSession, setOfflineSession] =
    useState<OfflineSessionDescriptor | null>(null);
  const [requestKey, setRequestKey] = useState(0);
  const [state, setState] = useState<DetailState>({ status: "loading" });
  const [selectedPage, setSelectedPage] = useState<BookPagePreviewDTO | null>(
    null,
  );
  const [selectedEndPageId, setSelectedEndPageId] = useState<string | null>(
    null,
  );
  const [quietKey, setQuietKey] = useState<string | null>(null);
  const quietButton = useRef<HTMLButtonElement>(null);
  const selectedEndPage =
    state.status === "ready"
      ? (state.pages.find((page) => page.page_id === selectedEndPageId) ?? null)
      : null;
  const verifiedPages = useMemo(
    () =>
      state.status === "ready"
        ? verifiedReadingRange(state.pages, selectedPage, selectedEndPage)
        : [],
    [state, selectedPage, selectedEndPage],
  );
  const [startState, setStartState] = useState<"idle" | "starting">("idle");
  const [reportTarget, setReportTarget] = useState<{
    pageId: string | null;
    pageNumber: number | null;
  } | null>(null);
  const [thumbnailPage, setThumbnailPage] = useState(1);
  const THUMBNAILS_PER_PAGE = 12;

  useEffect(() => {
    let isActive = true;
    const controller = new AbortController();
    const unsubscribe = watchCatalogAccess(currentUserId, bookId, () => {
      if (!isActive) return;
      isActive = false;
      controller.abort();
      setState({ status: "unavailable" });
      setOfflineSession(null);
      setQuietKey(null);
      setSelectedPage(null);
      setSelectedEndPageId(null);
      setReportTarget(null);
    });

    // Tải metadata và trang xem trước song song. Khi ảnh xem trước tạm thời chưa sẵn, giữ thông tin
    // sách để phụ huynh biết mình đang mở cuốn nào.
    async function loadDetail() {
      setState({ status: "loading" });
      setQuietKey(null);
      setSelectedPage(null);
      setSelectedEndPageId(null);
      setStartState("idle");

      if (childState.status !== "ready") return;
      const selectedChild = childState.child;

      try {
        // Bound the parallel authorization and preview reads together. A
        // reload/child change cancels both; a timeout exposes the existing
        // retry state, never an unverified page or previous authorization.
        const { book, previews } = await withRequestDeadline(
          async (signal) => {
            // A definitive refusal on either endpoint retires offline access
            // immediately, even if the other read is slow or fails first.
            function withdrawIfDenied(error: unknown) {
              if (
                isActive &&
                !signal.aborted &&
                currentUserId &&
                invalidatesOfflineCopy(error)
              ) {
                withholdEdition(currentUserId, bookId);
                if (
                  isServiceError(error) &&
                  error.code === "RESOURCE_NOT_FOUND"
                )
                  setState({ status: "not-found" });
              }
            }
            const bookRequest = bookService.get(bookId, signal);
            const previewRequest = bookService
              .listPages(bookId, signal)
              .then((data) => ({ ok: true as const, data }))
              .catch((error: unknown) => {
                withdrawIfDenied(error);
                return { ok: false as const, error };
              });
            const book = await bookRequest.catch((error: unknown) => {
              withdrawIfDenied(error);
              throw error;
            });
            const result = await previewRequest;
            if (result.ok) return { book, previews: result.data };
            if (isServiceError(result.error) && result.error.status === 503)
              return { book, previews: [] };
            throw result.error;
          },
          controller.signal,
          BOOK_DETAIL_DEADLINE_MS,
        );
        const pages = [...previews].sort(
          (left, right) => left.page_number - right.page_number,
        );
        const previewUnavailable = pages.length === 0;

        if (isActive) {
          setState({
            status: "ready",
            book,
            child: selectedChild,
            pages,
            previewUnavailable,
          });
          // Nếu có targetPageId truyền từ dashboard sang thì ưu tiên chọn trang đó
          const matchedPage = targetPageId
            ? pages.find((p) => p.page_id === targetPageId)
            : null;
          // Never silently substitute page 1 when OCR supplied an invalid pageId.
          const startPage = targetPageId
            ? (matchedPage ?? null)
            : (pages[0] ?? null);
          setSelectedPage(startPage);
          if (startPage) {
            const startIdx = pages.findIndex(
              (p) => p.page_id === startPage.page_id,
            );
            setThumbnailPage(
              startIdx >= 0
                ? Math.floor(startIdx / THUMBNAILS_PER_PAGE) + 1
                : 1,
            );
          } else {
            setThumbnailPage(1);
          }
          setSelectedEndPageId(
            pages[pages.length - 1]?.page_id ?? startPage?.page_id ?? null,
          );
        }
      } catch (error) {
        if (!isActive) {
          return;
        }

        if (isServiceError(error) && error.code === "RESOURCE_NOT_FOUND") {
          setState({ status: "not-found" });
          return;
        }

        if (isServiceError(error) && error.code === "CONTENT_INACTIVE") {
          setState({ status: "unavailable" });
          return;
        }

        setState({ status: "error" });
      }
    }

    void loadDetail();
    return () => {
      isActive = false;
      controller.abort();
      unsubscribe();
    };
  }, [
    actorGeneration,
    bookId,
    bookService,
    childState,
    currentUserId,
    requestKey,
    targetPageId,
  ]);

  useEffect(() => {
    if (
      state.status !== "ready" ||
      !targetPageId ||
      !state.pages.some((candidate) => candidate.page_id === targetPageId)
    ) {
      return;
    }
    const btn = document.getElementById("start-reading-button");
    if (btn) {
      const prefersReducedMotion =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      btn.scrollIntoView?.({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "center",
      });
      btn.focus();
    }
  }, [state, targetPageId]);

  // Dùng hồ sơ bé và phạm vi trang đang chọn để điều hướng sang phiên đọc của cuốn này.
  function handleStartReading() {
    if (
      state.status !== "ready" ||
      !state.child ||
      !selectedPage ||
      !selectedEndPageId ||
      selectedRangeHasGap ||
      startState === "starting"
    ) {
      return;
    }

    setStartState("starting");
    // Preparation also offers silent reading. Defer model downloads until a
    // microphone or voice action, preserving each device's existing cache.
    // Bước này chỉ chuyển lựa chọn sách và khoảng trang. Màn chuẩn bị sẽ kiểm tra lại hồ sơ
    // trước khi tạo phiên trên máy chủ.
    const params = new URLSearchParams({
      bookId: state.book.id,
      pageId: selectedPage.page_id,
      endPageId: selectedEndPageId,
    });
    if (targetConfidence !== null) {
      params.set("confidence", String(targetConfidence));
    }
    router.push(`/reading-preparation?${params.toString()}`);
  }

  const booksHref = "/books";

  if (childState.status === "loading" || childState.status === "redirecting") {
    return (
      <section
        aria-busy="true"
        className="mx-auto w-full max-w-[900px] px-4 py-8"
      >
        <ReadingWaitStatus
          label={tc("verification.loading")}
          testId="book-loading-child"
        />
        <Skeleton className="h-14 w-full max-w-sm rounded-card" />
      </section>
    );
  }

  if (childState.status === "error") {
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-4 px-4 py-8">
        <StatusMessage title={tc("verification.errorTitle")} tone="error">
          {tc("verification.errorBody")}
        </StatusMessage>
        <Button
          className="w-full sm:w-auto"
          onClick={retryChild}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {tc("verification.retry")}
        </Button>
      </section>
    );
  }

  if (state.status === "loading") {
    return (
      <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-6 px-4 py-4 sm:px-8 sm:py-8">
        <BookChildHeader
          child={null}
          mobileLabel={t("detail.loadingMobileLabel")}
        />
        <ReadingWaitStatus
          label={t("detail.loadingText")}
          testId="book-loading-detail"
        />
        <div
          aria-busy="true"
          aria-label={t("detail.loadingAria")}
          className="mx-auto flex w-full max-w-[1130px] flex-col gap-6 sm:flex-row sm:gap-12"
        >
          <Skeleton className="h-[196px] w-full rounded-card sm:h-[518px] sm:w-[307px]" />
          <div className="flex flex-1 flex-col gap-4">
            <Skeleton className="h-16 w-3/5" />
            <Skeleton className="h-7 w-2/5" />
            <Skeleton className="h-20 w-4/5" />
            <Skeleton className="h-16 w-full sm:w-[360px]" />
          </div>
        </div>
      </section>
    );
  }

  if (state.status === "not-found" || state.status === "unavailable") {
    const unavailable = state.status === "unavailable";

    return (
      <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-6 px-4 py-4 sm:px-8 sm:py-8">
        <BookChildHeader child={null} mobileLabel={t("detail.pageTitle")} />
        <div role="alert" className="mx-auto w-full max-w-[720px]">
          <EmptyState
            headingLevel={1}
            action={
              <ButtonLink
                className="max-w-80"
                href={booksHref}
                variant="secondary"
              >
                <ArrowLeft
                  aria-hidden="true"
                  className="viread-rtl-flip size-5"
                />
                {t("detail.backToLibrary")}
              </ButtonLink>
            }
            description={
              unavailable
                ? t("detail.unavailableDescription")
                : t("detail.notFoundDescription")
            }
            icon={<BookX aria-hidden="true" className="size-10 text-primary" />}
            title={
              unavailable
                ? t("detail.unavailableTitle")
                : t("detail.notFoundTitle")
            }
          />
        </div>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-6 px-4 py-4 sm:px-8 sm:py-8">
        <BookChildHeader child={null} mobileLabel={t("detail.pageTitle")} />
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4">
          <StatusMessage title={t("detail.loadErrorTitle")} tone="error">
            {t("catalog.loadErrorBody")}
          </StatusMessage>
          <Button
            className="w-full sm:w-auto sm:self-start sm:px-8"
            onClick={() => setRequestKey((key) => key + 1)}
            variant="secondary"
          >
            <RefreshCw aria-hidden="true" className="size-5" />
            {t("catalog.retry")}
          </Button>
        </div>
      </section>
    );
  }

  const { book, child, pages, previewUnavailable } = state;
  // Keep the reader in the book bundle so opening a downloaded pack does
  // not need a network navigation or a cached copy of authenticated HTML.
  if (
    offlineSession &&
    offlineSession.parentAccountId ===
      (currentUserId || authRuntime.initialUserId) &&
    offlineSession.childProfileId === child.id &&
    offlineSession.bookId === book.id &&
    book.id === bookId
  ) {
    return (
      <div data-testid="inline-offline-book">
        <Button
          type="button"
          variant="quiet"
          fullWidth={false}
          onClick={() => setOfflineSession(null)}
        >
          <ArrowLeft aria-hidden="true" className="size-4" />
          {book.title}
        </Button>
        <ReadingScreen
          initialUiState="reading"
          reconnectMode="recover"
          sessionId={offlineSession.sessionId}
        />
      </div>
    );
  }
  const selectedRangePages =
    selectedPage && selectedEndPage
      ? pages.filter(
          (candidate) =>
            candidate.page_number >= selectedPage.page_number &&
            candidate.page_number <= selectedEndPage.page_number,
        )
      : [];
  const selectedRangeHasGap =
    selectedRangePages.some(
      (candidate, index) =>
        candidate.page_number !==
        (index === 0
          ? selectedPage?.page_number
          : (selectedRangePages[index - 1]?.page_number ?? 0) + 1),
    ) ||
    Boolean(
      selectedPage &&
      selectedEndPage &&
      (selectedRangePages[0]?.page_number !== selectedPage.page_number ||
        selectedRangePages[selectedRangePages.length - 1]?.page_number !==
          selectedEndPage.page_number),
    );

  const canReadQuietly =
    verifiedPages.length > 0 &&
    book.id === bookId &&
    book.lifecycle_status === "ACTIVE" &&
    childState.child.id === child.id &&
    (!currentUserId || child.parent_id === currentUserId);
  const quietContext = JSON.stringify([
    actorGeneration,
    currentUserId,
    child.id,
    bookId,
    targetPageId,
    selectedPage?.page_id,
    selectedEndPageId,
    requestKey,
  ]);
  if (canReadQuietly && quietKey === quietContext) {
    return (
      <div className="mx-auto w-full max-w-[860px] px-3 py-3 sm:p-6">
        <QuietReadingPreview
          key={quietContext}
          book={book}
          range={verifiedPages}
          ownerId={currentUserId || null}
          actorGeneration={actorGeneration}
          onExit={() => {
            setQuietKey(null);
            requestAnimationFrame(() => quietButton.current?.focus());
          }}
        />
      </div>
    );
  }

  const readingActions = (
    <div
      className={
        canReadQuietly
          ? "grid w-full max-w-[540px] grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-stretch gap-2 md:gap-3"
          : "w-full md:max-w-[360px]"
      }
    >
      {canReadQuietly ? (
        <button
          ref={quietButton}
          type="button"
          className="inline-flex min-h-12 min-w-0 items-center justify-center gap-1.5 rounded-control border border-primary/40 bg-sky px-1.5 py-2 text-sm font-bold text-primary-hover hover:bg-border focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-55 md:min-h-16 md:gap-2 md:px-3 md:text-base"
          aria-label={tReading("preparation.quietOpen")}
          title={tReading("preparation.quietOpen")}
          disabled={startState === "starting"}
          onClick={() => setQuietKey(quietContext)}
        >
          <MicOff
            className="hidden size-4 shrink-0 min-[360px]:block md:size-5"
            aria-hidden="true"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {tReading("preparation.quietShort")}
          </span>
        </button>
      ) : null}
      <Button
        id="start-reading-button"
        className="min-h-12 w-full min-w-0 gap-1.5 px-2 py-2 text-sm md:min-h-16 md:gap-2 md:px-4 md:text-button"
        disabled={
          !selectedPage ||
          !selectedEndPage ||
          selectedRangeHasGap ||
          pages.length === 0
        }
        isLoading={startState === "starting"}
        onClick={handleStartReading}
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {startState === "starting"
            ? t("detail.preparingButton")
            : t("detail.prepareButton")}
        </span>
        {startState === "idle" ? (
          <ArrowRight
            aria-hidden="true"
            className="viread-rtl-flip hidden size-5 shrink-0 min-[380px]:block"
          />
        ) : null}
      </Button>
    </div>
  );

  const bookSummary =
    book.title === "Chú Mèo Nhỏ"
      ? t("detail.summaryLittleCat")
      : t("detail.summaryDefault", {
          title: book.title.toLocaleLowerCase("vi"),
        });

  const offlineControls = (
    <OfflinePackControls
      key={JSON.stringify([actorGeneration, currentUserId, child.id, book.id])}
      onOpenOffline={setOfflineSession}
      bookId={book.id}
      bookTitle={book.title}
      estimatedPageCount={pages.length || 4}
      parentAccountId={currentUserId || null}
      childProfileId={child.id}
      child={child}
    />
  );

  const printableQr = (
    <PrintableBookQr
      book={book}
      open={qrLayout !== null}
      onOpenChange={(open) =>
        setQrLayout(open ? (isMobile ? "mobile" : "desktop") : null)
      }
      pages={pages}
      startPageId={selectedPage?.page_id ?? null}
    />
  );

  if (isMobile) {
    return (
      <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-4 px-3.5 pt-0 pb-28">
        {reportTarget ? (
          <BookContentReportDialog
            bookId={book.id}
            bookTitle={book.title}
            onClose={() => setReportTarget(null)}
            pageId={reportTarget.pageId}
            pageNumber={reportTarget.pageNumber}
          />
        ) : null}
        <BookChildHeader
          backHref={booksHref}
          child={child}
          fullBleedDesktop
          mobileLabel={t("detail.pageTitle")}
        />

        <div className="flex flex-col gap-4 rounded-card border border-border bg-white p-4 shadow-xs">
          <div className="flex items-start gap-3.5">
            <BookCover
              book={book}
              className="shrink-0 rounded-card border border-border/60"
              showTitle={false}
              size="medium"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              {book.visibility_scope === "PARENT_PRIVATE" ? (
                <span className="inline-flex w-fit items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                  {t("card.privateFamilyBadge")}
                </span>
              ) : null}
              <h1
                className="viread-learning-content break-words text-xl font-extrabold leading-snug text-ink"
                dir="ltr"
                lang="vi"
              >
                {book.title}
              </h1>
              <p className="text-sm text-muted">
                {book.author ? (
                  <span className="viread-learning-content" dir="ltr" lang="vi">
                    {book.author}
                  </span>
                ) : (
                  t("card.authorPending")
                )}{" "}
                ·{" "}
                <span className="font-semibold text-primary">
                  {formatGradeRange(book, t)}
                </span>
              </p>
              {targetPageId &&
              targetConfidence !== null &&
              targetConfidence >= 0 &&
              targetConfidence <= 1 ? (
                <p className="text-xs font-semibold text-primary">
                  {t("detail.confidenceLabel", {
                    percent: Math.round(targetConfidence * 100),
                  })}{" "}
                  <span className="sr-only">
                    ({formatPercent(targetConfidence)})
                  </span>
                </p>
              ) : null}
            </div>
          </div>
          <p className="border-t border-border/60 pt-3 text-sm leading-relaxed text-ink">
            {bookSummary}
          </p>
        </div>

        {targetPageId && !selectedPage ? (
          <StatusMessage
            title={t("detail.matchedPageMissingTitle")}
            tone="warning"
          >
            {t("detail.matchedPageMissingDescription")}
          </StatusMessage>
        ) : null}

        <div className="flex flex-col gap-3 rounded-card border border-border bg-white p-4 shadow-xs">
          {selectedPage && selectedEndPage ? (
            <section className="rounded-control bg-sky px-3.5 py-3">
              <h2 className="text-sm font-extrabold text-ink">
                {t("detail.readingRangeHeading", {
                  start: selectedPage.page_number,
                  end: selectedEndPage.page_number,
                })}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                {t("detail.readingRangeValidPages", {
                  count: selectedRangePages.length,
                })}
              </p>
            </section>
          ) : null}

          <div className="grid grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)] gap-2 min-[400px]:grid-cols-2 min-[400px]:gap-3">
            <div className="flex min-h-[84px] min-w-0 flex-col justify-between gap-1.5 rounded-control border border-border bg-canvas/50 p-3">
              <span className="text-xs font-semibold text-ink">
                {t("detail.startPageLabel")}
              </span>
              <span className="text-base font-bold text-primary">
                {selectedPage
                  ? t("detail.pageNumberOption", {
                      page: selectedPage.page_number,
                    })
                  : t("detail.noPageSelected")}
              </span>
            </div>
            <div className="flex min-h-[84px] min-w-0 flex-col justify-between gap-1.5 rounded-control border border-border bg-white p-2.5 min-[400px]:p-3">
              <label
                className="text-xs font-semibold text-ink"
                htmlFor="reading-end-page"
              >
                {t("detail.endPageLabel")}
              </label>
              <select
                className="min-h-11 w-full min-w-0 rounded-control border border-border bg-white px-1 text-base text-ink min-[400px]:px-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                disabled={
                  !selectedPage ||
                  pages.length === 0 ||
                  startState === "starting"
                }
                id="reading-end-page"
                onChange={(event) => {
                  setSelectedEndPageId(event.target.value || null);
                  setStartState("idle");
                }}
                value={selectedEndPageId ?? ""}
              >
                {pages
                  .filter((candidate) =>
                    selectedPage
                      ? candidate.page_number >= selectedPage.page_number
                      : false,
                  )
                  .map((candidate) => (
                    <option key={candidate.page_id} value={candidate.page_id}>
                      {t("detail.pageNumberOption", {
                        page: candidate.page_number,
                      })}
                    </option>
                  ))}
              </select>
            </div>
          </div>

          {selectedRangeHasGap ? (
            <StatusMessage title={t("detail.nonContiguousTitle")} tone="error">
              {t("detail.nonContiguousDescription")}
            </StatusMessage>
          ) : null}
        </div>

        <div className="flex flex-col gap-3">
          {previewUnavailable ? (
            <div className="flex flex-col gap-2.5">
              <StatusMessage
                title={t("detail.previewPendingTitle")}
                tone="info"
              >
                {t("detail.previewPendingDescription")}
              </StatusMessage>
              <Button
                className="w-full"
                onClick={() => setRequestKey((key) => key + 1)}
                size="touch"
                variant="secondary"
              >
                <RefreshCw aria-hidden="true" className="size-5" />
                {t("detail.retryImages")}
              </Button>
            </div>
          ) : null}
          <div
            aria-label={t("detail.previewGridAria")}
            className="no-scrollbar -mx-3.5 flex gap-3 overflow-x-auto px-3.5 pb-1"
          >
            {pages
              .slice(
                (thumbnailPage - 1) * THUMBNAILS_PER_PAGE,
                thumbnailPage * THUMBNAILS_PER_PAGE,
              )
              .map((page) => (
                <BookPageThumbnail
                  bookId={book.id}
                  ownerId={currentUserId}
                  isSelected={selectedPage?.page_id === page.page_id}
                  key={page.page_id}
                  onSelect={(nextPage) => {
                    setSelectedPage(nextPage);
                    setSelectedEndPageId((currentEndId) => {
                      const currentEnd = pages.find(
                        (candidate) => candidate.page_id === currentEndId,
                      );
                      return !currentEnd ||
                        currentEnd.page_number < nextPage.page_number
                        ? nextPage.page_id
                        : currentEnd.page_id;
                    });
                    setStartState("idle");
                  }}
                  page={page}
                />
              ))}
          </div>
          {pages.length > THUMBNAILS_PER_PAGE ? (
            <PaginationBar
              ariaLabel={t("detail.previewPaginationAria")}
              className="mt-1"
              compact
              itemLabel={t("detail.previewPaginationItemLabel")}
              onPageChange={setThumbnailPage}
              page={thumbnailPage}
              pageSize={THUMBNAILS_PER_PAGE}
              total={pages.length}
            />
          ) : null}
        </div>

        {offlineControls}

        <div className="rounded-card border border-border bg-white p-4 shadow-xs">
          {printableQr}
        </div>

        <div className="rounded-card border border-border bg-white p-4 shadow-xs">
          {book.visibility_scope === "PARENT_PRIVATE" ? (
            <ButtonLink
              href={`/my-books/${encodeURIComponent(book.id)}`}
              size="touch"
              variant="secondary"
            >
              {t("detail.manageInMyBooks")}
            </ButtonLink>
          ) : (
            <div
              aria-label={t("detail.reportMenuAria")}
              className="flex flex-col gap-2"
              role="group"
            >
              <ButtonLink href="/book-reports" size="touch" variant="quiet">
                <ClipboardList aria-hidden="true" className="size-4" />{" "}
                {t("detail.myReportsButton")}
              </ButtonLink>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  onClick={() =>
                    setReportTarget({ pageId: null, pageNumber: null })
                  }
                  size="touch"
                  variant="secondary"
                >
                  {t("detail.reportBookButton")}
                </Button>
                <Button
                  disabled={!selectedPage}
                  onClick={() =>
                    selectedPage
                      ? setReportTarget({
                          pageId: selectedPage.page_id,
                          pageNumber: selectedPage.page_number,
                        })
                      : undefined
                  }
                  size="touch"
                  variant="secondary"
                >
                  {t("detail.reportPageButton")}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-white/95 ps-3 pe-24 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:pe-52 shadow-[0_-4px_16px_rgba(35,62,64,0.08)] backdrop-blur-sm">
          {readingActions}
        </div>
      </section>
    );
  }

  return (
    <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-4 px-4 py-4 sm:gap-6 sm:px-8 sm:py-8">
      {reportTarget ? (
        <BookContentReportDialog
          bookId={book.id}
          bookTitle={book.title}
          onClose={() => setReportTarget(null)}
          pageId={reportTarget.pageId}
          pageNumber={reportTarget.pageNumber}
        />
      ) : null}
      <BookChildHeader
        backHref={booksHref}
        child={child}
        fullBleedDesktop
        mobileLabel={book.title}
      />

      <div className="mx-auto flex w-full max-w-[1130px] flex-col gap-4 sm:flex-row sm:items-start sm:gap-12">
        <article className="flex w-full shrink-0 flex-col gap-3 rounded-card border border-border bg-white p-4 sm:w-[306px]">
          <BookCover book={book} className="aspect-[3/4] h-auto max-w-none" />
          <p className="text-sm font-medium text-muted">
            {book.author ? (
              <span className="viread-learning-content" dir="ltr" lang="vi">
                {book.author}
              </span>
            ) : (
              t("card.authorPending")
            )}
          </p>
          <p className="text-sm font-semibold text-primary">
            {formatGradeRange(book, t)}
          </p>
          <div className="border-t border-border pt-4">{printableQr}</div>
        </article>

        <div className="flex min-w-0 flex-1 flex-col gap-4">
          {book.visibility_scope === "PARENT_PRIVATE" ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-800">
                {t("card.privateFamilyBadge")}
              </span>
              <span className="text-xs text-muted">
                {t("detail.privateFamilyNote")}
              </span>
            </div>
          ) : null}
          <h1
            className="viread-learning-content break-words text-heading font-extrabold leading-tight text-ink sm:text-4xl"
            dir="ltr"
            lang="vi"
          >
            {book.title}
          </h1>
          {targetPageId &&
          targetConfidence !== null &&
          targetConfidence >= 0 &&
          targetConfidence <= 1 ? (
            <p className="text-sm text-primary">
              {t("detail.confidenceLabel", {
                percent: Math.round(targetConfidence * 100),
              })}{" "}
              <span className="sr-only">
                ({formatPercent(targetConfidence)})
              </span>
            </p>
          ) : null}
          {book.visibility_scope === "PARENT_PRIVATE" ? (
            <div className="order-last flex flex-wrap gap-2 border-t border-border pt-4">
              <ButtonLink
                href={`/my-books/${encodeURIComponent(book.id)}`}
                variant="secondary"
                className="min-h-11 w-full text-xs sm:min-h-12 sm:w-auto sm:text-button"
              >
                {t("detail.manageInMyBooks")}
              </ButtonLink>
            </div>
          ) : (
            <div
              aria-label={t("detail.reportMenuAria")}
              role="group"
              className="order-last flex flex-wrap gap-2 border-t border-border pt-4"
            >
              <ButtonLink
                href="/book-reports"
                variant="quiet"
                className="min-h-11 w-auto px-3.5 py-2 text-xs sm:min-h-12 sm:px-4 sm:py-2 sm:text-button"
              >
                <ClipboardList aria-hidden="true" className="size-4" />{" "}
                {t("detail.myReportsButton")}
              </ButtonLink>
              <Button
                className="min-h-11 w-auto px-3.5 py-2 text-xs sm:min-h-12 sm:px-4 sm:py-2 sm:text-button"
                onClick={() =>
                  setReportTarget({ pageId: null, pageNumber: null })
                }
                variant="secondary"
              >
                {t("detail.reportBookButton")}
              </Button>
              <Button
                className="min-h-11 w-auto px-3.5 py-2 text-xs sm:min-h-12 sm:px-4 sm:py-2 sm:text-button"
                disabled={!selectedPage}
                onClick={() =>
                  selectedPage
                    ? setReportTarget({
                        pageId: selectedPage.page_id,
                        pageNumber: selectedPage.page_number,
                      })
                    : undefined
                }
                variant="secondary"
              >
                {t("detail.reportPageButton")}
              </Button>
            </div>
          )}

          <p className="text-sm leading-relaxed text-ink sm:text-xl sm:font-medium sm:leading-7">
            {bookSummary}
          </p>

          <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-white/95 px-3.5 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(35,62,64,0.08)] backdrop-blur-sm sm:static sm:z-auto sm:border-0 sm:bg-transparent sm:p-0 sm:shadow-none sm:backdrop-blur-none">
            {readingActions}
          </div>

          {offlineControls}

          {targetPageId && !selectedPage ? (
            <StatusMessage
              title={t("detail.matchedPageMissingTitle")}
              tone="warning"
            >
              {t("detail.matchedPageMissingDescription")}
            </StatusMessage>
          ) : null}

          {selectedPage && selectedEndPage ? (
            <section className="rounded-card bg-sky p-4">
              <h2 className="font-extrabold text-ink">
                {t("detail.readingRangeHeading", {
                  start: selectedPage.page_number,
                  end: selectedEndPage.page_number,
                })}
              </h2>
              <p className="mt-2 text-body text-muted">
                {t("detail.readingRangeValidPages", {
                  count: selectedRangePages.length,
                })}
              </p>
            </section>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex min-h-[96px] flex-col gap-1 rounded-control border border-border bg-white p-4">
              <span className="text-sm font-semibold text-ink">
                {t("detail.startPageLabel")}
              </span>
              <span className="text-body text-primary">
                {selectedPage
                  ? t("detail.pageNumberOption", {
                      page: selectedPage.page_number,
                    })
                  : t("detail.noPageSelected")}
              </span>
            </div>
            <div className="flex min-h-[96px] flex-col gap-1 rounded-control border border-border bg-white p-4">
              <label
                className="text-sm font-semibold text-ink"
                htmlFor="reading-end-page"
              >
                {t("detail.endPageLabel")}
              </label>
              <select
                className="min-h-11 rounded-control border border-border bg-white px-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:px-3 sm:text-body"
                disabled={
                  !selectedPage ||
                  pages.length === 0 ||
                  startState === "starting"
                }
                id="reading-end-page"
                onChange={(event) => {
                  setSelectedEndPageId(event.target.value || null);
                  setStartState("idle");
                }}
                value={selectedEndPageId ?? ""}
              >
                {pages
                  .filter((candidate) =>
                    selectedPage
                      ? candidate.page_number >= selectedPage.page_number
                      : false,
                  )
                  .map((candidate) => (
                    <option key={candidate.page_id} value={candidate.page_id}>
                      {t("detail.pageNumberOption", {
                        page: candidate.page_number,
                      })}
                    </option>
                  ))}
              </select>
            </div>
            {selectedRangeHasGap ? (
              <div className="sm:col-span-2">
                <StatusMessage
                  title={t("detail.nonContiguousTitle")}
                  tone="error"
                >
                  {t("detail.nonContiguousDescription")}
                </StatusMessage>
              </div>
            ) : null}
          </div>

          {pages.length > 0 && child ? (
            <OfflinePackAndQrPanel
              key={JSON.stringify([
                currentUserId,
                child.id,
                book.id,
                ...pages.map((page) => page.current_verified_revision_id),
              ])}
              book={book}
              child={child}
              pages={pages}
              startPageId={selectedPage?.page_id ?? null}
              userId={currentUserId}
            />
          ) : null}

          <div className="order-3">
            {previewUnavailable ? (
              <div className="mb-4 flex flex-col gap-3">
                <StatusMessage
                  title={t("detail.previewPendingTitle")}
                  tone="info"
                >
                  {t("detail.previewPendingDescription")}
                </StatusMessage>
                <Button
                  className="w-full sm:w-auto sm:self-start"
                  onClick={() => setRequestKey((key) => key + 1)}
                  variant="secondary"
                >
                  <RefreshCw aria-hidden="true" className="size-5" />
                  {t("detail.retryImages")}
                </Button>
              </div>
            ) : null}
            {(() => {
              const totalThumbnailPages = Math.max(
                1,
                Math.ceil(pages.length / THUMBNAILS_PER_PAGE),
              );
              const safeThumbnailPage = Math.min(
                Math.max(1, thumbnailPage),
                totalThumbnailPages,
              );
              return (
                <>
                  <div
                    aria-label={t("detail.previewGridAria")}
                    className="flex gap-4 overflow-x-auto pb-1"
                  >
                    {pages
                      .slice(
                        (safeThumbnailPage - 1) * THUMBNAILS_PER_PAGE,
                        safeThumbnailPage * THUMBNAILS_PER_PAGE,
                      )
                      .map((page) => (
                        <BookPageThumbnail
                          bookId={book.id}
                          ownerId={currentUserId}
                          isSelected={selectedPage?.page_id === page.page_id}
                          key={page.page_id}
                          onSelect={(nextPage) => {
                            setSelectedPage(nextPage);
                            setSelectedEndPageId((currentEndId) => {
                              const currentEnd = pages.find(
                                (candidate) =>
                                  candidate.page_id === currentEndId,
                              );
                              return !currentEnd ||
                                currentEnd.page_number < nextPage.page_number
                                ? nextPage.page_id
                                : currentEnd.page_id;
                            });
                            setStartState("idle");
                          }}
                          page={page}
                        />
                      ))}
                  </div>
                  {pages.length > THUMBNAILS_PER_PAGE ? (
                    <PaginationBar
                      ariaLabel={t("detail.previewPaginationAria")}
                      className="mt-3"
                      compact
                      itemLabel={t("detail.previewPaginationItemLabel")}
                      onPageChange={setThumbnailPage}
                      page={safeThumbnailPage}
                      pageSize={THUMBNAILS_PER_PAGE}
                      total={pages.length}
                    />
                  ) : null}
                </>
              );
            })()}
          </div>
        </div>
      </div>
    </section>
  );
}

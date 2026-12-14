"use client";

import {
  ArrowLeft,
  ArrowRight,
  BookX,
  ClipboardList,
  RefreshCw,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

import { formatGradeRange } from "@/components/books/book-card";
import { BookChildHeader } from "@/components/books/book-child-header";
import { BookCover } from "@/components/books/book-cover";
import { BookPageThumbnail } from "@/components/books/book-page-thumbnail";
import { BookContentReportDialog } from "@/components/books/book-content-report-dialog";
import { OfflinePackAndQrPanel } from "@/components/books/offline-pack-and-qr-panel";
import { PrintableBookQr } from "@/components/books/printable-book-qr";
import { ReadingScreen } from "@/components/reading/reading-screen";
import type { OfflineSessionDescriptor } from "@/lib/offline/reading-pack-store";
import { OfflinePackControls } from "@/components/offline/offline-pack-controls";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { publishBottomBarHeight } from "@/components/layout/bottom-bar-height";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useBookService } from "@/hooks/use-book-service";
import { useChildService } from "@/hooks/use-child-service";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { isServiceError } from "@/lib/api/service-error";
import { canPrefetchReadingData } from "@/lib/reading/reading-prefetch";
import { preloadReadingVoiceEngines } from "@/lib/reading/voice-preloader";
import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";

type DetailState =
  | { status: "loading" }
  | {
      status: "ready";
      book: BookDetailDTO;
      child: ChildProfileDTO;
      pages: BookPagePreviewDTO[];
      previewLoading: boolean;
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
  const tc = useTranslations("child");
  const mobileViewport = useIsMobileViewport();
  // Printing from a phone switches matchMedia to the paper width. Keep the
  // originating layout mounted until the dialog closes, including its focus.
  const [qrLayout, setQrLayout] = useState<"mobile" | "desktop" | null>(null);
  const isMobile = qrLayout === null ? mobileViewport : qrLayout === "mobile";
  const authRuntime = useAuthRuntime();
  const currentUserId = authRuntime.session?.user?.id ?? "";
  const bookService = useBookService();
  const childService = useChildService();
  const { state: childState, retry: retryChild } = useValidatedSelectedChild();
  const router = useRouter();
  const searchParams = useSearchParams();
  const targetPageId = searchParams.get("pageId");
  const targetEndPageId = searchParams.get("endPageId");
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
  const [startState, setStartState] = useState<"idle" | "starting">("idle");
  const [reportTarget, setReportTarget] = useState<{
    pageId: string | null;
    pageNumber: number | null;
  } | null>(null);
  const [thumbnailPage, setThumbnailPage] = useState(1);
  const THUMBNAILS_PER_PAGE = 12;

  useEffect(() => {
    let isActive = true;

    // Tải metadata và trang xem trước song song. Khi ảnh xem trước tạm thời chưa sẵn, giữ thông tin
    // sách để phụ huynh biết mình đang mở cuốn nào.
    async function loadDetail() {
      setState({ status: "loading" });
      setSelectedPage(null);
      setSelectedEndPageId(null);
      setStartState("idle");

      if (childState.status !== "ready") return;
      const selectedChild = childState.child;

      try {
        const bookPromise = bookService.get(bookId);
        const pagesPromise = bookService
          .listPages(bookId)
          .then((result) => ({ ok: true as const, pages: result }))
          .catch((error: unknown) => ({ ok: false as const, error }));

        const book = await bookPromise;
        if (!isActive) return;
        // Preview signing may take longer than metadata. Show the book now,
        // keeping reading disabled until the server confirms the page range.
        setState({
          status: "ready",
          book,
          child: selectedChild,
          pages: [],
          previewLoading: true,
          previewUnavailable: false,
        });

        let pages: BookPagePreviewDTO[] = [];
        let previewUnavailable = false;
        const pagesOutcome = await pagesPromise;
        if (pagesOutcome.ok) {
          pages = [...pagesOutcome.pages].sort(
            (left, right) => left.page_number - right.page_number,
          );
          previewUnavailable = pages.length === 0;
        } else if (
          isServiceError(pagesOutcome.error) &&
          pagesOutcome.error.status === 503
        ) {
          previewUnavailable = true;
        } else {
          throw pagesOutcome.error;
        }

        if (isActive) {
          setState({
            status: "ready",
            book,
            child: selectedChild,
            pages,
            previewLoading: false,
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
          const endPage = targetEndPageId
            ? pages.find((candidate) => candidate.page_id === targetEndPageId)
            : pages.at(-1);
          // Never silently expand a saved range if a page has since been withdrawn.
          setSelectedEndPageId(
            startPage && endPage && endPage.page_number >= startPage.page_number
              ? endPage.page_id
              : null,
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
    };
  }, [
    bookId,
    bookService,
    childState,
    currentUserId,
    requestKey,
    targetPageId,
    targetEndPageId,
  ]);

  useEffect(() => {
    if (state.status !== "ready" || state.previewLoading) return;
    const initialPage = selectedPage ?? state.pages[0] ?? null;
    void preloadReadingVoiceEngines({
      bookId: state.book.id,
      pageId: initialPage?.page_id ?? null,
      pageRevisionId: initialPage?.current_verified_revision_id ?? null,
      isPrivateBook: state.book.visibility_scope === "PARENT_PRIVATE",
    });
  }, [selectedPage, state]);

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

  const pages = state.status === "ready" ? state.pages : [];
  const selectedEndPage =
    pages.find((candidate) => candidate.page_id === selectedEndPageId) ?? null;
  const selectedRangePages =
    selectedPage && selectedEndPage
      ? pages.filter(
          (candidate) =>
            candidate.page_number >= selectedPage.page_number &&
            candidate.page_number <= selectedEndPage.page_number,
        )
      : [];
  const selectedRangeHasGap =
    Boolean(selectedPage && targetEndPageId && !selectedEndPage) ||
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
  const preparationParams =
    state.status === "ready" &&
    !state.previewLoading &&
    state.book.id === bookId &&
    childState.status === "ready" &&
    state.child.id === childState.child.id &&
    selectedPage &&
    selectedEndPage &&
    !selectedRangeHasGap
      ? new URLSearchParams({
          bookId: state.book.id,
          pageId: selectedPage.page_id,
          endPageId: selectedEndPage.page_id,
        })
      : null;
  if (targetConfidence !== null && selectedPage?.page_id === targetPageId) {
    preparationParams?.set("confidence", String(targetConfidence));
  }
  const preparationHref = preparationParams
    ? `/reading-preparation?${preparationParams.toString()}`
    : null;

  // Let rapid selection changes settle. An immediate click should only start
  // the real navigation, without a second server request for the same route.
  useEffect(() => {
    if (!preparationHref || startState !== "idle" || !canPrefetchReadingData())
      return;
    const timer = setTimeout(() => router.prefetch?.(preparationHref), 220);
    return () => clearTimeout(timer);
  }, [preparationHref, router, startState]);

  // Warm the existing, scoped child read while a valid range is visible.
  // Starting a session still validates this profile and the mic permission.
  const profileId =
    preparationHref && childState.status === "ready"
      ? childState.child.id
      : null;
  useEffect(() => {
    if (!profileId || !currentUserId || !canPrefetchReadingData()) return;
    void childService.get(profileId).catch(() => undefined);
  }, [profileId, currentUserId, childService]);

  function handleStartReading() {
    if (
      state.status !== "ready" ||
      !preparationHref ||
      !selectedPage ||
      startState === "starting"
    )
      return;

    setStartState("starting");
    // Immediately start preloading STT (WASM/Android) & TTS voices on click so
    // engines are warm BEFORE the child even enters the reading page!
    void preloadReadingVoiceEngines({
      bookId: state.book.id,
      pageId: selectedPage.page_id,
      pageRevisionId: selectedPage.current_verified_revision_id,
      isPrivateBook: state.book.visibility_scope === "PARENT_PRIVATE",
    });
    // Keep the current history entry in sync for the browser's Back button,
    // without adding an extra step or storing any profile or media data.
    if (
      selectedEndPage &&
      (selectedPage.page_id !== (targetPageId ?? pages[0]?.page_id) ||
        selectedEndPage.page_id !== (targetEndPageId ?? pages.at(-1)?.page_id))
    ) {
      const url = new URL(window.location.href);
      url.searchParams.set("pageId", selectedPage.page_id);
      url.searchParams.set("endPageId", selectedEndPage.page_id);
      if (selectedPage.page_id !== targetPageId)
        url.searchParams.delete("confidence");
      window.history.replaceState(null, "", url);
    }
    router.push(preparationHref);
  }

  const booksHref = "/books";

  if (childState.status === "loading" || childState.status === "redirecting") {
    return (
      <section
        aria-busy="true"
        className="mx-auto w-full max-w-[900px] px-4 py-8"
      >
        <span className="sr-only" role="status">
          {tc("verification.loading")}
        </span>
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
        <div
          aria-busy="true"
          aria-label={t("detail.loadingAria")}
          className="mx-auto flex w-full max-w-[1130px] flex-col gap-6 sm:flex-row sm:gap-12"
        >
          <span className="sr-only" role="status">
            {t("detail.loadingText")}
          </span>
          <Skeleton className="h-[518px] w-full rounded-card sm:w-[307px]" />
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
        <div className="mx-auto w-full max-w-[720px]">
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

  const { book, child, previewLoading, previewUnavailable } = state;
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
          syncPageToUrl={false}
        />
      </div>
    );
  }
  const previewSkeleton = previewLoading ? (
    <div aria-busy="true" role="status" className="flex gap-3">
      <span className="sr-only">{t("detail.loadingText")}</span>
      <Skeleton className="h-28 w-20 rounded-card" />
      <Skeleton className="h-28 w-20 rounded-card" />
    </div>
  ) : null;

  const bookSummary =
    book.title === "Chú Mèo Nhỏ"
      ? t("detail.summaryLittleCat")
      : t("detail.summaryDefault", {
          title: book.title.toLocaleLowerCase("vi"),
        });

  const offlinePackControls = (
    <OfflinePackControls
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

        {!previewLoading && targetPageId && !selectedPage ? (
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

          <div className="grid grid-cols-2 gap-3">
            <div className="flex min-h-[84px] flex-col justify-between gap-1.5 rounded-control border border-border bg-canvas/50 p-3">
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
            <div className="flex min-h-[84px] flex-col justify-between gap-1.5 rounded-control border border-border bg-white p-3">
              <label
                className="text-xs font-semibold text-ink"
                htmlFor="reading-end-page"
              >
                {t("detail.endPageLabel")}
              </label>
              <select
                className="min-h-11 w-full rounded-control border border-border bg-white px-2.5 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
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
                {!selectedEndPageId && (
                  <option value="" disabled>
                    {t("detail.noPageSelected")}
                  </option>
                )}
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
          {previewSkeleton}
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

        {offlinePackControls}

        <div className="rounded-card border border-border bg-white p-4 shadow-xs">
          {printableQr}
        </div>

        <div className="rounded-card border border-border bg-white p-4 shadow-xs">
          {book.visibility_scope === "PARENT_PRIVATE" ? (
            <ButtonLink
              prefetch={false}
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
              <ButtonLink
                prefetch={false}
                href="/book-reports"
                size="touch"
                variant="quiet"
              >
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

        <div
          ref={publishBottomBarHeight}
          className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-white/95 px-4 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(35,62,64,0.08)] backdrop-blur-sm"
        >
          <Button
            id="start-reading-button"
            className="min-h-12 w-full"
            disabled={!preparationHref}
            isLoading={startState === "starting"}
            onClick={handleStartReading}
          >
            {startState === "starting"
              ? t("detail.preparingButton")
              : t("detail.prepareButton")}
            {startState === "idle" ? (
              <ArrowRight
                aria-hidden="true"
                className="viread-rtl-flip size-5"
              />
            ) : null}
          </Button>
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
                prefetch={false}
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
                prefetch={false}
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

          <div
            ref={publishBottomBarHeight}
            className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-white/95 px-3.5 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(35,62,64,0.08)] backdrop-blur-sm sm:static sm:z-auto sm:border-0 sm:bg-transparent sm:p-0 sm:shadow-none sm:backdrop-blur-none"
          >
            <Button
              id="start-reading-button"
              className="min-h-12 w-full sm:min-h-16 sm:w-[360px]"
              disabled={!preparationHref}
              isLoading={startState === "starting"}
              onClick={handleStartReading}
            >
              {startState === "starting"
                ? t("detail.preparingButton")
                : t("detail.prepareButton")}
              {startState === "idle" ? (
                <ArrowRight
                  aria-hidden="true"
                  className="viread-rtl-flip size-5"
                />
              ) : null}
            </Button>
          </div>

          {offlinePackControls}

          {!previewLoading && targetPageId && !selectedPage ? (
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
                {!selectedEndPageId && (
                  <option value="" disabled>
                    {t("detail.noPageSelected")}
                  </option>
                )}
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
              book={book}
              child={child}
              startPageId={selectedPage?.page_id ?? null}
              userId={currentUserId}
            />
          ) : null}

          <div className="order-3">
            {previewSkeleton}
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

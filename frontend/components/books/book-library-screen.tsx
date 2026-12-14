"use client";

import {
  BookMarked,
  BookOpenText,
  RefreshCw,
  Search,
  SearchX,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { BookCard } from "@/components/books/book-card";
import { BookChildHeader } from "@/components/books/book-child-header";
import { useBookCollections } from "@/components/books/use-book-collections";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { TextField } from "@/components/common/text-field";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useBookService } from "@/hooks/use-book-service";
import { useTranslations } from "@/hooks/use-i18n";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { cn } from "@/lib/utils/cn";
import type { BookListItemDTO } from "@/types/book";
import { CHILD_GRADES } from "@/types/child";

type CatalogState =
  | { status: "loading" }
  | { status: "ready"; books: BookListItemDTO[]; hasCatalog: boolean }
  | { status: "error" };

const BOOKS_PAGE_SIZE = 9;

// Điều phối thư viện theo hồ sơ bé và phạm vi sách của tài khoản. Tìm kiếm gọi API, còn lọc lớp áp
// dụng trên kết quả đã tải.
export function BookLibraryScreen() {
  const t = useTranslations("books");
  const tc = useTranslations("child");
  const tCommon = useTranslations("common");
  const isMobile = useIsMobileViewport();
  const authRuntime = useAuthRuntime();
  const currentUserId = authRuntime.session?.user?.id ?? "";
  const bookService = useBookService();
  const {
    state: childState,
    selectedChildId: appSelectedChildId,
    retry: retryChild,
  } = useValidatedSelectedChild();
  const [catalogState, setCatalogState] = useState<CatalogState>({
    status: "loading",
  });
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [effectiveSearch, setDebouncedSearch] = useState("");
  function changeSearch(value: string) {
    setSearch(value);
    if (!value.trim()) setDebouncedSearch("");
  }
  const [page, setPage] = useState(1);
  const knownNonEmptyCatalogRef = useRef<{
    scopeKey: string;
    nonEmpty: boolean;
  }>({ scopeKey: "", nonEmpty: false });
  const [gradeSelection, setGradeSelection] = useState<{
    childId: string;
    grade: number | null;
  } | null>(null);
  const [requestKey, setRequestKey] = useState(0);
  const child = childState.status === "ready" ? childState.child : null;
  const selectedChildId = child?.id ?? "";
  const collections = useBookCollections(currentUserId, selectedChildId);
  const collectionNotice = collections.notice;
  // Lấy lớp hiện tại của bé làm mặc định. Lựa chọn lớp thủ công được giữ cùng mã hồ sơ để không
  // theo sang bé khác.
  const selectedGrade = child
    ? gradeSelection && gradeSelection.childId === child.id
      ? gradeSelection.grade
      : child.grade
    : null;
  const filteredBooks = useMemo(() => {
    if (catalogState.status !== "ready") {
      return [];
    }
    if (selectedGrade === null) {
      return catalogState.books;
    }
    return catalogState.books.filter(
      (book) =>
        book.min_grade <= selectedGrade && selectedGrade <= book.max_grade,
    );
  }, [catalogState, selectedGrade]);

  useEffect(() => {
    const query = search.trim();
    if (!query || effectiveSearch === query) {
      return;
    }
    // Chờ phụ huynh ngừng nhập trước khi gọi API, còn thao tác xóa từ khóa có hiệu lực ngay.
    const timer = globalThis.setTimeout(() => {
      setDebouncedSearch(query);
    }, 250);
    return () => globalThis.clearTimeout(timer);
  }, [effectiveSearch, search]);

  useEffect(() => {
    if (!appSelectedChildId) {
      return;
    }

    const scopeKey = currentUserId;
    if (knownNonEmptyCatalogRef.current.scopeKey !== scopeKey) {
      knownNonEmptyCatalogRef.current = { scopeKey, nonEmpty: false };
    }
    let isActive = true;

    // Tải lại thư viện khi từ khóa hoặc tài khoản đổi và bỏ phản hồi đến sau khi ngữ cảnh đã thay
    // đổi.
    async function loadCatalog() {
      setCatalogState((current) =>
        current.status === "loading" ? current : { status: "loading" },
      );

      try {
        const books = await bookService.list({
          search: effectiveSearch,
          include_private: true,
        });
        if (!isActive) return;
        const hasFilters = effectiveSearch.length > 0;
        let hasCatalog = books.length > 0;
        // Kiểm tra thư viện chưa có sách hay từ khóa hiện tại không khớp cuốn nào để hiển thị đúng
        // trạng thái rỗng.
        if (!hasCatalog && hasFilters) {
          hasCatalog =
            knownNonEmptyCatalogRef.current.nonEmpty ||
            (await bookService.list({ include_private: true })).length > 0;
        }

        if (isActive) {
          knownNonEmptyCatalogRef.current = { scopeKey, nonEmpty: hasCatalog };
          setPage(1);
          setCatalogState({
            status: "ready",
            books,
            hasCatalog,
          });
        }
      } catch {
        if (isActive) {
          setCatalogState({ status: "error" });
        }
      }
    }

    void loadCatalog();
    return () => {
      isActive = false;
    };
  }, [
    appSelectedChildId,
    bookService,
    currentUserId,
    effectiveSearch,
    requestKey,
  ]);

  const totalBooksPages = Math.max(
    1,
    Math.ceil(filteredBooks.length / BOOKS_PAGE_SIZE),
  );
  const safePage = Math.min(Math.max(1, page), totalBooksPages);
  const visibleBooks = filteredBooks.slice(
    (safePage - 1) * BOOKS_PAGE_SIZE,
    safePage * BOOKS_PAGE_SIZE,
  );

  if (childState.status === "loading" || childState.status === "redirecting") {
    return (
      <section
        aria-busy="true"
        className="mx-auto w-full max-w-[1280px] px-4 py-8"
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
        <StatusMessage
          titleAs="h1"
          title={tc("verification.errorTitle")}
          tone="error"
        >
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

  return (
    <section
      className={cn(
        "mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col",
        isMobile ? "gap-4 px-3.5 pt-0 pb-28" : "gap-6 px-8 pt-8 pb-28 xl:py-8",
      )}
    >
      <BookChildHeader
        child={child}
        fullBleedDesktop
        mobileLabel={isMobile ? t("catalog.title") : t("catalog.subtitle")}
      />

      {collectionNotice ? (
        <StatusMessage
          title={
            collectionNotice.tone === "success"
              ? t("catalog.collectionUpdatedStatus")
              : t("catalog.collectionUpdateFailedStatus")
          }
          tone={collectionNotice.tone}
        >
          {t(collectionNotice.message)}
          {collectionNotice.message === "catalog.savedStatusError" ? (
            <Button
              className="mt-3"
              fullWidth={false}
              onClick={collections.retry}
              size="touch"
              variant="secondary"
            >
              <RefreshCw aria-hidden="true" className="size-4" />
              {t("catalog.retry")}
            </Button>
          ) : null}
        </StatusMessage>
      ) : null}

      <div
        className={cn(
          "mx-auto flex w-full max-w-[1130px] flex-col",
          isMobile ? "gap-4" : "gap-6",
        )}
      >
        {isMobile ? (
          <div className="flex flex-col gap-3.5 border-b border-border pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <h1 className="book-title min-w-0 flex-[1_1_min-content] break-words text-heading leading-tight text-ink max-[360px]:text-2xl">
                {child
                  ? t("catalog.familyBooksTitle", { alias: child.alias })
                  : t("catalog.familyBooksDefaultTitle")}
              </h1>
              <ButtonLink
                className="min-h-11 w-auto shrink-0 gap-1.5 px-3 py-1.5 text-xs"
                fullWidth={false}
                href="/my-books"
                size="touch"
                variant="secondary"
              >
                <BookMarked aria-hidden="true" className="size-4" />
                {t("catalog.myBooksLink")}
              </ButtonLink>
            </div>
            <div className="relative w-full">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute start-3.5 top-1/2 size-4 -translate-y-1/2 text-muted"
              />
              <input
                aria-label={t("catalog.searchAria")}
                className="h-12 w-full rounded-control border border-border bg-white ps-10 pe-12 text-base text-ink outline-none placeholder:text-muted focus-visible:border-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-search-cancel-button]:hidden"
                onChange={(event) => changeSearch(event.target.value)}
                placeholder={t("catalog.mobileSearchPlaceholder")}
                ref={searchInput}
                type="search"
                value={search}
              />
              {search ? (
                <button
                  aria-label={tCommon("languageSelector.clearSearch")}
                  className="absolute end-0.5 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-control text-muted hover:text-ink focus-visible:outline-3 focus-visible:outline-primary"
                  onClick={() => {
                    changeSearch("");
                    searchInput.current?.focus();
                  }}
                  type="button"
                >
                  <X aria-hidden="true" className="size-4" />
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-6">
            <div className="flex flex-col items-start gap-2">
              <h1 className="book-title min-w-0 break-words text-4xl text-ink lg:text-5xl">
                {child
                  ? t("catalog.familyBooksTitle", { alias: child.alias })
                  : t("catalog.familyBooksDefaultTitle")}
              </h1>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <ButtonLink
                  className="min-h-11 gap-2 sm:min-h-12"
                  fullWidth={false}
                  href="/my-books"
                  size="compact"
                  variant="secondary"
                >
                  <BookMarked aria-hidden="true" className="size-4" />
                  {t("catalog.myBooksLink")}
                </ButtonLink>
              </div>
            </div>
            <div className="w-full sm:max-w-sm">
              <TextField
                aria-label={t("catalog.searchAria")}
                label={t("catalog.searchLabel")}
                onChange={(event) => changeSearch(event.target.value)}
                placeholder={t("catalog.searchInputPlaceholder")}
                ref={searchInput}
                type="search"
                value={search}
              />
            </div>
          </div>
        )}

        <fieldset className="min-w-0">
          <legend className="sr-only">{t("catalog.gradeFilterLegend")}</legend>
          <div
            className={cn(
              isMobile
                ? "grid grid-cols-3 gap-2 min-[560px]:grid-cols-6"
                : "flex flex-wrap gap-2",
            )}
          >
            {[null, ...CHILD_GRADES].map((grade) => {
              const isSelected = selectedGrade === grade;

              return (
                <button
                  aria-pressed={isSelected}
                  className={cn(
                    isMobile
                      ? "flex min-h-11 min-w-11 items-center justify-center rounded-full border px-1.5 py-1 text-center text-sm font-bold leading-tight [overflow-wrap:anywhere] transition-colors focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary"
                      : "flex min-h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control px-4 text-label font-bold transition-colors focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary sm:min-h-12",
                    isSelected
                      ? "border-primary/30 bg-sky text-primary-hover"
                      : isMobile
                        ? "border-border bg-white text-ink hover:bg-sky"
                        : "bg-white text-ink hover:bg-sky",
                  )}
                  key={grade ?? "all"}
                  onClick={() => {
                    if (child) {
                      setPage(1);
                      setGradeSelection({ childId: child.id, grade });
                    }
                  }}
                  type="button"
                >
                  {grade === null
                    ? t("catalog.gradeAllOption")
                    : t("catalog.gradeOption", { grade })}
                </button>
              );
            })}
          </div>
        </fieldset>

        {catalogState.status === "loading" ? (
          <div
            aria-busy="true"
            aria-label={t("catalog.loadingAria")}
            className={cn(
              isMobile
                ? "flex flex-col gap-3.5"
                : "grid gap-6 sm:grid-cols-2 lg:grid-cols-3",
            )}
          >
            <span className="sr-only" role="status">
              {t("catalog.loadingText")}
            </span>
            {[0, 1, 2, 3].map((item) => (
              <Skeleton
                className={cn(
                  isMobile
                    ? "h-[196px] w-full rounded-card"
                    : "h-[432px] w-64 rounded-card",
                )}
                key={item}
              />
            ))}
          </div>
        ) : null}

        {catalogState.status === "error" ? (
          <div className="flex flex-col gap-4">
            <StatusMessage title={t("catalog.loadErrorTitle")} tone="error">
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
        ) : null}

        {catalogState.status === "ready" &&
        filteredBooks.length === 0 &&
        !catalogState.hasCatalog ? (
          <EmptyState
            description={t("catalog.updatingDescription")}
            icon={
              <BookOpenText
                aria-hidden="true"
                className="size-10 text-primary"
              />
            }
            title={t("catalog.updatingTitle")}
          />
        ) : null}

        {catalogState.status === "ready" &&
        filteredBooks.length === 0 &&
        catalogState.hasCatalog ? (
          <EmptyState
            action={
              <Button
                className="max-w-72"
                onClick={() => {
                  changeSearch("");
                  searchInput.current?.focus();
                  setPage(1);
                  setGradeSelection({
                    childId: selectedChildId,
                    grade: null,
                  });
                }}
                variant="secondary"
              >
                {t("catalog.clearFilter")}
              </Button>
            }
            description={t("catalog.emptyFilteredDescription")}
            icon={
              <SearchX aria-hidden="true" className="size-10 text-primary" />
            }
            title={t("catalog.emptyFilteredTitle")}
          />
        ) : null}

        {catalogState.status === "ready" && filteredBooks.length > 0 ? (
          <>
            <div
              className={cn(
                isMobile
                  ? "flex flex-col gap-3.5"
                  : "grid gap-6 sm:grid-cols-2 lg:grid-cols-3",
              )}
            >
              {visibleBooks.map((book) => (
                <BookCard
                  book={book}
                  key={book.id}
                  savedTypes={collections.items
                    .filter((item) => item.book_id === book.id)
                    .map((item) => item.collection_type)}
                  collectionBusy={!collections.ready}
                  pendingFavorite={collections.pending?.get(
                    `${book.id}:FAVORITE`,
                  )}
                  pendingWantToRead={collections.pending?.get(
                    `${book.id}:WANT_TO_READ`,
                  )}
                  onToggleCollection={(type) =>
                    void collections.toggle(book.id, type)
                  }
                />
              ))}
            </div>
            <PaginationBar
              ariaLabel={t("catalog.paginationAria")}
              compact
              itemLabel={t("catalog.paginationItemLabel")}
              onPageChange={setPage}
              page={safePage}
              pageSize={BOOKS_PAGE_SIZE}
              total={filteredBooks.length}
            />
          </>
        ) : null}
      </div>
    </section>
  );
}

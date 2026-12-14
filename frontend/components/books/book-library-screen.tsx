"use client";

import {
  BookMarked,
  BookOpenText,
  RefreshCw,
  Search,
  SearchX,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

import { BookCard } from "@/components/books/book-card";
import { BookChildHeader } from "@/components/books/book-child-header";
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
import { useReadingManagementService } from "@/hooks/use-reading-management-service";
import type { OfflineSessionDescriptor } from "@/lib/offline/reading-pack-store";
import { canPrefetchReadingData } from "@/lib/reading/reading-prefetch";
import { cn } from "@/lib/utils/cn";
import type { BookListItemDTO } from "@/types/book";
import type {
  BookCollectionType,
  ChildBookCollectionDTO,
} from "@/types/reading-management";
import { CHILD_GRADES } from "@/types/child";

type CatalogState =
  | { status: "loading" }
  | { status: "ready"; books: BookListItemDTO[]; hasCatalog: boolean }
  | { status: "error" };

const BOOKS_PAGE_SIZE = 9;

// Keep the full reading screen out of the initial shelf download. The pack
// control prepares this chunk when the family saves a book for offline use.
const loadOfflineReader = () =>
  import("@/components/books/inline-offline-book");
type ShelfReader = {
  session: OfflineSessionDescriptor;
  title: string;
  Reader: Awaited<ReturnType<typeof loadOfflineReader>>["InlineOfflineBook"];
};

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
  const [offlineBook, setOfflineBook] = useState<ShelfReader | null>(null);
  const { prefetch } = useRouter();
  function warmBook(bookId: string) {
    if (!canPrefetchReadingData()) return;
    prefetch?.(`/books/${encodeURIComponent(bookId)}`);
    // Join these reads on navigation. Failed warmups never replace the
    // detail screen's own retry/error handling.
    void Promise.allSettled([
      bookService.get(bookId),
      bookService.listPages(bookId),
    ]);
  }
  const {
    state: childState,
    selectedChildId: appSelectedChildId,
    retry: retryChild,
  } = useValidatedSelectedChild();
  const readingManagementService = useReadingManagementService();
  const [remoteResult, setRemoteResult] = useState<{
    owner: string;
    query: string;
    result: CatalogState;
  } | null>(null);
  const [shelf, setShelf] = useState<{
    owner: string;
    books: BookListItemDTO[];
  } | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const query = search.trim();
  const effectiveSearch = query ? debouncedSearch : "";
  // A parent already has the complete shelf in memory. Show exact local
  // title/author hits while the API also checks the internal book name.
  // Only the server can confirm no matches, or an error.
  const catalogState = useMemo<CatalogState>(() => {
    if (remoteResult?.owner === currentUserId && remoteResult.query === query) {
      return remoteResult.result;
    }
    if (shelf?.owner === currentUserId) {
      const needle = query.toLocaleLowerCase("vi");
      const matches = needle
        ? shelf.books.filter(
            (book) =>
              book.title.toLocaleLowerCase("vi").includes(needle) ||
              book.author?.toLocaleLowerCase("vi").includes(needle),
          )
        : shelf.books;
      if (matches.length)
        return { status: "ready", books: matches, hasCatalog: true };
    }
    return { status: "loading" };
  }, [currentUserId, query, remoteResult, shelf]);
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
  const [savedCollections, setSavedCollections] = useState<
    ChildBookCollectionDTO[]
  >([]);
  const [savedCollectionOwner, setSavedCollectionOwner] = useState("");
  const [pendingCollections, setPendingCollections] = useState<
    ReadonlyMap<string, boolean>
  >(new Map());
  const collectionScope = useRef(0);
  const [collectionNotice, setCollectionNotice] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);
  const child = childState.status === "ready" ? childState.child : null;
  const selectedChildId = child?.id ?? "";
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
  const visibleSavedCollections =
    savedCollectionOwner === selectedChildId ? savedCollections : [];

  useEffect(() => {
    if (debouncedSearch === query) {
      return;
    }
    // Chờ phụ huynh ngừng nhập trước khi gọi API, còn thao tác xóa từ khóa có hiệu lực ngay.
    const timer = globalThis.setTimeout(
      () => {
        setDebouncedSearch(query);
      },
      query ? 250 : 0,
    );
    return () => globalThis.clearTimeout(timer);
  }, [debouncedSearch, query]);

  useEffect(() => {
    collectionScope.current++;
    if (!selectedChildId) {
      return;
    }
    let isActive = true;
    void readingManagementService
      .listCollections(selectedChildId)
      .then((items) => {
        if (!isActive) return;
        setSavedCollections(items);
        setSavedCollectionOwner(selectedChildId);
        setCollectionNotice(null);
      })
      .catch(() => {
        if (!isActive) return;
        setSavedCollections([]);
        setSavedCollectionOwner(selectedChildId);
        setCollectionNotice({
          tone: "error",
          text: t("catalog.savedStatusError"),
        });
      });
    return () => {
      isActive = false;
    };
  }, [readingManagementService, selectedChildId, requestKey, t]);

  // Cập nhật bộ sưu tập của đúng hồ sơ và dùng kết quả từ server để hiển thị trạng thái đã lưu.
  async function toggleSavedCollection(
    bookId: string,
    type: BookCollectionType,
  ) {
    const key = [selectedChildId, bookId, type].join(":");
    if (
      !selectedChildId ||
      savedCollectionOwner !== selectedChildId ||
      pendingCollections.has(key)
    )
      return;
    const scope = collectionScope.current;
    const existing = visibleSavedCollections.find(
      (item) => item.book_id === bookId && item.collection_type === type,
    );
    setPendingCollections((current) => new Map(current).set(key, !existing));
    setCollectionNotice(null);
    try {
      if (existing) {
        await readingManagementService.removeCollection(
          selectedChildId,
          bookId,
          type,
        );
        if (scope !== collectionScope.current) return;
        setSavedCollections((items) =>
          items.filter((item) => item.id !== existing.id),
        );
        setCollectionNotice({
          tone: "success",
          text: t("catalog.removedFromCollection"),
        });
      } else {
        const saved = await readingManagementService.addCollection(
          selectedChildId,
          bookId,
          type,
        );
        if (scope !== collectionScope.current) return;
        setSavedCollections((items) =>
          items.some((item) => item.id === saved.id)
            ? items
            : [...items, saved],
        );
        setCollectionNotice({
          tone: "success",
          text: t("catalog.savedForChild"),
        });
      }
    } catch {
      if (scope !== collectionScope.current) return;
      setCollectionNotice({
        tone: "error",
        text: t("catalog.saveCollectionFailed"),
      });
    } finally {
      setPendingCollections((current) => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
  }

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
      setRemoteResult(null);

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
          if (!hasFilters) setShelf({ owner: scopeKey, books });
          setRemoteResult({
            owner: scopeKey,
            query: effectiveSearch,
            result: { status: "ready", books, hasCatalog },
          });
        }
      } catch {
        if (isActive) {
          setRemoteResult({
            owner: scopeKey,
            query: effectiveSearch,
            result: { status: "error" },
          });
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

  if (
    offlineBook &&
    offlineBook.session.parentAccountId ===
      (currentUserId || authRuntime.initialUserId) &&
    offlineBook.session.childProfileId === selectedChildId
  ) {
    return (
      <offlineBook.Reader
        title={offlineBook.title}
        sessionId={offlineBook.session.sessionId}
        onClose={() => setOfflineBook(null)}
      />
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
          {collectionNotice.text}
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
              <h1 className="book-title min-w-0 flex-1 break-words text-heading leading-tight text-ink">
                {child
                  ? t("catalog.familyBooksTitle", { alias: child.alias })
                  : t("catalog.familyBooksDefaultTitle")}
              </h1>
              <ButtonLink
                className="min-h-11 w-auto shrink-0 gap-1.5 px-3 py-1.5 text-xs"
                fullWidth={false}
                prefetch={false}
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
                className="h-12 w-full rounded-control border border-border bg-white ps-10 pe-12 text-base text-ink outline-none placeholder:text-muted/70 focus-visible:border-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("catalog.searchInputPlaceholder")}
                type="search"
                value={search}
              />
              {search ? (
                <button
                  aria-label={tCommon("languageSelector.clearSearch")}
                  className="absolute end-0.5 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-control text-muted hover:text-ink focus-visible:outline-3 focus-visible:outline-primary"
                  onClick={() => setSearch("")}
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
                  prefetch={false}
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
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("catalog.searchInputPlaceholder")}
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
                ? "no-scrollbar -mx-3.5 flex flex-nowrap gap-2 overflow-x-auto px-3.5 pb-1"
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
                      ? "flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-4 text-sm font-bold transition-colors focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary"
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
                  setSearch("");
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
                  onOpenIntent={() => warmBook(book.id)}
                  offlineReader={{
                    prepareOfflineReader: loadOfflineReader,
                    onOpenOffline: async (session) => {
                      if (session.bookId !== book.id) return;
                      const { InlineOfflineBook } = await loadOfflineReader();
                      setOfflineBook({
                        session,
                        title: book.title,
                        Reader: InlineOfflineBook,
                      });
                    },
                  }}
                  key={book.id}
                  savedTypes={visibleSavedCollections
                    .filter((item) => item.book_id === book.id)
                    .map((item) => item.collection_type)}
                  collectionBusy={savedCollectionOwner !== selectedChildId}
                  pendingFavorite={pendingCollections.get(
                    [selectedChildId, book.id, "FAVORITE"].join(":"),
                  )}
                  pendingWantToRead={pendingCollections.get(
                    [selectedChildId, book.id, "WANT_TO_READ"].join(":"),
                  )}
                  onToggleCollection={(type) =>
                    void toggleSavedCollection(book.id, type)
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

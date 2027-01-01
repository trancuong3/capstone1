"use client";

import Image from "next/image";
import {
  BookMarked,
  Gamepad2,
  ScanLine,
  Bot,
  RefreshCw,
  Search,
  SearchX,
  X,
} from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { openViReadAssistant } from "@/components/assistant/viread-assistant-widget";
import { BookCard, QuietBookOpenContext } from "@/components/books/book-card";
import { BookChildHeader } from "@/components/books/book-child-header";
import { QuietBookDialog } from "@/components/books/quiet-book-dialog";
import styles from "./shelf.module.css";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { TextField } from "@/components/common/text-field";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useBookService } from "@/hooks/use-book-service";
import { useTranslations } from "@/hooks/use-i18n";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { useReadingManagementService } from "@/hooks/use-reading-management-service";
import { watchCatalogResume } from "@/lib/books/watch-catalog-resume";
import { watchCatalogAccess } from "@/lib/offline/reviewed-edition";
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
const CATALOG_LOAD_DEADLINE_MS = 15_000;

function foldVietnameseCatalogText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[đĐ]/gu, "d")
    .toLocaleLowerCase("vi");
}

function matchesAccentlessCatalogSearch(book: BookListItemDTO, search: string) {
  const query = foldVietnameseCatalogText(search.trim());
  return [book.name, book.title, book.author].some(
    (field) =>
      field != null && foldVietnameseCatalogText(field).includes(query),
  );
}

// Keep the expensive card grid as stable children while the dialog opens.
// Keep the dialog mounted across search results, but key it to the current reader.
function QuietBookShelf({
  childId,
  ownerId,
  actorGeneration,
  searchField,
  children,
}: {
  childId: string;
  ownerId: string | null;
  actorGeneration: number;
  searchField: RefObject<HTMLInputElement | null>;
  children: ReactNode;
}) {
  const [quiet, setQuiet] = useState<{
    book: BookListItemDTO;
    actorGeneration: number;
    ownerId: string;
    trigger: HTMLButtonElement;
  } | null>(null);
  const returnTarget = useRef<HTMLButtonElement | null>(null);
  const closeQuiet = useCallback(() => setQuiet(null), []);
  // An animation frame can run before React removes the modal, while the
  // shelf is still inert. Restore focus after removal, in this reader's shelf.
  useLayoutEffect(() => {
    if (quiet) {
      returnTarget.current = quiet.trigger;
      return;
    }
    const cover = returnTarget.current;
    if (!cover) return;
    returnTarget.current = null;
    if (cover.isConnected) cover.focus({ preventScroll: true });
    else searchField.current?.focus();
  }, [quiet, searchField]);
  const open = useCallback(
    (book: BookListItemDTO, trigger: HTMLButtonElement) => {
      if (!ownerId || book.lifecycle_status !== "ACTIVE") return;
      setQuiet(
        (current) => current ?? { book, trigger, ownerId, actorGeneration },
      );
    },
    [ownerId, actorGeneration],
  );
  return (
    <QuietBookOpenContext.Provider value={ownerId ? open : null}>
      {children}
      {quiet ? (
        <QuietBookDialog
          context={quiet}
          childId={childId}
          onExit={closeQuiet}
        />
      ) : null}
    </QuietBookOpenContext.Provider>
  );
}

// Điều phối thư viện theo hồ sơ bé và phạm vi sách của tài khoản. Tìm kiếm gọi API, còn lọc lớp áp
// dụng trên kết quả đã tải.
export function BookLibraryScreen({
  requestedChildId,
}: { requestedChildId?: string } = {}) {
  const t = useTranslations("books");
  const tHome = useTranslations("parent");
  const tc = useTranslations("child");
  const tCommon = useTranslations("common");
  const isMobile = useIsMobileViewport();
  const authRuntime = useAuthRuntime();
  const currentUserId = authRuntime.session?.user?.id ?? "";
  const actorGeneration = useApiActorGeneration();
  const bookService = useBookService();
  const {
    state: childState,
    selectedChildId: appSelectedChildId,
    retry: retryChild,
  } = useValidatedSelectedChild(CATALOG_LOAD_DEADLINE_MS, requestedChildId);
  const readingManagementService = useReadingManagementService();
  const [catalogState, setCatalogState] = useState<CatalogState>({
    status: "loading",
  });
  const searchField = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  function clearSearch() {
    setSearch("");
    searchField.current?.focus();
  }
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const effectiveSearch = search.trim() ? debouncedSearch : "";
  const [page, setPage] = useState(1);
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
  const ownsChild = Boolean(
    currentUserId &&
    child?.parent_id === currentUserId &&
    selectedChildId === appSelectedChildId,
  );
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
    if (!search.trim() || debouncedSearch === search) {
      return;
    }
    // Chờ phụ huynh ngừng nhập trước khi gọi API, còn thao tác xóa từ khóa có hiệu lực ngay.
    const timer = globalThis.setTimeout(() => {
      setDebouncedSearch(search);
    }, 250);
    return () => globalThis.clearTimeout(timer);
  }, [debouncedSearch, search]);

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

    let pending: AbortController | undefined;
    let resetPage = true;
    const withdrawn = new Set<string>();
    const unsubscribe = watchCatalogAccess(currentUserId, null, (id) => {
      withdrawn.add(id);
      setCatalogState((current) => {
        if (current.status !== "ready") return current;
        const books = current.books.filter((book) => book.id !== id);
        return books.length === current.books.length
          ? current
          : {
              ...current,
              books,
              hasCatalog: books.length > 0 || Boolean(effectiveSearch),
            };
      });
    });

    function clearShelf() {
      setCatalogState((current) =>
        current.status === "loading" ? current : { status: "loading" },
      );
    }

    async function loadCatalog() {
      // Several resume events can fire together. Keep just one fresh read,
      // with a single deadline covering authentication and both list queries.
      if (pending || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      pending = controller;
      // A passive reload may still return a stale catalog after a reader
      // denial. Only an explicit new query starts a fresh withdrawal set.
      clearShelf();
      const deadline = globalThis.setTimeout(() => {
        if (pending !== controller) return;
        pending = undefined;
        controller.abort();
        setCatalogState({ status: "error" });
      }, CATALOG_LOAD_DEADLINE_MS);
      controller.signal.addEventListener(
        "abort",
        () => globalThis.clearTimeout(deadline),
        { once: true },
      );
      try {
        const hasFilters = effectiveSearch.trim().length > 0;
        const accentlessSearch =
          hasFilters &&
          Array.from(effectiveSearch).every(
            (char) => char.charCodeAt(0) <= 127,
          );
        // ASCII queries use one fresh authorized catalog read, not a stale
        // grant or an accent-sensitive search from an older backend. All
        // returned books still pass the backend's current safety/owner gates.
        const result = await bookService.list(
          {
            search: accentlessSearch ? undefined : effectiveSearch,
            include_private: true,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const matching = accentlessSearch
          ? result.filter((book) =>
              matchesAccentlessCatalogSearch(book, effectiveSearch),
            )
          : result;
        // For an empty server-filtered response, ask for the current full
        // catalog to distinguish an empty library from zero search results.
        const unfiltered =
          hasFilters &&
          !accentlessSearch &&
          matching.every((book) => withdrawn.has(book.id))
            ? await bookService.list(
                { include_private: true },
                controller.signal,
              )
            : result;
        if (!controller.signal.aborted) {
          const books = matching.filter((book) => !withdrawn.has(book.id));
          const hasCatalog = hasFilters
            ? unfiltered.some((book) => !withdrawn.has(book.id))
            : books.length > 0;
          if (resetPage) setPage(1);
          resetPage = false;
          setCatalogState({
            status: "ready",
            books,
            hasCatalog,
          });
        }
      } catch {
        if (!controller.signal.aborted) setCatalogState({ status: "error" });
      } finally {
        globalThis.clearTimeout(deadline);
        if (pending === controller) pending = undefined;
      }
    }

    // Some browsers leave an interrupted fetch pending until its deadline.
    // Retire just that read so reconnect can immediately start a fresh one.
    function interruptLoad() {
      if (!pending) return;
      pending.abort();
      pending = undefined;
      setCatalogState({ status: "error" });
    }
    window.addEventListener("offline", interruptLoad);

    // Retire links before a restored tab can show a withdrawn edition.
    const stopWatching = watchCatalogResume(() => void loadCatalog(), {
      reconnect: true,
      onSuspend() {
        pending?.abort();
        pending = undefined;
        clearShelf();
      },
    });
    if (document.visibilityState === "hidden") clearShelf();
    else void loadCatalog();
    return () => {
      stopWatching();
      window.removeEventListener("offline", interruptLoad);
      pending?.abort();
      unsubscribe();
    };
  }, [
    actorGeneration,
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
        <ReadingWaitStatus
          label={tc("verification.loading")}
          testId="library-loading-child"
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
          onClick={() => {
            retryChild();
            setRequestKey((key) => key + 1);
          }}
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
        styles.shelf,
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
              <h1 className="book-title min-w-0 flex-1 text-balance break-words text-xl leading-tight text-ink min-[400px]:text-heading">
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
            <div className="flex w-full items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute start-3.5 top-1/2 size-4 -translate-y-1/2 text-muted"
                />
                <input
                  ref={searchField}
                  aria-label={t("catalog.searchAria")}
                  className={cn(
                    "h-12 w-full text-ellipsis rounded-control border border-border bg-white ps-10 text-base text-ink outline-none placeholder:text-sm placeholder:text-muted focus-visible:border-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary appearance-none [&::-webkit-search-cancel-button]:hidden",
                    search ? "pe-12" : "pe-2",
                  )}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={tCommon("actions.search")}
                  type="search"
                  value={search}
                />
                {search ? (
                  <button
                    aria-label={tCommon("languageSelector.clearSearch")}
                    className="absolute end-0.5 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-control text-muted hover:text-ink focus-visible:outline-3 focus-visible:outline-primary"
                    onClick={clearSearch}
                    type="button"
                  >
                    <X aria-hidden="true" className="size-4" />
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                data-library-assistant=""
                aria-label={tCommon("assistant.openAria")}
                title={tCommon("assistant.openAria")}
                className="flex size-12 shrink-0 items-center justify-center rounded-control border border-border bg-white text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-primary"
                onClick={openViReadAssistant}
              >
                <Bot aria-hidden="true" className="size-5" />
              </button>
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
                ref={searchField}
                aria-label={t("catalog.searchAria")}
                className="[&_input]:appearance-none [&_input::-webkit-search-cancel-button]:hidden"
                endAdornment={
                  search ? (
                    <button
                      aria-label={tCommon("languageSelector.clearSearch")}
                      className="flex size-11 items-center justify-center rounded-control text-muted hover:text-ink focus-visible:outline-3 focus-visible:outline-primary"
                      onClick={clearSearch}
                      type="button"
                    >
                      <X aria-hidden="true" className="size-4" />
                    </button>
                  ) : undefined
                }
                label={t("catalog.searchLabel")}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("catalog.searchInputPlaceholder")}
                type="search"
                value={search}
              />
            </div>
          </div>
        )}

        <fieldset className={styles.grades}>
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
            <div className="col-span-full">
              <ReadingWaitStatus
                label={t("catalog.loadingText")}
                testId="library-loading-books"
              />
            </div>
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
          <div className={styles.waiting}>
            <Image
              src="/images/reading-owl.webp"
              alt=""
              width={184}
              height={184}
              loading="eager"
              unoptimized
            />
            <div>
              <h2 className="book-title text-balance text-2xl font-extrabold sm:text-3xl">
                {t("catalog.updatingTitle")}
              </h2>
              <p className="mt-1.5 text-base">
                {t("catalog.updatingDescription")}
              </p>
              <div className={styles.actions}>
                <ButtonLink
                  data-testid="empty-library-play"
                  href="/entertainment"
                  fullWidth={false}
                >
                  <Gamepad2 className="size-6" aria-hidden="true" />
                  {tHome("dashboard.entertainmentTitle")}
                </ButtonLink>
                <ButtonLink
                  data-testid="empty-library-scan"
                  href="/book-scanner"
                  fullWidth={false}
                  variant="secondary"
                >
                  <ScanLine className="size-5" aria-hidden="true" />
                  {tHome("dashboard.scanBookTitle")}
                </ButtonLink>
                <Button
                  fullWidth={false}
                  variant="secondary"
                  onClick={() => setRequestKey((key) => key + 1)}
                >
                  <RefreshCw className="size-5" aria-hidden="true" />
                  {t("catalog.retry")}
                </Button>
              </div>
            </div>
          </div>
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

        <QuietBookShelf
          key={JSON.stringify([
            currentUserId,
            selectedChildId,
            actorGeneration,
            ownsChild,
          ])}
          actorGeneration={actorGeneration}
          childId={selectedChildId}
          ownerId={ownsChild ? currentUserId : null}
          searchField={searchField}
        >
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
        </QuietBookShelf>
      </div>
    </section>
  );
}

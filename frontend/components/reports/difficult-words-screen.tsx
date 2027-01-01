"use client";

import { ArrowLeft, Mic, RefreshCw, Sparkles, Volume2 } from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import { AppStoreContext } from "@/components/providers/app-store-provider";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { ReadingProfileBoundary } from "@/components/reading/reading-profile-boundary";
import { SelectField } from "@/components/common/select-field";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { ChildSelector } from "@/components/reports/child-selector";
import { DifficultWordBookCard } from "@/components/reports/difficult-word-book-card";
import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import { MobileDifficultWordsList } from "@/components/reports/mobile-difficult-words-list";
import { ReportPageHeader } from "@/components/reports/report-page-header";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useReportServices } from "@/hooks/use-report-services";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { groupDifficultWordsByBook } from "@/lib/api/difficult-word-service";
import { isServiceError } from "@/lib/api/service-error";
import { preloadReadingVoiceEngines } from "@/lib/reading/voice-preloader";
import {
  DEFAULT_USER_CACHE_TTL_MS,
  PERSISTENT_USER_CACHE_MAX_STALE_MS,
  readUserCacheWithStale,
  sanitizeChildProfileForCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import {
  createCalendarWindow,
  currentDateInReportTimezone,
  DIFFICULT_WORD_DEFAULT_DAYS,
} from "@/lib/utils/report-state";
import type { ChildProfileDTO } from "@/types/child";
import type {
  DifficultWordDTO,
  DifficultWordPracticeAttemptDTO,
  DifficultWordPracticeStatus,
} from "@/types/reports";

type StatusFilterValue = "ALL" | DifficultWordPracticeStatus;

type WordsState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly children: readonly ChildProfileDTO[];
      readonly child: ChildProfileDTO;
      readonly words: readonly DifficultWordDTO[];
      readonly userId: string | null;
      readonly periodDays: number;
      readonly fromCache: boolean;
    }
  | { readonly status: "no-children" }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" }
  | { readonly status: "error" };

interface CachedDifficultWordsPayload {
  readonly child: ChildProfileDTO;
  readonly words: readonly DifficultWordDTO[];
}

interface DifficultWordsScreenProps {
  readonly requestedChildId?: string;
  readonly requestedPracticeWord?: string;
}

export function DifficultWordsScreen(props: DifficultWordsScreenProps) {
  return (
    <ReadingProfileBoundary
      key={props.requestedChildId ?? ""}
      requestedChildId={props.requestedChildId}
      followSelection={!props.requestedChildId && !props.requestedPracticeWord}
    >
      <DifficultWordsContent {...props} />
    </ReadingProfileBoundary>
  );
}

function DifficultWordsContent({
  requestedChildId,
  requestedPracticeWord,
}: DifficultWordsScreenProps) {
  const { formatNumber } = useI18n();
  const t = useTranslations("difficultWords");
  const isMobile = useIsMobileViewport();
  const authRuntime = useAuthRuntime();
  const appStore = useContext(AppStoreContext);
  const speechPlayer = useSpeechPlayer();
  const userId =
    authRuntime.session?.user?.id ?? authRuntime.initialUserId ?? null;
  const preferredChildId =
    requestedChildId ?? appStore?.selectedChildId ?? undefined;
  const { childService, difficultWordService } = useReportServices();
  const [requestKey, setRequestKey] = useState(0);
  const [periodDays, setPeriodDays] = useState<number>(
    DIFFICULT_WORD_DEFAULT_DAYS,
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>("ALL");
  const [bookGroupPage, setBookGroupPage] = useState(1);
  const BOOK_GROUPS_PAGE_SIZE = 6;
  const loadRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const appStoreRef = useRef(appStore);
  useEffect(() => {
    appStoreRef.current = appStore;
  }, [appStore]);
  const lastLoadedContextRef = useRef<{
    readonly childId: string;
    readonly periodDays: number;
    readonly preferredChildId: string | undefined;
    readonly requestKey: number;
    readonly requestedChildId: string | undefined;
    readonly userId: string | null;
    readonly childService: typeof childService;
    readonly difficultWordService: typeof difficultWordService;
  } | null>(null);
  const routeSelectionKey = `${preferredChildId ?? ""}|${requestedPracticeWord ?? ""}`;
  const freshSelection = {
    routeKey: routeSelectionKey,
    word: requestedPracticeWord ?? null,
    bookKey: null,
    autoStart: false,
    visitedWords: [],
  };
  const [practiceSelection, setPracticeSelection] = useState<{
    readonly routeKey: string;
    readonly word: string | null;
    readonly bookKey: string | null;
    readonly autoStart: boolean;
    readonly visitedWords: readonly string[];
  }>(freshSelection);
  // A → B → A must not revive an old word or open its microphone. Keep a
  // validated replacement list that was already fetched during the switch.
  if (practiceSelection.routeKey !== routeSelectionKey)
    setPracticeSelection(freshSelection);
  const {
    word: activePracticeWord,
    bookKey: activeBookKey,
    autoStart: activeAutoStart,
  } = practiceSelection;
  const stopPreviewOnChange = useEffectEvent(() => speechPlayer.stop?.());
  useEffect(() => () => stopPreviewOnChange(), [preferredChildId]);

  // Khi tự chuyển thẻ trong cùng cuốn, ghi lại các từ đã đi qua để tránh lặp vòng. Đổi cuốn
  // hoặc mở lượt mới sẽ đặt lại danh sách này.
  const openPracticeSession = useCallback(
    (word: string | null, bookKey: string | null = null, autoStart = false) => {
      setPracticeSelection((previous) => ({
        routeKey: routeSelectionKey,
        word,
        bookKey,
        autoStart,
        visitedWords:
          autoStart &&
          previous.routeKey === routeSelectionKey &&
          previous.bookKey === bookKey &&
          previous.word
            ? previous.visitedWords.includes(previous.word)
              ? previous.visitedWords
              : [...previous.visitedWords, previous.word]
            : [],
      }));
    },
    [routeSelectionKey],
  );

  const [state, setState] = useState<WordsState>({ status: "loading" });
  const [periodFailure, setPeriodFailure] = useState<{
    readonly childId: string;
    readonly userId: string | null;
    readonly periodDays: number;
    readonly status: "unavailable" | "error";
  } | null>(null);
  const sameChildScope =
    state.status === "ready" &&
    state.userId === userId &&
    (!preferredChildId || state.child.id === preferredChildId);
  const wordDataReady =
    sameChildScope &&
    state.status === "ready" &&
    state.periodDays === periodDays;
  const periodPending = sameChildScope && !wordDataReady;
  const readPendingPeriodChildId = useEffectEvent(() =>
    periodPending && state.status === "ready" ? state.child.id : null,
  );
  const readValidatedChildId = useEffectEvent(() => {
    const child = appStore?.validatedSelectedChild;
    return userId &&
      child?.parent_id === userId &&
      child.id === preferredChildId
      ? child.id
      : undefined;
  });
  const activeChild =
    wordDataReady && state.status === "ready" ? state.child : null;

  // Persist server-confirmed changes, including practice results and silent
  // refreshes. Reading a cached list must not extend its expiration.
  useEffect(() => {
    if (
      state.status !== "ready" ||
      state.fromCache ||
      !userId ||
      state.userId !== userId ||
      state.periodDays !== periodDays ||
      process.env.NODE_ENV === "test"
    )
      return;
    writeUserCache<CachedDifficultWordsPayload>(
      userId,
      `difficult-words:${state.child.id}:d${state.periodDays}`,
      { child: sanitizeChildProfileForCache(state.child), words: state.words },
      { persist: "session" },
    );
  }, [state, userId, periodDays]);

  useEffect(() => {
    if (activeChild) {
      hydrateTeacherVoiceFromChildProfile(activeChild);
    }
  }, [activeChild]);

  useEffect(() => {
    mountedRef.current = true;
    void preloadReadingVoiceEngines();
    return () => {
      mountedRef.current = false;
      loadRequestIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const prev = lastLoadedContextRef.current;
    if (
      prev &&
      prev.periodDays === periodDays &&
      prev.requestKey === requestKey &&
      prev.requestedChildId === requestedChildId &&
      prev.userId === userId &&
      prev.childService === childService &&
      prev.difficultWordService === difficultWordService &&
      (preferredChildId === prev.preferredChildId ||
        preferredChildId === prev.childId)
    ) {
      return;
    }

    // A previous list stops representing the visible state as soon as a
    // different request starts, even if that request is later cancelled.
    lastLoadedContextRef.current = null;
    let active = true;
    const requestId = ++loadRequestIdRef.current;
    const canUseSwrCache = Boolean(userId) && process.env.NODE_ENV !== "test";

    async function load(): Promise<void> {
      const preservedChildId = readPendingPeriodChildId();
      const keepPeriodShell = preservedChildId !== null;
      setPeriodFailure(null);
      let hydratedFromCache = false;
      // Bộ nhớ đệm phải khớp với tài khoản, hồ sơ và khoảng ngày đang xem. Dữ liệu tải lại
      // sẽ thay bản tạm khi còn đúng lượt yêu cầu.
      if (canUseSwrCache && userId) {
        const cachedChildren = readUserCacheWithStale<ChildProfileDTO[]>(
          userId,
          "children",
          DEFAULT_USER_CACHE_TTL_MS,
          PERSISTENT_USER_CACHE_MAX_STALE_MS,
        )?.data;
        const cachedChild = cachedChildren?.length
          ? preferredChildId
            ? (cachedChildren.find((item) => item.id === preferredChildId) ??
              (!requestedChildId ? cachedChildren[0] : undefined))
            : cachedChildren[0]
          : undefined;
        if (cachedChildren && cachedChild) {
          const cachedWords =
            readUserCacheWithStale<CachedDifficultWordsPayload>(
              userId,
              `difficult-words:${cachedChild.id}:d${periodDays}`,
              DEFAULT_USER_CACHE_TTL_MS,
              PERSISTENT_USER_CACHE_MAX_STALE_MS,
            )?.data;
          if (
            cachedWords?.child?.id === cachedChild.id &&
            active &&
            requestId === loadRequestIdRef.current
          ) {
            hydratedFromCache = true;
            setState({
              status: "ready",
              children: cachedChildren,
              child: cachedWords.child,
              words: cachedWords.words,
              userId,
              periodDays,
              fromCache: true,
            });
          }
        }
      }

      if (!hydratedFromCache && !keepPeriodShell) {
        setState({ status: "loading" });
      }

      try {
        const window = createCalendarWindow(
          currentDateInReportTimezone(),
          periodDays,
        );
        const childrenRequest = childService.list();
        // Only overlap a read for a child already validated for this account.
        // The new profile list still gates use of the response and selection.
        const knownChildId = readValidatedChildId();
        const prefetchedWords = knownChildId
          ? difficultWordService.list(knownChildId, window)
          : undefined;
        void prefetchedWords?.catch(() => {});
        const children = await childrenRequest;
        if (!active || requestId !== loadRequestIdRef.current) return;
        if (userId && children.some((entry) => entry.parent_id !== userId)) {
          setState({ status: "not-found" });
          return;
        }
        if (children.length === 0) {
          if (active && requestId === loadRequestIdRef.current)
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
        if (!active || requestId !== loadRequestIdRef.current) return;
        if (
          (userId && child.parent_id !== userId) ||
          (requestedChildId && child.id !== requestedChildId)
        ) {
          setState({ status: "not-found" });
          return;
        }
        const words =
          matchedChild && child.id === knownChildId && prefetchedWords
            ? await prefetchedWords
            : await difficultWordService.list(child.id, window);
        if (active && requestId === loadRequestIdRef.current) {
          lastLoadedContextRef.current = {
            childId: child.id,
            periodDays,
            preferredChildId,
            requestKey,
            requestedChildId,
            userId,
            childService,
            difficultWordService,
          };
          setBookGroupPage(1);
          setState({
            status: "ready",
            children,
            child,
            words,
            userId,
            periodDays,
            fromCache: false,
          });
          appStoreRef.current?.selectChild?.(child.id);
          appStoreRef.current?.setValidatedSelectedChild?.(child);
          if (canUseSwrCache && userId) {
            writeUserCache(
              userId,
              "children",
              children.map((entry) => sanitizeChildProfileForCache(entry)),
              { persist: "session" },
            );
          }
        }
      } catch (error) {
        if (
          active &&
          requestId === loadRequestIdRef.current &&
          !hydratedFromCache
        ) {
          const status =
            isServiceError(error) && error.status === 404
              ? "not-found"
              : isServiceError(error) &&
                  (error.status === 501 || error.status === 503)
                ? "unavailable"
                : "error";
          // An authorization failure must discard even the previous child shell.
          // Other failures of a period-only request keep the selector and retry
          // in place without presenting previous words as new-period data.
          if (
            preservedChildId !== null &&
            status !== "not-found" &&
            !(isServiceError(error) && [401, 403].includes(error.status))
          ) {
            setPeriodFailure({
              childId: preservedChildId,
              userId,
              periodDays,
              status,
            });
          } else {
            setState({ status });
          }
        }
      }
    }
    void load();
    return () => {
      active = false;
      loadRequestIdRef.current += 1;
    };
  }, [
    childService,
    difficultWordService,
    periodDays,
    preferredChildId,
    requestKey,
    requestedChildId,
    userId,
  ]);

  // Chỉ áp dụng kết quả khớp hồ sơ và từ đã luyện. Dùng các bộ đếm máy chủ trả về để lần
  // gửi lại không làm tăng tiến độ hai lần.
  const applyAttemptToLocalState = useCallback(
    (attempt: DifficultWordPracticeAttemptDTO) => {
      if (attempt.child_id !== activeChild?.id) return;
      // A list requested before this evaluation may still contain the old count.
      loadRequestIdRef.current += 1;
      setState((current) => {
        if (
          current.status !== "ready" ||
          current.child.id !== attempt.child_id ||
          current.userId !== userId ||
          current.periodDays !== periodDays
        )
          return current;
        return {
          ...current,
          fromCache: false,
          words: current.words.map((item) =>
            item.normalized_word === attempt.normalized_word
              ? {
                  ...item,
                  practice_status: attempt.word_progress.practice_status,
                  practice_attempts_count:
                    attempt.word_progress.practice_attempts_count,
                  practice_correct_count:
                    attempt.word_progress.practice_correct_count,
                  practice_assisted_count:
                    attempt.word_progress.practice_assisted_count,
                  practice_incorrect_count:
                    attempt.word_progress.practice_incorrect_count,
                  practice_uncertain_count:
                    attempt.word_progress.practice_uncertain_count,
                  consecutive_correct_count:
                    attempt.word_progress.consecutive_correct_count,
                  last_practiced_at: attempt.word_progress.last_practiced_at,
                  last_practice_status:
                    attempt.word_progress.last_practice_status,
                }
              : item,
          ),
        };
      });
    },
    [activeChild?.id, periodDays, userId],
  );

  // Tải lại danh sách sau khi lưu nhưng vẫn để bé tiếp tục luyện. Bỏ kết quả nếu trong lúc
  // chờ đã đổi bé hay khoảng ngày.
  const refreshWordsSilently = useCallback(async () => {
    if (
      state.status !== "ready" ||
      state.userId !== userId ||
      state.periodDays !== periodDays
    )
      return;
    const childId = state.child.id;
    const requestId = ++loadRequestIdRef.current;
    try {
      const words = await difficultWordService.list(
        childId,
        createCalendarWindow(currentDateInReportTimezone(), periodDays),
      );
      if (!mountedRef.current || requestId !== loadRequestIdRef.current) return;
      setState((current) =>
        current.status === "ready" &&
        current.child.id === childId &&
        current.userId === userId &&
        current.periodDays === periodDays
          ? { ...current, words, fromCache: false }
          : current,
      );
    } catch {
      // Giữ nguyên state hiện tại nếu background refresh tạm gián đoạn.
    }
  }, [difficultWordService, periodDays, state, userId]);

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilterValue, number> = {
      ALL: 0,
      NOT_PRACTICED: 0,
      IN_PROGRESS: 0,
      NEEDS_MORE_PRACTICE: 0,
      COMPLETED: 0,
    };
    if (!wordDataReady || state.status !== "ready") return counts;
    counts.ALL = state.words.length;
    for (const word of state.words) {
      const status: DifficultWordPracticeStatus =
        word.practice_status ?? "NOT_PRACTICED";
      counts[status] += 1;
    }
    return counts;
  }, [state, wordDataReady]);

  const filteredWords = useMemo(() => {
    if (!wordDataReady || state.status !== "ready") return [];
    if (statusFilter === "ALL") return state.words;
    return state.words.filter(
      (word) => (word.practice_status ?? "NOT_PRACTICED") === statusFilter,
    );
  }, [state, statusFilter, wordDataReady]);

  const bookGroups = useMemo(
    () => groupDifficultWordsByBook(filteredWords),
    [filteredWords],
  );
  const totalBookGroupPages = Math.max(
    1,
    Math.ceil(bookGroups.length / BOOK_GROUPS_PAGE_SIZE),
  );
  const safeBookGroupPage = Math.min(
    Math.max(1, bookGroupPage),
    totalBookGroupPages,
  );

  const summaryStats = useMemo(() => {
    if (!wordDataReady || state.status !== "ready") {
      return { total: 0, completed: 0, remaining: 0, percent: 0 };
    }
    // Phần trăm tính trên toàn bộ danh sách từ của bé đã tải. Bộ lọc trạng thái và nhóm sách
    // chỉ thay đổi các mục đang xem.
    const total = state.words.length;
    const completed = state.words.filter(
      (word) => word.practice_status === "COMPLETED",
    ).length;
    const remaining = Math.max(0, total - completed);
    const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
    return { total, completed, remaining, percent };
  }, [state, wordDataReady]);

  const practiceQueueWords = useMemo(() => {
    if (!wordDataReady || state.status !== "ready") return [];
    // Khi mở luyện từ một cuốn, giữ lượt tiếp theo trong cùng nhóm nếu nhóm vẫn còn dữ liệu.
    if (activeBookKey) {
      const matchingGroup = groupDifficultWordsByBook(state.words).find(
        (group) => group.key === activeBookKey,
      );
      if (matchingGroup && matchingGroup.words.length > 0) {
        return matchingGroup.words;
      }
    }
    return state.words;
  }, [activeBookKey, state, wordDataReady]);

  // Tìm thẻ trong nhóm của cuốn đang luyện trước để lấy
  // đúng câu trích khi một từ xuất hiện ở nhiều cuốn.
  const selectedPracticeWord = useMemo(() => {
    if (!wordDataReady || state.status !== "ready" || !activePracticeWord)
      return null;
    return (
      practiceQueueWords.find(
        (item) => item.normalized_word === activePracticeWord,
      ) ??
      state.words.find((item) => item.normalized_word === activePracticeWord) ??
      null
    );
  }, [activePracticeWord, practiceQueueWords, state, wordDataReady]);

  const isImmersivePracticeActive = selectedPracticeWord !== null;
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent("viread:immersive-mode", {
        detail: { active: isImmersivePracticeActive },
      }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent("viread:immersive-mode", {
          detail: { active: false },
        }),
      );
    };
  }, [isImmersivePracticeActive]);

  const firstPendingGlobalWord = useMemo(() => {
    if (!wordDataReady || state.status !== "ready") return null;
    return (
      state.words.find((item) => item.practice_status !== "COMPLETED") ??
      state.words[0] ??
      null
    );
  }, [state, wordDataReady]);

  if (
    state.status === "loading" ||
    (state.status === "ready" && !sameChildScope)
  )
    return (
      <section
        aria-busy="true"
        aria-label={t("screen.loadingAria")}
        className="mx-auto flex max-w-[1280px] flex-col gap-6"
      >
        <Skeleton className="h-32 rounded-card" />
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {[0, 1].map((item) => (
            <Skeleton className="h-64 rounded-card" key={item} />
          ))}
        </div>
      </section>
    );
  if (state.status === "no-children")
    return (
      <EmptyState
        headingLevel={1}
        action={
          <ButtonLink href="/children/new">
            {t("screen.createChildAction")}
          </ButtonLink>
        }
        description={t("screen.noChildDescription")}
        icon={<Volume2 aria-hidden="true" className="size-10 text-primary" />}
        title={t("screen.noChildTitle")}
      />
    );
  if (state.status === "unavailable")
    return (
      <section className="mx-auto flex w-full max-w-[960px] flex-col gap-4">
        <h1 className="text-heading font-extrabold text-ink">
          {t("screen.unsupportedTitle")}
        </h1>
        <StatusMessage tone="info">
          {t("screen.unsupportedDescription")}
        </StatusMessage>
        <Button
          className="sm:w-auto sm:self-start sm:px-8"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />{" "}
          {t("screen.retry")}
        </Button>
        <ButtonLink
          className="sm:w-auto sm:self-start"
          href="/children"
          variant="secondary"
        >
          {t("screen.manageChildren")}
        </ButtonLink>
      </section>
    );
  if (state.status === "not-found")
    return (
      <StatusMessage title={t("screen.notFoundTitle")} tone="error">
        {t("screen.notFoundDescription")}
      </StatusMessage>
    );
  if (state.status === "error")
    return (
      <div className="mx-auto flex max-w-[960px] flex-col gap-4">
        <StatusMessage title={t("screen.loadErrorTitle")} tone="error">
          {t("screen.loadErrorDescription")}
        </StatusMessage>
        <Button
          className="sm:w-auto sm:self-start sm:px-8"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {t("screen.retry")}
        </Button>
      </div>
    );

  const matchingPeriodFailure =
    periodFailure &&
    periodFailure.childId === state.child.id &&
    periodFailure.userId === userId &&
    periodFailure.periodDays === periodDays
      ? periodFailure.status
      : null;
  const periodContent = periodPending ? (
    matchingPeriodFailure ? (
      <div className="flex flex-col gap-3">
        <StatusMessage
          title={t(
            matchingPeriodFailure === "unavailable"
              ? "screen.unsupportedTitle"
              : "screen.loadErrorTitle",
          )}
          tone={matchingPeriodFailure === "unavailable" ? "info" : "error"}
        >
          {t(
            matchingPeriodFailure === "unavailable"
              ? "screen.unsupportedDescription"
              : "screen.loadErrorDescription",
          )}
        </StatusMessage>
        <Button
          className="sm:w-auto sm:self-start"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {t("screen.retry")}
        </Button>
      </div>
    ) : (
      <section
        aria-busy="true"
        aria-live="polite"
        data-testid="difficult-word-period-loading"
        className="flex flex-col gap-3 rounded-card border border-border bg-white p-4"
      >
        <p role="status" className="text-sm font-bold text-muted">
          {t("screen.loadingAria")} ·{" "}
          {t("screen.periodOption", { days: periodDays })}
        </p>
        <Skeleton className="h-36 rounded-card" />
      </section>
    )
  ) : null;

  if (!selectedPracticeWord && isMobile) {
    return (
      <MobileDifficultWordsList
        bookGroupPage={bookGroupPage}
        bookGroups={bookGroups}
        bookGroupsPageSize={BOOK_GROUPS_PAGE_SIZE}
        child={state.child}
        childrenProfiles={state.children}
        filteredWords={filteredWords}
        firstPendingGlobalWord={firstPendingGlobalWord}
        onBookGroupPageChange={setBookGroupPage}
        onOpenPracticeSession={openPracticeSession}
        onPeriodDaysChange={setPeriodDays}
        onStatusFilterChange={(next) => {
          setStatusFilter(next);
          setBookGroupPage(1);
        }}
        periodDays={periodDays}
        periodContent={periodContent}
        statusFilter={statusFilter}
        summaryStats={summaryStats}
        voiceControls={
          <>
            <VoiceEngineBadge compact />
            <ReadingVoiceSettings
              childId={state.child.id}
              fallbackNotice={speechPlayer.fallbackNotice}
              isPreviewing={speechPlayer.isPlaying}
              onPreview={(sample) => {
                speechPlayer.stop();
                return speechPlayer.play(sample, {
                  coaching: true,
                  cacheScope: "COACHING",
                  isPrivateBook: false,
                  bypassSessionLock: true,
                  utteranceKind: "voice_preview",
                });
              }}
              onStopPreview={speechPlayer.stop}
            />
          </>
        }
        words={wordDataReady ? state.words : []}
      />
    );
  }

  const filterPills = [
    { value: "ALL", key: "screen.quickAll" },
    { value: "NOT_PRACTICED", key: "screen.quickNotPracticed" },
    { value: "IN_PROGRESS", key: "screen.quickInProgress" },
    { value: "NEEDS_MORE_PRACTICE", key: "screen.quickNeedsMoreFull" },
    { value: "COMPLETED", key: "screen.quickMastered" },
  ] as const;

  return (
    <section className="mx-auto flex w-full max-w-[1160px] flex-col gap-4 pb-6 sm:gap-5 sm:pb-4">
      <div className={selectedPracticeWord ? "hidden sm:block" : undefined}>
        <ReportPageHeader
          action={
            <div className="flex flex-wrap items-center gap-2">
              {!selectedPracticeWord ? <VoiceEngineBadge compact /> : null}
              {!selectedPracticeWord ? (
                <ReadingVoiceSettings
                  childId={state.child.id}
                  fallbackNotice={speechPlayer.fallbackNotice}
                  isPreviewing={speechPlayer.isPlaying}
                  onPreview={(sample) => {
                    speechPlayer.stop();
                    return speechPlayer.play(sample, {
                      coaching: true,
                      cacheScope: "COACHING",
                      isPrivateBook: false,
                      bypassSessionLock: true,
                      utteranceKind: "voice_preview",
                    });
                  }}
                  onStopPreview={speechPlayer.stop}
                />
              ) : null}
              <ButtonLink
                fullWidth={false}
                href={`/reports?childId=${encodeURIComponent(state.child.id)}`}
                size="touch"
                variant="secondary"
              >
                <ArrowLeft
                  aria-hidden="true"
                  className="viread-rtl-flip size-4 sm:size-5"
                />
                {t("screen.backToReports")}
              </ButtonLink>
            </div>
          }
          description={t("screen.headerDescription", { days: periodDays })}
          title={t("screen.headerTitle", { alias: state.child.alias })}
        />
      </div>

      {selectedPracticeWord ? (
        <DifficultWordPracticePanel
          autoStart={activeAutoStart}
          visitedWords={
            practiceSelection.routeKey === routeSelectionKey
              ? practiceSelection.visitedWords
              : undefined
          }
          child={state.child}
          key={`${state.child.id}:${selectedPracticeWord.normalized_word}`}
          onAttemptCompleted={applyAttemptToLocalState}
          onClose={() => {
            openPracticeSession(null, null, false);
            void refreshWordsSilently();
          }}
          onProgressSaved={refreshWordsSilently}
          onSelectWord={(normalizedWord, options) =>
            openPracticeSession(
              normalizedWord,
              activeBookKey,
              options?.autoStart ?? false,
            )
          }
          word={selectedPracticeWord}
          words={practiceQueueWords}
        />
      ) : (
        <>
          <div className="flex flex-col gap-3.5 rounded-card border border-border bg-white p-4 shadow-2xs sm:p-5">
            <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4">
              <div className="min-w-0">
                <ChildSelector
                  childrenProfiles={state.children}
                  clearQueryKeys={["word"]}
                  selectedChildId={state.child.id}
                />
              </div>

              <SelectField
                aria-label={t("screen.periodAria")}
                label={t("screen.periodLabel")}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  if (Number.isSafeInteger(parsed) && parsed > 0) {
                    setPeriodDays(parsed);
                  }
                }}
                value={String(periodDays)}
              >
                <option value="30">
                  {t("screen.periodOption", { days: 30 })}
                </option>
                <option value="90">
                  {t("screen.periodOption", { days: 90 })}
                </option>
                <option value="180">
                  {t("screen.periodOption", { days: 180 })}
                </option>
              </SelectField>
            </div>

            {/* Unified status filter pills with live counts across desktop & mobile */}
            <div
              aria-label={t("screen.quickFilterAria")}
              className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-3"
              role="group"
            >
              {filterPills.map((pill) => {
                const active = statusFilter === pill.value;
                const count = statusCounts[pill.value];
                return (
                  <button
                    aria-pressed={active}
                    className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-extrabold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:min-h-10 ${
                      active
                        ? "border-primary bg-primary text-white shadow-2xs"
                        : "border-border bg-surface-subtle text-ink hover:bg-sky/60"
                    }`}
                    key={pill.value}
                    onClick={() => {
                      setStatusFilter(pill.value);
                      setBookGroupPage(1);
                    }}
                    type="button"
                  >
                    <span>{t(pill.key)}</span>
                    <span
                      className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                        active
                          ? "bg-white/20 text-white"
                          : "bg-white text-muted"
                      }`}
                    >
                      {wordDataReady ? formatNumber(count) : "—"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {wordDataReady && state.words.length > 0 ? (
            <div className="flex flex-col justify-between gap-4 rounded-card border border-primary/20 bg-gradient-to-r from-cream via-white to-sky/65 p-5 shadow-2xs sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1 space-y-2.5">
                <div className="inline-flex items-center gap-2 text-sm font-extrabold text-primary-hover">
                  <Sparkles aria-hidden="true" className="size-4" />
                  {t("screen.progressTitle", { alias: state.child.alias })}
                </div>
                <p className="text-lg font-extrabold text-ink">
                  {t("screen.progressCount", {
                    completed: formatNumber(summaryStats.completed),
                    total: formatNumber(summaryStats.total),
                    percent: summaryStats.percent,
                  })}
                </p>

                <div
                  aria-hidden="true"
                  className="h-2.5 w-full max-w-md overflow-hidden rounded-full bg-border/60"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300"
                    style={{ width: `${summaryStats.percent}%` }}
                  />
                </div>

                <dl className="flex flex-wrap items-center gap-2 pt-0.5 text-xs">
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-white px-3 py-1">
                    <dt className="font-semibold text-muted">
                      {t("screen.statTotal")}
                    </dt>
                    <dd className="font-extrabold text-ink tabular-nums">
                      {formatNumber(summaryStats.total)}
                    </dd>
                  </div>
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-success-surface px-3 py-1">
                    <dt className="font-semibold text-success-ink">
                      {t("screen.statCompleted")}
                    </dt>
                    <dd className="font-extrabold text-success-ink tabular-nums">
                      {formatNumber(summaryStats.completed)}
                    </dd>
                  </div>
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-warning-surface px-3 py-1">
                    <dt className="font-semibold text-warning">
                      {t("screen.statRemaining")}
                    </dt>
                    <dd className="font-extrabold text-warning tabular-nums">
                      {formatNumber(summaryStats.remaining)}
                    </dd>
                  </div>
                </dl>

                <p className="text-xs text-muted">{t("screen.progressHint")}</p>
              </div>
              {firstPendingGlobalWord ? (
                <Button
                  className="min-h-12 shrink-0 rounded-card px-6 text-base font-extrabold shadow-sm sm:w-auto"
                  onClick={() =>
                    openPracticeSession(
                      firstPendingGlobalWord.normalized_word,
                      null,
                      true,
                    )
                  }
                >
                  <Mic aria-hidden="true" className="size-5" />
                  {summaryStats.remaining > 0
                    ? t("screen.practiceRemainingAction", {
                        count: summaryStats.remaining,
                      })
                    : t("screen.reviewCompletedAction")}
                </Button>
              ) : null}
            </div>
          ) : null}

          {periodContent ? (
            periodContent
          ) : state.words.length === 0 ? (
            <EmptyState
              action={
                <ButtonLink
                  href={`/books?childId=${encodeURIComponent(state.child.id)}`}
                >
                  {t("screen.continueReadingAction")}
                </ButtonLink>
              }
              description={t("screen.emptyDescription")}
              icon={
                <Volume2 aria-hidden="true" className="size-10 text-primary" />
              }
              title={t("screen.emptyTitle")}
            />
          ) : filteredWords.length === 0 ? (
            <EmptyState
              action={
                <Button
                  className="sm:w-auto sm:px-6"
                  onClick={() => {
                    setStatusFilter("ALL");
                    setBookGroupPage(1);
                  }}
                  variant="secondary"
                >
                  {t("screen.viewAllWords", { count: state.words.length })}
                </Button>
              }
              description={t("screen.emptyFilterDescription")}
              icon={
                <Volume2 aria-hidden="true" className="size-10 text-primary" />
              }
              title={t("screen.emptyFilterTitle")}
            />
          ) : (
            <>
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                {bookGroups
                  .slice(
                    (safeBookGroupPage - 1) * BOOK_GROUPS_PAGE_SIZE,
                    safeBookGroupPage * BOOK_GROUPS_PAGE_SIZE,
                  )
                  .map((group) => (
                    <DifficultWordBookCard
                      group={group}
                      key={group.key}
                      onSelectWord={(target) =>
                        openPracticeSession(
                          target.normalized_word,
                          group.key,
                          true,
                        )
                      }
                      onStartBookPractice={(target) =>
                        openPracticeSession(
                          target.normalized_word,
                          group.key,
                          true,
                        )
                      }
                    />
                  ))}
              </div>
              <PaginationBar
                ariaLabel={t("screen.paginationAria")}
                itemLabel={t("screen.paginationItemLabel")}
                onPageChange={setBookGroupPage}
                page={safeBookGroupPage}
                pageSize={BOOK_GROUPS_PAGE_SIZE}
                total={bookGroups.length}
              />
            </>
          )}
        </>
      )}
    </section>
  );
}

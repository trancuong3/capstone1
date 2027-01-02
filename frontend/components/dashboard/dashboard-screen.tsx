"use client";

import {
  BarChart3,
  Cat,
  Check,
  Fish,
  Flower2,
  History,
  Plus,
  Rabbit,
  RefreshCw,
  UsersRound,
  Volume2,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useTransition,
} from "react";

import { FiveMinuteTrainCtaCard } from "@/components/adaptive/five-minute-train-cta-card";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { Button } from "@/components/common/button";
import { NavigationPendingFeedback } from "@/components/common/route-navigation-link";
import { ProfileAvatar } from "@/components/common/profile-avatar";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { ReadingComfortNote } from "@/components/dashboard/reading-comfort-note";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useAppStore } from "@/components/providers/app-store-provider";
import { useI18n } from "@/hooks/use-i18n";
import { useProfileService } from "@/hooks/use-profile-service";
import { bookPathAfterSelection } from "@/lib/books/qr-book-link";
import {
  DEFAULT_USER_CACHE_TTL_MS,
  invalidateUserCacheKey,
  PERSISTENT_USER_CACHE_MAX_STALE_MS,
  readUserCacheWithStale,
  sanitizeChildProfileForCache,
  sanitizeDashboardSummaryForCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import type {
  DashboardLatestSessionDTO,
  DashboardSummaryDTO,
} from "@/types/profile";
import { ParentVoiceSettings } from "./parent-voice-settings";
import { FamilyReadingDesk } from "./family-reading-desk";
import styles from "./home.module.css";

const DASHBOARD_CHILDREN_PAGE_SIZE = 4;
const PROFILE_SYMBOLS = [Cat, Rabbit, Fish, Flower2] as const;
type ReadingDestination = "/books" | "/book-scanner" | "/entertainment";

function getChildVoiceUpdatedAt(child: ChildProfileDTO | undefined): number {
  const settings = child?.settings;
  if (!settings || typeof settings !== "object") return 0;
  const vp = (settings as Record<string, unknown>).voice_preferences;
  if (!vp || typeof vp !== "object") return 0;
  const ts = (vp as Record<string, unknown>).updated_at;
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0
    ? Math.floor(ts)
    : 0;
}

function preferFresherChildVoice(
  incoming: ChildProfileDTO,
  existing: ChildProfileDTO | undefined,
): ChildProfileDTO {
  if (!existing || existing.id !== incoming.id) return incoming;
  const existingTs = getChildVoiceUpdatedAt(existing);
  const incomingTs = getChildVoiceUpdatedAt(incoming);
  if (existingTs > incomingTs) {
    return {
      ...incoming,
      settings: {
        ...(incoming.settings ?? {}),
        voice_preferences: (existing.settings as Record<string, unknown>)
          ?.voice_preferences,
      },
    };
  }
  return incoming;
}

type DashboardState =
  | { status: "loading" }
  | {
      status: "ready";
      fromCache: boolean;
      children: ChildProfileDTO[];
      latestSessionsByChild: Record<string, DashboardLatestSessionDTO | null>;
      summarySource: "dashboard-summary" | "fallback";
    }
  | { status: "error" };

function matchesAccount(summary: DashboardSummaryDTO, ownerId: string | null) {
  const parentId = ownerId ?? summary.profile?.id;
  return (
    (!ownerId || !summary.profile || summary.profile.id === ownerId) &&
    Array.isArray(summary.children) &&
    summary.children.every((child) => !parentId || child.parent_id === parentId)
  );
}

export function DashboardScreen() {
  const authRuntime = useContext(AuthRuntimeContext);
  const userId =
    authRuntime?.session?.user?.id ?? authRuntime?.initialUserId ?? null;
  // Navigation can keep the client tree mounted through an account switch.
  // Never carry the old family's profiles, pending action or guide into it.
  return <FamilyHome key={userId} userId={userId} />;
}

function FamilyHome({ userId }: { userId: string | null }) {
  const { t } = useI18n();
  const isMobile = useIsMobileViewport();
  const { push, replace } = useRouter();
  const [isNavigating, startNavigation] = useTransition();
  const searchParams = useSearchParams();
  const profileService = useProfileService();
  const {
    selectedChildId,
    selectChild,
    clearSelectedChild,
    setValidatedSelectedChild,
  } = useAppStore();
  const [openedWithoutProfile] = useState(() => !selectedChildId);
  const checkedInitialChoice = useRef(false);

  const [requestKey, setRequestKey] = useState(0);
  const [state, setState] = useState<DashboardState>({ status: "loading" });
  const [childPageState, setChildPageState] = useState<{
    forSelectedId: string | null;
    page: number;
  }>({ forSelectedId: null, page: 1 });
  const [pendingAction, setPendingAction] = useState<ReadingDestination | null>(
    null,
  );
  const selectionSectionRef = useRef<HTMLElement | null>(null);
  const focusRequestHandledRef = useRef(false);
  const previousSelectionRef = useRef(selectedChildId);
  const hasReadyDataRef = useRef(state.status === "ready");
  const latestChildrenRef = useRef<ChildProfileDTO[]>(
    state.status === "ready" ? state.children : [],
  );
  const selectionReason = searchParams.get("reason");
  const routeSelectionPrompt =
    searchParams.get("focus") === "child-selection" &&
    (!selectedChildId ||
      selectionReason === "missing" ||
      selectionReason === "invalid" ||
      selectionReason === "change");
  const selectionRequired =
    Boolean(pendingAction && !selectedChildId) || routeSelectionPrompt;
  const invalidSelection =
    routeSelectionPrompt && selectionReason === "invalid";

  useEffect(() => {
    hasReadyDataRef.current = state.status === "ready";
    if (state.status === "ready") {
      latestChildrenRef.current = state.children;
    }
  }, [state]);

  useEffect(() => {
    let isActive = true;

    async function loadDashboard() {
      // Dùng bản tóm tắt gần nhất của tài khoản để hiển thị nhanh rồi tải lại danh sách bé
      // và phiên gần nhất của từng bé.
      const stored = readUserCacheWithStale<DashboardSummaryDTO>(
        userId,
        "dashboard-summary",
        DEFAULT_USER_CACHE_TTL_MS,
        PERSISTENT_USER_CACHE_MAX_STALE_MS,
      )?.data;
      const cached = stored && matchesAccount(stored, userId) ? stored : null;

      if (cached && isActive) {
        latestChildrenRef.current = cached.children;
        setState({
          status: "ready",
          fromCache: true,
          children: cached.children,
          latestSessionsByChild: cached.latest_sessions_by_child,
          summarySource: cached.source,
        });
      } else if (!hasReadyDataRef.current) {
        setState({ status: "loading" });
      }

      try {
        const summary = await profileService.getDashboardSummary();
        if (!isActive) return;
        if (!matchesAccount(summary, userId)) {
          setState({ status: "error" });
          return;
        }

        const mergedChildren = summary.children.map((item) =>
          preferFresherChildVoice(
            item,
            latestChildrenRef.current.find((prev) => prev.id === item.id),
          ),
        );
        const mergedSummary: DashboardSummaryDTO = {
          ...summary,
          children: mergedChildren,
        };

        // Chỉ lưu dữ liệu đã lọc vào bộ nhớ theo tài khoản. Danh sách hồ sơ và tóm tắt
        // phiên cần cùng phản ánh một lần tải.
        const cacheOwnerId = userId ?? mergedSummary.profile?.id ?? null;
        if (cacheOwnerId) {
          const cacheableSummary =
            sanitizeDashboardSummaryForCache(mergedSummary);
          writeUserCache(cacheOwnerId, "dashboard-summary", cacheableSummary, {
            persist: "session",
          });
          writeUserCache(cacheOwnerId, "children", cacheableSummary.children, {
            persist: "session",
          });
        }

        latestChildrenRef.current = mergedChildren;
        setState({
          status: "ready",
          fromCache: false,
          children: mergedChildren,
          latestSessionsByChild: mergedSummary.latest_sessions_by_child,
          summarySource: mergedSummary.source,
        });
      } catch {
        if (!isActive) return;
        if (!cached && !hasReadyDataRef.current) {
          setState({ status: "error" });
        }
      }
    }

    void loadDashboard();
    return () => {
      isActive = false;
    };
  }, [profileService, requestKey, userId]);

  // Both the header and the profile cards update the same store. Read the
  // latest request only when a new selection has passed the ownership check.
  const resumeAfterSelection = useEffectEvent(() => {
    const bookPath = bookPathAfterSelection(searchParams);
    if (pendingAction) setPendingAction(null);
    if (bookPath) startNavigation(() => replace(bookPath));
    else if (pendingAction) startNavigation(() => push(pendingAction));
    else if (searchParams.toString())
      startNavigation(() => replace("/dashboard"));
  });

  // A one-child household needs no chooser on a normal visit. Never infer
  // consent for a QR link, an explicit switch or an interrupted action.
  useEffect(() => {
    if (
      state.status !== "ready" ||
      state.fromCache ||
      checkedInitialChoice.current
    )
      return;
    checkedInitialChoice.current = true;
    const onlyChild = state.children.length === 1 ? state.children[0] : null;
    if (
      userId &&
      onlyChild?.parent_id === userId &&
      !selectedChildId &&
      !pendingAction &&
      !searchParams.toString()
    ) {
      selectChild(onlyChild.id);
    }
  }, [
    pendingAction,
    searchParams,
    selectChild,
    selectedChildId,
    state,
    userId,
  ]);

  // Kiểm tra lại lựa chọn sau mỗi lần tải hồ sơ. Nếu bé không còn trong danh sách, yêu cầu
  // chọn lại trước khi mở lịch sử.
  useEffect(() => {
    if (state.status !== "ready") return;
    const selectionChanged = previousSelectionRef.current !== selectedChildId;
    previousSelectionRef.current = selectedChildId;
    if (!selectedChildId) return;
    const child = state.children.find(
      (candidate) => candidate.id === selectedChildId,
    );
    if (!child) {
      clearSelectedChild();
      replace("/dashboard?focus=child-selection&reason=invalid");
      return;
    }
    setValidatedSelectedChild(child);
    hydrateTeacherVoiceFromChildProfile(child);

    if (selectionChanged) resumeAfterSelection();
  }, [
    clearSelectedChild,
    replace,
    selectedChildId,
    setValidatedSelectedChild,
    state,
  ]);

  const focusSelectionSection = useCallback(() => {
    const focus = () => {
      const section = selectionSectionRef.current;
      const prefersReducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      section?.scrollIntoView?.({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "center",
      });
      section?.focus();
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(focus);
    } else {
      focus();
    }
  }, []);

  useEffect(() => {
    if (
      focusRequestHandledRef.current ||
      searchParams.get("focus") !== "child-selection" ||
      state.status !== "ready"
    ) {
      return;
    }
    focusRequestHandledRef.current = true;
    focusSelectionSection();
  }, [focusSelectionSection, searchParams, selectedChildId, state.status]);

  const handleReadingAction = useCallback(
    (destination: ReadingDestination) => {
      if (
        !selectedChildId ||
        !latestChildrenRef.current.some((child) => child.id === selectedChildId)
      ) {
        setPendingAction(destination);
        focusSelectionSection();
        return;
      }
      startNavigation(() => push(destination));
    },
    [focusSelectionSection, push, selectedChildId, startNavigation],
  );

  const handleChildSettingsUpdated = useCallback(
    (updatedChild: ChildProfileDTO) => {
      const existing = latestChildrenRef.current.find(
        (item) => item.id === updatedChild.id,
      );
      const mergedChild = preferFresherChildVoice(updatedChild, existing);
      const nextChildren = latestChildrenRef.current.some(
        (item) => item.id === mergedChild.id,
      )
        ? latestChildrenRef.current.map((item) =>
            item.id === mergedChild.id ? mergedChild : item,
          )
        : latestChildrenRef.current;
      latestChildrenRef.current = nextChildren;

      const cacheOwnerId = userId ?? mergedChild.parent_id ?? null;
      if (cacheOwnerId && nextChildren.length > 0) {
        writeUserCache(
          cacheOwnerId,
          "children",
          nextChildren.map((child) => sanitizeChildProfileForCache(child)),
          { persist: "session" },
        );
        const cachedSummary = readUserCacheWithStale<DashboardSummaryDTO>(
          cacheOwnerId,
          "dashboard-summary",
          DEFAULT_USER_CACHE_TTL_MS,
          PERSISTENT_USER_CACHE_MAX_STALE_MS,
        )?.data;
        if (cachedSummary) {
          const updatedSummary = sanitizeDashboardSummaryForCache({
            ...cachedSummary,
            profile: cachedSummary.profile
              ? {
                  ...cachedSummary.profile,
                  children: cachedSummary.profile.children.map((item) =>
                    item.id === mergedChild.id ? mergedChild : item,
                  ),
                }
              : null,
            children: nextChildren,
          });
          writeUserCache(cacheOwnerId, "dashboard-summary", updatedSummary, {
            persist: "session",
          });
        } else {
          invalidateUserCacheKey(cacheOwnerId, "dashboard-summary");
        }
      }

      setState((prev) => {
        if (prev.status !== "ready") return prev;
        return {
          ...prev,
          children: prev.children.map((item) =>
            item.id === mergedChild.id
              ? preferFresherChildVoice(mergedChild, item)
              : item,
          ),
        };
      });
      setValidatedSelectedChild(mergedChild);
    },
    [setValidatedSelectedChild, userId],
  );

  if (state.status === "error") {
    return (
      <section className="mx-auto flex w-full max-w-[1120px] flex-col gap-7">
        <StatusMessage
          title={t("parent.dashboard.loadErrorTitle")}
          tone="error"
        >
          {t("auth.errors.generic")}
        </StatusMessage>
        <Button
          className="w-full px-4 py-2.5 sm:w-auto sm:self-start sm:px-8"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {t("common.actions.retry")}
        </Button>
      </section>
    );
  }

  const isLoading = state.status === "loading";
  const children = state.status === "ready" ? state.children : [];
  const selectedChildIndex = selectedChildId
    ? children.findIndex((child) => child.id === selectedChildId)
    : -1;
  const selectedChild =
    selectedChildIndex >= 0 ? children[selectedChildIndex] : undefined;
  const showProfilePicker =
    !selectedChild ||
    (openedWithoutProfile && children.length > 1) ||
    selectionRequired ||
    searchParams.get("focus") === "child-selection";
  const pageSyncKey = selectedChild?.id ?? null;
  const defaultChildrenPage =
    selectedChildIndex >= 0
      ? Math.floor(selectedChildIndex / DASHBOARD_CHILDREN_PAGE_SIZE) + 1
      : 1;
  const childrenTotalPages = Math.max(
    1,
    Math.ceil(children.length / DASHBOARD_CHILDREN_PAGE_SIZE),
  );
  const rawChildrenPage =
    childPageState.forSelectedId === pageSyncKey
      ? childPageState.page
      : defaultChildrenPage;
  const safeChildrenPage = Math.min(
    Math.max(1, rawChildrenPage),
    childrenTotalPages,
  );
  const visibleChildren = children.slice(
    (safeChildrenPage - 1) * DASHBOARD_CHILDREN_PAGE_SIZE,
    safeChildrenPage * DASHBOARD_CHILDREN_PAGE_SIZE,
  );
  const latestSessionForSelected =
    state.status === "ready" && selectedChild
      ? (state.latestSessionsByChild[selectedChild.id] ?? null)
      : null;
  const summarySource =
    state.status === "ready" ? state.summarySource : undefined;

  const handleSelectChild = (child: ChildProfileDTO) => {
    selectChild(child.id);
    setValidatedSelectedChild(child);
    hydrateTeacherVoiceFromChildProfile(child, { force: true });
    // Confirming the already selected profile does not trigger a store change.
    if (child.id === selectedChildId && searchParams.toString()) {
      startNavigation(() =>
        replace(bookPathAfterSelection(searchParams) ?? "/dashboard"),
      );
    }
  };

  const pendingSelection =
    pendingAction && !selectedChildId ? (
      <span className="mt-1 flex flex-wrap items-center justify-between gap-x-2">
        <strong>
          {pendingAction === "/books"
            ? t("parent.desk.chooseBookButton")
            : pendingAction === "/book-scanner"
              ? t("parent.dashboard.scanBookTitle")
              : t("parent.dashboard.entertainmentTitle")}
        </strong>
        <button
          type="button"
          className="min-h-11 rounded-control px-3 font-bold text-primary-hover underline underline-offset-4 hover:bg-white focus-visible:outline-3 focus-visible:outline-primary"
          onClick={() => {
            setPendingAction(null);
            selectionSectionRef.current?.focus({ preventScroll: true });
          }}
        >
          {t("common.actions.cancel")}
        </button>
      </span>
    ) : null;

  const comfortNote =
    !isLoading &&
    selectedChild &&
    userId &&
    selectedChild.parent_id === userId ? (
      <ReadingComfortNote ownerId={userId} childId={selectedChild.id} />
    ) : null;
  const childQuery = selectedChild
    ? `?childId=${encodeURIComponent(selectedChild.id)}`
    : "";
  const pickerFirst = !selectedChild || selectionRequired;
  const picker =
    showProfilePicker && (isLoading || children.length > 0) ? (
      <section
        key="chooser"
        id="child-selection"
        ref={selectionSectionRef}
        tabIndex={-1}
        aria-labelledby="child-selection-title"
        aria-busy={isLoading ? "true" : undefined}
        className={cn(
          styles.chooser,
          !pickerFirst && styles.compactPicker,
          selectionRequired && "family-profiles-prompt",
        )}
      >
        <div className={isLoading ? styles.loadingTitle : "contents"}>
          <h2 id="child-selection-title">
            {t("parent.dashboard.selectChildHeading")}
          </h2>
          {isLoading ? (
            // The server-rendered link also works without JS. An empty URL
            // reloads this exact page, keeping the intended child or QR route.
            <a href="" className={styles.reloadProfiles}>
              <RefreshCw aria-hidden="true" size={18} />
              {t("common.actions.reload")}
            </a>
          ) : null}
        </div>
        {selectionRequired && children.length > 0 ? (
          <p role="status" className={styles.notice}>
            <span>
              {invalidSelection
                ? t("parent.dashboard.invalidSelectionNotice")
                : t("parent.dashboard.missingSelectionNotice")}
            </span>
            {pendingSelection}
          </p>
        ) : null}
        {isLoading ? (
          <div
            className={styles.profiles}
            aria-label={t("parent.dashboard.loadingChildrenAria")}
          >
            <span className="sr-only" role="status">
              {t("common.states.loading")}
            </span>
            <Skeleton className="h-[68px] w-full rounded-control" />
            <Skeleton className="h-[68px] w-full rounded-control" />
          </div>
        ) : (
          <>
            <div className={styles.profiles}>
              {visibleChildren.map((child, index) => {
                const Symbol = PROFILE_SYMBOLS[index % PROFILE_SYMBOLS.length]!;
                const selected = selectedChild?.id === child.id;
                return (
                  <button
                    key={child.id}
                    type="button"
                    aria-label={t("parent.children.cardAria", {
                      alias: child.alias,
                      grade: child.grade,
                    })}
                    aria-pressed={selected}
                    className={styles.profile}
                    onClick={() => {
                      handleSelectChild(child);
                      setChildPageState({
                        forSelectedId: child.id,
                        page: safeChildrenPage,
                      });
                    }}
                  >
                    {child.avatar_url ? (
                      <ProfileAvatar
                        displayName={child.alias}
                        imageUrl={child.avatar_url}
                        size="sm"
                      />
                    ) : (
                      <span className={styles.symbol}>
                        <Symbol aria-hidden="true" size={25} />
                      </span>
                    )}
                    <span className="min-w-0">
                      <bdi className="block">{child.alias}</bdi>
                      <span className="block text-sm font-semibold">
                        {t("parent.children.gradeLabel", {
                          grade: child.grade,
                        })}
                      </span>
                    </span>
                    {selected ? (
                      <Check
                        aria-hidden="true"
                        className="ms-auto size-5 shrink-0"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
            <PaginationBar
              compact
              itemLabel={t("parent.dashboard.childProfilesTitle")}
              onPageChange={(nextPage) =>
                setChildPageState({
                  forSelectedId: pageSyncKey,
                  page: nextPage,
                })
              }
              page={safeChildrenPage}
              pageSize={DASHBOARD_CHILDREN_PAGE_SIZE}
              total={children.length}
            />
          </>
        )}
      </section>
    ) : null;

  return (
    <section className={cn(styles.home, !isMobile && "family-dashboard")}>
      <NavigationPendingFeedback pending={isNavigating} />
      <header className={styles.masthead}>
        <h1 className="book-title">{t("parent.dashboard.familyTitle")}</h1>
        <div className={styles.manage}>
          <Link
            href="/children"
            className="min-h-11"
            aria-label={t("parent.dashboard.manageProfiles")}
            title={t("parent.dashboard.manageProfiles")}
          >
            <UsersRound aria-hidden="true" size={19} />
            <span>{t("parent.dashboard.manageProfiles")}</span>
          </Link>
          {children.length > 0 ? (
            <Link
              href="/children/new"
              className="min-h-11"
              aria-label={t("parent.dashboard.createChildLink")}
              title={t("parent.dashboard.createChildLink")}
            >
              <Plus aria-hidden="true" size={20} />
              <span>{t("parent.dashboard.createChildLink")}</span>
            </Link>
          ) : null}
        </div>
      </header>
      {comfortNote}
      {pickerFirst ? picker : null}
      <FamilyReadingDesk
        key={selectedChild?.id ?? "family"}
        child={selectedChild}
        hasProfiles={children.length > 0}
        isLoadingProfiles={isLoading}
        latestSession={latestSessionForSelected}
        summarySource={summarySource}
        onChooseBook={() => handleReadingAction("/books")}
        onScan={() => handleReadingAction("/book-scanner")}
        onPlay={() => handleReadingAction("/entertainment")}
      />
      {!isLoading && children.length === 0 ? (
        <p className="text-body text-muted">
          {t("parent.dashboard.emptyChildrenDescription")}
        </p>
      ) : null}
      {!pickerFirst ? picker : null}
      {!isLoading && selectedChild ? (
        <FiveMinuteTrainCtaCard
          compact
          className={styles.train}
          childAlias={selectedChild.alias}
          childId={selectedChild.id}
          sourceSurface="dashboard"
        />
      ) : null}
      {!isLoading ? (
        <section className={styles.family} aria-labelledby="family-tools-title">
          <h2 id="family-tools-title">{t("parent.dashboard.toolsTitle")}</h2>
          {children.length > 0 ? (
            <div className={styles.parentLinks}>
              <Link href={`/sessions${childQuery}`} className="min-h-11">
                <History aria-hidden="true" size={19} />
                {t("parent.dashboard.readingHistoryLink")}
              </Link>
              <Link href={`/reports${childQuery}`} className="min-h-11">
                <BarChart3 aria-hidden="true" size={19} />
                {t("parent.dashboard.progressTitle")}
              </Link>
              <Link
                href={`/reports/difficult-words${childQuery}`}
                className="min-h-11"
              >
                <Volume2 aria-hidden="true" size={19} />
                {t("parent.dashboard.difficultWordsLink")}
              </Link>
            </div>
          ) : null}
          <ParentVoiceSettings
            selectedChild={selectedChild ?? null}
            onChildSettingsUpdated={handleChildSettingsUpdated}
          />
        </section>
      ) : null}
    </section>
  );
}

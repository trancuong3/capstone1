"use client";

import {
  ArrowUpRight,
  BarChart3,
  Camera,
  History,
  Music2,
  Plus,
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
} from "react";

import { FiveMinuteTrainCtaCard } from "@/components/adaptive/five-minute-train-cta-card";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { ChildProfileCard } from "@/components/children/child-profile-card";
import { Button } from "@/components/common/button";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { ReadingComfortNote } from "@/components/dashboard/reading-comfort-note";
import { MobileDashboard } from "@/components/dashboard/mobile-dashboard";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useAppStore } from "@/components/providers/app-store-provider";
import { useI18n } from "@/hooks/use-i18n";
import { useProfileService } from "@/hooks/use-profile-service";
import { selectedQrBookPath } from "@/lib/books/qr-book-link";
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
import type { ChildProfileDTO } from "@/types/child";
import type {
  DashboardLatestSessionDTO,
  DashboardSummaryDTO,
} from "@/types/profile";
import { ParentVoiceSettings } from "./parent-voice-settings";
import { FamilyReadingDesk } from "./family-reading-desk";

const DASHBOARD_CHILDREN_PAGE_SIZE = 4;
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
      children: ChildProfileDTO[];
      latestSessionsByChild: Record<string, DashboardLatestSessionDTO | null>;
      summarySource: "dashboard-summary" | "fallback";
    }
  | { status: "error" };

export function DashboardScreen() {
  const { t } = useI18n();
  const isMobile = useIsMobileViewport();
  const { push, replace } = useRouter();
  const searchParams = useSearchParams();
  const profileService = useProfileService();
  const authRuntime = useContext(AuthRuntimeContext);
  const userId =
    authRuntime?.session?.user?.id ?? authRuntime?.initialUserId ?? null;

  const {
    selectedChildId,
    selectChild,
    clearSelectedChild,
    setValidatedSelectedChild,
  } = useAppStore();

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
      const cached = readUserCacheWithStale<DashboardSummaryDTO>(
        userId,
        "dashboard-summary",
        DEFAULT_USER_CACHE_TTL_MS,
        PERSISTENT_USER_CACHE_MAX_STALE_MS,
      )?.data;

      if (cached && isActive) {
        latestChildrenRef.current = cached.children;
        setState({
          status: "ready",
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
    const qrBook = selectedQrBookPath(searchParams);
    if (pendingAction) setPendingAction(null);
    if (qrBook) replace(qrBook);
    else if (pendingAction) push(pendingAction);
    else if (searchParams.toString()) replace("/dashboard");
  });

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
      push(destination);
    },
    [focusSelectionSection, push, selectedChildId],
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
    children.length !== 1 ||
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
      replace(selectedQrBookPath(searchParams) ?? "/dashboard");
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
  if (isMobile) {
    return (
      <MobileDashboard
        comfortNote={comfortNote}
        profiles={children}
        selectedChild={selectedChild}
        latestSessionForSelected={latestSessionForSelected}
        summarySource={summarySource}
        isLoading={isLoading}
        selectionRequired={selectionRequired}
        invalidSelection={invalidSelection}
        pendingSelection={pendingSelection}
        showProfilePicker={showProfilePicker}
        selectionSectionRef={selectionSectionRef}
        onSelectChild={handleSelectChild}
        onChildSettingsUpdated={handleChildSettingsUpdated}
        onReadingAction={handleReadingAction}
      />
    );
  }

  return (
    <section className="family-dashboard">
      <header className="family-title">
        <h1 className="book-title">{t("parent.dashboard.familyTitle")}</h1>
        <div className="flex flex-wrap items-center gap-x-5">
          <Link href="/children" className="family-inline-link min-h-12">
            <UsersRound aria-hidden="true" size={17} />{" "}
            {t("parent.dashboard.manageProfiles")}
          </Link>
          {!showProfilePicker ? (
            <Link href="/children/new" className="family-inline-link min-h-12">
              <Plus aria-hidden="true" size={17} />
              {t("parent.dashboard.createChildLink")}
            </Link>
          ) : null}
        </div>
      </header>
      {comfortNote}
      <div className={showProfilePicker ? "family-spread" : undefined}>
        <FamilyReadingDesk
          key={selectedChild?.id ?? "family"}
          child={selectedChild}
          hasProfiles={children.length > 0}
          isLoadingProfiles={isLoading}
          latestSession={latestSessionForSelected}
          summarySource={summarySource}
          onChooseBook={() => handleReadingAction("/books")}
        />
        {showProfilePicker ? (
          <section
            id="child-selection"
            ref={selectionSectionRef}
            tabIndex={-1}
            aria-labelledby="child-selection-title"
            aria-busy={isLoading ? "true" : undefined}
            className={
              "family-profiles order-1 md:order-2" +
              (selectionRequired ? " family-profiles-prompt" : "")
            }
          >
            <h2 id="child-selection-title">
              {t("parent.dashboard.selectChildHeading")}
            </h2>
            {selectionRequired && children.length > 0 ? (
              <p role="status" className="family-selection-notice">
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
                className="family-profile-list"
                aria-label={t("parent.dashboard.loadingChildrenAria")}
              >
                <span className="sr-only" role="status">
                  {t("common.states.loading")}
                </span>
                <Skeleton className="h-[68px] w-full rounded-control" />
                <Skeleton className="h-[68px] w-full rounded-control" />
              </div>
            ) : children.length ? (
              <>
                <div className="family-profile-list">
                  {visibleChildren.map((child) => (
                    <ChildProfileCard
                      key={child.id}
                      child={child}
                      selected={selectedChild?.id === child.id}
                      onSelect={() => {
                        handleSelectChild(child);
                        setChildPageState({
                          forSelectedId: child.id,
                          page: safeChildrenPage,
                        });
                      }}
                    />
                  ))}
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
                <Link
                  href="/children/new"
                  className="family-inline-link min-h-12"
                >
                  <Plus aria-hidden="true" size={17} />{" "}
                  {t("parent.dashboard.createChildLink")}
                </Link>
              </>
            ) : (
              <p className="text-body text-muted">
                {t("parent.dashboard.emptyChildrenDescription")}
              </p>
            )}
          </section>
        ) : null}
      </div>

      {!isLoading && selectedChild ? (
        <div className="my-5">
          <FiveMinuteTrainCtaCard
            childAlias={selectedChild.alias}
            childId={selectedChild.id}
            sourceSurface="dashboard"
          />
        </div>
      ) : null}

      {/* Match mobile while the initial desktop layout and child data settle.
          An early click on a temporary disclosure is lost when it unmounts. */}
      {!isLoading ? (
        <ParentVoiceSettings
          selectedChild={selectedChild ?? null}
          onChildSettingsUpdated={handleChildSettingsUpdated}
        />
      ) : null}

      {!isLoading && children.length > 0 ? (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2.5 md:hidden">
            <Link
              className="flex min-h-12 items-center gap-2 rounded-card border border-border bg-white px-3 py-3 text-sm font-bold text-ink shadow-xs transition-colors hover:bg-sky/40 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              href={
                selectedChild
                  ? `/reports?childId=${encodeURIComponent(selectedChild.id)}`
                  : "/reports"
              }
            >
              <BarChart3
                aria-hidden="true"
                className="size-5 shrink-0 text-primary"
              />
              <span className="truncate">
                {t("parent.dashboard.recentProgressLink")}
              </span>
            </Link>
            <Link
              className="flex min-h-12 items-center gap-2 rounded-card border border-border bg-white px-3 py-3 text-sm font-bold text-ink shadow-xs transition-colors hover:bg-warning-surface/50 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              href={
                selectedChild
                  ? `/reports/difficult-words?childId=${encodeURIComponent(selectedChild.id)}`
                  : "/reports/difficult-words"
              }
            >
              <Volume2
                aria-hidden="true"
                className="size-5 shrink-0 text-warning"
              />
              <span className="truncate">
                {t("parent.dashboard.difficultWordsLink")}
              </span>
            </Link>
          </div>

          <section
            aria-labelledby="reading-actions-title"
            className="family-tools"
          >
            <div className="family-tools-heading">
              <h2 id="reading-actions-title">
                {t("parent.dashboard.readingActionsTitle")}
              </h2>
              <Link
                href={
                  selectedChild
                    ? `/sessions?childId=${encodeURIComponent(selectedChild.id)}`
                    : "/sessions"
                }
                className="family-inline-link min-h-12"
              >
                <History aria-hidden="true" size={16} />{" "}
                {t("parent.dashboard.readingHistoryLink")}
              </Link>
            </div>
            <div className="family-tool-list">
              <button
                type="button"
                aria-label={t("parent.dashboard.scanBookTitle")}
                onClick={() => handleReadingAction("/book-scanner")}
              >
                <Camera aria-hidden="true" />
                <span className="min-w-0">
                  <strong>{t("parent.dashboard.scanBookTitle")}</strong>
                  <small>{t("parent.dashboard.scanBookDesc")}</small>
                </span>
                <ArrowUpRight aria-hidden="true" className="viread-rtl-flip" />
              </button>
              <button
                type="button"
                aria-label={t("parent.dashboard.entertainmentTitle")}
                onClick={() => handleReadingAction("/entertainment")}
              >
                <Music2 aria-hidden="true" />
                <span className="min-w-0">
                  <strong>{t("parent.dashboard.entertainmentTitle")}</strong>
                  <small>{t("parent.dashboard.entertainmentDesc")}</small>
                </span>
                <ArrowUpRight aria-hidden="true" className="viread-rtl-flip" />
              </button>
              <Link
                href={
                  selectedChild
                    ? `/reports?childId=${encodeURIComponent(selectedChild.id)}`
                    : "/reports"
                }
              >
                <BarChart3 aria-hidden="true" />
                <span className="min-w-0">
                  <strong>{t("parent.dashboard.progressTitle")}</strong>
                  <small>{t("parent.dashboard.progressDesc")}</small>
                </span>
                <ArrowUpRight aria-hidden="true" className="viread-rtl-flip" />
              </Link>
            </div>
          </section>
        </>
      ) : null}
    </section>
  );
}

"use client";

import {
  BarChart3,
  BookMarked,
  BookOpen,
  Camera,
  Check,
  ChevronDown,
  Gamepad2,
  LayoutDashboard,
  Users,
  Lock,
  ShieldCheck,
  UsersRound,
  Volume2,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { ButtonSizeContext } from "@/components/common/button";
import { registerOverlayLayer } from "@/components/common/modal";
import { resolveDisplayName } from "@/components/common/profile-avatar";
import { ViReadLogo } from "@/components/common/viread-logo";
import { RouteNavigationLink } from "@/components/common/route-navigation-link";
import { dispatchI18nAuthSync } from "@/components/i18n/i18n-provider";
import { AssistantHeaderSlot } from "@/components/layout/assistant-header-slot";
import { MobileBottomNav } from "@/components/layout/mobile-bottom-nav";
import { ParentAccountDropdown } from "@/components/layout/parent-account-dropdown";
import { SiteFooter } from "@/components/layout/site-footer";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { AiTaskCenterProvider } from "@/components/tasks/ai-task-center-provider";
import { GlobalTaskCenter } from "@/components/tasks/global-task-center";
import {
  ParentPinModal,
  ParentPinSettingsContext,
  type ParentPinModalMode,
} from "@/components/security/parent-pin-modal";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useAuthService } from "@/hooks/use-auth-service";
import { useI18n } from "@/hooks/use-i18n";
import { useProfileService } from "@/hooks/use-profile-service";
import { clearPrivateMediaMemoryCache } from "@/lib/api/api-client";
import { createChildService } from "@/lib/api/child-service";
import { createFamilyPedagogyService } from "@/lib/api/family-pedagogy-service";
import { clearAndroidScheduledReminders } from "@/lib/reading/native-reminder-bridge";
import {
  clearAllOfflineReadingPacks,
  clearOfflineReadingPacksForUser,
  listPendingOfflineSessions,
  subscribeOfflinePackChanges,
  syncPendingOfflineSessions,
} from "@/lib/offline/offline-reading-pack";
import {
  clearChildModeLockForUser,
  isChildModeLockedForUser,
  isParentProtectedRoute,
  setChildModeLockedForUser,
  subscribeChildModeLock,
} from "@/lib/security/child-mode-lock";
import {
  broadcastActorSwitch,
  clearGlobalTasksMemoryCache,
} from "@/lib/api/global-tasks-service";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import { clearStoredScanJobIds } from "@/lib/cache/scan-job-storage";
import {
  clearUserCache,
  DEFAULT_USER_CACHE_TTL_MS,
  PERSISTENT_USER_CACHE_MAX_STALE_MS,
  readUserCacheWithStale,
  sanitizeDashboardSummaryForCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import {
  flushPendingTeacherVoicePersists,
  hydrateTeacherVoiceFromChildProfile,
  resetTeacherVoiceForActorSwitch,
} from "@/lib/reading/session-voice-lock";
import { wipeOfflineAccountData } from "@/lib/offline/offline-hygiene";
import { installOfflineOutboxReconnectAutoDrain } from "@/lib/offline/offline-session-outbox";
import { cn } from "@/lib/utils/cn";
import type { DashboardSummaryDTO, ParentProfileDTO } from "@/types/profile";

interface AppShellProps {
  children: ReactNode;
}

const navigationItemsConfig = [
  {
    href: "/dashboard",
    icon: LayoutDashboard,
    labelKey: "navigation.parent.dashboard",
  },
  {
    href: "/books",
    icon: BookOpen,
    labelKey: "navigation.parent.booksShort",
  },
  {
    href: "/book-scanner",
    icon: Camera,
    labelKey: "navigation.parent.scannerShort",
  },
  {
    href: "/entertainment",
    icon: Gamepad2,
    labelKey: "navigation.parent.entertainment",
  },
  {
    href: "/my-books",
    icon: BookMarked,
    labelKey: "navigation.parent.myBooks",
  },
  {
    href: "/reports",
    icon: BarChart3,
    labelKey: "navigation.parent.reports",
  },
  {
    href: "/reports/difficult-words",
    icon: Volume2,
    labelKey: "navigation.parent.difficultWords",
  },
] as const;

function normalizeRoutePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.replace(/\/+$/, "");
  }
  return pathname;
}

function routeIsActive(pathname: string, href: string): boolean {
  const normalized = normalizeRoutePath(pathname);
  return normalized === href || normalized.startsWith(`${href}/`);
}

export function isAppShellNavItemActive(
  pathname: string,
  href: string,
): boolean {
  const normalized = normalizeRoutePath(pathname);
  if (href === "/entertainment") {
    return (
      routeIsActive(normalized, "/entertainment") ||
      routeIsActive(normalized, "/karaoke")
    );
  }
  if (href === "/reports") {
    return (
      routeIsActive(normalized, "/reports") &&
      !routeIsActive(normalized, "/reports/difficult-words")
    );
  }
  return (
    routeIsActive(normalized, href) &&
    !navigationItemsConfig.some(
      (other) =>
        other.href !== href &&
        other.href.startsWith(`${href}/`) &&
        routeIsActive(normalized, other.href),
    )
  );
}

function FamilyNavigation({ pathname }: { pathname: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const tools = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const familyLinks = navigationItemsConfig.slice(4);
  const selected = familyLinks.find(({ href }) =>
    isAppShellNavItemActive(pathname, href),
  );

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: PointerEvent) {
      if (!tools.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function link({
    href,
    icon: Icon,
    labelKey,
  }: (typeof navigationItemsConfig)[number]) {
    const active = isAppShellNavItemActive(pathname, href);
    return (
      <RouteNavigationLink
        aria-current={active ? "page" : undefined}
        className="family-destination"
        href={href}
        key={href}
        onClick={() => setOpen(false)}
        warmCore
      >
        <span className="family-destination-icon" aria-hidden="true">
          <Icon className="size-5 shrink-0" strokeWidth={2.2} />
        </span>
        <span className="[overflow-wrap:anywhere]">{t(labelKey)}</span>
      </RouteNavigationLink>
    );
  }

  return (
    <div className="parent-nav-links hidden min-w-0 flex-1 flex-wrap items-center justify-center gap-1 py-1 xl:flex 2xl:gap-2">
      {navigationItemsConfig.slice(0, 4).map(link)}
      <div
        className="relative min-w-0"
        ref={tools}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.preventDefault();
            setOpen(false);
            toggle.current?.focus();
          }
        }}
      >
        <button
          ref={toggle}
          aria-expanded={open}
          aria-controls={open ? "family-tools-menu" : undefined}
          className="family-destination family-tools-toggle"
          data-current={Boolean(selected)}
          type="button"
          onClick={() => setOpen((wasOpen) => !wasOpen)}
        >
          <Users aria-hidden="true" className="size-5 shrink-0" />
          <span>
            {selected ? t(selected.labelKey) : t("parent.dashboard.toolsTitle")}
          </span>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
        </button>
        <div
          id="family-tools-menu"
          className="family-tools-panel"
          hidden={!open}
        >
          {familyLinks.map(link)}
        </div>
      </div>
    </div>
  );
}

/**
 * Khung phụ huynh quản lý điều hướng, trẻ đang chọn và trạng thái phiên của các tính năng, gồm karaoke.
 * Việc khóa chế độ trẻ bảo vệ thao tác trên UI; quyền tài khoản vẫn do layout server và API kiểm tra.
 */
export function AppShell({ children }: AppShellProps) {
  const { t } = useI18n();
  const authRuntime = useAuthRuntime();
  const authService = useAuthService();
  const profileService = useProfileService();
  const childService = useMemo(() => createChildService(), []);
  const appStore = useContext(AppStoreContext);
  const pathname = usePathname();
  const router = useRouter();
  const childSwitcherRef = useRef<HTMLDivElement>(null);
  const childSwitcherButtonRef = useRef<HTMLButtonElement>(null);
  const openFromEndRef = useRef(false);
  const previousUserIdRef = useRef<string | undefined>(undefined);

  const user = authRuntime.session?.user ?? null;
  const userId = user?.id ?? authRuntime.initialUserId ?? null;

  const [cachedSummary, setCachedSummary] =
    useState<DashboardSummaryDTO | null>(null);
  const [fetchedProfile, setFetchedProfile] = useState<ParentProfileDTO | null>(
    null,
  );
  const [childSwitcherOpenForPath, setChildSwitcherOpenForPath] = useState<
    string | null
  >(null);
  const [immersiveEventState, setImmersiveEventState] = useState<{
    active: boolean;
    pathname: string;
  }>({ active: false, pathname: "" });
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [hasSignOutError, setHasSignOutError] = useState(false);

  const profile = fetchedProfile ?? cachedSummary?.profile ?? null;
  const availableChildren = useMemo(
    () =>
      (cachedSummary?.children ?? []).filter(
        (child) => !userId || child.parent_id === userId,
      ),
    [cachedSummary?.children, userId],
  );

  const selectedChildId = appStore?.selectedChildId ?? null;
  const inActivity = /^\/(?:entertainment|karaoke)(?:\/|$)/.test(pathname);
  const validatedSelectedChild = appStore?.validatedSelectedChild ?? null;
  const selectedChild = useMemo(() => {
    if (
      validatedSelectedChild &&
      validatedSelectedChild.id === selectedChildId &&
      (!userId || validatedSelectedChild.parent_id === userId)
    ) {
      return validatedSelectedChild;
    }
    if (!selectedChildId) return null;
    return (
      availableChildren.find((candidate) => candidate.id === selectedChildId) ??
      null
    );
  }, [availableChildren, selectedChildId, userId, validatedSelectedChild]);

  useEffect(() => {
    if (selectedChild) {
      hydrateTeacherVoiceFromChildProfile(selectedChild);
      if (
        userId &&
        typeof childService.updateVoicePreferences === "function" &&
        (typeof navigator === "undefined" || navigator.onLine !== false)
      ) {
        void flushPendingTeacherVoicePersists((cId, voicePayload) =>
          childService.updateVoicePreferences!(cId, voicePayload),
        ).catch(() => undefined);
      }
    }
  }, [childService, selectedChild, userId]);

  const isChildSwitcherVisible = childSwitcherOpenForPath === pathname;
  const isMobileImmersive =
    immersiveEventState.active && immersiveEventState.pathname === pathname;
  const isFromRegister =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("from") === "register";
  const isChildOnboarding =
    pathname === "/children/new" &&
    (availableChildren.length === 0 || isFromRegister);
  const normalizedPathname = normalizeRoutePath(pathname);
  const isReadingPrepRoute = normalizedPathname === "/reading-preparation";
  const isManagingChildren = routeIsActive(normalizedPathname, "/children");
  const isReaderList = [
    "/reports",
    "/reports/difficult-words",
    "/sessions",
    "/reading-management",
  ].includes(normalizedPathname);
  const useHeaderAssistant =
    normalizedPathname === "/dashboard" ||
    isReadingPrepRoute ||
    isReaderList ||
    normalizedPathname === "/karaoke" ||
    routeIsActive(normalizedPathname, "/entertainment");
  const isBookCatalogRoute = normalizedPathname === "/books";
  const isBookRoute =
    isBookCatalogRoute || normalizedPathname.startsWith("/books/");
  const isReadingRoute = normalizedPathname.startsWith("/reading/");
  const isImmersiveRoute = isBookRoute || isReadingRoute;

  const displayName = resolveDisplayName(
    profile?.display_name,
    user?.display_name,
    profile?.email ?? user?.email,
  );
  const email = profile?.email ?? user?.email ?? null;

  const resolvedRoleLabel =
    profile?.role === "parent"
      ? t("parent.profile.roleParent")
      : profile?.role === "admin"
        ? t("parent.profile.roleAdmin")
        : null;

  useEffect(() => {
    let isActive = true;

    const loadProfileAndSummary = async () => {
      const cached =
        readUserCacheWithStale<DashboardSummaryDTO>(
          userId,
          "dashboard-summary",
          DEFAULT_USER_CACHE_TTL_MS,
          PERSISTENT_USER_CACHE_MAX_STALE_MS,
        )?.data ?? null;
      if (isActive) {
        setCachedSummary(cached);
      }

      try {
        // Sau đăng nhập, lấy hồ sơ và phiên mới nhất của từng bé trong một lượt. Chỉ lưu
        // bản tóm tắt đã lọc theo ID phụ huynh để dùng lại khi đổi trang.
        if (typeof profileService.getDashboardSummary === "function") {
          const summary = await profileService.getDashboardSummary();
          if (!isActive) return;
          setFetchedProfile(summary.profile);
          setCachedSummary(summary);
          const ownerId = userId ?? summary.profile?.id ?? null;
          if (ownerId) {
            const cacheableSummary = sanitizeDashboardSummaryForCache(summary);
            writeUserCache(ownerId, "dashboard-summary", cacheableSummary, {
              persist: "session",
            });
            writeUserCache(ownerId, "children", cacheableSummary.children, {
              persist: "session",
            });
          }
          return;
        }
        const nextProfile = await profileService.get();
        if (isActive) setFetchedProfile(nextProfile);
      } catch {
        if (isActive && !cached) {
          setFetchedProfile(null);
        }
      }
    };

    void loadProfileAndSummary();

    return () => {
      isActive = false;
    };
    // Child mutations clear the query cache. Refresh the shared switcher's
    // snapshot when leaving profile management, without fetching on every tab.
  }, [isManagingChildren, profileService, userId]);

  useEffect(() => {
    function handleProfileUpdated(event: Event) {
      const detail = (event as CustomEvent<{ displayName?: unknown }>).detail;
      if (typeof detail?.displayName !== "string") return;
      setFetchedProfile((current) => {
        const base = current ?? cachedSummary?.profile ?? null;
        return base
          ? { ...base, display_name: detail.displayName as string }
          : base;
      });
    }

    function handleImmersiveMode(event: Event) {
      const detail = (event as CustomEvent<{ active?: unknown }>).detail;
      setImmersiveEventState({
        active: Boolean(detail?.active),
        pathname,
      });
    }

    window.addEventListener("viread:profile-updated", handleProfileUpdated);
    window.addEventListener("viread:immersive-mode", handleImmersiveMode);
    return () => {
      window.removeEventListener(
        "viread:profile-updated",
        handleProfileUpdated,
      );
      window.removeEventListener("viread:immersive-mode", handleImmersiveMode);
    };
  }, [cachedSummary?.profile, pathname]);

  useEffect(() => {
    if (!isChildSwitcherVisible) return;

    const options =
      childSwitcherRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      );
    const selected = childSwitcherRef.current?.querySelector<HTMLButtonElement>(
      '[aria-selected="true"]',
    );
    if (options?.length) {
      (
        selected ?? options[openFromEndRef.current ? options.length - 1 : 0]
      )?.focus({ preventScroll: true });
    }
    openFromEndRef.current = false;

    function closeOnOutsidePointer(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !childSwitcherRef.current?.contains(event.target)
      ) {
        setChildSwitcherOpenForPath(null);
      }
    }

    const layer = registerOverlayLayer({
      closeOnEscape: true,
      onClose: () => {
        setChildSwitcherOpenForPath(null);
        childSwitcherButtonRef.current?.focus();
      },
    });

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => {
      layer.unregister();
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
    };
  }, [isChildSwitcherVisible]);

  function handleChildSwitcherKeys(event: KeyboardEvent<HTMLDivElement>) {
    const { key } = event;
    if (
      key !== "ArrowDown" &&
      key !== "ArrowUp" &&
      key !== "Home" &&
      key !== "End"
    )
      return;
    const fromTrigger = event.target === childSwitcherButtonRef.current;
    if (fromTrigger && (key === "Home" || key === "End")) return;
    if (!fromTrigger && !(event.target instanceof HTMLButtonElement)) return;
    event.preventDefault();
    if (!isChildSwitcherVisible) {
      openFromEndRef.current = key === "ArrowUp";
      setChildSwitcherOpenForPath(pathname);
      return;
    }
    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      ),
    );
    if (!options.length) return;
    const index = options.findIndex((option) => option === event.target);
    const next =
      key === "Home"
        ? 0
        : key === "End"
          ? options.length - 1
          : (index + (key === "ArrowDown" ? 1 : -1) + options.length) %
            options.length;
    options[next]?.focus();
  }

  useEffect(() => {
    clearPrivateMediaMemoryCache();
    clearGlobalTasksMemoryCache();
    const prevId = previousUserIdRef.current;
    if (prevId !== undefined && prevId !== user?.id) {
      resetApiReadCacheForActorSwitch();
      resetTeacherVoiceForActorSwitch();
      clearUserCache(prevId);
      clearChildModeLockForUser(prevId);
      void clearAndroidScheduledReminders();
      void clearOfflineReadingPacksForUser(prevId);
      clearStoredScanJobIds(user?.id ?? null);
      if (!user?.id) {
        clearUserCache();
        void clearAllOfflineReadingPacks();
      }
      broadcastActorSwitch();
    }
    previousUserIdRef.current = user?.id;
  }, [user?.id]);

  // Khi mở ứng dụng, có mạng trở lại hoặc hàng đợi thay đổi, thử gửi các lượt đọc còn chờ
  // của đúng tài khoản. Gỡ trình lắng nghe khi chuyển tài khoản.
  useEffect(() => {
    if (!userId) return;
    let disposed = false;
    const flushIfPendingOnline = async () => {
      if (
        disposed ||
        (typeof navigator !== "undefined" && navigator.onLine === false)
      ) {
        return;
      }
      // Chỉ gửi các phiên đang chờ của đúng người dùng khi mạng trở lại. Việc gửi lại bất đồng
      // bộ có thể hoàn tất sau khi màn hình đổi tài khoản.
      const pending = await listPendingOfflineSessions(userId);
      if (!disposed && pending.length > 0) {
        await syncPendingOfflineSessions(userId);
      }
      if (
        !disposed &&
        typeof childService.updateVoicePreferences === "function"
      ) {
        await flushPendingTeacherVoicePersists((cId, voicePayload) =>
          childService.updateVoicePreferences!(cId, voicePayload),
        );
      }
    };
    const onOnline = () => {
      void flushIfPendingOnline();
    };
    window.addEventListener("online", onOnline);
    const unsub = subscribeOfflinePackChanges(() => {
      // Only auto-flush when online and local outbox has queued items
      void flushIfPendingOnline();
    });
    void flushIfPendingOnline();
    return () => {
      disposed = true;
      window.removeEventListener("online", onOnline);
      unsub();
    };
  }, [childService, userId]);

  useEffect(() => {
    return installOfflineOutboxReconnectAutoDrain(() => ({
      parentAccountId: userId,
      childProfileId: selectedChildId,
    }));
  }, [selectedChildId, userId]);

  const familyPedagogyService = useMemo(
    () => createFamilyPedagogyService(),
    [],
  );
  const [pinState, setPinState] = useState<{
    readonly userId: string;
    readonly hasPin: boolean;
    readonly childModeDefault?: boolean;
  } | null>(null);
  const hasParentPin = Boolean(
    userId && pinState?.userId === userId && pinState.hasPin,
  );
  const [pinModalMode, setPinModalMode] = useState<ParentPinModalMode | null>(
    null,
  );
  const getLockSnapshot = useCallback(
    () => isChildModeLockedForUser(userId),
    [userId],
  );
  const isChildModeLocked = useSyncExternalStore(
    subscribeChildModeLock,
    getLockSnapshot,
    () => false,
  );
  const isProtectedByChildLock =
    isChildModeLocked && isParentProtectedRoute(pathname);

  const openPinSettings = useCallback(async () => {
    if (!userId || isChildModeLockedForUser(userId)) return;
    const status = await familyPedagogyService.getPinStatus();
    if (
      previousUserIdRef.current !== userId ||
      isChildModeLockedForUser(userId)
    )
      return;
    setPinState({
      userId,
      hasPin: status.has_pin,
      childModeDefault: status.child_mode_default,
    });
    setPinModalMode(status.has_pin ? "manage" : "setup");
  }, [familyPedagogyService, userId]);

  const handleChildModeToggle = useCallback(() => {
    if (!userId) return;
    if (isChildModeLocked) {
      setPinModalMode("unlock");
      return;
    }
    if (hasParentPin) {
      setChildModeLockedForUser(userId, true);
      if (isParentProtectedRoute(pathname)) {
        router.push("/dashboard");
      }
      return;
    }
    const targetUserId = userId;
    void familyPedagogyService
      .getPinStatus()
      .then((statusRes) => {
        setPinState({ userId: targetUserId, hasPin: statusRes.has_pin });
        if (statusRes.has_pin) {
          setChildModeLockedForUser(targetUserId, true);
          if (isParentProtectedRoute(pathname)) {
            router.push("/dashboard");
          }
        } else {
          setPinModalMode("setup");
        }
      })
      .catch(() => {
        setPinModalMode("setup");
      });
  }, [
    familyPedagogyService,
    hasParentPin,
    isChildModeLocked,
    pathname,
    router,
    userId,
  ]);

  /**
   * Nếu đang khóa chế độ trẻ thì yêu cầu mở khóa trước; sau đó dọn cache, voice, tác vụ và phiên.
   * Đổi tài khoản không được giữ lại dữ liệu riêng của phụ huynh/trẻ trước đó.
   */
  async function handleSignOut() {
    if (isSigningOut) return;
    // Nếu bé đang dùng máy thì yêu cầu mở khóa trước. Chỉ khi thoát chế độ trẻ em mới tiếp tục
    // dọn dữ liệu và đăng xuất.
    if (isChildModeLocked) {
      setPinModalMode("unlock");
      return;
    }

    setHasSignOutError(false);
    setIsSigningOut(true);

    try {
      void wipeOfflineAccountData({
        parentAccountId: userId,
        reason: "logout",
      }).catch(() => undefined);
      clearPrivateMediaMemoryCache();
      clearGlobalTasksMemoryCache();
      clearChildModeLockForUser(userId);
      void clearAndroidScheduledReminders();
      void clearAllOfflineReadingPacks();
      clearStoredScanJobIds();
      resetApiReadCacheForActorSwitch();
      resetTeacherVoiceForActorSwitch();
      clearUserCache();
      broadcastActorSwitch();
      await authService.signOut();
      dispatchI18nAuthSync({ userId: null, preferredLocale: null });
      router.replace("/login");
      router.refresh();
    } catch {
      setHasSignOutError(true);
    } finally {
      setIsSigningOut(false);
    }
  }

  // AppShell is strictly the Parent portal. Never escalate its AI Task Center
  // to "admin" even if the signed-in account holds an admin role.
  const taskActorId = userId;
  const taskActorRole = taskActorId ? ("parent" as const) : null;

  if (isReadingRoute) {
    return (
      <AiTaskCenterProvider
        actorId={taskActorId}
        actorRole={taskActorRole}
        enabled={false}
      >
        <main
          id="main-content"
          tabIndex={-1}
          className="parent-typography min-h-dvh bg-canvas"
        >
          {children}
        </main>
      </AiTaskCenterProvider>
    );
  }

  if (isBookRoute) {
    return (
      <AiTaskCenterProvider actorId={taskActorId} actorRole={taskActorRole}>
        <div className="parent-typography">
          <main
            id="main-content"
            tabIndex={-1}
            className={cn(
              "min-h-dvh bg-canvas",
              isBookCatalogRoute &&
                !isMobileImmersive &&
                "pb-28 max-xl:pb-[max(7rem,calc(var(--viread-mobile-nav-height,4rem)+1.5rem))] xl:pb-10",
            )}
          >
            {children}
          </main>
          {isBookCatalogRoute && !isMobileImmersive ? (
            <MobileBottomNav pathname={pathname} />
          ) : null}
        </div>
      </AiTaskCenterProvider>
    );
  }

  const autoSyncStudioTasks =
    Boolean(taskActorId) &&
    !isChildOnboarding &&
    (pathname.startsWith("/studio") ||
      pathname.startsWith("/my-books") ||
      pathname.startsWith("/books") ||
      pathname.startsWith("/library") ||
      pathname.startsWith("/book-scanner") ||
      pathname.startsWith("/scan"));

  return (
    <AiTaskCenterProvider
      actorId={taskActorId}
      actorRole={taskActorRole}
      autoSyncOnMount={autoSyncStudioTasks}
    >
      <div className="parent-shell parent-typography flex min-h-dvh flex-col bg-canvas">
        <a
          className="sr-only focus:fixed focus:start-4 focus:top-4 focus:z-[100] focus:not-sr-only focus:rounded-control focus:bg-white focus:px-4 focus:py-3 focus:font-semibold focus:text-primary focus:shadow-lg"
          href="#main-content"
        >
          {t("navigation.parent.skipToContent")}
        </a>
        <header
          className={cn(
            "parent-topbar relative z-30 shrink-0 border-b border-border bg-white/95 px-[10px] backdrop-blur-sm sm:sticky sm:top-0 sm:px-6 xl:static xl:bg-white xl:px-8 xl:backdrop-blur-none",
            isMobileImmersive && "hidden xl:block",
          )}
        >
          <nav
            aria-label={t("navigation.parent.navLabel")}
            className={cn(
              "mx-auto flex h-14 w-full min-w-0 max-w-[1312px] items-center gap-[5px] sm:gap-2 xl:h-auto xl:min-h-16 xl:gap-2 2xl:gap-4",
              isChildOnboarding && "min-h-11",
            )}
          >
            <ViReadLogo
              ariaLabel={t("navigation.footer.logoDashboardAria")}
              className={cn(
                isChildOnboarding
                  ? "text-label"
                  : "max-sm:gap-1 max-sm:[&>span:first-child]:size-[32px] max-sm:[&>span:last-child]:text-[18px] max-[360px]:min-w-[44px] max-[360px]:justify-center max-[360px]:[&>span:last-child]:sr-only",
              )}
              href="/dashboard"
              size="md"
            />

            <div className="flex min-w-0 flex-1 items-center justify-end gap-[5px] sm:gap-2 2xl:gap-3">
              {!isChildOnboarding ? (
                <>
                  <FamilyNavigation key={pathname} pathname={pathname} />
                  <div
                    className="flex min-w-[44px] items-center sm:relative xl:shrink-0"
                    onKeyDown={handleChildSwitcherKeys}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget))
                        setChildSwitcherOpenForPath(null);
                    }}
                    ref={childSwitcherRef}
                  >
                    {availableChildren.length > 0 && appStore ? (
                      <>
                        <button
                          aria-expanded={isChildSwitcherVisible}
                          aria-haspopup="listbox"
                          aria-controls={
                            isChildSwitcherVisible
                              ? "header-child-options"
                              : undefined
                          }
                          data-testid="header-child-switcher"
                          aria-label={
                            selectedChild
                              ? t("navigation.childSwitcher.selectedAria", {
                                  alias: selectedChild.alias,
                                })
                              : t("navigation.childSwitcher.openAria")
                          }
                          className="inline-flex min-h-12 min-w-[44px] max-w-[min(148px,40vw)] items-center gap-1 rounded-full border border-border bg-sky/70 px-2 sm:gap-1.5 sm:px-3 text-xs font-bold text-primary-hover transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:max-w-[200px]"
                          onClick={() =>
                            setChildSwitcherOpenForPath((current) =>
                              current === pathname ? null : pathname,
                            )
                          }
                          ref={childSwitcherButtonRef}
                          type="button"
                        >
                          <span className="truncate">
                            {selectedChild ? (
                              <>
                                <bdi className="sm:hidden">
                                  {selectedChild.alias}
                                </bdi>
                                <span className="hidden sm:inline">
                                  {t("navigation.childSwitcher.compactLabel", {
                                    alias: selectedChild.alias,
                                    grade: selectedChild.grade,
                                  })}
                                </span>
                              </>
                            ) : (
                              t("navigation.childSwitcher.selectChild")
                            )}
                          </span>
                          <ChevronDown
                            aria-hidden="true"
                            className="size-3.5 shrink-0"
                          />
                        </button>

                        {isChildSwitcherVisible ? (
                          <div className="absolute start-3 end-3 top-full z-50 mt-2 max-h-[min(24rem,calc(100dvh-10rem))] overflow-y-auto overscroll-contain rounded-card border border-border bg-white p-2 shadow-lg sm:start-auto sm:end-0 sm:w-64">
                            <div
                              aria-label={t(
                                "navigation.childSwitcher.listAria",
                              )}
                              id="header-child-options"
                              role="listbox"
                            >
                              {availableChildren.map((child) => {
                                const isSelected =
                                  selectedChild?.id === child.id;
                                return (
                                  <button
                                    aria-selected={isSelected}
                                    className={cn(
                                      "flex min-h-12 w-full items-center justify-between gap-2 rounded-control px-3 text-start text-sm font-semibold transition-colors focus-visible:outline-3 focus-visible:outline-primary",
                                      isSelected
                                        ? "bg-sky text-primary-hover"
                                        : "text-ink hover:bg-canvas",
                                    )}
                                    key={child.id}
                                    onClick={() => {
                                      // Older shared links can contain explicit word lists.
                                      // Never reuse one when the parent switches readers.
                                      if (
                                        inActivity &&
                                        selectedChildId !== child.id
                                      ) {
                                        const url = new URL(
                                          window.location.href,
                                        );
                                        for (const name of [
                                          "focus",
                                          "focusWords",
                                          "targetWords",
                                        ])
                                          url.searchParams.delete(name);
                                        if (url.href !== window.location.href) {
                                          window.history.replaceState(
                                            window.history.state,
                                            "",
                                            url,
                                          );
                                        }
                                      }
                                      if (isReaderList) {
                                        // A different reader starts without the previous
                                        // reader's practice word, page or report period.
                                        const shown = new URLSearchParams(
                                          window.location.search,
                                        ).get("childId");
                                        if (shown !== child.id || !isSelected) {
                                          router.replace(
                                            `${normalizedPathname}?${new URLSearchParams({ childId: child.id })}`,
                                          );
                                        }
                                      } else {
                                        appStore.selectChild(child.id);
                                        appStore.setValidatedSelectedChild(
                                          child,
                                        );
                                        hydrateTeacherVoiceFromChildProfile(
                                          child,
                                          {
                                            force: true,
                                          },
                                        );
                                      }
                                      setChildSwitcherOpenForPath(null);
                                      childSwitcherButtonRef.current?.focus({
                                        preventScroll: true,
                                      });
                                    }}
                                    role="option"
                                    tabIndex={-1}
                                    type="button"
                                  >
                                    <span className="min-w-0 [overflow-wrap:anywhere]">
                                      <bdi>{child.alias}</bdi>{" "}
                                      <span className="font-normal text-muted">
                                        {t(
                                          "navigation.childSwitcher.gradeLabel",
                                          {
                                            grade: child.grade,
                                          },
                                        )}
                                      </span>
                                    </span>
                                    {isSelected ? (
                                      <Check
                                        aria-hidden="true"
                                        className="size-4 shrink-0 text-primary"
                                      />
                                    ) : null}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="my-1 border-t border-border" />
                            <Link
                              className="flex min-h-11 items-center gap-2 rounded-control px-3 text-xs font-bold text-primary hover:bg-canvas focus-visible:outline-3 focus-visible:outline-primary"
                              href="/children"
                              onClick={() => setChildSwitcherOpenForPath(null)}
                            >
                              <UsersRound
                                aria-hidden="true"
                                className="size-4"
                              />
                              {t("navigation.childSwitcher.manageChildren")}
                            </Link>
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <Link
                        className="inline-flex min-h-12 min-w-[44px] max-w-[min(148px,40vw)] items-center gap-1 rounded-full border border-border bg-sky/70 px-2 sm:gap-1.5 sm:px-3 text-xs font-bold text-primary-hover transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:max-w-[200px]"
                        href="/dashboard?focus=child-selection"
                      >
                        <span className="truncate">
                          {selectedChild
                            ? t("navigation.childSwitcher.compactLabel", {
                                alias: selectedChild.alias,
                                grade: selectedChild.grade,
                              })
                            : t("navigation.childSwitcher.selectChild")}
                        </span>
                      </Link>
                    )}
                  </div>
                </>
              ) : (
                <span className="flex-1" />
              )}

              {useHeaderAssistant ? <AssistantHeaderSlot /> : null}

              {!isChildOnboarding && userId ? (
                <button
                  aria-pressed={isChildModeLocked}
                  className={cn(
                    "inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-full border px-2 py-1.5 text-xs sm:px-3 font-extrabold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
                    isChildModeLocked
                      ? "border-emerald-400 bg-emerald-50 text-emerald-900"
                      : "border-border bg-canvas/80 text-ink hover:bg-sky/60",
                  )}
                  data-testid="child-mode-lock-toggle"
                  onClick={handleChildModeToggle}
                  title={
                    isChildModeLocked
                      ? t("parent.childModePin.lockedTooltip")
                      : t("parent.childModePin.unlockedTooltip")
                  }
                  type="button"
                >
                  {isChildModeLocked ? (
                    <Lock
                      aria-hidden="true"
                      className="size-3.5 text-emerald-700"
                    />
                  ) : (
                    <ShieldCheck
                      aria-hidden="true"
                      className="size-3.5 text-primary"
                    />
                  )}
                  <span className="sr-only sm:not-sr-only xl:sr-only 2xl:not-sr-only">
                    {isChildModeLocked
                      ? t("parent.childModePin.lockedPill")
                      : t("parent.childModePin.unlockedPill")}
                  </span>
                </button>
              ) : null}

              {!isChildOnboarding && !isChildModeLocked ? (
                <GlobalTaskCenter
                  hideOnPaths={["/children/new"]}
                  variant="drawer-only"
                />
              ) : null}

              <ParentAccountDropdown
                appStore={appStore}
                availableChildren={availableChildren}
                avatarUrl={profile?.avatar_url}
                displayName={displayName}
                email={email}
                hideAiTasks={isChildOnboarding || isChildModeLocked}
                isSigningOut={isSigningOut}
                onBeforeOpen={() => setChildSwitcherOpenForPath(null)}
                onSignOut={handleSignOut}
                pathname={pathname}
                roleLabel={resolvedRoleLabel}
                selectedChild={selectedChild}
                userId={userId}
              />
            </div>
          </nav>
          {hasSignOutError ? (
            <p
              className="mx-auto mt-3 w-full max-w-[1376px] pb-2 text-label font-semibold text-danger"
              role="alert"
            >
              {t("auth.session.signOutError")}
            </p>
          ) : null}
        </header>

        <main
          id="main-content"
          tabIndex={-1}
          className={cn(
            isImmersiveRoute
              ? "w-full flex-1"
              : "mx-auto w-full max-w-[1184px] px-4 sm:px-8",
            !isImmersiveRoute && "min-w-0 flex-1",
            !isImmersiveRoute &&
              (isChildOnboarding
                ? "pb-8 pt-4 sm:pb-10"
                : isMobileImmersive
                  ? "py-4 sm:py-6 xl:py-10"
                  : "pb-24 pt-5 max-xl:pb-[max(6rem,calc(var(--viread-mobile-nav-height,4rem)+1.5rem))] sm:pt-7 xl:py-10"),
          )}
        >
          <ButtonSizeContext.Provider value="compact">
            {isProtectedByChildLock ? (
              <section
                className="mx-auto my-8 max-w-md space-y-4 rounded-card border border-primary/25 bg-cream p-6 text-center shadow-2xs"
                data-testid="child-mode-route-guard"
              >
                <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-white text-primary shadow-2xs">
                  <Lock aria-hidden="true" className="size-6" />
                </div>
                <h1 className="text-xl font-extrabold text-ink">
                  {t("parent.childModePin.routeGuardTitle")}
                </h1>
                <p className="text-sm text-muted">
                  {t("parent.childModePin.routeGuardDesc")}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    className="inline-flex min-h-10 items-center justify-center rounded-control border border-border bg-white px-4 py-2 text-sm font-bold text-ink hover:bg-sky/50"
                    onClick={() => router.push("/dashboard")}
                    type="button"
                  >
                    {t("parent.childModePin.backToChildDesk")}
                  </button>
                  <button
                    className="inline-flex min-h-10 items-center justify-center rounded-control bg-primary px-4 py-2 text-sm font-bold text-white hover:bg-primary-hover"
                    data-testid="child-mode-guard-unlock-btn"
                    onClick={() => setPinModalMode("unlock")}
                    type="button"
                  >
                    {t("parent.childModePin.unlockButton")}
                  </button>
                </div>
              </section>
            ) : (
              <ParentPinSettingsContext.Provider
                key={inActivity ? (selectedChildId ?? "no-child") : "family"}
                value={userId ? openPinSettings : null}
              >
                {children}
              </ParentPinSettingsContext.Provider>
            )}
          </ButtonSizeContext.Provider>
        </main>

        <ParentPinModal
          hasExistingPin={hasParentPin}
          initialChildModeDefault={hasParentPin && pinState?.childModeDefault}
          isOpen={pinModalMode !== null || isProtectedByChildLock}
          mode={isProtectedByChildLock ? "unlock" : (pinModalMode ?? "setup")}
          onClose={() => {
            setPinModalMode(null);
            if (isProtectedByChildLock) {
              router.push("/dashboard");
            }
          }}
          onPinConfigured={() => {
            if (userId) {
              setPinState({ userId, hasPin: true });
            }
            setChildModeLockedForUser(userId, true);
            setPinModalMode(null);
            if (isParentProtectedRoute(pathname)) {
              router.push("/dashboard");
            }
          }}
          onPinRemoved={() => {
            if (userId) {
              setPinState({ userId, hasPin: false });
            }
            setChildModeLockedForUser(userId, false);
            setPinModalMode(null);
          }}
          onPinVerified={() => {
            setChildModeLockedForUser(userId, false);
            setPinModalMode(null);
          }}
        />

        {!inActivity && !isReadingPrepRoute && !isChildModeLocked ? (
          <SiteFooter className="hidden lg:block" variant="parent" />
        ) : null}

        {!isChildOnboarding && !isMobileImmersive ? (
          isReadingPrepRoute ? (
            <div className="hidden sm:block">
              <MobileBottomNav pathname={pathname} />
            </div>
          ) : (
            <MobileBottomNav pathname={pathname} />
          )
        ) : null}
      </div>
    </AiTaskCenterProvider>
  );
}

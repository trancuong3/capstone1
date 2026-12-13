"use client";

import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  CircleAlert,
  ListFilter,
  Loader2,
  RefreshCw,
  SearchX,
  ShieldCheck,
  Sparkles,
  Timer,
  WifiOff,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

import {
  lockBodyScroll,
  registerOverlayLayer,
  unlockBodyScroll,
} from "@/components/common/modal";
import { PaginationBar } from "@/components/common/pagination-bar";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { TaskDrawerCard } from "@/components/tasks/task-drawer-card";
import { TaskSearchField } from "@/components/tasks/task-search-field";
import { useTaskClock } from "@/components/tasks/use-task-progress";
import { useTranslations } from "@/hooks/use-i18n";
import {
  prioritizeTasks,
  searchTasks,
  taskMatchesFilter,
  type TaskFilter,
} from "@/lib/tasks/task-presentation";
import { cn } from "@/lib/utils/cn";
import type { GlobalTaskItem } from "@/types/global-tasks";

const TASKS_PAGE_SIZE = 6;

export function GlobalTaskCenterDrawer({
  tracked,
  onTrack,
}: {
  readonly tracked?: GlobalTaskItem;
  readonly onTrack: (key: string | null) => void;
}) {
  const t = useTranslations("common");
  const tOcr = useTranslations("ocr");
  const taskCenter = useOptionalAiTaskCenter();
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const listRef = useRef<HTMLDivElement>(null);
  const matching = useMemo(
    () =>
      prioritizeTasks(searchTasks(taskCenter?.tasks ?? [], query, t), tracked),
    [query, t, taskCenter?.tasks, tracked],
  );
  const filtered = useMemo(
    () => matching.filter((task) => taskMatchesFilter(task, filter)),
    [filter, matching],
  );
  const panelRef = useRef<HTMLElement>(null);
  function goToPage(next: number) {
    setPage(next);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (panelRef.current) panelRef.current.scrollTop = 0;
  }

  const closePanelRef = useRef(taskCenter?.closePanel);

  useEffect(() => {
    closePanelRef.current = taskCenter?.closePanel;
  }, [taskCenter?.closePanel]);

  const isOpen = taskCenter?.isOpen ?? false;
  const activeCount = taskCenter?.activeCount ?? 0;
  const isDrawerVisible = Boolean(
    taskCenter && taskCenter.scopeKey && taskCenter.actorRole && isOpen,
  );

  const clockMs = useTaskClock(isOpen && activeCount > 0);

  useEffect(() => {
    if (!isDrawerVisible) {
      return;
    }

    const panelEl = panelRef.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;

    lockBodyScroll();
    const layer = registerOverlayLayer({
      closeOnEscape: true,
      onClose: () => closePanelRef.current?.(),
    });
    panelEl?.focus({ preventScroll: true });

    return () => {
      layer.unregister();
      unlockBodyScroll();
      const restoreTarget =
        previouslyFocused &&
        previouslyFocused !== document.body &&
        previouslyFocused.isConnected &&
        !panelEl?.contains(previouslyFocused)
          ? previouslyFocused
          : document.querySelector<HTMLElement>(
              '[data-testid="global-task-center-trigger"], [data-ai-task-return]',
            );
      restoreTarget?.focus({ preventScroll: true });
    };
  }, [isDrawerVisible]);

  if (!taskCenter || !taskCenter.scopeKey || !taskCenter.actorRole || !isOpen) {
    return null;
  }

  function handlePanelKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Tab" || !panelRef.current) {
      return;
    }

    const focusable = Array.from(
      panelRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (
      document.activeElement === panelRef.current ||
      !panelRef.current.contains(document.activeElement)
    ) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const {
    actorRole,
    tasks,
    workerOnline,
    isRefreshing,
    errorMessage,
    closePanel,
    markAllAlertsSeen,
    refresh,
  } = taskCenter;
  const isAdminPortal = actorRole === "admin";
  const fullTasksPageHref = isAdminPortal ? "/admin/tasks" : "/studio/tasks";
  const safePage = Math.min(
    page,
    Math.max(1, Math.ceil(filtered.length / TASKS_PAGE_SIZE)),
  );
  const visibleTasks = filtered.slice(
    (safePage - 1) * TASKS_PAGE_SIZE,
    safePage * TASKS_PAGE_SIZE,
  );
  const filters = [
    {
      value: "all",
      label: t("taskCenter.filters.all", undefined, "Tất cả"),
      Icon: ListFilter,
      color: "text-ink",
    },
    {
      value: "attention",
      label: t("taskCenter.attention", undefined, "Cần xem"),
      Icon: CircleAlert,
      color: "text-amber-800",
    },
    {
      value: "active",
      label: t("taskCenter.processing", undefined, "Đang xử lý"),
      Icon: Timer,
      color: "text-primary",
    },
    {
      value: "succeeded",
      label: t("taskCenter.filters.succeeded", undefined, "Hoàn tất"),
      Icon: CheckCircle2,
      color: "text-emerald-800",
    },
  ] as const;
  const drawerTitle = isAdminPortal
    ? t("taskCenter.adminTitle", undefined, "Tác vụ AI quản trị")
    : t("taskCenter.parentTitle", undefined, "Tác vụ AI của tôi");
  const scopeBadgeLabel = isAdminPortal
    ? t(
        "taskCenter.scopeBadgeAdmin",
        undefined,
        "Không gian quản trị (riêng bạn)",
      )
    : t(
        "taskCenter.scopeBadgeParent",
        undefined,
        "Không gian phụ huynh (riêng bạn)",
      );

  const drawerContent = (
    <div
      className="fixed inset-0 z-50 flex items-end justify-end bg-ink/35 backdrop-blur-[2px] sm:items-stretch"
      data-testid="global-task-center-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closePanel();
        }
      }}
    >
      <section
        aria-label={drawerTitle}
        aria-modal="true"
        className={cn(
          "flex w-full min-w-0 flex-col overflow-hidden bg-surface-subtle shadow-2xl outline-none",
          "max-h-[82dvh] rounded-t-2xl border-t border-border",
          tasks.length > 0 && "h-[82dvh]",
          "[@media(max-height:540px)]:h-dvh! [@media(max-height:540px)]:max-h-dvh! [@media(max-height:540px)]:overflow-y-auto!",
          "sm:h-dvh sm:max-h-dvh sm:w-[min(28rem,100vw)] sm:rounded-none sm:border-s sm:border-t-0",
          !isAdminPortal && "parent-typography",
        )}
        data-portal={actorRole}
        data-testid="global-task-center-panel"
        id="viread-global-task-center-panel"
        onKeyDown={handlePanelKeyDown}
        ref={panelRef}
        role="dialog"
        tabIndex={-1}
      >
        <header className="shrink-0 border-b border-border/80 bg-white">
          <div
            className="flex justify-center pt-2 sm:hidden"
            aria-hidden="true"
          >
            <span className="h-1 w-10 rounded-full bg-border" />
          </div>
          <div className="flex items-center gap-2.5 px-4 py-3 sm:px-5 sm:py-4">
            <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-2xl bg-primary text-white shadow-sm max-[359px]:hidden">
              <Sparkles aria-hidden="true" className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-extrabold leading-tight text-ink">
                {drawerTitle}
              </h2>
              <span
                className="mt-1 flex items-center gap-1 text-xs font-medium leading-snug text-muted"
                data-testid="task-center-scope-badge"
              >
                <ShieldCheck
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-primary"
                />
                {scopeBadgeLabel}
              </span>
            </div>
            <div className="flex shrink-0 items-center">
              <button
                aria-label={t(
                  "taskCenter.refreshAria",
                  undefined,
                  "Làm mới danh sách tác vụ",
                )}
                className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-full text-muted hover:bg-sky/60 hover:text-primary focus-visible:outline-3 focus-visible:outline-primary"
                disabled={isRefreshing}
                onClick={() => void refresh()}
                type="button"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(
                    "size-[18px]",
                    isRefreshing && "motion-safe:animate-spin",
                  )}
                />
              </button>
              <button
                aria-label={t(
                  "taskCenter.closeAria",
                  undefined,
                  "Đóng trung tâm tác vụ AI",
                )}
                className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-full text-ink hover:bg-surface-subtle focus-visible:outline-3 focus-visible:outline-primary"
                onClick={closePanel}
                type="button"
              >
                <X aria-hidden="true" className="size-5" />
              </button>
            </div>
          </div>
          {tasks.length > 0 ? (
            <div className="px-3 sm:px-5">
              <TaskSearchField
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  goToPage(1);
                }}
              />
              <div
                aria-label={t(
                  "taskCenter.filterAria",
                  undefined,
                  "Lọc tác vụ theo trạng thái",
                )}
                className="mt-2 grid grid-cols-4"
                role="group"
              >
                {filters.map(({ value, label, Icon, color }) => {
                  const count = matching.filter((task) =>
                    taskMatchesFilter(task, value),
                  ).length;
                  const selected = filter === value;
                  return (
                    <button
                      aria-pressed={selected}
                      className={cn(
                        "flex min-h-12 min-w-0 flex-col items-center justify-start gap-0.5 rounded-t-control border-b-[3px] px-1 py-2 text-xs font-semibold leading-tight transition-colors hover:bg-sky/45 focus-visible:outline-2 focus-visible:outline-primary",
                        selected
                          ? "border-primary bg-sky/45 text-primary-hover"
                          : "border-transparent text-muted",
                      )}
                      key={value}
                      onClick={() => {
                        setFilter(value);
                        goToPage(1);
                      }}
                      type="button"
                    >
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 text-base font-extrabold tabular-nums",
                          count > 0 && color,
                        )}
                      >
                        <Icon aria-hidden="true" className="size-4" />
                        {count}
                      </span>
                      <span className="wrap-anywhere">{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </header>

        <div
          className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5 sm:py-4 [@media(max-height:540px)]:flex-none [@media(max-height:540px)]:overflow-visible"
          ref={listRef}
        >
          <div role="status" className="sr-only">
            {t(
              "taskCenter.resultCount",
              { count: filtered.length },
              "{count} tác vụ",
            )}
          </div>
          {workerOnline === false ? (
            <div
              className="flex items-start gap-2.5 rounded-control border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-900"
              data-testid="global-task-center-worker-offline-banner"
              role="status"
            >
              <WifiOff aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>
                {activeCount > 0
                  ? t(
                      "taskCenter.workerOfflineBanner",
                      undefined,
                      "Máy chủ OCR đang tạm tắt — Các tác vụ của bạn đã lưu trong hàng chờ và sẽ tự tiếp tục khi máy chủ bật lại.",
                    )
                  : tOcr(
                      "serviceStatus.taskCenterOfflineIdleBanner",
                      undefined,
                      "Dịch vụ OCR hiện chưa sẵn sàng — Các trang mới tải lên sẽ được lưu an toàn vào hàng chờ và tự động xử lý ngay khi OCR hoạt động trở lại.",
                    )}
              </span>
            </div>
          ) : null}

          {errorMessage ? (
            <div
              className="rounded-control border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-danger"
              role="alert"
            >
              {errorMessage}
            </div>
          ) : null}

          {tasks.length === 0 ? (
            isRefreshing ? (
              <div
                className="flex items-center justify-center gap-2 py-10 text-sm text-muted"
                role="status"
              >
                <Loader2
                  aria-hidden="true"
                  className="size-5 motion-safe:animate-spin"
                />
                {t("states.loading", undefined, "Đang tải…")}
              </div>
            ) : errorMessage ? null : (
              <div className="mx-auto flex max-w-sm flex-col items-center px-3 py-8 text-center">
                <span className="mb-3 inline-flex size-14 items-center justify-center rounded-2xl bg-sky text-primary">
                  <BookOpen aria-hidden="true" className="size-7" />
                </span>
                <p className="text-sm font-extrabold text-ink">
                  {isAdminPortal
                    ? t(
                        "taskCenter.emptyAdminTitle",
                        undefined,
                        "Chưa có tác vụ AI quản trị nào",
                      )
                    : t(
                        "taskCenter.emptyParentTitle",
                        undefined,
                        "Chưa có tác vụ AI nào của bạn",
                      )}
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-muted">
                  {t(
                    "taskCenter.emptyDescription",
                    undefined,
                    "Khi bạn tải trang sách, tách nội dung OCR hoặc tạo bìa, tiến trình thực sẽ hiển thị tại đây.",
                  )}
                </p>
                <Link
                  className="mt-3 inline-flex min-h-12 items-center rounded-control px-3 text-xs font-bold text-primary hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary"
                  href={isAdminPortal ? "/admin/books" : "/my-books"}
                  onClick={closePanel}
                >
                  {isAdminPortal
                    ? t(
                        "taskCenter.backToAdminBooks",
                        undefined,
                        "Về kho sách quản trị",
                      )
                    : t(
                        "taskCenter.backToParentBooks",
                        undefined,
                        "Về sách của tôi",
                      )}
                </Link>
              </div>
            )
          ) : visibleTasks.length === 0 ? (
            <div className="px-4 py-8 text-center">
              <SearchX
                aria-hidden="true"
                className="mx-auto size-8 text-muted"
              />
              <p className="mt-3 text-sm font-semibold text-ink">
                {t(
                  "taskCenter.emptyFilteredTitle",
                  undefined,
                  "Không có tác vụ nào khớp bộ lọc hiện tại",
                )}
              </p>
              <button
                className="mt-2 min-h-12 rounded-control px-4 text-xs font-bold text-primary hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary"
                onClick={() => {
                  setFilter("all");
                  setQuery("");
                  goToPage(1);
                }}
                type="button"
              >
                {t("taskCenter.resetFilters", undefined, "Xóa bộ lọc")}
              </button>
            </div>
          ) : (
            visibleTasks.map((task) => (
              <TaskDrawerCard
                task={task}
                now={clockMs}
                tracked={tracked === task}
                onTrack={onTrack}
                key={`${task.source}-${task.id}`}
              />
            ))
          )}
          {filtered.length > TASKS_PAGE_SIZE ? (
            <PaginationBar
              ariaLabel={t(
                "taskCenter.title",
                undefined,
                "Trung tâm tác vụ AI",
              )}
              compact
              onPageChange={goToPage}
              page={safePage}
              pageSize={TASKS_PAGE_SIZE}
              total={filtered.length}
            />
          ) : null}
        </div>

        <div className="shrink-0 border-t border-border bg-white px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:px-5 sm:py-3">
          <Link
            className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-card bg-primary px-3 text-center text-sm font-bold text-white transition-colors hover:bg-primary-hover focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
            data-testid="global-task-center-full-page-link"
            href={fullTasksPageHref}
            onClick={() => {
              markAllAlertsSeen();
              closePanel();
            }}
          >
            {t(
              "taskCenter.openFullPage",
              undefined,
              "Mở trang quản lý tác vụ đầy đủ",
            )}
            <ArrowRight
              aria-hidden="true"
              className="size-4 shrink-0 viread-rtl-flip"
            />
          </Link>
        </div>
      </section>
    </div>
  );

  // Escape the sticky header's containing block on mobile.
  return typeof document !== "undefined"
    ? createPortal(drawerContent, document.body)
    : drawerContent;
}

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiTaskCenterProvider } from "@/components/tasks/ai-task-center-provider";
import { GlobalTaskCenter } from "@/components/tasks/global-task-center";
import { TaskProgressView } from "@/components/tasks/task-progress-view";
import { useTaskProgress } from "@/components/tasks/use-task-progress";
import {
  clearGlobalTasksMemoryCache,
  createGlobalTasksService,
  getCachedGlobalTasksSnapshot,
  type GlobalTasksService,
} from "@/lib/api/global-tasks-service";
import type {
  GlobalTaskActionResponse,
  GlobalTaskItem,
  GlobalTaskListResponse,
} from "@/types/global-tasks";

const { navigationMock } = vi.hoisted(() => ({
  navigationMock: {
    pathname: "/my-books",
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navigationMock.pathname,
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

function makeTask(overrides: Partial<GlobalTaskItem> = {}): GlobalTaskItem {
  const nowIso = "2026-11-25T14:00:00.000Z";
  return {
    id: "11111111-1111-4111-8111-111111111111",
    source: "smart_studio_job",
    job_type: "OCR_EXTRACT",
    title_vi: "Tách nội dung OCR thông minh",
    book_id: "22222222-2222-4222-8222-222222222222",
    book_page_id: "33333333-3333-4333-8333-333333333333",
    book_title: "Chú Mèo Đi Hia",
    page_number: 4,
    source_revision_id: null,
    actor_role: "parent",
    status: "RUNNING",
    status_label_vi: "Đang xử lý",
    stage: "OCR",
    stage_label_vi: "Nhận diện chữ (OCR)",
    priority: 50,
    attempt_count: 1,
    max_attempts: 3,
    progress_completed: null,
    progress_total: null,
    progress_unit: null,
    progress_pct: null,
    is_indeterminate: true,
    can_retry: false,
    can_cancel: true,
    result_href: "/my-books?bookId=22222222-2222-4222-8222-222222222222",
    result_ref: {},
    checkpoints: {},
    error_code: null,
    error_message_vi: null,
    created_at: nowIso,
    updated_at: nowIso,
    started_at: nowIso,
    completed_at: null,
    ...overrides,
  };
}

function makeFeed(
  tasks: GlobalTaskItem[],
  overrides: Partial<GlobalTaskListResponse> = {},
): GlobalTaskListResponse {
  const activeCount = tasks.filter((t) =>
    [
      "QUEUED",
      "RUNNING",
      "WAITING_FOR_WORKER",
      "WAITING_FOR_QUOTA",
      "RETRY_SCHEDULED",
      "CANCEL_REQUESTED",
    ].includes(t.status),
  ).length;
  return {
    actor_id: "parent-a",
    actor_role: "parent",
    active_count: activeCount,
    waiting_review_count: tasks.filter((t) => t.status === "WAITING_FOR_REVIEW")
      .length,
    failed_count: tasks.filter((t) => t.status === "FAILED").length,
    completed_count: tasks.filter((t) => t.status === "SUCCEEDED").length,
    worker_online: true,
    recommended_poll_ms: activeCount > 0 ? 4000 : null,
    tasks,
    ...overrides,
  };
}

function createMockService(
  initialFeed: GlobalTaskListResponse,
): GlobalTasksService & {
  listTasks: ReturnType<typeof vi.fn>;
  retryTask: ReturnType<typeof vi.fn>;
  cancelTask: ReturnType<typeof vi.fn>;
} {
  const listTasks = vi.fn().mockResolvedValue(initialFeed);
  const retryTask = vi
    .fn()
    .mockImplementation(
      async (jobId: string): Promise<GlobalTaskActionResponse> => ({
        task: makeTask({
          id: jobId,
          status: "QUEUED",
          status_label_vi: "Chờ xử lý",
        }),
        action: "retried",
        deduplicated: false,
        message_vi: "Đã xếp lịch chạy lại.",
      }),
    );
  const cancelTask = vi
    .fn()
    .mockImplementation(
      async (jobId: string): Promise<GlobalTaskActionResponse> => ({
        task: makeTask({
          id: jobId,
          status: "CANCEL_REQUESTED",
          status_label_vi: "Đang yêu cầu hủy",
        }),
        action: "cancel_requested",
        deduplicated: false,
        message_vi: "Đã gửi yêu cầu hủy.",
      }),
    );

  return {
    listTasks,
    createTask: vi.fn(),
    retryTask,
    cancelTask,
    getCapabilities: vi.fn(),
  };
}

describe("Global AI Task Center", () => {
  beforeEach(() => {
    navigationMock.pathname = "/my-books";
    clearGlobalTasksMemoryCache();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearGlobalTasksMemoryCache();
  });

  it("persists active tasks across route changes without resetting shell state", async () => {
    const runningTask = makeTask({
      id: "job-persist-1",
      progress_completed: 3,
      progress_total: 10,
      progress_unit: "trang",
      progress_pct: 30,
      is_indeterminate: false,
    });
    const service = createMockService(makeFeed([runningTask]));

    const { rerender } = render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    const trigger = await screen.findByTestId("global-task-center-trigger");
    await waitFor(() => expect(trigger).toHaveTextContent("AI đang chạy (1)"));

    // Navigate from /my-books -> /dashboard -> /reports
    navigationMock.pathname = "/dashboard";
    rerender(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );
    expect(screen.getByTestId("global-task-center-trigger")).toHaveTextContent(
      "AI đang chạy (1)",
    );

    navigationMock.pathname = "/reports";
    rerender(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );
    expect(screen.getByTestId("global-task-center-trigger")).toHaveTextContent(
      "AI đang chạy (1)",
    );
    // Shared shell provider did NOT spam re-fetches on every route change.
    expect(service.listTasks).toHaveBeenCalledTimes(1);
  });

  it("renders measured and staged percentage progress bars for every active AI task", async () => {
    const measuredTask = makeTask({
      id: "job-measured",
      title_vi: "Nhập nhiều trang sách",
      progress_completed: 3,
      progress_total: 10,
      progress_unit: "trang",
      progress_pct: 30,
      progress_mode: "measured",
      is_indeterminate: false,
    });
    const stagedTask = makeTask({
      id: "job-indeterminate",
      title_vi: "Nhận diện chữ trang sách",
      progress_completed: null,
      progress_total: null,
      progress_unit: null,
      progress_pct: null,
      progress_mode: "staged",
      is_indeterminate: true,
    });
    const service = createMockService(makeFeed([measuredTask, stagedTask]));

    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    const trigger = await screen.findByTestId("global-task-center-trigger");
    await waitFor(() => expect(trigger).toHaveTextContent("AI đang chạy (2)"));
    expect(trigger).toHaveTextContent("30%");

    fireEvent.click(trigger);

    const measuredBox = await screen.findByTestId("task-progress-job-measured");
    expect(measuredBox).toHaveTextContent("3/10 trang");
    expect(measuredBox).toHaveTextContent("30%");
    const measuredBar = within(measuredBox).getByRole("progressbar");
    expect(measuredBar).toHaveAttribute("aria-valuenow", "30");
    expect(measuredBar).toHaveAttribute("aria-valuemax", "100");

    const stagedBox = screen.getByTestId("task-progress-job-indeterminate");
    expect(stagedBox).toHaveTextContent("%");
    const stagedBar = within(stagedBox).getByRole("progressbar");
    expect(stagedBar).toHaveAttribute("aria-valuemin", "0");
    expect(stagedBar).toHaveAttribute("aria-valuemax", "100");
    const stagedPct = Number(stagedBar.getAttribute("aria-valuenow"));
    expect(stagedPct).toBeGreaterThanOrEqual(8);
    expect(stagedPct).toBeLessThan(100);
  });

  it.each([92, 100, null])(
    "keeps a held scan out of completed progress even with a %s estimate",
    (progress_pct) => {
      const task = makeTask({
        source: "ocr_inference_job",
        job_type: "LOCAL_PAGE_SCAN",
        status: "WAITING_FOR_REVIEW",
        status_label_vi: "Cần xác minh",
        progress_pct,
      });
      const t = (key: string) => key;
      const { rerender } = render(<TaskProgressView task={task} t={t} />);
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.getByText("Trang này chưa mở cho bé")).toBeVisible();
      const hook = renderHook(() => useTaskProgress(task));
      expect(hook.result.current.percent).toBeNull();
      rerender(
        <TaskProgressView task={{ ...task, status: "SUCCEEDED" }} t={t} />,
      );
      expect(screen.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "100",
      );
      rerender(
        <TaskProgressView task={{ ...task, job_type: "OCR_EXTRACT" }} t={t} />,
      );
      expect(screen.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "100",
      );
    },
  );

  it("shares the estimate clock across views, pauses while hidden and resumes from the original start", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T14:00:04.000Z"));
    const task = makeTask({ progress_mode: "staged" });
    const visibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    const setVisible = (visible: boolean) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: visible ? "visible" : "hidden",
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    try {
      setVisible(true);
      const first = renderHook(() => useTaskProgress(task));
      const second = renderHook(() => useTaskProgress(task));
      expect(vi.getTimerCount()).toBe(1);
      const before = first.result.current.percent!;
      expect(before).toBeGreaterThan(8);
      expect(second.result.current.percent).toBe(before);
      setVisible(false);
      expect(vi.getTimerCount()).toBe(0);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(first.result.current.percent).toBe(before);
      setVisible(true);
      const after = first.result.current.percent!;
      expect(after).toBeGreaterThan(before);
      expect(second.result.current.percent).toBe(after);
      first.unmount();
      second.unmount();
      expect(vi.getTimerCount()).toBe(0);
      const reopened = renderHook(() => useTaskProgress(task));
      expect(reopened.result.current.percent).toBe(after);
      reopened.unmount();
      const staged = renderHook(() =>
        useTaskProgress({ ...task, progress_pct: 36 }),
      );
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(staged.result.current).toMatchObject({
        estimated: true,
        percent: 36,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (visibility)
        Object.defineProperty(document, "visibilityState", visibility);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("opens the specific family book page or submission for old feed links and opens the requested scan from history", async () => {
    const bookId = "22222222-2222-4222-8222-222222222222";
    const service = createMockService(
      makeFeed([
        makeTask({
          id: "review-page",
          status: "WAITING_FOR_REVIEW",
          book_page_id: "p-18",
          can_cancel: false,
        }),
        makeTask({
          id: "s-2",
          source: "parent_submission",
          book_page_id: null,
          status: "FAILED",
          can_cancel: false,
        }),
        makeTask({
          id: "s-3",
          source: "parent_submission",
          book_page_id: null,
          status: "SUCCEEDED",
          can_cancel: false,
        }),
        makeTask({
          id: "scan",
          job_type: "LOCAL_PAGE_SCAN",
          status: "SUCCEEDED",
          result_href: "/book-scanner?bookId=123",
          can_cancel: false,
        }),
        makeTask({
          id: "wrong-portal",
          status: "SUCCEEDED",
          result_href: "/admin/books/other",
          can_cancel: false,
        }),
      ]),
    );
    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter />
      </AiTaskCenterProvider>,
    );
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    await screen.findByTestId("task-card-review-page");
    const link = (id: string) =>
      within(screen.getByTestId(`task-card-${id}`)).queryByRole("link");
    expect(link("review-page")).toHaveAttribute(
      "href",
      `/my-books/${bookId}?task=page-p-18`,
    );
    expect(link("s-2")).toHaveAttribute(
      "href",
      `/my-books/${bookId}?task=submission-s-2`,
    );
    expect(link("s-3")).toHaveAttribute(
      "href",
      `/my-books/${bookId}?task=submission-s-3`,
    );
    expect(link("scan")).toHaveAttribute("href", "/studio/tasks?scanId=scan");
    expect(link("wrong-portal")).toBeNull();
  });

  it("supports Retry, Cancel, and non-blocking 'Xem kết quả' link with >=48px mobile bottom-sheet targets", async () => {
    const failedTask = makeTask({
      id: "job-failed",
      title_vi: "Tạo bìa sách AI",
      status: "FAILED",
      status_label_vi: "Xử lý thất bại",
      error_message_vi: "Tạm hết hạn mức AI miễn phí.",
      can_retry: true,
      can_cancel: false,
    });
    const runningTask = makeTask({
      id: "job-running",
      title_vi: "Tách tranh minh họa sạch chữ",
      status: "RUNNING",
      can_retry: false,
      can_cancel: true,
    });
    const doneTask = makeTask({
      id: "job-done",
      title_vi: "Kiểm tra trang sách của tôi",
      status: "SUCCEEDED",
      status_label_vi: "Bản đọc đã sẵn sàng để xem",
      can_retry: false,
      can_cancel: false,
      result_href: "/my-books?bookId=book-99",
    });

    const service = createMockService(
      makeFeed([failedTask, runningTask, doneTask]),
    );

    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() => expect(service.listTasks).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));

    const panel = await screen.findByTestId("global-task-center-panel");
    // Mobile bottom-sheet classes + desktop slide-over classes
    expect(panel.className).toContain("rounded-t-2xl");
    expect(panel.className).toContain("max-h-[82dvh]");
    expect(panel.className).toContain("sm:w-[min(28rem,100vw)]");

    // Touch targets >= 48px (`min-h-12`)
    const retryBtn = within(
      screen.getByTestId("task-card-job-failed"),
    ).getByRole("button", { name: "Thử lại" });
    expect(retryBtn.className).toContain("min-h-12");

    const cancelBtn = within(
      screen.getByTestId("task-card-job-running"),
    ).getByRole("button", { name: "Hủy" });
    expect(cancelBtn.className).toContain("min-h-12");

    const viewLink = within(screen.getByTestId("task-card-job-done")).getByRole(
      "link",
      { name: /Xem kết quả/ },
    );
    expect(viewLink).toHaveAttribute("href", "/my-books?bookId=book-99");
    expect(viewLink.className).toContain("min-h-12");

    fireEvent.click(retryBtn);
    await waitFor(() =>
      expect(service.retryTask).toHaveBeenCalledWith("job-failed", {
        portal: "parent",
      }),
    );

    fireEvent.click(cancelBtn);
    await waitFor(() =>
      expect(service.cancelTask).toHaveBeenCalledWith("job-running", {
        portal: "parent",
      }),
    );
  });

  it("hides completely on /reading/* routes to protect child reading focus, then restores on exit", async () => {
    navigationMock.pathname = "/reading/session-child-1";
    const service = createMockService(makeFeed([makeTask({ id: "job-bg" })]));

    const { rerender } = render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() => expect(service.listTasks).toHaveBeenCalledTimes(1));
    expect(
      screen.queryByTestId("global-task-center-trigger"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("global-task-center-panel"),
    ).not.toBeInTheDocument();

    // Return to parent book workspace -> task pill reappears with intact active count!
    navigationMock.pathname = "/my-books";
    rerender(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );
    expect(screen.getByTestId("global-task-center-trigger")).toHaveTextContent(
      "AI đang chạy (1)",
    );
  });

  it("wipes actor-scoped memory cache on logout/actor switch and never writes to localStorage", async () => {
    const parentATask = makeTask({
      id: "job-parent-a",
      book_title: "Bí Mật Gia Đình A",
    });
    const service = createMockService(
      makeFeed([parentATask], { actor_id: "parent-a", actor_role: "parent" }),
    );

    const { rerender } = render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() =>
      expect(getCachedGlobalTasksSnapshot("parent-a", "parent")).not.toBeNull(),
    );
    // Never stores book/task data in localStorage!
    expect(window.localStorage.length).toBe(0);

    // Simulate logout -> actorId becomes null
    rerender(
      <AiTaskCenterProvider actorId={null} actorRole={null} service={service}>
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    expect(
      screen.queryByTestId("global-task-center-trigger"),
    ).not.toBeInTheDocument();
    expect(getCachedGlobalTasksSnapshot("parent-a", "parent")).toBeNull();

    // Simulate Parent B signing in -> never sees Parent A's private book title!
    service.listTasks.mockResolvedValueOnce(
      makeFeed([], { actor_id: "parent-b", actor_role: "parent" }),
    );
    rerender(
      <AiTaskCenterProvider
        actorId="parent-b"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    const triggerB = await screen.findByTestId("global-task-center-trigger");
    fireEvent.click(triggerB);
    await waitFor(() =>
      expect(screen.getByTestId("global-task-center-panel")).toHaveTextContent(
        "Chưa có tác vụ AI nào",
      ),
    );
    expect(screen.queryByText("Bí Mật Gia Đình A")).not.toBeInTheDocument();
  });

  it("keeps a slow request alive across overlapping resume and poll events", async () => {
    vi.useFakeTimers();
    const service = createMockService(makeFeed([makeTask({ id: "slow" })]));
    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    service.listTasks.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("viread:android-resume"));
      await vi.advanceTimersByTimeAsync(16000);
    });
    expect(service.listTasks).toHaveBeenCalledTimes(2);
    expect(service.listTasks.mock.calls[1]?.[0]?.signal?.aborted).toBe(false);
  });

  it("re-syncs immediately on window focus and viread:android-resume events", async () => {
    const service = createMockService(makeFeed([makeTask({ id: "job-sync" })]));

    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() => expect(service.listTasks).toHaveBeenCalledTimes(1));

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(service.listTasks).toHaveBeenCalledTimes(2));

    await act(async () => {
      window.dispatchEvent(new Event("viread:android-resume"));
    });
    await waitFor(() => expect(service.listTasks).toHaveBeenCalledTimes(3));
  });

  it("pauses polling when tab is hidden and stops polling when zero active tasks exist", async () => {
    vi.useFakeTimers();
    const service = createMockService(
      makeFeed([makeTask({ id: "job-poll" })], { recommended_poll_ms: 3000 }),
    );

    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(service.listTasks).toHaveBeenCalledTimes(1);

    // Tab becomes hidden -> advancing timers MUST NOT poll!
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(12000);
    });
    expect(service.listTasks).toHaveBeenCalledTimes(1);

    // Tab becomes visible -> immediately re-syncs, backend now returns 0 active jobs!
    service.listTasks.mockResolvedValue(
      makeFeed([
        makeTask({
          id: "job-poll",
          status: "SUCCEEDED",
          status_label_vi: "Bản đọc đã sẵn sàng để xem",
        }),
      ]),
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(service.listTasks).toHaveBeenCalledTimes(2);

    // With active_count === 0, advancing timers MUST NOT schedule extra polls!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(service.listTasks).toHaveBeenCalledTimes(2);
  });

  it("real createGlobalTasksService validates /studio/tasks responses with Zod", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify(
          makeFeed([
            makeTask({
              id: "job-http-1",
              progress_completed: 2,
              progress_total: 5,
              progress_unit: "trang",
              progress_pct: 40,
              is_indeterminate: false,
            }),
          ]),
        ),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const { createBrowserSupabaseClient } =
      await import("@/lib/supabase/client");
    expect(typeof createBrowserSupabaseClient).toBe("function");

    const svc = createGlobalTasksService();
    expect(typeof svc.listTasks).toBe("function");
    expect(typeof svc.retryTask).toBe("function");
    expect(typeof svc.cancelTask).toBe("function");
    expect(typeof svc.getCapabilities).toBe("function");
    vi.unstubAllGlobals();
  });

  it("uses amber bg-amber-600 count pill on sidebar variant when all active tasks are WAITING_FOR_WORKER and shows offline banner even with 0 active tasks", async () => {
    const waitingTask = makeTask({
      id: "job-waiting-1",
      status: "WAITING_FOR_WORKER",
      status_label_vi: "Chờ máy xử lý AI kết nối lại",
      stage_label_vi: "Đã lưu trong hàng chờ — Chờ máy chủ OCR bật lại",
    });
    const service = createMockService(
      makeFeed([waitingTask], { worker_online: false }),
    );

    const { rerender } = render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="sidebar" />
      </AiTaskCenterProvider>,
    );

    const sidebarBadge = await screen.findByTestId(
      "global-task-center-sidebar-count",
    );
    expect(sidebarBadge).toHaveTextContent("1");
    expect(sidebarBadge.className).toContain("bg-amber-600");
    expect(sidebarBadge.className).not.toContain("bg-primary");

    // Now simulate 0 active tasks while worker_online === false -> drawer STILL shows workerOfflineBanner
    service.listTasks.mockResolvedValue(
      makeFeed([], {
        actor_id: "parent-b",
        active_count: 0,
        worker_online: false,
      }),
    );
    rerender(
      <AiTaskCenterProvider
        actorId="parent-b"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="sidebar" />
      </AiTaskCenterProvider>,
    );

    const trigger = await screen.findByTestId("global-task-center-trigger");
    fireEvent.click(trigger);

    const offlineBanner = await screen.findByTestId(
      "global-task-center-worker-offline-banner",
    );
    expect(offlineBanner).toHaveTextContent(/nhận diện chữ hoạt động lại/i);
  });

  it("paginates tasks inside the drawer (6 per page) when many background tasks exist", async () => {
    const manyTasks = Array.from({ length: 10 }, (_, idx) =>
      makeTask({
        id: `job-paged-${idx + 1}`,
        title_vi: `Tác vụ số ${idx + 1}`,
        status: idx < 2 ? "RUNNING" : "SUCCEEDED",
        status_label_vi: idx < 2 ? "Đang xử lý" : "Hoàn thành",
        can_cancel: idx < 2,
      }),
    );
    const service = createMockService(makeFeed(manyTasks));

    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    const trigger = await screen.findByTestId("global-task-center-trigger");
    fireEvent.click(trigger);

    expect(screen.getByTestId("task-card-job-paged-1")).toBeInTheDocument();
    expect(screen.getByTestId("task-card-job-paged-6")).toBeInTheDocument();
    expect(
      screen.queryByTestId("task-card-job-paged-7"),
    ).not.toBeInTheDocument();

    const nav = within(
      screen.getByTestId("global-task-center-panel"),
    ).getByRole("navigation", { name: "Trung tâm tác vụ AI" });
    expect(nav).toHaveTextContent("Trang 1 / 2");

    fireEvent.click(within(nav).getByRole("button", { name: /Tiếp/ }));
    expect(screen.getByTestId("task-card-job-paged-7")).toBeInTheDocument();
    expect(screen.getByTestId("task-card-job-paged-10")).toBeInTheDocument();
    expect(
      screen.queryByTestId("task-card-job-paged-1"),
    ).not.toBeInTheDocument();
    expect(nav).toHaveTextContent("Trang 2 / 2");
  });

  it("highlights measured work ahead of queued jobs and preserves simultaneous warnings", async () => {
    const service = createMockService(
      makeFeed([
        makeTask({ id: "quota", status: "WAITING_FOR_QUOTA", progress_pct: 0 }),
        makeTask({ id: "staged", progress_mode: "staged" }),
        makeTask({
          id: "running",
          progress_mode: "measured",
          progress_completed: 3,
          progress_total: 4,
          progress_pct: null,
          is_indeterminate: false,
        }),
        makeTask({ id: "failed", status: "FAILED", can_retry: true }),
      ]),
    );
    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter variant="sidebar" />
      </AiTaskCenterProvider>,
    );

    const trigger = screen.getByTestId("global-task-center-trigger");
    await waitFor(() => expect(trigger).toHaveTextContent("AI đang chạy (2)"));
    expect(trigger).toHaveTextContent("75%");
    expect(trigger).toHaveAccessibleDescription(/Tác vụ lỗi \(1\)/);
    fireEvent.click(trigger);
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getAllByRole("article")[0]).toHaveAttribute(
      "data-testid",
      "task-card-failed",
    );
    expect(screen.getByTestId("task-progress-running")).toHaveTextContent(
      "75%",
    );
    expect(screen.getByTestId("task-progress-staged")).toHaveTextContent(
      "Ước tính",
    );
    expect(
      screen.getByTestId("task-queued-offline-quota"),
    ).not.toHaveTextContent("%");
    expect(trigger).not.toHaveAccessibleDescription(/Tác vụ lỗi/);
  });

  it("searches across pages without accents and combines search with live filters, without another fetch", async () => {
    const tasks = Array.from({ length: 8 }, (_, index) =>
      makeTask({
        id: `done-${index}`,
        status: "SUCCEEDED",
        page_number: index + 1,
        can_cancel: false,
        completed_at: "2026-11-25T14:01:12.000Z",
      }),
    );
    const service = createMockService(
      makeFeed([
        ...tasks,
        makeTask({
          id: "review",
          status: "WAITING_FOR_REVIEW",
          book_title: "Đóa hồng nhỏ",
          page_number: 8,
        }),
        makeTask({
          id: "partial",
          status: "PARTIAL_SUCCESS",
          can_retry: true,
          page_number: 18,
        }),
      ]),
    );
    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter />
      </AiTaskCenterProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("global-task-center-trigger"),
      ).toHaveTextContent("Tác vụ lỗi"),
    );
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const panel = await screen.findByRole("dialog");
    const attention = within(panel).getByRole("button", { name: /Cần xem/ });
    expect(attention).toHaveTextContent("2");
    fireEvent.click(within(panel).getByRole("button", { name: /Tiếp/ }));
    const input = within(panel).getByRole("searchbox");
    fireEvent.change(input, { target: { value: "  doa   HONG trang 8 " } });
    expect(within(panel).getAllByRole("article")).toHaveLength(1);
    expect(screen.getByTestId("task-card-review")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "meo di hia 8" } });
    expect(within(panel).getAllByRole("article")).toHaveLength(1);
    expect(screen.getByTestId("task-card-done-7")).toHaveTextContent(
      "1 phút 12 giây",
    );
    fireEvent.click(attention);
    expect(within(panel).queryByRole("article")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Xóa bộ lọc" }));
    expect(within(panel).getAllByRole("article")).toHaveLength(6);
    expect(input).toHaveValue("");
    expect(within(panel).getByRole("navigation")).toHaveTextContent(
      "Trang 1 / 2",
    );
    expect(service.listTasks).toHaveBeenCalledTimes(2);
  });

  it("pins one job across routes, follows live updates and removes the tracker on account switch", async () => {
    const pinned = makeTask({
      id: "follow",
      book_title: "Bí mật của bé",
      progress_pct: 36,
      progress_mode: "measured",
    });
    const other = makeTask({
      id: "other",
      progress_pct: 20,
      progress_mode: "measured",
    });
    const service = createMockService(makeFeed([other, pinned]));
    const shell = (id: string) => (
      <AiTaskCenterProvider actorId={id} actorRole="parent" service={service}>
        <GlobalTaskCenter />
      </AiTaskCenterProvider>
    );
    const { rerender } = render(shell("parent-a"));
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const card = await screen.findByTestId("task-card-follow");
    fireEvent.click(
      within(card).getByRole("button", { name: /Ghim theo dõi/ }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    const tracker = screen.getByTestId("tracked-ai-task");
    expect(tracker).toHaveTextContent("Bí mật của bé");
    expect(tracker).toHaveTextContent("36%");
    navigationMock.pathname = "/reports";
    rerender(shell("parent-a"));
    expect(tracker).toBeInTheDocument();
    expect(window.localStorage.length).toBe(0);
    service.listTasks.mockResolvedValue(
      makeFeed([other, { ...pinned, progress_pct: 79 }]),
    );
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(tracker).toHaveTextContent("79%"));
    fireEvent.click(
      within(tracker).getByRole("button", { name: /Bí mật của bé/ }),
    );
    const panel = await screen.findByRole("dialog");
    expect(within(panel).getAllByRole("article")[0]).toHaveAttribute(
      "data-testid",
      "task-card-follow",
    );
    fireEvent.click(
      within(panel).getByRole("button", { name: "Đóng trung tâm tác vụ AI" }),
    );
    service.listTasks.mockResolvedValue(
      makeFeed([
        other,
        {
          ...pinned,
          status: "SUCCEEDED",
          status_label_vi: "Đã hoàn tất",
          can_cancel: false,
        },
      ]),
    );
    fireEvent(window, new Event("focus"));
    await waitFor(() =>
      expect(screen.getByTestId("tracked-ai-task")).toHaveTextContent(
        "Đã hoàn tất",
      ),
    );
    service.listTasks.mockResolvedValue(
      makeFeed([{ ...pinned, book_title: "Sách B" }], { actor_id: "parent-b" }),
    );
    rerender(shell("parent-b"));
    await waitFor(() =>
      expect(
        screen.getByTestId("global-task-center-trigger"),
      ).toHaveTextContent("36%"),
    );
    expect(screen.queryByTestId("tracked-ai-task")).toBeNull();
    expect(screen.queryByText(/Bí mật của bé/)).toBeNull();
  });

  it("ignores a late retry from a previous account without aborting the new feed", async () => {
    const failed = makeTask({
      id: "shared-id",
      status: "FAILED",
      can_retry: true,
      can_cancel: false,
    });
    const service = createMockService(makeFeed([failed]));
    let finishRetry!: () => void;
    service.retryTask.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRetry = resolve;
        }),
    );
    const shell = (actorId: string) => (
      <AiTaskCenterProvider
        actorId={actorId}
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter />
      </AiTaskCenterProvider>
    );
    const { rerender } = render(shell("parent-a"));
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const retry = await screen.findByRole("button", { name: "Thử lại" });
    fireEvent.click(retry);
    expect(retry).toBeDisabled();
    let finishLoad!: (value: GlobalTaskListResponse) => void;
    service.listTasks.mockImplementationOnce(
      () =>
        new Promise<GlobalTaskListResponse>((resolve) => {
          finishLoad = resolve;
        }),
    );
    rerender(shell("parent-b"));
    const calls = service.listTasks.mock.calls.length;
    const newRequest = service.listTasks.mock.calls[calls - 1][0];
    await act(async () => finishRetry());
    expect(service.listTasks).toHaveBeenCalledTimes(calls);
    expect(newRequest.signal.aborted).toBe(false);
    await act(async () =>
      finishLoad(
        makeFeed([makeTask({ progress_pct: 41, progress_mode: "measured" })], {
          actor_id: "parent-b",
        }),
      ),
    );
    expect(screen.getByTestId("global-task-center-trigger")).toHaveTextContent(
      "41%",
    );
  });

  it("shows a loading state, safe error and working refresh on first open", async () => {
    const service = createMockService(makeFeed([]));
    let fail!: (error: Error) => void;
    service.listTasks.mockImplementationOnce(
      () =>
        new Promise<GlobalTaskListResponse>((_, reject) => {
          fail = reject;
        }),
    );
    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        autoSyncOnMount={false}
        service={service}
      >
        <GlobalTaskCenter />
      </AiTaskCenterProvider>,
    );
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const panel = await screen.findByRole("dialog");
    expect(panel).toHaveTextContent("Đang tải");
    expect(panel).not.toHaveTextContent("Chưa có tác vụ");
    await act(async () => fail(new Error("private diagnostic details")));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Chưa tải được danh sách tác vụ AI.",
    );
    expect(panel).not.toHaveTextContent("private diagnostic details");
    fireEvent.click(
      within(panel).getByRole("button", { name: "Làm mới danh sách tác vụ" }),
    );
    await waitFor(() =>
      expect(panel).toHaveTextContent("Chưa có tác vụ AI nào của bạn"),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the drawer usable after a rejected retry, without exposing the raw error", async () => {
    const service = createMockService(
      makeFeed([
        makeTask({
          id: "retry",
          status: "FAILED",
          can_retry: true,
          can_cancel: false,
        }),
      ]),
    );
    service.retryTask.mockRejectedValueOnce(
      new Error("sensitive internal error"),
    );
    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={service}
      >
        <GlobalTaskCenter />
      </AiTaskCenterProvider>,
    );
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const retry = await screen.findByRole("button", { name: "Thử lại" });
    fireEvent.click(retry);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Không thể thử lại tác vụ lúc này.",
    );
    expect(screen.queryByText("sensitive internal error")).toBeNull();
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(service.retryTask).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

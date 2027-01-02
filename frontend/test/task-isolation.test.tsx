import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AiTaskCenterProvider,
  sanitizeScopedTaskFeed,
} from "@/components/tasks/ai-task-center-provider";
import { GlobalTaskCenter } from "@/components/tasks/global-task-center";
import { StudioTasksPageScreen } from "@/components/tasks/studio-tasks-page-screen";
import {
  canRecoverAdminBookUploadTasks,
  clearAdminBookUploadSessionForTests,
  clearAdminBookUploadSessions,
  discoverAdminBookOcrTaskPage,
  reconcileAdminBookUploadTaskFeed,
  getAdminBookUploadSession,
  rehydrateAdminBookUploadTasks,
} from "@/lib/admin/admin-book-upload-session";
import {
  ACTOR_SWITCH_BROADCAST_KEY,
  clearGlobalTasksMemoryCache,
  createGlobalTasksService,
  emitStudioTasksChanged,
  getCachedGlobalTasksSnapshot,
  type GlobalTasksService,
} from "@/lib/api/global-tasks-service";
import {
  isCacheableApiGetPath,
  resetApiReadCacheForActorSwitch,
} from "@/lib/api/read-cache";
import {
  clearStoredScanJobIds,
  readStoredScanJobId,
  writeStoredScanJobId,
} from "@/lib/cache/scan-job-storage";
import type {
  GlobalTaskActionResponse,
  GlobalTaskItem,
  GlobalTaskListResponse,
} from "@/types/global-tasks";

const { navigationMock } = vi.hoisted(() => ({
  navigationMock: {
    pathname: "/admin/books",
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

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: {
          session: {
            access_token: "isolation-test-token",
            user: { id: "admin-1" },
          },
        },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

function makeTask(overrides: Partial<GlobalTaskItem> = {}): GlobalTaskItem {
  const nowIso = "2026-11-27T10:00:00.000Z";
  return {
    id: "11111111-1111-4111-8111-111111111111",
    source: "smart_studio_job",
    job_type: "OCR_EXTRACT",
    title_vi: "Tách nội dung OCR thông minh",
    book_id: "22222222-2222-4222-8222-222222222222",
    book_page_id: "33333333-3333-4333-8333-333333333333",
    book_title: "Chú Mèo Đi Hia",
    page_number: 2,
    source_revision_id: null,
    actor_id: "parent-a",
    actor_role: "parent",
    portal: "parent",
    status: "RUNNING",
    status_label_vi: "Đang xử lý",
    stage: "OCR",
    stage_label_vi: "Nhận diện chữ (OCR)",
    priority: 50,
    attempt_count: 1,
    max_attempts: 3,
    progress_completed: 2,
    progress_total: 4,
    progress_unit: "trang",
    progress_pct: 50,
    progress_mode: "measured",
    is_indeterminate: false,
    can_retry: false,
    can_cancel: true,
    result_href: "/my-books/22222222-2222-4222-8222-222222222222",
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
  return {
    actor_id: "parent-a",
    actor_role: "parent",
    portal: "parent",
    active_count: tasks.filter((t) =>
      [
        "QUEUED",
        "RUNNING",
        "WAITING_FOR_WORKER",
        "WAITING_FOR_QUOTA",
        "RETRY_SCHEDULED",
        "CANCEL_REQUESTED",
      ].includes(t.status),
    ).length,
    waiting_review_count: tasks.filter((t) => t.status === "WAITING_FOR_REVIEW")
      .length,
    failed_count: tasks.filter((t) => t.status === "FAILED").length,
    completed_count: tasks.filter((t) => t.status === "SUCCEEDED").length,
    worker_online: true,
    recommended_poll_ms: null,
    tasks,
    ...overrides,
  };
}

function makeMockService(feed: GlobalTaskListResponse): GlobalTasksService & {
  listTasks: ReturnType<typeof vi.fn>;
  retryTask: ReturnType<typeof vi.fn>;
  cancelTask: ReturnType<typeof vi.fn>;
} {
  return {
    listTasks: vi.fn().mockResolvedValue(feed),
    createTask: vi.fn(),
    retryTask: vi.fn().mockResolvedValue({
      task: makeTask({ status: "QUEUED" }),
      action: "retried",
      deduplicated: false,
      message_vi: "OK",
    } satisfies GlobalTaskActionResponse),
    cancelTask: vi.fn().mockResolvedValue({
      task: makeTask({ status: "CANCEL_REQUESTED" }),
      action: "cancel_requested",
      deduplicated: false,
      message_vi: "OK",
    } satisfies GlobalTaskActionResponse),
    getCapabilities: vi.fn(),
  };
}

describe("AI Task Center strict Admin/Parent & per-Parent isolation", () => {
  beforeEach(() => {
    clearGlobalTasksMemoryCache();
    clearAdminBookUploadSessions();
    clearStoredScanJobIds();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearGlobalTasksMemoryCache();
    clearAdminBookUploadSessions();
    clearStoredScanJobIds();
  });

  it("routes Admin and Parent list/retry/cancel calls to dedicated portal endpoints with 404 fallback", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/studio/admin/tasks/admin-job-1/retry")) {
        return Response.json({
          task: makeTask({
            id: "admin-job-1",
            actor_id: "admin-1",
            actor_role: "admin",
            portal: "admin",
            status: "QUEUED",
          }),
          action: "retried",
          deduplicated: false,
          message_vi: "OK",
        });
      }
      if (url.includes("/studio/parent/tasks/parent-job-1/cancel")) {
        return Response.json({
          task: makeTask({
            id: "parent-job-1",
            actor_id: "parent-1",
            actor_role: "parent",
            portal: "parent",
            status: "CANCEL_REQUESTED",
          }),
          action: "cancel_requested",
          deduplicated: false,
          message_vi: "OK",
        });
      }
      if (url.includes("/studio/admin/tasks")) {
        return Response.json(
          makeFeed(
            [
              makeTask({
                id: "admin-job-1",
                actor_id: "admin-1",
                actor_role: "admin",
                portal: "admin",
              }),
            ],
            { actor_id: "admin-1", actor_role: "admin", portal: "admin" },
          ),
        );
      }
      if (url.includes("/studio/parent/tasks")) {
        // Simulate older backend returning 404 so graceful fallback to /studio/tasks?portal=parent is verified
        return new Response(JSON.stringify({ detail: "Not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/studio/tasks")) {
        return Response.json(
          makeFeed([], {
            actor_id: "parent-1",
            actor_role: "parent",
            portal: "parent",
          }),
        );
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const svc = createGlobalTasksService();
    const adminFeed = await svc.listTasks({ portal: "admin" });
    expect(adminFeed.tasks).toHaveLength(1);
    expect(requestedUrls[0]).toContain("/studio/admin/tasks");
    expect(requestedUrls[0]).not.toContain("/studio/parent/tasks");

    const parentFeed = await svc.listTasks({ portal: "parent" });
    expect(parentFeed.tasks).toHaveLength(0);
    expect(requestedUrls.some((u) => u.includes("/studio/parent/tasks"))).toBe(
      true,
    );
    expect(
      requestedUrls.some(
        (u) => u.includes("/studio/tasks") && u.includes("portal=parent"),
      ),
    ).toBe(true);

    await svc.retryTask("admin-job-1", { portal: "admin" });
    expect(
      requestedUrls.some((u) =>
        u.includes("/studio/admin/tasks/admin-job-1/retry"),
      ),
    ).toBe(true);

    await svc.cancelTask("parent-job-1", { portal: "parent" });
    expect(
      requestedUrls.some((u) =>
        u.includes("/studio/parent/tasks/parent-job-1/cancel"),
      ),
    ).toBe(true);
  });

  it("sanitizes cross-portal and cross-parent leaked tasks in sanitizeScopedTaskFeed", () => {
    const adminTask = makeTask({
      id: "task-admin",
      actor_id: "admin-1",
      actor_role: "admin",
      portal: "admin",
      book_title: "Sách Quản Trị",
    });
    const parentATask = makeTask({
      id: "task-parent-a",
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      book_title: "Sách Gia Đình A",
    });
    const parentBTask = makeTask({
      id: "task-parent-b",
      actor_id: "parent-b",
      actor_role: "parent",
      portal: "parent",
      book_title: "Sách Gia Đình B",
    });

    const mixedFeed = makeFeed([adminTask, parentATask, parentBTask], {
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      active_count: 3,
    });

    const parentAScoped = sanitizeScopedTaskFeed(
      mixedFeed,
      "parent-a",
      "parent",
    );
    expect(parentAScoped).not.toBeNull();
    expect(parentAScoped!.tasks.map((t) => t.id)).toEqual(["task-parent-a"]);
    expect(parentAScoped!.active_count).toBe(1);

    // Mismatched top-level actor_id is rejected completely
    expect(sanitizeScopedTaskFeed(mixedFeed, "parent-b", "parent")).toBeNull();

    const adminScoped = sanitizeScopedTaskFeed(
      makeFeed([adminTask, parentATask, parentBTask], {
        actor_id: "admin-1",
        actor_role: "admin",
        portal: "admin",
        active_count: 3,
      }),
      "admin-1",
      "admin",
    );
    expect(adminScoped).not.toBeNull();
    expect(adminScoped!.tasks.map((t) => t.id)).toEqual(["task-admin"]);
    expect(adminScoped!.active_count).toBe(1);
  });

  it("renders separate Admin vs Parent Task Center drawers, empty states, and routes with zero cross-portal bleed", async () => {
    navigationMock.pathname = "/admin/books";
    const adminService = makeMockService(
      makeFeed([], {
        actor_id: "admin-1",
        actor_role: "admin",
        portal: "admin",
      }),
    );

    const { unmount } = render(
      <AiTaskCenterProvider
        actorId="admin-1"
        actorRole="admin"
        service={adminService}
      >
        <GlobalTaskCenter variant="sidebar" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() =>
      expect(adminService.listTasks).toHaveBeenCalledWith(
        expect.objectContaining({ portal: "admin" }),
      ),
    );
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const adminPanel = await screen.findByTestId("global-task-center-panel");
    expect(adminPanel).toHaveTextContent("Tác vụ AI quản trị");
    expect(adminPanel).toHaveTextContent("Không gian quản trị (riêng bạn)");
    expect(
      within(adminPanel).getByTestId("global-task-center-full-page-link"),
    ).toHaveAttribute("href", "/admin/tasks");
    unmount();

    navigationMock.pathname = "/my-books";
    const parentService = makeMockService(
      makeFeed([], {
        actor_id: "parent-a",
        actor_role: "parent",
        portal: "parent",
      }),
    );

    render(
      <AiTaskCenterProvider
        actorId="parent-a"
        actorRole="parent"
        service={parentService}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() =>
      expect(parentService.listTasks).toHaveBeenCalledWith(
        expect.objectContaining({ portal: "parent" }),
      ),
    );
    fireEvent.click(screen.getByTestId("global-task-center-trigger"));
    const parentPanel = await screen.findByTestId("global-task-center-panel");
    expect(parentPanel).toHaveTextContent("Tác vụ AI của tôi");
    expect(parentPanel).toHaveTextContent("Không gian phụ huynh (riêng bạn)");
    expect(parentPanel).not.toHaveTextContent("Tác vụ AI quản trị");
    expect(
      within(parentPanel).getByTestId("global-task-center-full-page-link"),
    ).toHaveAttribute("href", "/studio/tasks");
  });

  it("removes cross-role filters on StudioTasksPageScreen and strictly binds book/page links to viewMode", async () => {
    const adminTask = makeTask({
      id: "task-admin-only",
      actor_id: "admin-1",
      actor_role: "admin",
      portal: "admin",
      book_id: "book-admin-1",
      book_page_id: "page-admin-1",
      book_title: "Sách Danh Mục Quản Trị",
      result_href: null,
    });
    const leakedParentTask = makeTask({
      id: "task-leaked-parent",
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      book_id: "book-parent-1",
      book_title: "Sách Riêng Phụ Huynh A",
    });

    const service = makeMockService(
      makeFeed([adminTask, leakedParentTask], {
        actor_id: "admin-1",
        actor_role: "admin",
        portal: "admin",
      }),
    );

    render(
      <AiTaskCenterProvider
        actorId="admin-1"
        actorRole="admin"
        service={service}
      >
        <StudioTasksPageScreen viewMode="admin" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText(/Sách Danh Mục Quản Trị/)).toBeInTheDocument(),
    );
    // worker_online is the OCR heartbeat, not the health of every AI pipeline.
    expect(
      screen.getByText("Máy xử lý OCR đang trực tuyến."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Máy xử lý AI \/ OCR/)).not.toBeInTheDocument();
    // Cross-role filter controls MUST NOT exist!
    expect(screen.queryByText("Tất cả vai trò")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Phụ huynh" }),
    ).not.toBeInTheDocument();
    // Leaked parent task MUST NOT render!
    expect(
      screen.queryByText(/Sách Riêng Phụ Huynh A/),
    ).not.toBeInTheDocument();

    const openBookLink = screen.getByRole("link", { name: "Mở sách" });
    expect(openBookLink).toHaveAttribute("href", "/admin/books/book-admin-1");

    const openPageLink = screen.getByRole("link", { name: "Mở trang" });
    expect(openPageLink).toHaveAttribute(
      "href",
      "/admin/books/book-admin-1/pages/page-admin-1",
    );
  });

  it("does not present zero tasks as a fact when the admin task feed fails", async () => {
    const service = makeMockService(
      makeFeed([], {
        actor_id: "admin-1",
        actor_role: "admin",
        portal: "admin",
      }),
    );
    service.listTasks.mockRejectedValue(new Error("private service error"));
    render(
      <AiTaskCenterProvider
        actorId="admin-1"
        actorRole="admin"
        service={service}
      >
        <StudioTasksPageScreen viewMode="admin" />
      </AiTaskCenterProvider>,
    );
    const dashboard = screen.getByTestId("studio-tasks-page");
    await screen.findByText("Chưa tải được danh sách tác vụ AI.");
    expect(
      within(dashboard).queryByText("Chưa có tác vụ AI quản trị nào"),
    ).not.toBeInTheDocument();
    expect(within(dashboard).queryAllByText("0", { exact: true })).toHaveLength(
      0,
    );
    expect(dashboard).not.toHaveTextContent("private service error");

    // Empty is a legitimate state only after the verified scope returns 200.
    service.listTasks.mockResolvedValue(
      makeFeed([], {
        actor_id: "admin-1",
        actor_role: "admin",
        portal: "admin",
      }),
    );
    fireEvent.click(within(dashboard).getByRole("button", { name: "Làm mới" }));
    await within(dashboard).findByText("Chưa có tác vụ AI quản trị nào");
    expect(
      within(dashboard).getAllByText("0", { exact: true }).length,
    ).toBeGreaterThan(0);
    expect(
      within(dashboard).queryByText("Chưa tải được danh sách tác vụ AI."),
    ).not.toBeInTheDocument();
  });

  it("labels the last same-scope task snapshot as stale when refresh fails", async () => {
    const service = makeMockService(
      makeFeed(
        [
          makeTask({
            id: "previous-admin",
            actor_id: "admin-1",
            actor_role: "admin",
            portal: "admin",
            book_title: "Sách QA cũ",
          }),
        ],
        { actor_id: "admin-1", actor_role: "admin", portal: "admin" },
      ),
    );
    render(
      <AiTaskCenterProvider
        actorId="admin-1"
        actorRole="admin"
        service={service}
      >
        <StudioTasksPageScreen viewMode="admin" />
      </AiTaskCenterProvider>,
    );
    const dashboard = screen.getByTestId("studio-tasks-page");
    await within(dashboard).findByTestId("studio-task-row-previous-admin");
    service.listTasks.mockRejectedValue(new Error("private error"));
    fireEvent.click(within(dashboard).getByRole("button", { name: "Làm mới" }));
    await within(dashboard).findByText("Chưa tải được danh sách tác vụ AI.");
    expect(
      within(dashboard).getByText(
        "Đang hiển thị dữ liệu từ lần tải thành công trước; trạng thái có thể đã thay đổi.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dashboard).getByTestId("studio-task-row-previous-admin"),
    ).toBeInTheDocument();
    expect(within(dashboard).queryAllByText("0", { exact: true })).toHaveLength(
      0,
    );
    let completeRetry!: (response: GlobalTaskListResponse) => void;
    service.listTasks.mockImplementation(
      () =>
        new Promise((resolve) => {
          completeRetry = resolve;
        }),
    );
    fireEvent.click(within(dashboard).getByRole("button", { name: "Làm mới" }));
    expect(
      within(dashboard).getByText(
        /Đang hiển thị dữ liệu từ lần tải thành công trước/,
      ),
    ).toBeInTheDocument();
    await act(async () =>
      completeRetry(
        makeFeed([], {
          actor_id: "admin-1",
          actor_role: "admin",
          portal: "admin",
        }),
      ),
    );
    await within(dashboard).findByText("Chưa có tác vụ AI quản trị nào");
    expect(
      within(dashboard).queryByText(
        /Đang hiển thị dữ liệu từ lần tải thành công trước/,
      ),
    ).not.toBeInTheDocument();
  });

  it("ignores cross-portal STUDIO_TASKS_CHANGED events and wipes tasks on cross-tab actor switch broadcast", async () => {
    const service = makeMockService(
      makeFeed([makeTask({ id: "parent-job-1", book_title: "Sách Nhà A" })], {
        actor_id: "parent-a",
        actor_role: "parent",
        portal: "parent",
      }),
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
    expect(getCachedGlobalTasksSnapshot("parent-a", "parent")).not.toBeNull();

    // Admin task event must NOT refresh a Parent provider
    await act(async () => {
      emitStudioTasksChanged({ portal: "admin", actorId: "admin-1" });
    });
    expect(service.listTasks).toHaveBeenCalledTimes(1);

    // Cross-tab actor switch event wipes in-memory cache immediately
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ACTOR_SWITCH_BROADCAST_KEY,
          newValue: String(Date.now()),
        }),
      );
    });
    expect(getCachedGlobalTasksSnapshot("parent-a", "parent")).toBeNull();
  });

  it("keeps pending scan pointers separate across siblings and books on one device", () => {
    writeStoredScanJobId("parent-a", "job-a", "child-a");
    writeStoredScanJobId("parent-a", "job-b", "child-b");
    writeStoredScanJobId("parent-a", "job-c", "child-b", "book-c");
    clearStoredScanJobIds("parent-a");
    expect(readStoredScanJobId("parent-a", "child-a")).toBe("job-a");
    expect(readStoredScanJobId("parent-a", "child-b")).toBe("job-b");
    expect(readStoredScanJobId("parent-a", "child-b", "book-c")).toBe("job-c");
    expect(readStoredScanJobId("parent-a", "child-a", "book-c")).toBeNull();
    expect(readStoredScanJobId("parent-a")).toBeNull();
    clearStoredScanJobIds("parent-b");
    expect(readStoredScanJobId("parent-a", "child-a")).toBeNull();
  });

  it("isolates book scanner sessionStorage job IDs per user and clears legacy unscoped keys", () => {
    window.sessionStorage.setItem(
      "viread:book-scanner:last-job-id",
      "legacy-job",
    );
    writeStoredScanJobId("parent-a", "job-of-a");
    expect(
      window.sessionStorage.getItem("viread:book-scanner:last-job-id"),
    ).toBeNull();

    expect(readStoredScanJobId("parent-a")).toBe("job-of-a");
    expect(readStoredScanJobId("parent-b")).toBeNull();

    clearStoredScanJobIds("parent-b");
    expect(readStoredScanJobId("parent-a")).toBeNull();
  });

  it("never caches /studio/tasks endpoints in api read-cache and clears upload sessions on actor switch", async () => {
    expect(isCacheableApiGetPath("/studio/admin/tasks?limit=10")).toBe(false);
    expect(
      isCacheableApiGetPath("/studio/admin/books/fixture/ocr-tasks?limit=50"),
    ).toBe(false);
    expect(isCacheableApiGetPath("/studio/parent/tasks?limit=10")).toBe(false);
    expect(isCacheableApiGetPath("/studio/tasks?limit=10")).toBe(false);

    const adminService = makeMockService(
      makeFeed(
        [
          makeTask({
            id: "admin-upload-1",
            source: "ocr_inference_job",
            job_type: "OCR_EXTRACT",
            book_id: "book-shared-id",
            actor_id: "admin-a",
            actor_role: "admin",
            portal: "admin",
          }),
        ],
        { actor_id: "admin-a", actor_role: "admin", portal: "admin" },
      ),
    );

    await rehydrateAdminBookUploadTasks("book-shared-id", {
      actorId: "admin-a",
      service: adminService,
    });
    expect(
      getAdminBookUploadSession("book-shared-id", "admin-a").serverTasks,
    ).toHaveLength(1);
    expect(
      getAdminBookUploadSession("book-shared-id", "admin-b").serverTasks,
    ).toHaveLength(0);

    // Actor switch clears upload sessions via registered cache reset listener
    resetApiReadCacheForActorSwitch();
    expect(
      getAdminBookUploadSession("book-shared-id", "admin-a").serverTasks,
    ).toHaveLength(0);
  });

  it("uses only the exact portal detail GET and never falls back across scopes after a denied lookup", async () => {
    const job = makeTask({
      id: "owned-detail",
      actor_id: "admin-1",
      actor_role: "admin",
      portal: "admin",
      source: "ocr_inference_job",
    });
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.method).toBe("GET");
        const path = new URL(String(input)).pathname;
        if (path === "/studio/admin/tasks/owned-detail")
          return Response.json(job);
        if (path === "/studio/admin/tasks/foreign-detail")
          return Response.json({ detail: "TASK_NOT_FOUND" }, { status: 404 });
        throw new Error(`Unexpected cross-scope request: ${path}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = createGlobalTasksService();
    expect(await service.getTask!(job.id, { portal: "admin" })).toMatchObject(
      job,
    );
    await expect(
      service.getTask!("foreign-detail", { portal: "admin" }),
    ).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("discovers unseen active OCR tasks beyond the global cap and never treats an empty final page as settlement", async () => {
    const actorId = "admin-a";
    const bookId = "book-upload";
    const scope = {
      actor_id: actorId,
      actor_role: "admin" as const,
      portal: "admin" as const,
      book_id: bookId,
    };
    const tasks = Array.from({ length: 58 }, (_, index) =>
      makeTask({
        ...scope,
        id: `discovery-${index}`,
        source: "ocr_inference_job",
        job_type: "ADMIN_PAGE_UPLOAD",
        actor_role: "admin",
        title_vi: "Synthetic private fixture title",
      }),
    );
    const listBookOcrTasks = vi
      .fn()
      .mockResolvedValueOnce({
        ...scope,
        tasks: tasks.slice(0, 50),
        has_more: true,
        next_cursor: "more",
      })
      .mockResolvedValueOnce({
        ...scope,
        tasks: tasks.slice(50),
        has_more: false,
        next_cursor: null,
      })
      .mockResolvedValueOnce({
        ...scope,
        tasks: [],
        has_more: false,
        next_cursor: null,
      });
    const service = {
      ...makeMockService(makeFeed([], scope)),
      listBookOcrTasks,
    };
    expect(
      getAdminBookUploadSession(bookId, actorId).serverReceipts,
    ).toHaveLength(0);
    const next = await discoverAdminBookOcrTaskPage(bookId, actorId, null, {
      service,
    });
    expect(next).toBe("more");
    expect(
      await discoverAdminBookOcrTaskPage(bookId, actorId, next, { service }),
    ).toBeNull();
    expect(
      getAdminBookUploadSession(bookId, actorId).serverReceipts,
    ).toHaveLength(58);
    expect(
      canRecoverAdminBookUploadTasks(
        getAdminBookUploadSession(bookId, actorId),
      ),
    ).toBe(true);
    expect(
      await discoverAdminBookOcrTaskPage(bookId, actorId, null, { service }),
    ).toBeNull();
    expect(
      getAdminBookUploadSession(bookId, actorId).serverReceipts,
    ).toHaveLength(58);
    expect(
      getAdminBookUploadSession(bookId, actorId).serverSettlementVersion,
    ).toBe(0);
    expect(Object.values(window.sessionStorage).join(" ")).not.toContain(
      "Synthetic private fixture title",
    );
    expect(service.createTask).not.toHaveBeenCalled();
  });

  it("rejects wrong actor/book, mixed task scope, forged cursor, and cancelled discovery without persisting tasks", async () => {
    const actorId = "admin-a";
    const bookId = "book-upload";
    const scope = {
      actor_id: actorId,
      actor_role: "admin" as const,
      portal: "admin" as const,
      book_id: bookId,
    };
    const task = makeTask({
      ...scope,
      source: "ocr_inference_job",
      job_type: "ADMIN_PAGE_UPLOAD",
      id: "valid-discovery",
    });
    const goodPage = {
      ...scope,
      tasks: [task],
      has_more: false,
      next_cursor: null,
    };
    const listBookOcrTasks = vi.fn();
    const service = {
      ...makeMockService(makeFeed([], scope)),
      listBookOcrTasks,
    };
    for (const page of [
      { ...goodPage, actor_id: "foreign" },
      { ...goodPage, book_id: "other-book" },
      {
        ...goodPage,
        tasks: [task, { ...task, id: "foreign", actor_id: "foreign" }],
      },
      { ...goodPage, tasks: [{ ...task, status: "SUCCEEDED" }] },
      { ...goodPage, has_more: true, next_cursor: "same" },
    ]) {
      listBookOcrTasks.mockResolvedValueOnce(page);
      await expect(
        discoverAdminBookOcrTaskPage(bookId, actorId, "same", { service }),
      ).rejects.toThrow();
    }
    const controller = new AbortController();
    listBookOcrTasks.mockImplementationOnce(async () => {
      controller.abort();
      return goodPage;
    });
    await expect(
      discoverAdminBookOcrTaskPage(bookId, actorId, null, {
        service,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(
      getAdminBookUploadSession(bookId, actorId).serverReceipts,
    ).toHaveLength(0);
    expect(service.createTask).not.toHaveBeenCalled();
  });

  it("recovers the exact admin upload receipt beyond a limited feed after F5 and never treats omission as completion", async () => {
    const actorId = "admin-a";
    const bookId = "book-upload";
    const job = makeTask({
      id: "upload-job",
      source: "ocr_inference_job",
      book_id: bookId,
      actor_id: actorId,
      actor_role: "admin",
      portal: "admin",
      title_vi: "Private synthetic test title",
    });
    const scope = {
      actor_id: actorId,
      actor_role: "admin" as const,
      portal: "admin" as const,
    };
    const service = makeMockService(makeFeed([job], scope));
    await rehydrateAdminBookUploadTasks(bookId, { actorId, service });
    expect(getAdminBookUploadSession(bookId, actorId).serverTasks).toEqual([
      job,
    ]);
    const persisted = Object.values(window.sessionStorage).join(" ");
    expect(persisted).toContain(job.id);
    expect(persisted).not.toContain(job.title_vi);
    // A hard reload loses component and module memory, but not the scoped receipt.
    clearAdminBookUploadSessionForTests(bookId, actorId, true);
    service.listTasks.mockResolvedValue(
      makeFeed(
        Array.from({ length: 40 }, (_, index) =>
          makeTask({ ...job, id: `task-${index}`, book_id: `other-${index}` }),
        ),
        scope,
      ),
    );
    const running = {
      ...job,
      progress_pct: 60,
      updated_at: "2026-11-27T10:01:00.000Z",
    };
    const terminal = {
      ...running,
      status: "SUCCEEDED" as const,
      progress_pct: 100,
      updated_at: "2026-11-27T10:02:00.000Z",
    };
    const getTask = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(terminal);
    const detailService = { ...service, getTask };
    await rehydrateAdminBookUploadTasks(bookId, {
      actorId,
      service: detailService,
    });
    let session = getAdminBookUploadSession(bookId, actorId);
    expect(session.serverReceipts).toEqual([
      { id: job.id, source: job.source },
    ]);
    expect(session.unverifiedServerTaskKeys).toEqual([
      `ocr_inference_job:${job.id}`,
    ]);
    expect(session.serverSettlementVersion).toBe(0);
    await rehydrateAdminBookUploadTasks(bookId, {
      actorId,
      service: detailService,
    });
    session = getAdminBookUploadSession(bookId, actorId);
    expect(session.serverTasks).toEqual([running]);
    expect(session.unverifiedServerTaskKeys).toEqual([]);
    expect(canRecoverAdminBookUploadTasks(session)).toBe(true);
    expect(getTask).toHaveBeenLastCalledWith(job.id, {
      portal: "admin",
      signal: undefined,
    });
    const listCount = service.listTasks.mock.calls.length;
    await rehydrateAdminBookUploadTasks(bookId, {
      actorId,
      service: detailService,
      exactOnly: true,
    });
    expect(service.listTasks).toHaveBeenCalledTimes(listCount);
    session = getAdminBookUploadSession(bookId, actorId);
    expect(session.serverTasks).toEqual([]);
    expect(session.serverReceipts).toEqual([]);
    expect(session.serverSettlementVersion).toBe(1);
    // A delayed older active response cannot bring the settled job back.
    reconcileAdminBookUploadTaskFeed(bookId, [running], actorId);
    expect(getAdminBookUploadSession(bookId, actorId).serverTasks).toEqual([]);
    const staleAtSameTime = { ...running, updated_at: terminal.updated_at };
    reconcileAdminBookUploadTaskFeed(bookId, [staleAtSameTime], actorId);
    expect(getAdminBookUploadSession(bookId, actorId).serverReceipts).toEqual(
      [],
    );
    expect(
      getAdminBookUploadSession(bookId, actorId).serverSettlementVersion,
    ).toBe(1);
    expect(service.createTask).not.toHaveBeenCalled();
  });

  it("fences cross-actor, cross-book and mismatched exact recovery, and bounds failed lookups", async () => {
    const actorId = "admin-a";
    const bookId = "book-upload";
    const job = makeTask({
      id: "upload-job",
      source: "ocr_inference_job",
      book_id: bookId,
      actor_id: actorId,
      actor_role: "admin",
      portal: "admin",
    });
    const scope = {
      actor_id: actorId,
      actor_role: "admin" as const,
      portal: "admin" as const,
    };
    reconcileAdminBookUploadTaskFeed(bookId, [job], actorId);
    const service = makeMockService(makeFeed([], scope));
    const getTask = vi
      .fn()
      .mockResolvedValueOnce({
        ...job,
        actor_id: "admin-b",
        status: "SUCCEEDED",
      })
      .mockResolvedValueOnce({
        ...job,
        book_id: "other-book",
        status: "SUCCEEDED",
      })
      .mockResolvedValueOnce({ ...job, id: "other-task", status: "SUCCEEDED" });
    for (let i = 0; i < 5; i++)
      await rehydrateAdminBookUploadTasks(bookId, {
        actorId,
        service: { ...service, getTask },
      });
    const session = getAdminBookUploadSession(bookId, actorId);
    expect(getTask).toHaveBeenCalledTimes(3);
    expect(session.serverSettlementVersion).toBe(0);
    expect(session.serverReceipts).toEqual([
      { id: job.id, source: job.source },
    ]);
    expect(session.unverifiedServerTaskKeys).toEqual([
      `ocr_inference_job:${job.id}`,
    ]);
    expect(canRecoverAdminBookUploadTasks(session)).toBe(false);
    expect(getAdminBookUploadSession(bookId, "admin-b").serverReceipts).toEqual(
      [],
    );
    resetApiReadCacheForActorSwitch();
    expect(Object.values(window.sessionStorage).join(" ")).not.toContain(
      job.id,
    );
    expect(getAdminBookUploadSession(bookId, actorId).serverReceipts).toEqual(
      [],
    );
  });

  it("does not trigger an infinite refresh loop when StudioTasksPageScreen mounts inside AiTaskCenterProvider", async () => {
    const adminTask = makeTask({
      id: "task-single-refresh",
      actor_id: "admin-1",
      actor_role: "admin",
      portal: "admin",
      status: "SUCCEEDED",
      status_label_vi: "Hoàn thành",
      progress_pct: 100,
    });
    const service = makeMockService(
      makeFeed([adminTask], {
        actor_id: "admin-1",
        actor_role: "admin",
        portal: "admin",
        active_count: 0,
      }),
    );

    render(
      <AiTaskCenterProvider
        actorId="admin-1"
        actorRole="admin"
        autoSyncOnMount={false}
        service={service}
      >
        <StudioTasksPageScreen viewMode="admin" />
      </AiTaskCenterProvider>,
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("studio-task-row-task-single-refresh"),
      ).toBeInTheDocument(),
    );
    // Allow any chained effects/timers to settle; listTasks MUST be called once, never looping!
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(service.listTasks).toHaveBeenCalledTimes(1);
  });

  it("hides progress bars for CANCELLED/STALE tasks and renders non-zero warning progress for PARTIAL_SUCCESS", async () => {
    const cancelledTask = makeTask({
      id: "task-cancelled",
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      status: "CANCELLED",
      status_label_vi: "Đã hủy",
      progress_pct: 0,
    });
    const staleTask = makeTask({
      id: "task-stale",
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      status: "STALE",
      status_label_vi: "Cũ",
      progress_pct: 0,
    });
    const partialTask = makeTask({
      id: "task-partial",
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      status: "PARTIAL_SUCCESS",
      status_label_vi: "Hoàn tất một phần",
      progress_pct: 85,
    });

    const service = makeMockService(
      makeFeed([cancelledTask, staleTask, partialTask], {
        actor_id: "parent-a",
        actor_role: "parent",
        portal: "parent",
        active_count: 0,
      }),
    );

    navigationMock.pathname = "/my-books";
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
    await waitFor(() => expect(service.listTasks).toHaveBeenCalledTimes(1));
    fireEvent.click(trigger);

    const partialProgress = await screen.findByTestId(
      "task-progress-task-partial",
    );
    expect(
      screen.queryByTestId("task-progress-task-cancelled"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("task-progress-task-stale"),
    ).not.toBeInTheDocument();
    expect(partialProgress).toHaveTextContent("85%");
    expect(within(partialProgress).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "85",
    );
  });
});

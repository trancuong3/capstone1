import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { ProgressReportScreen } from "@/components/reports/progress-report-screen";
import { SessionHistoryScreen } from "@/components/reports/session-history-screen";
import { SessionDetailScreen } from "@/components/reports/session-detail-screen";
import { resetAllApiCachesForTests } from "@/lib/api/read-cache";
import {
  clearUserCache,
  readUserCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import { mapSessionHistoryItem } from "@/lib/utils/report-mappers";
import {
  bookFixture,
  childFixture,
  progressReportFixture,
  sessionDetailFixture,
  sessionSummaryFixture,
  TEST_CHILD_ID,
  TEST_FOREIGN_CHILD_ID,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";

const navigation = vi.hoisted(() => ({ push: vi.fn(), query: "" }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/sessions",
  useSearchParams: () => new URLSearchParams(navigation.query),
  useRouter: () => ({ push: navigation.push }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "isolated-test-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const secondChild = {
  ...childFixture,
  id: TEST_FOREIGN_CHILD_ID,
  alias: "Bé thứ hai",
};

function historyForValidatedChild(
  child: typeof childFixture,
  page = 1,
  screenContent = <SessionHistoryScreen page={page} />,
  parentId: string | null = childFixture.parent_id,
) {
  return (
    <AuthRuntimeContext.Provider
      value={{
        hasProvider: true,
        initialUserId: parentId,
        initializationFailure: null,
        isPasswordRecovery: false,
        lastEvent: parentId ? null : "SIGNED_OUT",
        mode: "supabase",
        session: null,
        status: "ready",
      }}
    >
      <AppStoreContext.Provider
        value={{
          selectedChildId: child.id,
          validatedSelectedChild: child,
          selectChild: vi.fn(),
          clearSelectedChild: vi.fn(),
          setValidatedSelectedChild: vi.fn(),
        }}
      >
        <AppServicesProvider>{screenContent}</AppServicesProvider>
      </AppStoreContext.Provider>
    </AuthRuntimeContext.Provider>
  );
}

let currentDetail = sessionDetailFixture;
const fetchMock = vi.fn();
function respond(url: string) {
  const path = new URL(url).pathname;
  if (path === "/profiles/children")
    return Response.json([childFixture, secondChild]);
  if (path === `/profiles/children/${TEST_CHILD_ID}`)
    return Response.json(childFixture);
  if (path === `/profiles/children/${TEST_FOREIGN_CHILD_ID}`)
    return Response.json(secondChild);
  if (path.endsWith("/book")) return Response.json(bookFixture);
  if (path === `/reading/history/${TEST_SESSION_ID}`)
    return Response.json(currentDetail);
  if (path === "/reading/history")
    return Response.json({
      sessions: [sessionSummaryFixture],
      next_cursor: null,
    });
  throw new Error(`Unexpected test route ${path}`);
}
beforeEach(() => {
  currentDetail = sessionDetailFixture;
  navigation.push.mockReset();
  navigation.query = "";
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => respond(url));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetAllApiCachesForTests();
  clearUserCache(childFixture.parent_id);
});

const historyCacheKey = `session-history:${TEST_CHILD_ID}:p1`;
function cacheHistory(child = childFixture) {
  vi.stubEnv("NODE_ENV", "production");
  const owner = childFixture.parent_id;
  writeUserCache(owner, "children", [childFixture, secondChild]);
  const payload = {
    child,
    items: [
      mapSessionHistoryItem(
        { ...sessionSummaryFixture, child_id: child.id },
        child,
        { ...bookFixture, title: "Sách đã lưu tạm" },
      ),
    ],
    nextCursor: null,
  };
  writeUserCache(owner, historyCacheKey, payload, { persist: "session" });
  writeUserCache(owner, `session-history:${TEST_CHILD_ID}:p2`, payload);
}

describe.each([
  {
    view: <SessionHistoryScreen page={1} requestedChildId={TEST_CHILD_ID} />,
    heading: bookFixture.title,
    denied: "Không tìm thấy lịch sử",
  },
  {
    view: (
      <SessionDetailScreen
        sessionId={TEST_SESSION_ID}
        requestedChildId={TEST_CHILD_ID}
      />
    ),
    heading: "Buổi đọc đã hoàn thành",
    denied: "Không tìm thấy buổi đọc",
  },
  {
    view: <ProgressReportScreen requestedChildId={TEST_CHILD_ID} />,
    heading: `Tiến bộ của ${childFixture.alias}`,
    denied: "Không tìm thấy báo cáo",
  },
])("Report account isolation: $heading", ({ view, heading, denied }) => {
  beforeEach(() => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/periods"))
        return Response.json({ items: [], next_cursor: null });
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json(progressReportFixture);
      return respond(url);
    });
  });

  it("hides the previous account immediately on the same URL and rejects its stale profile", async () => {
    const page = render(historyForValidatedChild(childFixture, 1, view));
    await screen.findByRole("heading", { name: heading });
    // Keep the query and child selection unchanged, as in a second tab changing the session.
    page.rerender(
      historyForValidatedChild(
        childFixture,
        1,
        view,
        "10000000-0000-4000-8000-000000000002",
      ),
    );
    expect(
      screen.queryByRole("heading", { name: heading }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText(denied)).toBeVisible();
    expect(screen.queryByText(bookFixture.title)).not.toBeInTheDocument();
  });

  it("hides report data without reloading it when another tab signs out", async () => {
    const page = render(historyForValidatedChild(childFixture, 1, view));
    await screen.findByRole("heading", { name: heading });
    fetchMock.mockClear();
    page.rerender(historyForValidatedChild(childFixture, 1, view, null));
    expect(
      screen.queryByRole("heading", { name: heading }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Phiên đăng nhập đã hết hạn/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Về đăng nhập" })).toHaveAttribute(
      "href",
      "/login",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Progress navigation request ordering", () => {
  it("starts both progress reads for the validated selected child before profiles finish", async () => {
    const children = Promise.withResolvers<Response>();
    const base = `/system/progress/${TEST_CHILD_ID}`;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/profiles/children") return children.promise;
      if (path === `${base}/periods`)
        return Response.json({ items: [], next_cursor: null });
      if (path === base) return Response.json(progressReportFixture);
      return respond(url);
    });
    render(historyForValidatedChild(childFixture, 1, <ProgressReportScreen />));
    try {
      await waitFor(() => {
        const paths = fetchMock.mock.calls.map(
          ([url]) => new URL(url).pathname,
        );
        expect(paths).toHaveLength(3);
        expect(paths).toEqual(
          expect.arrayContaining([
            "/profiles/children",
            `${base}/periods`,
            base,
          ]),
        );
      });
      // Reads may overlap; ownership must still be rechecked before display.
      expect(
        screen.queryByRole("heading", {
          name: `Tiến bộ của ${childFixture.alias}`,
        }),
      ).not.toBeInTheDocument();
    } finally {
      children.resolve(Response.json([childFixture, secondChild]));
    }
    expect(
      await screen.findByRole("heading", {
        name: `Tiến bộ của ${childFixture.alias}`,
      }),
    ).toBeVisible();
    const reportPaths = fetchMock.mock.calls
      .map(([url]) => new URL(url).pathname)
      .filter((path) => path === "/profiles/children" || path.startsWith(base));
    expect(reportPaths).toHaveLength(3);
    expect(reportPaths).toEqual(
      expect.arrayContaining(["/profiles/children", `${base}/periods`, base]),
    );
  });

  it("discards prefetched progress when the refreshed list no longer contains that child", async () => {
    const children = Promise.withResolvers<Response>();
    const oldBase = `/system/progress/${TEST_CHILD_ID}`;
    const newBase = `/system/progress/${TEST_FOREIGN_CHILD_ID}`;
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/profiles/children") return children.promise;
      if (path === `${oldBase}/periods` || path === `${newBase}/periods`)
        return Response.json({ items: [], next_cursor: null });
      if (path === oldBase) return Response.json(progressReportFixture);
      if (path === newBase)
        return Response.json({
          ...progressReportFixture,
          child_id: secondChild.id,
          completed_sessions: 1,
        });
      return respond(url);
    });
    render(historyForValidatedChild(childFixture, 1, <ProgressReportScreen />));
    try {
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.map(([url]) => new URL(url).pathname),
        ).toContain(oldBase),
      );
      expect(
        screen.queryByRole("heading", {
          name: `Tiến bộ của ${childFixture.alias}`,
        }),
      ).not.toBeInTheDocument();
    } finally {
      children.resolve(Response.json([secondChild]));
    }
    expect(
      await screen.findByRole("heading", {
        name: `Tiến bộ của ${secondChild.alias}`,
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", {
        name: `Tiến bộ của ${childFixture.alias}`,
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("1 buổi")).toBeVisible();
    expect(
      fetchMock.mock.calls.map(([url]) => new URL(url).pathname),
    ).toContain(newBase);
  });

  it("does not start progress reads for a selection belonging to a previous account", async () => {
    const children = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname === "/profiles/children")
        return children.promise;
      throw new Error("Must not prefetch an unverified child's progress");
    });
    render(
      historyForValidatedChild(
        childFixture,
        1,
        <ProgressReportScreen />,
        "10000000-0000-4000-8000-000000000002",
      ),
    );
    try {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe(
        "/profiles/children",
      );
    } finally {
      children.resolve(Response.json([childFixture]));
    }
    expect(await screen.findByText("Không tìm thấy báo cáo")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Reading history list", () => {
  it.each([
    { durations: [null, null], expected: "Chưa có dữ liệu" },
    { durations: [0], expected: "0 phút" },
    { durations: [60000, null], expected: "≥ 1 phút" },
    { durations: [60000, 30000], expected: "1 phút 30 giây" },
  ])(
    "distinguishes missing, partial and zero durations in the page total ($expected)",
    async ({ durations, expected }) => {
      fetchMock.mockImplementation(async (url: string) =>
        new URL(url).pathname === "/reading/history"
          ? Response.json({
              sessions: durations.map((duration_ms, index) => ({
                ...sessionSummaryFixture,
                id: `12000000-0000-4000-8000-00000000000${index + 1}`,
                book: bookFixture,
                duration_ms,
              })),
              next_cursor: null,
            })
          : respond(url),
      );
      render(historyForValidatedChild(childFixture));
      const label = await screen.findByText("Tổng thời lượng");
      expect(label.nextElementSibling?.textContent).toBe(expected);
    },
  );

  it.each([401, 403, 404])(
    "removes cached pages when access is lost (%i)",
    async (status) => {
      cacheHistory();
      const pending = Promise.withResolvers<Response>();
      fetchMock.mockImplementation(async (url: string) =>
        new URL(url).pathname === "/reading/history"
          ? pending.promise
          : respond(url),
      );
      render(historyForValidatedChild(childFixture));
      expect(await screen.findByText("Sách đã lưu tạm")).toBeVisible();
      await act(async () => pending.resolve(Response.json({}, { status })));
      expect(
        await screen.findByText(
          status === 404 ? "Không tìm thấy lịch sử" : "Chưa tải được lịch sử",
        ),
      ).toBeVisible();
      expect(screen.queryByText("Sách đã lưu tạm")).not.toBeInTheDocument();
      expect(readUserCache(childFixture.parent_id, historyCacheKey)).toBeNull();
      expect(
        readUserCache(
          childFixture.parent_id,
          `session-history:${TEST_CHILD_ID}:p2`,
        ),
      ).toBeNull();
    },
  );

  it("rejects a cached page belonging to a different child before a delayed refresh", async () => {
    cacheHistory(secondChild);
    const pending = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).pathname === "/reading/history"
        ? pending.promise
        : respond(url),
    );
    render(historyForValidatedChild(childFixture));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText("Sách đã lưu tạm")).not.toBeInTheDocument();
    await act(async () =>
      pending.resolve(
        Response.json({ sessions: [sessionSummaryFixture], next_cursor: null }),
      ),
    );
    expect(await screen.findByText(bookFixture.title)).toBeVisible();
  });

  it("keeps verified cached history readable with a retry when refresh fails temporarily", async () => {
    cacheHistory();
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).pathname === "/reading/history"
        ? Response.json({}, { status: 500 })
        : respond(url),
    );
    render(historyForValidatedChild(childFixture));
    const retry = await screen.findByRole("button", { name: "Thử lại" });
    expect(screen.getByText("Sách đã lưu tạm")).toBeVisible();
    fetchMock.mockImplementation(async (url: string) => respond(url));
    await userEvent.setup().click(retry);
    expect(await screen.findByText(bookFixture.title)).toBeVisible();
    expect(screen.queryByText("Sách đã lưu tạm")).not.toBeInTheDocument();
  });

  it.each([200, 500])(
    "keeps a saved session readable when optional book metadata fails (%i)",
    async (status) => {
      fetchMock.mockImplementation(async (url: string) =>
        new URL(url).pathname.endsWith("/book")
          ? Response.json({}, { status })
          : respond(url),
      );
      render(historyForValidatedChild(childFixture));
      expect(await screen.findByText("Buổi đọc đã lưu")).toBeVisible();
      expect(
        screen.getByRole("link", { name: "Xem chi tiết" }),
      ).toHaveAttribute(
        "href",
        `/sessions/${TEST_SESSION_ID}?childId=${TEST_CHILD_ID}&page=1`,
      );
    },
  );

  it("matches unaccented Vietnamese searches and clears the filter when the child changes", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname !== "/reading/history") return respond(url);
      const childId = parsed.searchParams.get("child_id");
      return Response.json({
        sessions: [
          {
            ...sessionSummaryFixture,
            child_id: childId,
            book: {
              ...bookFixture,
              title: childId === TEST_CHILD_ID ? "Mèo con đi học" : "Mùa xuân",
            },
          },
        ],
        next_cursor: null,
      });
    });
    const view = render(historyForValidatedChild(childFixture));
    await user.type(await screen.findByRole("searchbox"), "MEO con di");
    expect(screen.getByText("Mèo con đi học")).toBeVisible();
    view.rerender(historyForValidatedChild(secondChild));
    expect(await screen.findByText("Mùa xuân")).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("keeps a missing book's session alongside other sessions and lets the parent find it", async () => {
    const otherBook = {
      ...bookFixture,
      id: "13000000-0000-4000-8000-000000000002",
    };
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/reading/history") {
        return Response.json({
          sessions: [
            sessionSummaryFixture,
            {
              ...sessionSummaryFixture,
              id: "12000000-0000-4000-8000-000000000002",
              book_id: otherBook.id,
              book: otherBook,
            },
          ],
          next_cursor: null,
        });
      }
      if (path === `/reading/history/${TEST_SESSION_ID}/book`)
        return Response.json({}, { status: 404 });
      return respond(url);
    });
    render(historyForValidatedChild(childFixture));
    await screen.findByRole("heading", { name: "Buổi đọc đã lưu" });
    expect(
      screen.getByRole("heading", { name: otherBook.title }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Xem chi tiết" })).toHaveLength(
      2,
    );
    await userEvent.setup().type(screen.getByRole("searchbox"), "đã lưu");
    expect(
      screen.queryByRole("heading", { name: otherBook.title }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Xem chi tiết" })).toHaveAttribute(
      "href",
      `/sessions/${TEST_SESSION_ID}?childId=${TEST_CHILD_ID}&page=1`,
    );
  });

  it("renders both sessions without a fallback request for a book the authorized history batch could not find", async () => {
    const otherBook = {
      ...bookFixture,
      id: "13000000-0000-4000-8000-000000000002",
    };
    const fallback = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/reading/history") {
        return Response.json({
          sessions: [
            { ...sessionSummaryFixture, book: null },
            {
              ...sessionSummaryFixture,
              id: "12000000-0000-4000-8000-000000000002",
              book_id: otherBook.id,
              book: otherBook,
            },
          ],
          next_cursor: null,
          unavailable_book_ids: [sessionSummaryFixture.book_id],
        });
      }
      if (path.endsWith("/book")) return fallback.promise;
      return respond(url);
    });
    render(historyForValidatedChild(childFixture));
    try {
      await screen.findByRole("heading", { name: otherBook.title });
      expect(screen.getByText("Buổi đọc đã lưu")).toBeVisible();
      expect(
        screen.getAllByRole("link", { name: "Xem chi tiết" }),
      ).toHaveLength(2);
      expect(
        fetchMock.mock.calls.map(([url]) => new URL(url).pathname),
      ).toEqual(["/profiles/children", "/reading/history"]);
    } finally {
      fallback.resolve(Response.json({}, { status: 404 }));
    }
  });

  it.each([
    null,
    undefined,
    { id: sessionSummaryFixture.book_id, title: null },
  ])(
    "keeps legacy or invalid embedded book metadata on the authorized fallback (%j)",
    async (book) => {
      fetchMock.mockImplementation(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === "/reading/history") {
          return Response.json({
            sessions: [{ ...sessionSummaryFixture, book }],
            next_cursor: null,
          });
        }
        if (path.endsWith("/book")) {
          return Response.json({}, { status: 403 });
        }
        return respond(url);
      });
      render(historyForValidatedChild(childFixture));
      await screen.findByRole("button", { name: "Thử lại" });
      expect(screen.queryByRole("link", { name: "Xem chi tiết" })).toBeNull();
      expect(
        fetchMock.mock.calls.some(([url]) =>
          new URL(url).pathname.endsWith("/book"),
        ),
      ).toBe(true);
    },
  );

  it("starts history for a validated child before the profiles request finishes", async () => {
    const children = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/profiles/children") return children.promise;
      if (path === "/reading/history") {
        return Response.json({
          sessions: [{ ...sessionSummaryFixture, book: bookFixture }],
          next_cursor: null,
        });
      }
      return respond(url);
    });
    render(historyForValidatedChild(childFixture, 3));

    try {
      await waitFor(() => {
        expect(
          fetchMock.mock.calls.map(([url]) => new URL(url).pathname),
        ).toEqual(["/profiles/children", "/reading/history"]);
      });
      expect(
        new URL(fetchMock.mock.calls[1][0]).searchParams.get("cursor"),
      ).toBe("page-3");
      expect(
        screen.queryByRole("heading", { name: bookFixture.title }),
      ).not.toBeInTheDocument();
    } finally {
      children.resolve(Response.json([childFixture, secondChild]));
    }
    expect(
      await screen.findByRole("heading", { name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses the server next cursor and preserves child/page on detail links", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).pathname === "/reading/history"
        ? Response.json({
            sessions: [sessionSummaryFixture],
            next_cursor: "page-5",
          })
        : respond(url),
    );
    render(
      <AppServicesProvider>
        <SessionHistoryScreen page={3} requestedChildId={TEST_CHILD_ID} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: bookFixture.title });
    expect(screen.getByRole("link", { name: "Trang sau" })).toHaveAttribute(
      "href",
      `/sessions?childId=${TEST_CHILD_ID}&page=5`,
    );
    expect(screen.getByRole("link", { name: "Trang trước" })).toHaveAttribute(
      "href",
      `/sessions?childId=${TEST_CHILD_ID}&page=2`,
    );
    expect(screen.getByRole("link", { name: "Xem chi tiết" })).toHaveAttribute(
      "href",
      `/sessions/${TEST_SESSION_ID}?childId=${TEST_CHILD_ID}&page=3`,
    );
  });
  it("reset page when selecting another child", async () => {
    navigation.query = `childId=${TEST_CHILD_ID}&page=3`;
    render(
      <AppServicesProvider>
        <SessionHistoryScreen page={3} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: bookFixture.title });
    await userEvent
      .setup()
      .selectOptions(screen.getByRole("combobox"), TEST_FOREIGN_CHILD_ID);
    expect(navigation.push).toHaveBeenCalledWith(
      `/sessions?childId=${TEST_FOREIGN_CHILD_ID}`,
    );
  });
  it("ignores late prefetched history from the previously selected child", async () => {
    let resolveFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname !== "/reading/history") return respond(url);
      return new URL(url).searchParams.get("child_id") === TEST_CHILD_ID
        ? first
        : Response.json({ sessions: [], next_cursor: null });
    });
    const view = render(historyForValidatedChild(childFixture));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url]) =>
            new URL(String(url)).searchParams.get("child_id") === TEST_CHILD_ID,
        ),
      ).toBe(true),
    );
    view.rerender(historyForValidatedChild(secondChild));
    await screen.findByRole("heading", { name: "Chưa có buổi đọc" });
    await act(async () => {
      resolveFirst(
        Response.json({ sessions: [sessionSummaryFixture], next_cursor: null }),
      );
    });
    expect(screen.getByRole("combobox")).toHaveValue(TEST_FOREIGN_CHILD_ID);
    expect(
      screen.queryByRole("heading", { name: bookFixture.title }),
    ).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) =>
        new URL(String(url)).pathname.endsWith("/book"),
      ),
    ).toBe(false);
  });
  it("no children means no history request", async () => {
    fetchMock.mockResolvedValue(Response.json([]));
    render(
      <AppServicesProvider>
        <SessionHistoryScreen page={1} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Chưa có hồ sơ bé" });
    expect(
      fetchMock.mock.calls.every(
        ([url]) => new URL(String(url)).pathname === "/profiles/children",
      ),
    ).toBe(true);
  });
  it("empty later page still allows returning to the previous page", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).pathname === "/reading/history"
        ? Response.json({ sessions: [], next_cursor: null })
        : respond(url),
    );
    render(
      <AppServicesProvider>
        <SessionHistoryScreen page={2} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", {
      name: "Không còn buổi đọc ở trang này",
    });
    expect(screen.getByRole("link", { name: "Trang trước" })).toHaveAttribute(
      "href",
      `/sessions?childId=${TEST_CHILD_ID}&page=1`,
    );
    expect(
      screen.queryByRole("link", { name: "Trang sau" }),
    ).not.toBeInTheDocument();
  });
  it.each([401, 403, 500])(
    "failure %i is not an empty history and can retry",
    async (status) => {
      fetchMock.mockImplementation(async (url: string) =>
        new URL(url).pathname === "/reading/history"
          ? Response.json({ detail: "private sql token" }, { status })
          : respond(url),
      );
      render(
        <AppServicesProvider>
          <SessionHistoryScreen page={1} />
        </AppServicesProvider>,
      );
      await screen.findByText("Chưa tải được lịch sử");
      expect(screen.queryByText("Chưa có buổi đọc")).not.toBeInTheDocument();
      expect(screen.queryByText("private sql token")).not.toBeInTheDocument();
      fetchMock.mockImplementation(async (url: string) => respond(url));
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Thử lại" }));
      await screen.findByRole("heading", { name: bookFixture.title });
    },
  );
  it("deduplicates /book requests by book_id across multiple sessions on the same page", async () => {
    const secondBookId = "33000000-0000-4000-8000-000000000099";
    const secondBook = {
      ...bookFixture,
      id: secondBookId,
      title: "Cuốn sách thứ hai",
    };
    const sessions = [
      {
        ...sessionSummaryFixture,
        id: "12000000-0000-4000-8000-000000000101",
        started_at: "2026-10-02T03:00:00Z",
      },
      {
        ...sessionSummaryFixture,
        id: "12000000-0000-4000-8000-000000000102",
        started_at: "2026-10-02T01:00:00Z",
      },
      {
        ...sessionSummaryFixture,
        id: "12000000-0000-4000-8000-000000000103",
        book_id: secondBookId,
        started_at: "2026-10-01T01:00:00Z",
      },
    ];
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/reading/history") {
        return Response.json({ sessions, next_cursor: null });
      }
      if (
        path === "/reading/history/12000000-0000-4000-8000-000000000103/book"
      ) {
        return Response.json(secondBook);
      }
      return respond(url);
    });

    render(
      <AppServicesProvider>
        <SessionHistoryScreen page={1} requestedChildId={TEST_CHILD_ID} />
      </AppServicesProvider>,
    );

    expect(
      await screen.findAllByRole("heading", { name: bookFixture.title }),
    ).toHaveLength(2);
    expect(
      screen.getByRole("heading", { name: secondBook.title }),
    ).toBeInTheDocument();
    const bookRequests = fetchMock.mock.calls.filter(([url]) =>
      new URL(String(url)).pathname.endsWith("/book"),
    );
    // 3 sessions sharing 2 unique books -> only 2 /book requests!
    expect(bookRequests).toHaveLength(2);
  });
});

describe("Reading history detail", () => {
  it.each([404, 501])(
    "loads a finished session's reports when book metadata returns %i",
    async (status) => {
      const reportsPath = `/reading/sessions/${TEST_SESSION_ID}/reports`;
      fetchMock.mockImplementation(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === `/reading/history/${TEST_SESSION_ID}/book`)
          return Response.json({}, { status });
        if (path === reportsPath)
          return Response.json({
            session_id: TEST_SESSION_ID,
            total: 0,
            reports: [],
          });
        return respond(url);
      });
      render(
        historyForValidatedChild(
          childFixture,
          1,
          <SessionDetailScreen sessionId={TEST_SESSION_ID} />,
        ),
      );
      await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" });
      expect(
        screen.getByText(childFixture.alias, { exact: false }),
      ).toBeVisible();
      expect(screen.getByText("Buổi đọc đã lưu")).toBeInTheDocument();
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(
            ([url]) => new URL(url).pathname === reportsPath,
          ),
        ).toBe(true),
      );
    },
  );

  it("does not treat an authorization failure as missing book metadata", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).pathname.endsWith("/book")
        ? Response.json({}, { status: 403 })
        : respond(url),
    );
    render(
      historyForValidatedChild(
        childFixture,
        1,
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />,
      ),
    );
    await screen.findByRole("button", { name: "Thử lại" });
    expect(screen.queryByText("Buổi đọc đã lưu")).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) =>
        new URL(url).pathname.endsWith("/reports"),
      ),
    ).toBe(false);
  });

  it("keeps a valid stored score even when the metrics JSON is unsupported", async () => {
    currentDetail = {
      ...sessionDetailFixture,
      fluency_assessment: {
        metrics: null,
        score: 80,
        uncertainty: null,
        model_version: "stored",
      },
      availability: {
        ...sessionDetailFixture.availability,
        fluency: "partial",
      },
    };
    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" });
    expect(screen.getByText("80", { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/Có dữ liệu đánh giá đã lưu/)).toBeInTheDocument();
    expect(screen.queryByText("0 từ/phút")).not.toBeInTheDocument();
  });
  it("completed without an end stays completed, not unfinished or zero", async () => {
    currentDetail = {
      ...sessionDetailFixture,
      ended_at: null,
      duration_ms: null,
    };
    render(
      <AppServicesProvider>
        <SessionDetailScreen
          sessionId={TEST_SESSION_ID}
          requestedChildId={TEST_CHILD_ID}
          page={3}
        />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" });
    expect(screen.getByText("Chưa có dữ liệu thời lượng")).toBeInTheDocument();
    expect(screen.getByText(/chưa lưu giờ kết thúc/)).toBeInTheDocument();
    expect(screen.queryByText("Dữ liệu đang dở dang")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Lịch sử" })).toHaveAttribute(
      "href",
      `/sessions?childId=${TEST_CHILD_ID}&page=3`,
    );
  });
  it("direct links or foreign navigation context do not choose another child's history", async () => {
    render(
      <AppServicesProvider>
        <SessionDetailScreen
          sessionId={TEST_SESSION_ID}
          requestedChildId={TEST_FOREIGN_CHILD_ID}
          page={3}
        />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" });
    expect(screen.getByRole("link", { name: "Lịch sử" })).toHaveAttribute(
      "href",
      `/sessions?childId=${TEST_CHILD_ID}`,
    );
  });
  it("shows actual detected events without calling them confirmed errors", async () => {
    currentDetail = {
      ...sessionDetailFixture,
      events: [
        {
          ...sessionDetailFixture.events[0],
          type: "MISPRONUNCIATION",
          status: "DETECTED",
        },
      ],
    };
    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );
    await screen.findByText("Ghi nhận phát âm");
    expect(screen.getByText("Đã phát hiện, chưa xác nhận")).toBeInTheDocument();
    expect(
      screen.queryByText("Bằng chứng lỗi đã xác nhận."),
    ).not.toBeInTheDocument();
  });
  it("unsupported groups are not described as empty", async () => {
    currentDetail = {
      ...sessionDetailFixture,
      events: [],
      comprehension: [],
      availability: {
        events: "unsupported",
        fluency: "unsupported",
        comprehension: "unsupported",
      },
    };
    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" });
    expect(screen.getByText(/Có sự kiện đã lưu/)).toBeInTheDocument();
    expect(screen.getByText(/Có dữ liệu đánh giá đã lưu/)).toBeInTheDocument();
    expect(screen.getByText(/Có dữ liệu đọc hiểu đã lưu/)).toBeInTheDocument();
    expect(screen.getByText("Chưa có điểm hiển thị")).toBeInTheDocument();
    expect(
      screen.queryByText("Buổi đọc này chưa có sự kiện để hiển thị."),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Buổi đọc này không có câu hỏi đọc hiểu."),
    ).not.toBeInTheDocument();
  });
  it("retains a stored question, text difficulty and ungraded answer in a partial group", async () => {
    currentDetail = {
      ...sessionDetailFixture,
      comprehension: [
        {
          question: {
            id: TEST_SESSION_ID,
            type: "FACTUAL",
            prompt: "Câu hỏi đã lưu",
            page_revision_id: bookFixture.id,
            source_span: null,
            difficulty: "EASY",
            answered: true,
          },
          answer: {
            answer_id: TEST_CHILD_ID,
            question_id: TEST_SESSION_ID,
            submitted_answer: "Câu trả lời đã lưu",
            is_correct: null,
            score: null,
            feedback_code: null,
          },
        },
      ],
      availability: {
        ...sessionDetailFixture.availability,
        comprehension: "partial",
      },
    };
    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );
    await screen.findByText("Câu hỏi đã lưu");
    expect(screen.getByText("Độ khó đã lưu: EASY")).toBeInTheDocument();
    expect(
      screen.getByText("Trả lời: Câu trả lời đã lưu · Chưa chấm"),
    ).toBeInTheDocument();
  });
  it("missing answers are distinct from stored but unsupported answers", async () => {
    currentDetail = {
      ...sessionDetailFixture,
      comprehension: [
        {
          question: {
            id: TEST_SESSION_ID,
            type: "FACTUAL",
            prompt: "Câu hỏi đã lưu",
            page_revision_id: bookFixture.id,
            source_span: null,
            difficulty: null,
            answered: true,
          },
          answer: null,
        },
      ],
      availability: {
        ...sessionDetailFixture.availability,
        comprehension: "partial",
      },
    };
    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );
    await screen.findByText(
      "Đã lưu câu trả lời nhưng định dạng chưa được hỗ trợ.",
    );
    expect(screen.queryByText("Chưa có câu trả lời")).not.toBeInTheDocument();
  });
  it("does not load the book or profile for a different dashboard child", async () => {
    render(
      historyForValidatedChild(
        secondChild,
        1,
        <SessionDetailScreen
          sessionId={TEST_SESSION_ID}
          requestedChildId={TEST_CHILD_ID}
        />,
      ),
    );
    await screen.findByRole("heading", { name: "Không tìm thấy buổi đọc" });
    expect(screen.queryByText(bookFixture.title)).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) => {
        const path = new URL(String(url)).pathname;
        return (
          path.endsWith("/book") ||
          path === `/profiles/children/${TEST_CHILD_ID}`
        );
      }),
    ).toBe(false);
  });

  it("foreign session has a safe not-found state", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ detail: "private" }, { status: 404 }),
    );
    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Không tìm thấy buổi đọc" });
    expect(screen.queryByText(bookFixture.title)).not.toBeInTheDocument();
  });

  it("paginates comprehension questions (6 per page) and session events (8 per page)", async () => {
    const user = userEvent.setup();
    currentDetail = {
      ...sessionDetailFixture,
      comprehension: Array.from({ length: 8 }, (_, idx) => {
        const suffix = String(idx + 1).padStart(2, "0");
        const qId = `60000000-0000-4000-8000-0000000000${suffix}`;
        return {
          question: {
            id: qId,
            type: "FACTUAL" as const,
            prompt: `Câu hỏi đọc hiểu số ${idx + 1}`,
            page_revision_id: bookFixture.id,
            source_span: null,
            difficulty: "EASY",
            answered: true,
          },
          answer: {
            answer_id: `70000000-0000-4000-8000-0000000000${suffix}`,
            question_id: qId,
            submitted_answer: `Đáp án ${idx + 1}`,
            is_correct: true,
            score: 1,
            feedback_code: null,
          },
        };
      }),
      events: Array.from({ length: 10 }, (_, idx) => ({
        ...sessionDetailFixture.events[0],
        id: `80000000-0000-4000-8000-0000000000${String(idx + 1).padStart(2, "0")}`,
        start_ms: (idx + 1) * 1000,
        end_ms: (idx + 1) * 1000 + 500,
      })),
      availability: {
        ...sessionDetailFixture.availability,
        comprehension: "available",
      },
    };

    render(
      <AppServicesProvider>
        <SessionDetailScreen sessionId={TEST_SESSION_ID} />
      </AppServicesProvider>,
    );

    await screen.findByText("Câu hỏi đọc hiểu số 1");
    expect(screen.getByText("Câu hỏi đọc hiểu số 6")).toBeInTheDocument();
    expect(screen.queryByText("Câu hỏi đọc hiểu số 7")).not.toBeInTheDocument();

    const qNav = screen.getByRole("navigation", {
      name: "Phân trang câu hỏi đọc hiểu",
    });
    await user.click(
      Array.from(qNav.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Tiếp"),
      )!,
    );
    expect(screen.getByText("Câu hỏi đọc hiểu số 7")).toBeInTheDocument();
    expect(screen.getByText("Câu hỏi đọc hiểu số 8")).toBeInTheDocument();
    expect(screen.queryByText("Câu hỏi đọc hiểu số 1")).not.toBeInTheDocument();

    const evNav = screen.getByRole("navigation", {
      name: "Phân trang sự kiện trong buổi đọc",
    });
    expect(evNav).toHaveTextContent("Trang 1 / 2");
    await user.click(
      Array.from(evNav.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Tiếp"),
      )!,
    );
    expect(evNav).toHaveTextContent("Trang 2 / 2");
  });
});

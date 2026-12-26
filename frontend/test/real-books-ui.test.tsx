import { createHash, webcrypto } from "node:crypto";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookDetailScreen } from "@/components/books/book-detail-screen";
import { BookLibraryScreen } from "@/components/books/book-library-screen";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";

const { replaceMock } = vi.hoisted(() => ({ replaceMock: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: replaceMock }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "test-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const bookId = "22222222-2222-4222-8222-222222222222";
const childId = "33333333-3333-4333-8333-333333333333";
const child = {
  id: childId,
  parent_id: "44444444-4444-4444-8444-444444444444",
  alias: "Bé API",
  grade: 2,
  settings: {},
  created_at: "2026-10-08T00:00:00Z",
};
const book = {
  id: bookId,
  title: "Sách từ API thật",
  author: "Tác giả API",
  min_grade: 1,
  max_grade: 3,
  lifecycle_status: "ACTIVE",
};
const page = {
  page_id: "55555555-5555-4555-8555-555555555555",
  page_number: 4,
  lifecycle_status: "ACTIVE",
  current_verified_revision_id: "66666666-6666-4666-8666-666666666666",
  preview_url: "https://example.test/actual-page.png",
};
const fetchMock = vi.fn();
function renderWithChild(ui: React.ReactNode) {
  return render(
    <WithSelectedChild childId={childId}>
      <AppServicesProvider>{ui}</AppServicesProvider>
    </WithSelectedChild>,
  );
}
function defaultResponse(url: string) {
  const pathname = new URL(url).pathname;
  if (pathname === `/profiles/children/${childId}`) return Response.json(child);
  if (pathname === `/books/catalog/${bookId}/preview`)
    return Response.json([page]);
  if (pathname === `/books/catalog/${bookId}`) return Response.json(book);
  if (pathname === "/books/catalog") return Response.json([book]);
  return Response.json([]);
}
beforeEach(() => {
  replaceMock.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => defaultResponse(url));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("Books UI with real service HTTP test doubles", () => {
  it("shows actual empty catalog, not a fabricated fallback", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      return Response.json([]);
    });
    renderWithChild(<BookLibraryScreen />);
    expect(
      await screen.findByRole("heading", {
        name: "Thư viện đang được cập nhật",
      }),
    ).toBeInTheDocument();
  });

  it("distinguishes no search results and clears the filter", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      const search = new URL(url).searchParams.get("search");
      return Response.json(search?.trim() ? [] : [book]);
    });
    renderWithChild(<BookLibraryScreen />);
    await screen.findByRole("heading", { name: book.title });
    await user.type(screen.getByRole("searchbox"), "không có");
    expect(
      await screen.findByRole("heading", {
        name: "Không tìm thấy cuốn sách phù hợp",
      }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Xóa bộ lọc" }));
    expect(
      await screen.findByRole("heading", { name: book.title }),
    ).toBeInTheDocument();
  });

  it("finds an accentless title or name against a fresh authorized catalog even if server search misses", async () => {
    const privateBook = {
      ...book,
      title: "Mầm xanh nhỏ",
      name: "Đậu nảy mầm",
      visibility_scope: "PARENT_PRIVATE",
    };
    let available = true;
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      if (parsed.pathname === "/books/catalog") {
        // Simulate an older deployed server that uses accent-sensitive SQL.
        return Response.json(
          available && !parsed.searchParams.get("search")?.trim()
            ? [privateBook]
            : [],
        );
      }
      return Response.json([]);
    });
    renderWithChild(<BookLibraryScreen />);
    await screen.findByRole("heading", { name: privateBook.title });
    const searchbox = screen.getByRole("searchbox");
    const fullCatalogReads = () =>
      fetchMock.mock.calls.filter(([url]) => {
        const parsed = new URL(url);
        return (
          parsed.pathname === "/books/catalog" &&
          !parsed.searchParams.has("search")
        );
      }).length;
    async function search(text: string) {
      const before = fullCatalogReads();
      fireEvent.change(searchbox, { target: { value: text } });
      await waitFor(() => expect(fullCatalogReads()).toBeGreaterThan(before));
    }
    await search("mam xanh nho");
    expect(
      await screen.findByRole("heading", { name: privateBook.title }),
    ).toBeInTheDocument();
    await search("dau nay mam");
    expect(
      await screen.findByRole("heading", { name: privateBook.title }),
    ).toBeInTheDocument();
    // A previous successful result is not a permission grant for a later search.
    available = false;
    await search("mam xanh");
    expect(
      await screen.findByRole("heading", {
        name: "Thư viện đang được cập nhật",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: privateBook.title }),
    ).not.toBeInTheDocument();
  });

  it("ends a stalled profile check without showing books, then accepts only the retry", async () => {
    vi.useFakeTimers();
    try {
      let finishOld!: (response: Response) => void;
      let pending = true;
      fetchMock.mockImplementation(async (url: string) => {
        if (
          new URL(url).pathname === `/profiles/children/${childId}` &&
          pending
        ) {
          return new Promise<Response>((resolve) => {
            finishOld = resolve;
          });
        }
        return defaultResponse(url);
      });
      renderWithChild(<BookLibraryScreen />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.getByTestId("library-loading-child")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.getByText("Không thể xác minh hồ sơ trẻ")).toBeVisible();
      expect(screen.queryByText(book.title)).toBeNull();
      pending = false;
      fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.getByRole("heading", { name: book.title })).toBeVisible();
      await act(async () => {
        finishOld(Response.json({ ...child, alias: "Hồ sơ cũ" }));
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.queryByText(/Hồ sơ cũ/)).toBeNull();
      expect(screen.getByRole("heading", { name: book.title })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a stalled catalog load within 15 seconds and permits retry", async () => {
    vi.useFakeTimers();
    try {
      let stalled = true;
      fetchMock.mockImplementation(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === `/profiles/children/${childId}`)
          return Response.json(child);
        if (path === "/books/catalog") {
          return stalled
            ? new Promise<Response>(() => {})
            : Response.json([book]);
        }
        return Response.json([]);
      });
      renderWithChild(<BookLibraryScreen />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.getByTestId("library-loading-books")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(
        screen.getByText("Chưa tải được thư viện sách"),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: book.title }),
      ).not.toBeInTheDocument();
      stalled = false;
      fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(
        screen.getByRole("heading", { name: book.title }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers from a catalog failure through retry", async () => {
    const user = userEvent.setup();
    let failed = true;
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      return failed
        ? Response.json({ detail: "private sql" }, { status: 500 })
        : Response.json([book]);
    });
    renderWithChild(<BookLibraryScreen />);
    expect(
      await screen.findByText("Chưa tải được thư viện sách"),
    ).toBeInTheDocument();
    expect(screen.queryByText("private sql")).not.toBeInTheDocument();
    failed = false;
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(
      await screen.findByRole("heading", { name: book.title }),
    ).toBeInTheDocument();
  });

  it("returns to Dashboard and does not render books or request child-scoped collections for a child the API no longer allows", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname.startsWith("/profiles/children/"))
        return Response.json({}, { status: 404 });
      return Response.json([book]);
    });
    renderWithChild(<BookLibraryScreen />);
    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(
        "/dashboard?focus=child-selection&reason=invalid",
      ),
    );
    expect(
      screen.queryByRole("heading", { name: book.title }),
    ).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) => {
        const parsed = new URL(String(url));
        return (
          parsed.pathname.startsWith("/reading-management/") ||
          (parsed.pathname === "/books/catalog" &&
            parsed.searchParams.has("grade"))
        );
      }),
    ).toBe(false);
  });

  it("shows a collection change immediately and restores the previous state on failure", async () => {
    const user = userEvent.setup();
    let finish!: (reply: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/reading-management/collections") return Response.json([]);
      if (
        path === "/reading-management/collections/" + bookId &&
        init?.method === "PUT"
      )
        return delayed;
      return defaultResponse(url);
    });
    renderWithChild(<BookLibraryScreen />);
    const favorite = await screen.findByRole("button", {
      name: `Thêm ${book.title} yêu thích`,
    });
    await waitFor(() => expect(favorite).toBeEnabled());
    await user.click(favorite);
    expect(favorite).toHaveAttribute("aria-pressed", "true");
    expect(favorite).toHaveAttribute("aria-busy", "true");
    expect(favorite).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /vào danh sách muốn đọc/ }),
    ).toBeEnabled();
    finish(Response.json({ detail: "Conflict" }, { status: 409 }));
    await waitFor(() => expect(favorite).toBeEnabled());
    expect(favorite).toHaveAttribute("aria-pressed", "false");
  });

  it("uses API book fields, not runtime catalog fixtures", async () => {
    renderWithChild(<BookLibraryScreen />);
    expect(
      await screen.findByRole("heading", { name: book.title }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Chú Mèo Nhỏ")).not.toBeInTheDocument();
  });

  it("recovers a direct detail link when its initial child check never answers", async () => {
    vi.useFakeTimers();
    try {
      let stalled = true;
      fetchMock.mockImplementation(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === `/profiles/children/${childId}`) {
          return stalled
            ? new Promise<Response>(() => {})
            : Response.json(child);
        }
        if (path.endsWith("/preview")) return Response.json([]);
        return Response.json(book);
      });
      renderWithChild(<BookDetailScreen bookId={bookId} />);
      await act(() => vi.advanceTimersByTimeAsync(20_100));
      expect(screen.queryByRole("heading", { name: book.title })).toBeNull();
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes("/books/catalog/"),
        ),
      ).toBe(false);
      stalled = false;
      fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(
        screen.getByRole("heading", { level: 1, name: book.title }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a hung detail load, cancels pending reads and retries without exposing stale book data", async () => {
    vi.useFakeTimers();
    try {
      let stalled = true;
      const detailSignals: AbortSignal[] = [];
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const pathname = new URL(url).pathname;
        if (pathname === `/profiles/children/${childId}`)
          return Response.json(child);
        if (
          pathname.endsWith(`/catalog/${bookId}`) ||
          pathname.endsWith("/preview")
        ) {
          if (stalled) {
            if (init?.signal) detailSignals.push(init.signal);
            return new Promise<Response>(() => {});
          }
          return Response.json(pathname.endsWith("/preview") ? [page] : book);
        }
        return Response.json([]);
      });
      renderWithChild(<BookDetailScreen bookId={bookId} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(screen.getByTestId("book-loading-detail")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(
        screen.getByText("Chưa tải được chi tiết sách"),
      ).toBeInTheDocument();
      expect(detailSignals.length).toBeGreaterThanOrEqual(2);
      expect(detailSignals.every((signal) => signal.aborted)).toBe(true);
      expect(
        screen.queryByRole("heading", { name: book.title }),
      ).not.toBeInTheDocument();
      stalled = false;
      fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(
        screen.getByRole("heading", { level: 1, name: book.title }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps metadata visible when preview images have not been provided", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const pathname = new URL(url).pathname;
      if (pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      if (pathname.endsWith("/preview"))
        return Response.json({}, { status: 503 });
      if (pathname.endsWith(`/catalog/${bookId}`)) return Response.json(book);
      return Response.json([]);
    });
    renderWithChild(<BookDetailScreen bookId={bookId} />);
    expect(
      await screen.findByRole("heading", { level: 1, name: book.title }),
    ).toBeInTheDocument();
    expect(screen.getByText("Ảnh xem trước chưa sẵn sàng")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Chuẩn bị đọc" })).toBeDisabled();
  });

  it("retries a preview through the authenticated revision without loading the legacy URL or sample text", async () => {
    const user = userEvent.setup();
    const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    const imagePath = `/books/catalog/${bookId}/pages/${page.page_id}/image?revision_id=${page.current_verified_revision_id}`;
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn(() => "blob:checked-preview");
        static revokeObjectURL = vi.fn();
      },
    );
    let previewUnavailable = true;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === `http://127.0.0.1:8000${imagePath}`)
        return new Response(bytes, {
          headers: {
            "Content-Type": "image/png",
            "X-ViRead-Page-Revision": page.current_verified_revision_id,
            "X-ViRead-Image-SHA256": createHash("sha256")
              .update(bytes)
              .digest("hex"),
          },
        });
      const pathname = new URL(url).pathname;
      if (pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      if (pathname.endsWith("/preview"))
        return previewUnavailable
          ? Response.json({}, { status: 503 })
          : Response.json([page]);
      if (pathname.endsWith(`/catalog/${bookId}`)) return Response.json(book);
      return Response.json([]);
    });
    renderWithChild(<BookDetailScreen bookId={bookId} />);
    await screen.findByText("Ảnh xem trước chưa sẵn sàng");
    previewUnavailable = false;
    await user.click(screen.getByRole("button", { name: "Thử tải ảnh lại" }));
    const image = await screen.findByRole("img", {
      name: "Ảnh xem trước trang 4",
    });
    await waitFor(() =>
      expect(image).toHaveAttribute("src", "blob:checked-preview"),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:8000${imagePath}`,
      expect.objectContaining({
        cache: "no-store",
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
        }),
      }),
    );
    expect(fetchMock.mock.calls.some(([url]) => url === page.preview_url)).toBe(
      false,
    );
    expect(
      screen.queryByText("Một buổi sáng yên bình"),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByText("Ảnh xem trước chưa sẵn sàng"),
      ).not.toBeInTheDocument(),
    );
  });

  it("shows unavailable for content that is no longer parent eligible", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const pathname = new URL(url).pathname;
      if (pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      return Response.json(
        {},
        { status: pathname.endsWith(`/catalog/${bookId}`) ? 409 : 200 },
      );
    });
    renderWithChild(<BookDetailScreen bookId={bookId} />);
    expect(
      await screen.findByRole("heading", { name: "Sách hiện chưa sẵn sàng" }),
    ).toBeInTheDocument();
  });

  it("shows backend not-found without exposing server details", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const pathname = new URL(url).pathname;
      if (pathname === `/profiles/children/${childId}`)
        return Response.json(child);
      return Response.json({ detail: "private account data" }, { status: 404 });
    });
    renderWithChild(<BookDetailScreen bookId={bookId} />);
    expect(
      await screen.findByRole("heading", { name: "Không tìm thấy sách" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("private account data")).not.toBeInTheDocument();
  });
});

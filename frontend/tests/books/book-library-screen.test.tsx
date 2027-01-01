import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import * as covers from "@/components/books/book-cover";
import * as quietDialog from "@/components/books/quiet-book-dialog";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import * as runtime from "@/hooks/use-auth-runtime";
import {
  forgetEditions,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookLibraryScreen } from "@/components/books/book-library-screen";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  bookFixture,
  childFixture,
  TEST_CHILD_ID,
  TEST_BOOK_ID,
} from "@/test/fixtures/report-data-fixture";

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
const { replaceMock } = vi.hoisted(() => ({ replaceMock: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: replaceMock, push: vi.fn() }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));
beforeEach(() => installApiFetchFixture());
afterEach(() => vi.unstubAllGlobals());

const outOfGradeBookFixture = {
  ...bookFixture,
  id: "10000000-0000-4000-8000-000000000099",
  title: "Sách lớp 5 nâng cao",
  min_grade: 5,
  max_grade: 5,
};

function catalogResponse(
  input: RequestInfo | URL,
  empty = false,
  books = [bookFixture],
) {
  const url = new URL(String(input));
  if (url.pathname === `/profiles/children/${TEST_CHILD_ID}`)
    return Response.json(childFixture);
  if (url.pathname === "/reading-management/collections")
    return Response.json([]);
  if (url.pathname === "/books/catalog")
    return Response.json(empty || url.searchParams.get("search") ? [] : books);
  throw new Error("Unexpected isolated catalog route");
}
function renderLibrary() {
  return render(
    <WithSelectedChild childId={TEST_CHILD_ID}>
      <AppServicesProvider>
        <BookLibraryScreen />
      </AppServicesProvider>
    </WithSelectedChild>,
  );
}
describe("BookLibraryScreen with real API adapters", () => {
  it.each(["before", "after"])(
    "removes only the family's withdrawn book %s the catalog responds",
    async (when) => {
      const owner = childFixture.parent_id;
      const other = {
        ...bookFixture,
        id: outOfGradeBookFixture.id,
        title: "Sân trường",
      };
      const auth = vi.spyOn(runtime, "useAuthRuntime").mockReturnValue({
        status: "ready",
        mode: "supabase",
        initializationFailure: null,
        isPasswordRecovery: false,
        lastEvent: null,
        session: {
          user: { id: owner, email: null, display_name: null },
          expires_at: null,
        },
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requested = vi.fn();
      apiFetchFixture.mockImplementation(async (input) => {
        if (new URL(String(input)).pathname === "/books/catalog") {
          requested();
          await gate;
        }
        return catalogResponse(input, false, [bookFixture, other]);
      });
      const view = renderLibrary();
      try {
        await waitFor(() => expect(requested).toHaveBeenCalled());
        act(() => withholdEdition("different-household", other.id));
        if (when === "before") act(() => withholdEdition(owner, TEST_BOOK_ID));
        await act(async () => release());
        await screen.findByRole("heading", { level: 2, name: other.title });
        if (when === "after") {
          expect(
            screen.getByRole("heading", { level: 2, name: bookFixture.title }),
          ).toBeInTheDocument();
          act(() => withholdEdition(owner, TEST_BOOK_ID));
        }
        expect(
          screen.queryByRole("heading", { level: 2, name: bookFixture.title }),
        ).toBeNull();
        expect(
          screen.queryByRole("link", { name: `Đọc sách ${bookFixture.title}` }),
        ).toBeNull();
        expect(
          screen.getByRole("heading", { level: 2, name: other.title }),
        ).toBeInTheDocument();
        expect(requested).toHaveBeenCalledOnce();
        // Even a successful, but stale, catalog response cannot reverse
        // an explicit denial from the currently open reader.
        fireEvent(window, new Event("online"));
        await waitFor(() => expect(requested).toHaveBeenCalledTimes(2));
        await screen.findByRole("heading", { level: 2, name: other.title });
        expect(
          screen.queryByRole("heading", { level: 2, name: bookFixture.title }),
        ).toBeNull();
        fireEvent(
          window,
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
        await waitFor(() => expect(requested).toHaveBeenCalledTimes(3));
        await screen.findByRole("heading", { level: 2, name: other.title });
        expect(
          screen.queryByRole("heading", { level: 2, name: bookFixture.title }),
        ).toBeNull();
      } finally {
        view.unmount();
        auth.mockRestore();
        forgetEditions(null);
      }
    },
  );

  it("renders the selected child's catalog returned by the backend", async () => {
    apiFetchFixture.mockImplementation(async (input) =>
      catalogResponse(input, false, [bookFixture, outOfGradeBookFixture]),
    );
    renderLibrary();
    expect(
      await screen.findByRole("heading", {
        name: `Tủ sách của ${childFixture.alias}`,
      }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", {
        level: 2,
        name: outOfGradeBookFixture.title,
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: `Đọc sách ${bookFixture.title}` }),
    ).toHaveAttribute("href", `/books/${TEST_BOOK_ID}`);
    const catalogs = apiFetchFixture.mock.calls.filter(
      ([input]) => new URL(String(input)).pathname === "/books/catalog",
    );
    expect(catalogs.length).toBeGreaterThan(0);
    expect(
      new URL(String(catalogs.at(-1)?.[0])).searchParams.has("grade"),
    ).toBe(false);
  });

  it("offers one complete accessible grade filter and filters books cleanly", async () => {
    apiFetchFixture.mockImplementation(async (input) =>
      catalogResponse(input, false, [bookFixture, outOfGradeBookFixture]),
    );
    const user = userEvent.setup();
    renderLibrary();
    await screen.findByRole("heading", { level: 2, name: bookFixture.title });
    expect(
      screen.queryByRole("heading", {
        level: 2,
        name: outOfGradeBookFixture.title,
      }),
    ).not.toBeInTheDocument();
    const filters = screen.getByRole("group", { name: "Lọc sách theo lớp" });
    expect(
      screen.getAllByRole("group", { name: "Lọc sách theo lớp" }),
    ).toHaveLength(1);
    for (const label of [
      "Tất cả",
      "Lớp 1",
      "Lớp 2",
      "Lớp 3",
      "Lớp 4",
      "Lớp 5",
    ]) {
      expect(
        within(filters).getByRole("button", { name: label }),
      ).toBeInTheDocument();
    }
    const all = within(filters).getByRole("button", { name: "Tất cả" });
    await user.click(all);
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: outOfGradeBookFixture.title,
      }),
    ).toBeInTheDocument();
    const requests = apiFetchFixture.mock.calls.filter(
      ([input]) => new URL(String(input)).pathname === "/books/catalog",
    );
    expect(
      requests.some(([input]) =>
        new URL(String(input)).searchParams.has("grade"),
      ),
    ).toBe(false);
  });

  it("forwards search text and exposes a no-result recovery", async () => {
    apiFetchFixture.mockImplementation(async (input) => catalogResponse(input));
    const user = userEvent.setup();
    renderLibrary();
    await screen.findByRole("heading", { level: 2, name: bookFixture.title });
    await user.type(
      screen.getByLabelText("Tìm theo tên sách hoặc tác giả"),
      "không tồn tại",
    );
    expect(
      await screen.findByRole("heading", {
        name: "Không tìm thấy cuốn sách phù hợp",
      }),
    ).toBeInTheDocument();
    expect(
      apiFetchFixture.mock.calls.some(
        ([input]) =>
          new URL(String(input)).searchParams.get("search") === "không tồn tại",
      ),
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Xóa bộ lọc" }));
    expect(
      await screen.findByRole("heading", { level: 2, name: bookFixture.title }),
    ).toBeInTheDocument();
  });

  it.each([false, true])(
    "offers exactly one explicit search clear control (mobile=%s)",
    async (mobile) => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: mobile && query === "(max-width: 767px)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      );
      apiFetchFixture.mockImplementation(async (input) =>
        catalogResponse(input),
      );
      const user = userEvent.setup();
      renderLibrary();
      await screen.findByRole("heading", { level: 2, name: bookFixture.title });
      const field = screen.getByRole("searchbox", {
        name: "Tìm theo tên sách hoặc tác giả",
      });
      await user.type(field, "mam");
      expect(field).toHaveValue("mam");
      const clears = screen.getAllByRole("button", {
        name: "Xóa từ khóa tìm kiếm",
      });
      expect(clears).toHaveLength(1);
      // Native search cancel pseudo-element is hidden locally, preserving type=search.
      expect(
        field.className + field.parentElement?.parentElement?.className,
      ).toContain("::-webkit-search-cancel-button");
      await user.click(clears[0]);
      expect(field).toHaveValue("");
      expect(field).toHaveFocus();
      expect(
        screen.queryByRole("button", { name: "Xóa từ khóa tìm kiếm" }),
      ).not.toBeInTheDocument();
    },
  );

  it("distinguishes a real empty catalog from an empty filtered result", async () => {
    apiFetchFixture.mockImplementation(async (input) =>
      catalogResponse(input, true),
    );
    renderLibrary();
    expect(
      await screen.findByRole("heading", {
        name: "Thư viện đang được cập nhật",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", {
        name: "Không tìm thấy cuốn sách phù hợp",
      }),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('img[src="/images/reading-owl.webp"]'),
    ).toHaveAttribute("loading", "eager");
    expect(screen.getByTestId("empty-library-play")).toHaveAttribute(
      "href",
      "/entertainment",
    );
    expect(screen.getByTestId("empty-library-scan")).toHaveAttribute(
      "href",
      "/book-scanner",
    );
    expect(screen.getByText(/sách đã được duyệt/i)).toBeVisible();
    expect(screen.getByRole("link", { name: "Sách của tôi" })).toHaveAttribute(
      "href",
      "/my-books",
    );
  });

  it("picks up a newly approved book once on return to an empty shelf", async () => {
    let empty = true;
    let reads = 0;
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      apiFetchFixture.mockImplementation(async (input) => {
        if (new URL(String(input)).pathname === "/books/catalog") reads++;
        return catalogResponse(input, empty);
      });
      renderLibrary();
      await screen.findByRole("heading", {
        name: "Thư viện đang được cập nhật",
      });
      visibility.mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
      empty = false;
      fireEvent(window, new Event("online"));
      expect(reads).toBe(1);
      visibility.mockReturnValue("visible");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
        window.dispatchEvent(new Event("online"));
      });
      await screen.findByRole("heading", { level: 2, name: bookFixture.title });
      expect(reads).toBe(2);
    } finally {
      visibility.mockRestore();
    }
  });

  it("retires the previous shelf until a restored tab has fresh access", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    apiFetchFixture.mockImplementation(async (input) => {
      if (new URL(String(input)).pathname !== "/books/catalog")
        return catalogResponse(input);
      if (++reads === 1) return catalogResponse(input);
      await gate;
      return catalogResponse(input, true);
    });
    renderLibrary();
    await screen.findByRole("heading", { name: bookFixture.title, level: 2 });
    fireEvent(
      window,
      new PageTransitionEvent("pageshow", { persisted: false }),
    );
    expect(reads).toBe(1);
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    try {
      await waitFor(() => expect(reads).toBe(2));
      expect(
        screen.queryByRole("heading", { name: bookFixture.title }),
      ).toBeNull();
      expect(
        screen.queryByRole("link", { name: "Đọc sách " + bookFixture.title }),
      ).toBeNull();
    } finally {
      release();
    }
    await screen.findByRole("heading", { name: "Thư viện đang được cập nhật" });
  });

  it("replaces a stalled request on reconnect and ignores the old catalog arriving late", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    apiFetchFixture.mockImplementation(async (input) => {
      if (new URL(String(input)).pathname !== "/books/catalog")
        return catalogResponse(input);
      if (++reads === 1) {
        await gate;
        return catalogResponse(input);
      }
      return catalogResponse(input, true);
    });
    renderLibrary();
    await waitFor(() => expect(reads).toBe(1));
    try {
      fireEvent(window, new Event("offline"));
      fireEvent(window, new Event("online"));
      fireEvent(window, new Event("online"));
      await screen.findByRole("heading", {
        name: "Thư viện đang được cập nhật",
      });
      expect(reads).toBe(2);
    } finally {
      await act(async () => {
        release();
        await gate;
      });
    }
    expect(
      screen.queryByRole("heading", { name: bookFixture.title }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Thư viện đang được cập nhật" }),
    ).toBeVisible();
  });

  it("recovers an interrupted catalog on reconnect without resetting the selected page", async () => {
    let reads = 0;
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...bookFixture,
      id: "10000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
      title: "Góc đọc " + (i + 1),
    }));
    apiFetchFixture.mockImplementation(async (input) => {
      if (new URL(String(input)).pathname !== "/books/catalog")
        return catalogResponse(input);
      reads++;
      return catalogResponse(input, false, many);
    });
    renderLibrary();
    await screen.findByRole("heading", { name: "Góc đọc 1" });
    const nav = screen.getByRole("navigation", {
      name: "Phân trang thư viện sách",
    });
    await userEvent
      .setup()
      .click(within(nav).getByRole("button", { name: /Tiếp/i }));
    await screen.findByRole("heading", { name: "Góc đọc 10" });
    many[9] = { ...many[9], title: "Trang mới đã duyệt" };
    fireEvent(window, new Event("online"));
    await screen.findByRole("heading", { name: "Trang mới đã duyệt" });
    expect(reads).toBe(2);
    expect(screen.queryByRole("heading", { name: "Góc đọc 1" })).toBeNull();
  });

  it("lets parents refresh an empty catalog without leaving the library", async () => {
    let empty = true;
    apiFetchFixture.mockImplementation(async (input) =>
      catalogResponse(input, empty),
    );
    const user = userEvent.setup();
    renderLibrary();
    await screen.findByRole("heading", { name: "Thư viện đang được cập nhật" });
    empty = false;
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(
      await screen.findByRole("heading", { name: bookFixture.title, level: 2 }),
    ).toBeInTheDocument();
  });

  it("checks the current unfiltered catalog after previously visible books all become unavailable", async () => {
    let empty = false;
    apiFetchFixture.mockImplementation(async (input) =>
      catalogResponse(input, empty),
    );
    const user = userEvent.setup();
    renderLibrary();
    await screen.findByRole("heading", { name: bookFixture.title, level: 2 });
    empty = true;
    await user.type(
      screen.getByLabelText("Tìm theo tên sách hoặc tác giả"),
      "không tồn tại",
    );
    expect(
      await screen.findByRole("heading", {
        name: "Thư viện đang được cập nhật",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", {
        name: "Không tìm thấy cuốn sách phù hợp",
      }),
    ).not.toBeInTheDocument();
  });

  it("keeps catalog failures generic after child loading succeeds", async () => {
    apiFetchFixture.mockImplementation(async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (pathname === "/reading-management/collections")
        return Response.json([]);
      return Response.json(
        { detail: "Private catalog details" },
        { status: 500 },
      );
    });
    renderLibrary();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Có lỗi xảy ra. Ba mẹ vui lòng thử lại sau.",
    );
    expect(alert).not.toHaveTextContent("Private catalog details");
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeInTheDocument();
  });

  it("opens and closes a full shelf without rendering its covers again, and drops a previous actor's dialog", async () => {
    const books = Array.from({ length: 9 }, (_, i) => ({
      ...bookFixture,
      id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      title: `Truyện số ${i + 1}`,
    }));
    apiFetchFixture.mockImplementation(async (input) =>
      catalogResponse(input, false, books),
    );
    // Native dialog focus, network and visibility changes are exercised in
    // Chromium. This boundary measures React work without a wall-clock limit.
    const renderCover = vi.spyOn(covers, "BookCover");
    const dialog = vi
      .spyOn(quietDialog, "QuietBookDialog")
      .mockImplementation(({ context, onExit }) => (
        <div role="dialog" aria-label={context.book.title}>
          <button onClick={onExit}>Đóng sách</button>
        </div>
      ));
    try {
      render(
        <AuthRuntimeContext.Provider
          value={{
            initializationFailure: null,
            isPasswordRecovery: false,
            lastEvent: "SIGNED_IN",
            mode: "supabase",
            status: "ready",
            session: {
              expires_at: null,
              user: {
                id: childFixture.parent_id,
                email: "parent@example.test",
                display_name: "Gia đình kiểm thử",
              },
            },
          }}
        >
          <WithSelectedChild childId={TEST_CHILD_ID}>
            <AppServicesProvider>
              <BookLibraryScreen />
            </AppServicesProvider>
          </WithSelectedChild>
        </AuthRuntimeContext.Provider>,
      );
      const buttons = await screen.findAllByRole("button", {
        name: /Đọc thử không cần micro · Truyện số/,
      });
      expect(buttons).toHaveLength(9);
      // Favorites load independently of the catalog and legitimately redraw
      // each card once. Start counting only after both responses are visible.
      const favorite = screen.getByRole("button", {
        name: "Thêm Truyện số 1 yêu thích",
      });
      await waitFor(() => expect(favorite).toBeEnabled());
      expect(renderCover.mock.calls.length).toBeGreaterThanOrEqual(9);
      renderCover.mockClear();
      fireEvent.click(buttons[7]);
      expect(
        screen.getByRole("dialog", { name: books[7].title }),
      ).toBeInTheDocument();
      expect(renderCover).not.toHaveBeenCalled();
      const close = screen.getByRole("button", { name: "Đóng sách" });
      close.focus();
      fireEvent.click(close);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      // A backgrounded tab may not have a next animation frame. Focus must
      // already be back once React has removed the dialog.
      expect(buttons[7]).toHaveFocus();
      expect(renderCover).not.toHaveBeenCalled();
      fireEvent.click(buttons[1]);
      expect(
        screen.getByRole("dialog", { name: books[1].title }),
      ).toBeInTheDocument();
      act(() => resetApiReadCacheForActorSwitch());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      dialog.mockRestore();
      renderCover.mockRestore();
    }
  });

  it("paginates when catalog has more than 9 books and navigates between pages", async () => {
    const manyBooks = Array.from({ length: 12 }, (_, index) => ({
      ...bookFixture,
      id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      title: `Cuốn sách số ${index + 1}`,
    }));
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (url.pathname === "/reading-management/collections")
        return Response.json([]);
      if (url.pathname === "/books/catalog") return Response.json(manyBooks);
      throw new Error("Unexpected isolated catalog route");
    });
    const user = userEvent.setup();
    renderLibrary();

    expect(
      await screen.findByRole("heading", { level: 2, name: "Cuốn sách số 1" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Cuốn sách số 9" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: "Cuốn sách số 10" }),
    ).not.toBeInTheDocument();

    const nav = screen.getByRole("navigation", {
      name: "Phân trang thư viện sách",
    });
    expect(within(nav).getByText("Trang 1 / 2")).toBeInTheDocument();

    await user.click(within(nav).getByRole("button", { name: /Tiếp/i }));
    expect(
      await screen.findByRole("heading", { level: 2, name: "Cuốn sách số 10" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Cuốn sách số 12" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: "Cuốn sách số 1" }),
    ).not.toBeInTheDocument();
    expect(within(nav).getByText("Trang 2 / 2")).toBeInTheDocument();
  });

  it("keeps >=44px (min-h-11) mobile touch targets on child header, My Books CTA, and grade pills", async () => {
    apiFetchFixture.mockImplementation(async (input) => catalogResponse(input));
    renderLibrary();
    expect(
      await screen.findByRole("heading", { level: 2, name: bookFixture.title }),
    ).toBeInTheDocument();

    const childSwitchLink = screen.getByRole("link", {
      name: new RegExp(childFixture.alias, "i"),
    });
    expect(childSwitchLink.className).toContain("min-h-11");

    const myBooksLink = screen.getByRole("link", { name: /Sách của tôi/i });
    expect(myBooksLink.className).toContain("min-h-11");

    const gradeAllButton = screen.getByRole("button", { name: /Tất cả/i });
    expect(gradeAllButton.className).toContain("min-h-11");
  });
});

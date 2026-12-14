import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
  it("keeps unknown favorites disabled and retries only the saved list", async () => {
    const user = userEvent.setup();
    let reads = 0;
    let catalogs = 0;
    const writes: string[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/books/catalog") catalogs++;
      if (pathname === "/reading-management/collections") {
        if (init?.method && init.method !== "GET") {
          writes.push(init.method);
          return new Response(null, { status: 204 });
        }
        if (++reads === 1)
          return Response.json({ detail: "Unavailable" }, { status: 503 });
        return Response.json([
          {
            id: "22000000-0000-4000-8000-000000000009",
            child_id: TEST_CHILD_ID,
            book_id: TEST_BOOK_ID,
            collection_type: "FAVORITE",
            created_at: "2026-01-01T00:00:00Z",
            book: {
              ...bookFixture,
              lifecycle_status: "ACTIVE",
              available_to_read: true,
            },
          },
        ]);
      }
      return catalogResponse(input);
    });
    renderLibrary();
    const alert = await screen.findByRole("alert");
    const favorite = await screen.findByRole("button", { name: /yêu thích/i });
    expect(favorite).toBeDisabled();
    await user.click(favorite);
    expect(writes).toEqual([]);
    const before = catalogs;
    await user.click(within(alert).getByRole("button", { name: "Thử lại" }));
    await waitFor(() => expect(favorite).toBeEnabled());
    expect(favorite).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(catalogs).toBe(before);
    expect(reads).toBe(2);
  });

  it("does not repeat a previous search when typing immediately after clearing", async () => {
    const queries: string[] = [];
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/books/catalog")
        queries.push(url.searchParams.get("search") ?? "");
      return catalogResponse(input);
    });
    renderLibrary();
    const search = await screen.findByLabelText(
      "Tìm theo tên sách hoặc tác giả",
    );
    fireEvent.change(search, { target: { value: "mèo" } });
    await waitFor(() => expect(queries.at(-1)).toBe("mèo"));
    fireEvent.change(search, { target: { value: "" } });
    await waitFor(() => expect(queries.at(-1)).toBe(""));
    fireEvent.change(search, { target: { value: "sóc" } });
    await waitFor(() => expect(queries.at(-1)).toBe("sóc"));
    expect(queries.filter((query) => query === "mèo")).toHaveLength(1);
  });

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

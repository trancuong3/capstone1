import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookDetailScreen } from "@/components/books/book-detail-screen";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  bookFixture,
  childFixture,
  pagePreviewFixture,
  TEST_BOOK_ID,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";

const { pushMock, prefetchMock, replaceMock, searchParamsMock } = vi.hoisted(
  () => ({
    pushMock: vi.fn(),
    prefetchMock: vi.fn(),
    replaceMock: vi.fn(),
    searchParamsMock: vi.fn(() => new URLSearchParams()),
  }),
);
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
    prefetch: prefetchMock,
    replace: replaceMock,
  }),
  useSearchParams: () => searchParamsMock(),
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
beforeEach(() => installApiFetchFixture());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const secondPage = {
  ...pagePreviewFixture,
  page_id: "15000000-0000-4000-8000-000000000002",
  page_number: 2,
};
function readyResponse(input: RequestInfo | URL) {
  const path = new URL(String(input)).pathname;
  if (path === `/profiles/children/${TEST_CHILD_ID}`)
    return Response.json(childFixture);
  if (path === `/books/catalog/${TEST_BOOK_ID}`)
    return Response.json(bookFixture);
  if (path === `/books/catalog/${TEST_BOOK_ID}/preview`)
    return Response.json([pagePreviewFixture, secondPage]);
  throw new Error("Unexpected isolated book detail route");
}
function renderDetail() {
  return render(
    <WithSelectedChild childId={TEST_CHILD_ID}>
      <AppServicesProvider>
        <BookDetailScreen bookId={TEST_BOOK_ID} />
      </AppServicesProvider>
    </WithSelectedChild>,
  );
}
beforeEach(() => {
  pushMock.mockReset();
  prefetchMock.mockReset();
  replaceMock.mockReset();
  searchParamsMock.mockReset().mockReturnValue(new URLSearchParams());
});
describe("BookDetailScreen with real API adapters", () => {
  it("keeps downloaded books accessible from the phone layout", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      matches: query === "(max-width: 767px)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    renderDetail();
    await screen.findByRole("button", { name: "Chọn trang 1" });
    const controls = screen.getByTestId("offline-pack-detail-controls");
    expect(
      within(controls).getByTestId("offline-pack-download-btn"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Chuẩn bị đọc" })).toBeEnabled();
  });

  it("prints an access reminder for a private book with no pages and handles an unavailable printer", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://viread.vercel.app");
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/books/catalog/${TEST_BOOK_ID}`) {
        return Response.json({
          ...bookFixture,
          visibility_scope: "PARENT_PRIVATE",
        });
      }
      if (path.endsWith("/preview")) return Response.json([]);
      return readyResponse(input);
    });
    const user = userEvent.setup();
    renderDetail();
    await user.click(
      await screen.findByRole("button", { name: "Tạo phiếu QR" }),
    );
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByRole("radio")).toBeNull();
    const ticket = dialog.getByTestId("printable-qr-ticket");
    expect(ticket).toHaveTextContent("Cả cuốn sách");
    expect(ticket).toHaveTextContent("Chỉ phụ huynh sở hữu");
    expect(ticket).not.toHaveTextContent("Chuẩn bị đọc");
    expect(ticket).not.toHaveTextContent(childFixture.alias);
    expect(
      dialog.getByRole("link", { name: "Mở thử liên kết" }),
    ).toHaveAttribute(
      "href",
      `https://viread-frontend.vercel.app/books/${TEST_BOOK_ID}?qr=1`,
    );
    vi.spyOn(window, "print").mockImplementation(() => {
      throw new Error("Unavailable");
    });
    await user.click(dialog.getByRole("button", { name: /In hoặc lưu PDF/ }));
    expect(dialog.getByRole("alert")).toHaveTextContent("menu trình duyệt");
  });

  it("honors both ends of the range returned from microphone preparation", async () => {
    searchParamsMock.mockReturnValue(
      new URLSearchParams({
        pageId: pagePreviewFixture.page_id,
        endPageId: pagePreviewFixture.page_id,
      }),
    );
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    renderDetail();
    expect(await screen.findByLabelText("Trang kết thúc")).toHaveValue(
      pagePreviewFixture.page_id,
    );
    expect(screen.getByText(/Phạm vi đọc: Trang 1–1/)).toBeInTheDocument();
    await waitFor(() =>
      expect(prefetchMock).toHaveBeenLastCalledWith(
        `/reading-preparation?bookId=${TEST_BOOK_ID}&pageId=${pagePreviewFixture.page_id}&endPageId=${pagePreviewFixture.page_id}`,
      ),
    );
  });

  it.each(["missing", pagePreviewFixture.page_id])(
    "requires a new selection if the returned end page %s is missing or precedes the start",
    async (endPageId) => {
      searchParamsMock.mockReturnValue(
        new URLSearchParams({ pageId: secondPage.page_id, endPageId }),
      );
      apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
      const user = userEvent.setup();
      renderDetail();
      const end = await screen.findByLabelText("Trang kết thúc");
      expect(end).toHaveValue("");
      expect(
        screen.getByRole("button", { name: "Chuẩn bị đọc" }),
      ).toBeDisabled();
      expect(prefetchMock).not.toHaveBeenCalled();
      await user.selectOptions(end, secondPage.page_id);
      expect(
        screen.getByRole("button", { name: "Chuẩn bị đọc" }),
      ).toBeEnabled();
    },
  );

  it("shows the verified title while previews are pending without enabling an unverified range", async () => {
    let releasePreview!: () => void;
    const delayed = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    searchParamsMock.mockReturnValue(
      new URLSearchParams({
        pageId: secondPage.page_id,
        confidence: "0.91",
      }),
    );
    apiFetchFixture.mockImplementation(async (input) => {
      if (new URL(String(input)).pathname.endsWith("/preview")) await delayed;
      return readyResponse(input);
    });
    renderDetail();
    expect(
      await screen.findByRole("heading", { name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Trang vừa quét không nằm/),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Chuẩn bị đọc" })).toBeDisabled();
    expect(prefetchMock).not.toHaveBeenCalled();
    releasePreview();
    expect(
      await screen.findByRole("button", { name: "Chọn trang 2" }),
    ).toHaveAttribute("aria-pressed", "true");
    await waitFor(() =>
      expect(prefetchMock).toHaveBeenCalledWith(
        `/reading-preparation?bookId=${TEST_BOOK_ID}&pageId=${secondPage.page_id}&endPageId=${secondPage.page_id}&confidence=0.91`,
      ),
    );
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("preserves page selection and opens shared preparation without creating a session", async () => {
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    const user = userEvent.setup();
    renderDetail();
    expect(
      await screen.findByRole("heading", { name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Chọn trang 1" }),
    ).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Chọn trang 2" }));
    expect(
      screen.getByRole("button", { name: "Chọn trang 2" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Trang kết thúc")).toHaveValue(
      secondPage.page_id,
    );
    expect(screen.getByText(/Phạm vi đọc: Trang 2–2/)).toBeInTheDocument();
    await waitFor(() =>
      expect(prefetchMock).toHaveBeenLastCalledWith(
        `/reading-preparation?bookId=${TEST_BOOK_ID}&pageId=${secondPage.page_id}&endPageId=${secondPage.page_id}`,
      ),
    );

    await user.click(screen.getByRole("button", { name: "Chuẩn bị đọc" }));
    expect(pushMock).toHaveBeenCalledWith(
      `/reading-preparation?bookId=${TEST_BOOK_ID}&pageId=${secondPage.page_id}&endPageId=${secondPage.page_id}`,
    );
    expect(
      apiFetchFixture.mock.calls.every(
        ([input]) => !String(input).includes("/reading/sessions"),
      ),
    ).toBe(true);
  });

  it("does not race the actual navigation with a new prefetch when a parent picks a page and starts immediately", async () => {
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    renderDetail();
    const select = await screen.findByLabelText("Trang kết thúc");
    const start = screen.getByRole("button", { name: "Chuẩn bị đọc" });
    prefetchMock.mockClear();
    vi.useFakeTimers();
    try {
      fireEvent.change(select, {
        target: { value: pagePreviewFixture.page_id },
      });
      expect(prefetchMock).not.toHaveBeenCalled();
      fireEvent.click(start);
      expect(pushMock).toHaveBeenCalledWith(
        `/reading-preparation?bookId=${TEST_BOOK_ID}&pageId=${pagePreviewFixture.page_id}&endPageId=${pagePreviewFixture.page_id}`,
      );
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(prefetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("selects and preserves the exact OCR page without trusting childId query input", async () => {
    const otherChildId = "41ee0744-5a14-4d2c-bcbc-4cd566e1e4c5";
    searchParamsMock.mockReturnValue(
      new URLSearchParams({
        pageId: secondPage.page_id,
        childId: otherChildId,
        confidence: "0.91",
      }),
    );
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    renderDetail();

    expect(
      await screen.findByRole("heading", { name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Chọn trang 2" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/Độ tin cậy 91%/)).toBeInTheDocument();
    expect(
      screen.getByText(`${childFixture.alias} · Lớp ${childFixture.grade}`),
    ).toBeInTheDocument();
    const requestedChildren = apiFetchFixture.mock.calls
      .map(([input]) => new URL(String(input)).pathname)
      .filter((path) => path.includes("/profiles/children/"));
    expect(requestedChildren).toContain(`/profiles/children/${TEST_CHILD_ID}`);
    expect(requestedChildren).not.toContain(
      `/profiles/children/${otherChildId}`,
    );
  });

  it("does not silently fall back to page one when OCR pageId is invalid", async () => {
    searchParamsMock.mockReturnValue(
      new URLSearchParams({ pageId: "15000000-0000-4000-8000-000000000099" }),
    );
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    renderDetail();

    expect(
      await screen.findByRole("heading", { name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Trang vừa quét không nằm trong danh sách trang có thể đọc/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Chọn trang 1" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Chuẩn bị đọc" })).toBeDisabled();
    expect(prefetchMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it.each([
    [404, "Không tìm thấy sách"],
    [409, "Sách hiện chưa sẵn sàng"],
  ] as const)("shows the canonical HTTP %s state", async (status, heading) => {
    apiFetchFixture.mockImplementation(async (input) =>
      new URL(String(input)).pathname === `/profiles/children/${TEST_CHILD_ID}`
        ? Response.json(childFixture)
        : Response.json({ detail: "Private database details" }, { status }),
    );
    renderDetail();
    expect(
      await screen.findByRole("heading", { name: heading }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Private database details"),
    ).not.toBeInTheDocument();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("keeps detail failures generic and retryable", async () => {
    apiFetchFixture.mockImplementation(async (input) =>
      new URL(String(input)).pathname === `/profiles/children/${TEST_CHILD_ID}`
        ? Response.json(childFixture)
        : Promise.reject(new Error("Private database details")),
    );
    renderDetail();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Có lỗi xảy ra. Ba mẹ vui lòng thử lại sau.",
    );
    expect(alert).not.toHaveTextContent("Private database details");
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeInTheDocument();
  });

  it("paginates book page thumbnails at 12 per page when a book has 15+ pages", async () => {
    const manyPages = Array.from({ length: 15 }, (_, index) => ({
      ...pagePreviewFixture,
      page_id: `15000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      page_number: index + 1,
    }));
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (path === `/books/catalog/${TEST_BOOK_ID}`)
        return Response.json(bookFixture);
      if (path === `/books/catalog/${TEST_BOOK_ID}/preview`)
        return Response.json(manyPages);
      throw new Error("Unexpected isolated book detail route");
    });
    const user = userEvent.setup();
    renderDetail();

    expect(
      await screen.findByRole("button", { name: "Chọn trang 1" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Chọn trang 12" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Chọn trang 13" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Trang 1 / 2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Tiếp/i }));
    expect(
      await screen.findByRole("button", { name: "Chọn trang 13" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Chọn trang 15" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Chọn trang 1" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Trang 2 / 2")).toBeInTheDocument();
  });
});

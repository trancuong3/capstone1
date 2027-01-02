import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookDetailScreen } from "@/components/books/book-detail-screen";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import * as runtime from "@/hooks/use-auth-runtime";
import * as api from "@/lib/api/api-client";
import {
  currentEdition,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import * as voice from "@/lib/reading/voice-preloader";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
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

const { pushMock, replaceMock, searchParamsMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  searchParamsMock: vi.fn(() => new URLSearchParams()),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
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
  replaceMock.mockReset();
  searchParamsMock.mockReset().mockReturnValue(new URLSearchParams());
});
describe("BookDetailScreen with real API adapters", () => {
  it("closes the whole gallery on a withdrawal for this household and ignores late thumbnails", async () => {
    const owner = "fc000000-0000-4000-8000-000000000001";
    vi.spyOn(runtime, "useAuthRuntime").mockReturnValue({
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
    apiFetchFixture.mockImplementation(async (input) => readyResponse(input));
    let resolveSecond!: (value: string) => void;
    const load = vi
      .spyOn(api, "fetchAuthenticatedBlobUrl")
      .mockResolvedValueOnce("blob:visible")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const release = vi
      .spyOn(api, "revokePrivateBlobUrl")
      .mockImplementation(() => {});
    const { container } = renderDetail();
    const choose = await screen.findByRole("button", { name: "Chọn trang 2" });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(
      container.querySelector('img[src="blob:visible"]'),
    ).toBeInTheDocument();
    act(() => withholdEdition("other-household", TEST_BOOK_ID));
    expect(choose).toBeInTheDocument();
    act(() => withholdEdition(owner, TEST_BOOK_ID));
    expect(choose).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Chuẩn bị đọc" })).toBeNull();
    expect(load.mock.calls[1]?.[1]?.aborted).toBe(true);
    await act(async () => resolveSecond("blob:late"));
    expect(container.querySelector('img[src^="blob:"]')).toBeNull();
    expect(release).toHaveBeenCalledWith("blob:visible");
    expect(release).toHaveBeenCalledWith("blob:late");
  });

  it("opens just the chosen verified text in one tap, restores the selection and clears it on account change", async () => {
    const loaded: string[] = [];
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/offline-pack")) return readyResponse(input);
      loaded.push(url.search);
      return Response.json({
        pack_version: 2,
        generated_at: "2026-12-01T00:00:00Z",
        book: {
          book_id: TEST_BOOK_ID,
          title: bookFixture.title,
          visibility_scope: "CATALOG",
          min_grade: 1,
          max_grade: 3,
          page_count: 1,
        },
        pages: [
          {
            page_id: secondPage.page_id,
            page_number: 2,
            page_revision_id: secondPage.current_verified_revision_id,
            width: 800,
            height: 1100,
            confidence: null,
            text: "Nắng.",
            words: [
              {
                word_id: "16000000-0000-4000-8000-000000000001",
                word_index: 0,
                text: "Nắng.",
                line_index: 0,
                bbox: [0.1, 0.1, 0.2, 0.1],
              },
            ],
          },
        ],
      });
    });
    const user = userEvent.setup();
    renderDetail();
    await user.click(
      await screen.findByRole("button", { name: "Chọn trang 2" }),
    );
    const entry = () =>
      screen.getByRole("button", { name: "Đọc thử không cần micro" });
    expect(loaded).toHaveLength(0);
    await user.click(entry());
    expect(await screen.findByRole("button", { name: "Nắng." })).toBeVisible();
    expect(loaded).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(loaded[0]))).toEqual({
      page_id: secondPage.page_id,
      page_revision_id: secondPage.current_verified_revision_id,
      text_only: "true",
    });
    expect(screen.queryByRole("combobox", { name: "Chọn trang" })).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(entry()).toHaveFocus());
    expect(
      screen.getByRole("button", { name: "Chọn trang 2" }),
    ).toHaveAttribute("aria-pressed", "true");
    await user.click(entry());
    expect(await screen.findByRole("button", { name: "Nắng." })).toBeVisible();
    act(() => resetApiReadCacheForActorSwitch());
    expect(screen.queryByTestId("quiet-reading")).toBeNull();
    expect(
      await screen.findByRole("button", { name: "Chuẩn bị đọc" }),
    ).toBeVisible();
    expect(preload).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
    expect(
      apiFetchFixture.mock.calls.some(([input]) =>
        String(input).includes("/reading/sessions"),
      ),
    ).toBe(false);
  });

  it("does not offer the one-tap reader for a gap in the selected pages", async () => {
    apiFetchFixture.mockImplementation(async (input) =>
      new URL(String(input)).pathname.endsWith("/preview")
        ? Response.json([pagePreviewFixture, { ...secondPage, page_number: 3 }])
        : readyResponse(input),
    );
    renderDetail();
    expect(
      await screen.findByRole("button", { name: "Chuẩn bị đọc" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Đọc thử không cần micro" }),
    ).toBeNull();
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

  it("preserves page selection and opens shared preparation without creating a session", async () => {
    vi.stubGlobal("Worker", class {});
    const warm = vi.spyOn(voice, "warmWasmTtsIfNeeded").mockResolvedValue(true);
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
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

    window.dispatchEvent(new Event("online"));
    await vi.dynamicImportSettled();
    expect(warm).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Chuẩn bị đọc" }));
    expect(pushMock).toHaveBeenCalledWith(
      `/reading-preparation?bookId=${TEST_BOOK_ID}&pageId=${secondPage.page_id}&endPageId=${secondPage.page_id}`,
    );
    expect(preload).not.toHaveBeenCalled();
    expect(
      apiFetchFixture.mock.calls.every(
        ([input]) => !String(input).includes("/reading/sessions"),
      ),
    ).toBe(true);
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
    expect(
      screen.queryByRole("button", { name: "Đọc thử không cần micro" }),
    ).toBeNull();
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

  it.each(["metadata", "preview"] as const)(
    "withdraws the offline edition immediately when %s denies access and the other read hangs",
    async (endpoint) => {
      const owner = "fc000000-0000-4000-8000-000000000007";
      const initial = currentEdition(owner, TEST_BOOK_ID);
      vi.spyOn(runtime, "useAuthRuntime").mockReturnValue({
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
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.startsWith("/profiles/children/")) return readyResponse(input);
        if (path.endsWith("/preview") === (endpoint === "preview")) {
          return Response.json({ detail: "Denied" }, { status: 403 });
        }
        return new Promise<Response>(() => {});
      });
      renderDetail();
      await waitFor(() =>
        expect(currentEdition(owner, TEST_BOOK_ID)).not.toBe(initial),
      );
      expect(currentEdition(owner, TEST_BOOK_ID)).toMatch(/^held:/);
      expect(screen.queryByRole("button", { name: "Chuẩn bị đọc" })).toBeNull();
      expect(pushMock).not.toHaveBeenCalled();
    },
  );

  it.each(["metadata", "preview"] as const)(
    "a valid printed URL cannot bypass household authorization when %s is denied",
    async (deniedEndpoint) => {
      searchParamsMock.mockReturnValue(
        new URLSearchParams({ qr: "1", pageId: secondPage.page_id }),
      );
      const owner = "fc000000-0000-4000-8000-000000000003";
      vi.spyOn(runtime, "useAuthRuntime").mockReturnValue({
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
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (
          path ===
          "/books/catalog/" +
            TEST_BOOK_ID +
            (deniedEndpoint === "preview" ? "/preview" : "")
        ) {
          return Response.json(
            { detail: "Synthetic denied book" },
            { status: 403 },
          );
        }
        return readyResponse(input);
      });
      const preload = vi
        .spyOn(voice, "preloadReadingVoiceEngines")
        .mockResolvedValue(undefined);
      const load = vi
        .spyOn(api, "fetchAuthenticatedBlobUrl")
        .mockResolvedValue("blob:test");
      renderDetail();
      const alert = await screen.findByRole("alert");
      expect(alert).not.toHaveTextContent("Synthetic denied book");
      expect(
        screen.queryByRole("heading", { name: bookFixture.title }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Chọn trang 2" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Đọc thử không cần micro" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Chuẩn bị đọc" })).toBeNull();
      expect(load).not.toHaveBeenCalled();
      expect(preload).not.toHaveBeenCalled();
      expect(pushMock).not.toHaveBeenCalled();
      expect(
        apiFetchFixture.mock.calls.every(
          ([input, init]) =>
            (!init?.method || init.method === "GET") &&
            !/offline-pack|\/reading\/sessions/.test(String(input)),
        ),
      ).toBe(true);
    },
  );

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

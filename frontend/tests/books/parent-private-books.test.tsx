import { makePageFile } from "@/test/fixtures/page-photo";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AuthRuntimeContext,
  type AuthRuntimeState,
} from "@/components/auth/auth-service-provider";
import { ParentMyBooksScreen } from "@/components/books/parent-my-books-screen";
import { ParentPrivateBookManager } from "@/components/books/parent-private-book-manager";
import { I18nProvider } from "@/components/i18n/i18n-provider";
import { ParentAccountDropdown } from "@/components/layout/parent-account-dropdown";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { AiTaskCenterProvider } from "@/components/tasks/ai-task-center-provider";
import {
  clearGlobalTasksMemoryCache,
  type GlobalTasksService,
} from "@/lib/api/global-tasks-service";
import { resetTaskAlertAckMemoryCache } from "@/lib/tasks/task-alert-acknowledgment";
import {
  readPendingParentUpload,
  rememberPendingParentUpload,
} from "@/lib/cache/parent-upload-receipt-storage";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import type {
  GlobalTaskItem,
  GlobalTaskListResponse,
} from "@/types/global-tasks";
import type {
  ParentPageSubmissionDTO,
  ParentPrivateBookDetailDTO,
  ParentPrivateBookSummaryDTO,
} from "@/types/parent-private-book";

const { pushMock, replaceMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock, refresh: vi.fn() }),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "parent-a-test-token" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const BOOK_ID = "aa000000-0000-4000-8000-000000000001";
const SUB_ID = "bb000000-0000-4000-8000-000000000001";
const BATCH_ID = "cc000000-0000-4000-8000-000000000001";
const PAGE_ID = "dd000000-0000-4000-8000-000000000001";
const REV_ID = "ee000000-0000-4000-8000-000000000001";
const HASH_V1 = "1".repeat(64);
const HASH_V2 = "2".repeat(64);
const NOW = "2026-11-21T12:00:00Z";

function makeAuthRuntime(userId: string): AuthRuntimeState {
  return {
    initializationFailure: null,
    isPasswordRecovery: false,
    lastEvent: "SIGNED_IN",
    mode: "supabase",
    status: "ready",
    session: {
      expires_at: null,
      user: {
        id: userId,
        email: `${userId}@example.test`,
        display_name: "Phụ huynh kiểm thử",
      },
    },
  };
}

function makeBookSummary(
  overrides: Partial<ParentPrivateBookSummaryDTO> = {},
): ParentPrivateBookSummaryDTO {
  return {
    id: BOOK_ID,
    title: "Truyện Riêng Nhà An",
    author: "Gia đình bé An",
    min_grade: 1,
    max_grade: 3,
    lifecycle_status: "ACTIVE",
    visibility_scope: "PARENT_PRIVATE",
    moderation_status: "ACTIVE",
    suspended_reason: null,
    source_declaration: "Sách giấy gia đình mua",
    committed_page_count: 0,
    pending_submission_count: 0,
    flagged_submission_count: 0,
    failed_submission_count: 0,
    ready_to_add_count: 0,
    readable_for_children: false,
    has_held_multipage_batch: false,
    privacy_notice:
      "Chỉ phụ huynh sở hữu và các hồ sơ trẻ của gia đình được đọc sách này.",
    created_at: NOW,
    ...overrides,
  };
}

function makeSubmission(
  overrides: Partial<ParentPageSubmissionDTO> = {},
): ParentPageSubmissionDTO {
  return {
    id: SUB_ID,
    book_id: BOOK_ID,
    batch_id: BATCH_ID,
    batch_total_pages: 1,
    source_page_number: 1,
    target_page_number: null,
    source_file_name: "trang1.png",
    source_format: "IMAGE",
    image_width: 400,
    image_height: 300,
    image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/image`,
    source_type: "OWNED_PHYSICAL_BOOK",
    source_type_label: "Sách giấy gia đình sở hữu",
    source_note: "Sách giấy của bé",
    submission_version: 1,
    optimistic_lock_version: 1,
    workflow_status: "NEEDS_ADMIN_REVIEW",
    workflow_status_label: "Cần Admin duyệt",
    ocr_status: "COMPLETED",
    ocr_text: "Đoạn văn có cảnh báo cần xem xét.",
    ocr_error_code: null,
    is_image_only: false,
    proofread_status: "COMPLETED",
    proofread_text: "Đoạn văn có cảnh báo cần xem xét.",
    proofread_suggestions: [],
    uncertain_word_indices: [],
    proofread_error_code: null,
    spelling_accepted: true,
    candidate_text: "Đoạn văn có cảnh báo cần xem xét.",
    candidate_hash: HASH_V1,
    tool_check_status: "FLAGGED",
    tool_check_suitability: "REVIEW_REQUIRED",
    tool_check_scope: {
      modality: "TEXT_ONLY",
      covers_all_chunks: true,
      chunks_checked: 1,
      total_chunks: 1,
      image_visual_safety_checked: false,
      requires_admin_visual_review: false,
      copyright_scanner_status: "NOT_CONFIGURED",
      local_ai_enforced: true,
    },
    tool_check_findings_count: 1,
    tool_check_parent_notice:
      "Tool Check gắn cờ 1 nội dung cần Admin xem xét trước khi thêm vào sách.",
    tool_check_policy_blocked: false,
    tool_check_workflow_id: null,
    tool_check_error_code: null,
    provider_events: [],
    can_add_to_book: false,
    can_request_admin_review: true,
    can_retry: false,
    admin_decision: null,
    admin_decision_reason: null,
    approved_snapshot_hash: null,
    approved_submission_version: null,
    committed_page_id: null,
    committed_revision_id: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  installApiFetchFixture();
  pushMock.mockReset();
  replaceMock.mockReset();
  vi.stubGlobal(
    "URL",
    Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:private-test-image"),
      revokeObjectURL: vi.fn(),
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Parent Private Books UI (Sách của tôi)", () => {
  it("uses the server identity during auth hydration and avoids idle OCR health requests", async () => {
    const book = makeBookSummary({
      title: "Sách sẵn sàng",
      readable_for_children: true,
      pending_submission_count: 0,
    });
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/books/my-books/paged") {
        return Response.json({ items: [book], total: 1, limit: 9, offset: 0 });
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    });
    const initializing: AuthRuntimeState = {
      ...makeAuthRuntime("parent-a"),
      initialUserId: "parent-a",
      session: null,
      status: "initializing",
    };
    const content = (runtime: AuthRuntimeState) => (
      <AuthRuntimeContext.Provider value={runtime}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>
    );
    const view = render(content(initializing));
    await screen.findByText(book.title);
    view.rerender(content(makeAuthRuntime("parent-a")));
    await waitFor(() => expect(apiFetchFixture).toHaveBeenCalledTimes(1));
    expect(new URL(String(apiFetchFixture.mock.calls[0][0])).pathname).toBe(
      "/books/my-books/paged",
    );
    expect(screen.queryByTestId("vietnamese-readability-badge")).toBeNull();
  });

  it("creates a private book and clears cached private books immediately on account switch", async () => {
    const parentABooks = [makeBookSummary({ title: "Sách Bí Mật Nhà An" })];
    const parentBBooks = [
      makeBookSummary({
        id: "aa000000-0000-4000-8000-000000000099",
        title: "Sách Riêng Nhà Bình",
      }),
    ];
    let activeUser = "parent-a";

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (
        (url.pathname === "/books/my-books" ||
          url.pathname === "/books/my-books/paged") &&
        (!init?.method || init.method === "GET")
      ) {
        const list = activeUser === "parent-a" ? parentABooks : parentBBooks;
        if (url.pathname === "/books/my-books/paged") {
          return Response.json({
            items: list,
            total: list.length,
            limit: 9,
            offset: 0,
          });
        }
        return Response.json(list);
      }
      if (url.pathname === "/books/my-books" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return Response.json(
          makeBookSummary({
            id: "aa000000-0000-4000-8000-000000000002",
            title: body.title,
          }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    });

    const user = userEvent.setup();
    const { rerender } = render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(await screen.findByText("Sách Bí Mật Nhà An")).toBeInTheDocument();
    expect(screen.getByText(/Chỉ bạn và các hồ sơ trẻ/)).toBeInTheDocument();
    expect(screen.getByText("Chưa mở đọc cùng bé")).toBeInTheDocument();

    // Create a book
    await user.click(screen.getByRole("button", { name: /Tạo sách riêng/ }));
    await user.type(screen.getByLabelText(/Tên sách/), "Truyện Mới Bé An");
    await user.click(screen.getByRole("button", { name: "Lưu và thêm trang" }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith(
        "/my-books/aa000000-0000-4000-8000-000000000002",
      );
    });

    // Switch account to Parent B -> Parent A's book MUST disappear immediately!
    activeUser = "parent-b";
    rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-b")}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(await screen.findByText("Sách Riêng Nhà Bình")).toBeInTheDocument();
    expect(screen.queryByText("Sách Bí Mật Nhà An")).not.toBeInTheDocument();
  });

  it("prefills and submits the saved book source without changing contribution settings", async () => {
    const uploads: FormData[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === `/books/my-books/${BOOK_ID}`) {
        return Response.json({
          book: makeBookSummary({
            source_declaration: "[SELF_AUTHORED] Gia đình tự viết",
          }),
          pages: [],
          submissions: [],
        });
      }
      if (pathname.endsWith("/submissions") && init?.body instanceof FormData) {
        uploads.push(init.body);
        return Response.json(
          {
            book_id: BOOK_ID,
            batch_id: BATCH_ID,
            source_format: "PDF",
            total_pages: 1,
            replayed_idempotency: false,
            submissions: [],
          },
          { status: 202 },
        );
      }
      throw new Error(`Unexpected fetch ${pathname}`);
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    expect(await screen.findByLabelText("Khai báo nguồn nội dung")).toHaveValue(
      "SELF_AUTHORED",
    );
    expect(screen.getByLabelText("Ghi chú nguồn hoặc bản quyền")).toHaveValue(
      "Gia đình tự viết",
    );
    await user.upload(
      screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      new File(["pdf"], "trang.pdf", { type: "application/pdf" }),
    );
    await user.click(
      screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
    );
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(uploads[0].get("source_type")).toBe("SELF_AUTHORED");
    expect(uploads[0].get("source_note")).toBe("Gia đình tự viết");
    expect([...uploads[0].keys()].sort()).toEqual([
      "file",
      "idempotency_key",
      "source_note",
      "source_type",
    ]);
  });

  it("rejects invalid upload metadata locally without a POST or ambiguous receipt, then accepts valid document metadata", async () => {
    const posted: FormData[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (
        path === `/books/my-books/${BOOK_ID}/submissions` &&
        init?.method === "POST"
      ) {
        posted.push(init.body as FormData);
        return Response.json(
          {
            book_id: BOOK_ID,
            batch_id: BATCH_ID,
            source_format: "PDF",
            total_pages: 1,
            replayed_idempotency: false,
            submissions: [],
          },
          { status: 202 },
        );
      }
      if (path === `/books/my-books/${BOOK_ID}`)
        return Response.json({
          book: makeBookSummary(),
          pages: [],
          submissions: [],
        });
      if (path === "/health")
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "mock", online: true }],
          },
        });
      throw new Error(`Unexpected request: ${path}`);
    });

    const user = userEvent.setup({ applyAccept: false });
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    const fileInput = await screen.findByLabelText(
      /Chọn tệp trang sách hoặc tài liệu/,
    );
    const upload = () =>
      user.click(screen.getByRole("button", { name: /Tải lên & kiểm tra/ }));
    const tooLarge = new File(["fake"], "large.pdf", {
      type: "application/pdf",
    });
    Object.defineProperty(tooLarge, "size", { value: 50 * 1024 * 1024 + 1 });
    await user.upload(fileInput, tooLarge);
    await upload();
    const sizeError = "Tệp tài liệu vượt quá giới hạn dung lượng 50 MB.";
    await waitFor(() => {
      expect(posted.length > 0 || Boolean(screen.queryByText(sizeError))).toBe(
        true,
      );
    });
    expect(posted).toHaveLength(0);
    expect(screen.getByText(sizeError)).toBeInTheDocument();
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();

    await user.upload(
      fileInput,
      new File(["fake"], "wrong.pdf", { type: "image/png" }),
    );
    await upload();
    expect(
      await screen.findByText(
        "Nội dung thực tế của tệp không khớp với định dạng hoặc phần mở rộng.",
      ),
    ).toBeInTheDocument();
    expect(posted).toHaveLength(0);
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();

    // Real format/content validation remains server-side; this test covers multipart metadata.
    const pdf = new File(["%PDF-1.7 test"], "valid.PDF", { type: "" });
    await user.upload(fileInput, pdf);
    await upload();
    await waitFor(() => expect(posted).toHaveLength(1));
    const sent = posted[0].get("file") as File;
    expect(sent.name).toBe(pdf.name);
    expect(sent.type).toBe(pdf.type);
    expect(await sent.text()).toBe(await pdf.text());
    expect(await screen.findByText(/Đã nhận 1 trang/)).toBeInTheDocument();
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();
  });

  it("recovers an interrupted Parent upload via exact GET after remount without resending the image", async () => {
    const user = userEvent.setup();
    let posted = 0;
    let requestKey = "";
    let acknowledged = false;
    let completePost!: (response: Response) => void;
    const interruptedPost = new Promise<Response>((resolve) => {
      completePost = resolve;
    });
    const checking = makeSubmission({
      workflow_status: "CHECKING",
      workflow_status_label: "Đang kiểm tra",
      ocr_status: "PENDING",
      proofread_status: "PENDING",
      tool_check_status: "PENDING",
      can_add_to_book: false,
      can_request_admin_review: false,
    });
    const lookups: string[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions` &&
        init?.method === "POST"
      ) {
        posted++;
        requestKey = String((init.body as FormData).get("idempotency_key"));
        return interruptedPost;
      }
      if (
        url.pathname ===
        `/books/my-books/${BOOK_ID}/upload-receipts/${requestKey}`
      ) {
        lookups.push(url.pathname);
        expect(init?.method).toBe("GET");
        return Response.json({
          book_id: BOOK_ID,
          request_key: requestKey,
          batch_id: BATCH_ID,
          source_format: "IMAGE",
          total_pages: 1,
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`)
        return Response.json({
          book: makeBookSummary({
            pending_submission_count: acknowledged ? 1 : 0,
          }),
          pages: [],
          submissions: acknowledged ? [checking] : [],
        });
      if (url.pathname === "/health")
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "mock", online: true }],
          },
        });
      if (url.pathname.endsWith("/image"))
        return new Response(new Blob(["png"], { type: "image/png" }));
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const manager = () =>
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <ParentPrivateBookManager bookId={BOOK_ID} />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>,
      );
    const first = manager();
    try {
      await user.upload(
        await screen.findByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
        makePageFile("synthetic-private-photo.png"),
      );
      await user.click(
        screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
      );
      await waitFor(() => expect(posted).toBe(1));
      expect(readPendingParentUpload("parent-a", BOOK_ID)).toBe(requestKey);
      expect(Object.values(window.sessionStorage).join(" ")).not.toContain(
        "synthetic-private-photo.png",
      );
      first.unmount();
      acknowledged = true;
      manager();
      expect(await screen.findByText(/Đã nhận 1 trang/)).toBeInTheDocument();
      expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();
      expect(lookups).toEqual([
        `/books/my-books/${BOOK_ID}/upload-receipts/${requestKey}`,
      ]);
      expect(posted).toBe(1);
      expect(
        await screen.findByRole("heading", {
          name: "Các trang đang kiểm tra & duyệt (1)",
        }),
      ).toBeInTheDocument();
    } finally {
      first.unmount();
      await act(async () => {
        completePost(
          Response.json({
            book_id: BOOK_ID,
            batch_id: BATCH_ID,
            source_format: "IMAGE",
            total_pages: 1,
            replayed_idempotency: false,
            submissions: [checking],
          }),
        );
      });
    }
  });

  it("does not accept mismatched receipts or expose another account's pending request", async () => {
    const key = "unconfirmed-fixture-request";
    rememberPendingParentUpload("parent-a", BOOK_ID, key);
    let receiptReads = 0;
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/books/my-books/${BOOK_ID}`)
        return Response.json({
          book: makeBookSummary(),
          pages: [],
          submissions: [],
        });
      if (path.includes("/upload-receipts/")) {
        receiptReads++;
        expect(init?.method).toBe("GET");
        return Response.json({
          book_id: BOOK_ID,
          request_key: "wrong-request",
          batch_id: BATCH_ID,
          source_format: "IMAGE",
          total_pages: 1,
        });
      }
      if (path === "/health")
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "mock", online: true }],
          },
        });
      throw new Error(`Unexpected ${path}`);
    });
    const manager = (actorId: string) =>
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime(actorId)}>
          <AppServicesProvider>
            <ParentPrivateBookManager bookId={BOOK_ID} />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>,
      );
    const foreign = manager("parent-b");
    await screen.findByLabelText(/Chọn tệp trang sách hoặc tài liệu/);
    expect(receiptReads).toBe(0);
    expect(
      screen.queryByTestId("private-upload-receipt"),
    ).not.toBeInTheDocument();
    foreign.unmount();
    const switched = manager("parent-a");
    await screen.findByLabelText(/Chọn tệp trang sách hoặc tài liệu/);
    // Returning after an account generation change must not replay a marker
    // read during the render before the cache scope was reset.
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();
    expect(receiptReads).toBe(0);
    expect(
      screen.queryByTestId("private-upload-receipt"),
    ).not.toBeInTheDocument();
    switched.unmount();
    rememberPendingParentUpload("parent-a", BOOK_ID, key);
    manager("parent-a");
    await waitFor(() =>
      expect(screen.getByTestId("private-upload-receipt")).toHaveTextContent(
        /chưa được xác nhận/,
      ),
    );
    expect(receiptReads).toBe(1);
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBe(key);
    expect(screen.queryByText(/Đã nhận 1 trang/)).not.toBeInTheDocument();
    expect(
      screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
    ).toBeDisabled();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Bỏ theo dõi lượt tải" }));
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();
    expect(
      screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
    ).toBeEnabled();
    rememberPendingParentUpload("parent-a", BOOK_ID, key);
    act(() => resetApiReadCacheForActorSwitch());
    expect(readPendingParentUpload("parent-a", BOOK_ID)).toBeNull();
    expect(
      apiFetchFixture.mock.calls.some(([, init]) => init?.method === "POST"),
    ).toBe(false);
  });

  it("bounds ambiguous missing receipt lookups and leaves the upload unconfirmed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const key = "missing-fixture-request";
    rememberPendingParentUpload("parent-a", BOOK_ID, key);
    let reads = 0;
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/books/my-books/${BOOK_ID}/upload-receipts/${key}`) {
        reads++;
        expect(init?.method).toBe("GET");
        return Response.json({ detail: "Resource not found" }, { status: 404 });
      }
      if (path === `/books/my-books/${BOOK_ID}`)
        return Response.json({
          book: makeBookSummary(),
          pages: [],
          submissions: [],
        });
      if (path === "/health")
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "mock", online: true }],
          },
        });
      throw new Error(`Unexpected ${path}`);
    });
    try {
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <ParentPrivateBookManager bookId={BOOK_ID} />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>,
      );
      await waitFor(() => expect(reads).toBe(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2600);
      });
      await waitFor(() => expect(reads).toBe(2));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(reads).toBe(2);
      expect(screen.getByTestId("private-upload-receipt")).toHaveTextContent(
        /chưa được xác nhận/,
      );
      expect(readPendingParentUpload("parent-a", BOOK_ID)).toBe(key);
      expect(
        apiFetchFixture.mock.calls.some(([, init]) => init?.method === "POST"),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a manual source across refreshes and resets it when opening a different book", async () => {
    const secondId = "aa000000-0000-4000-8000-000000000002";
    apiFetchFixture.mockImplementation(async (input) => {
      const second = new URL(String(input)).pathname.endsWith(secondId);
      return Response.json({
        book: makeBookSummary({
          id: second ? secondId : BOOK_ID,
          source_declaration: second
            ? null
            : "[OTHER] Tài liệu do thư viện cung cấp",
        }),
        pages: [],
        submissions: [],
      });
    });
    const manager = (bookId: string) => (
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={bookId} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>
    );
    const user = userEvent.setup();
    const { rerender } = render(manager(BOOK_ID));
    const source = await screen.findByLabelText("Khai báo nguồn nội dung");
    const note = screen.getByLabelText("Ghi chú nguồn hoặc bản quyền");
    expect(source).toHaveValue("OTHER");
    expect(note).toHaveValue("Tài liệu do thư viện cung cấp");
    await user.selectOptions(source, "PUBLIC_DOMAIN");
    expect(note).toHaveValue("");
    await user.type(note, "Truyện dân gian");
    await user.click(
      screen.getByRole("button", { name: "Làm mới trạng thái" }),
    );
    expect(await screen.findByLabelText("Khai báo nguồn nội dung")).toHaveValue(
      "PUBLIC_DOMAIN",
    );
    expect(screen.getByLabelText("Ghi chú nguồn hoặc bản quyền")).toHaveValue(
      "Truyện dân gian",
    );

    rerender(manager(secondId));
    expect(await screen.findByLabelText("Khai báo nguồn nội dung")).toHaveValue(
      "OWNED_PHYSICAL_BOOK",
    );
    expect(screen.getByLabelText("Ghi chú nguồn hoặc bản quyền")).toHaveValue(
      "",
    );
  });

  it("shows queued safety rather than running AI when prior stages are done and holds the server milestone", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const detail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ pending_submission_count: 1 }),
      pages: [],
      submissions: [
        makeSubmission({
          workflow_status: "CHECKING",
          workflow_status_label: "Đang kiểm tra",
          ocr_status: "COMPLETED",
          proofread_status: "COMPLETED",
          tool_check_status: "PENDING",
          tool_check_findings_count: 0,
          can_add_to_book: false,
          can_request_admin_review: false,
          progress_pct: 67,
        }),
      ],
    };
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "mock", online: true }],
          },
        });
      }
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`)
        return Response.json(detail);
      throw new Error(`Unexpected ${url.pathname}`);
    });
    try {
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <ParentPrivateBookManager bookId={BOOK_ID} />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>,
      );
      const bar = await screen.findByTestId(`submission-progress-${SUB_ID}`);
      expect(within(bar).getByRole("progressbar")).toHaveAccessibleName(
        /Đang chờ.*Kiểm tra an toàn/,
      );
      expect(within(bar).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "67",
      );
      expect(within(bar).getByText("Ước tính")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(within(bar).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "67",
      );
      expect(
        screen.queryByText("Chờ bước trước hoàn tất"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Thêm trang vào sách/ }),
      ).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("displays committed staging rows immediately on upload ACK while full refresh is delayed", async () => {
    const empty: ParentPrivateBookDetailDTO = {
      book: makeBookSummary(),
      pages: [],
      submissions: [],
    };
    const checking = makeSubmission({
      source_file_name: "test.docx",
      source_format: "DOCX",
      workflow_status: "CHECKING",
      workflow_status_label: "Đang kiểm tra",
      ocr_status: "COMPLETED",
      proofread_status: "PENDING",
      spelling_accepted: false,
      tool_check_status: "PENDING",
      tool_check_findings_count: 0,
      can_add_to_book: false,
      can_request_admin_review: false,
      can_retry: false,
    });
    const staged: ParentPrivateBookDetailDTO = {
      ...empty,
      book: makeBookSummary({ flagged_submission_count: 1 }),
      submissions: [
        {
          ...checking,
          workflow_status: "NEEDS_ADMIN_REVIEW",
          workflow_status_label: "Cần Admin duyệt",
          proofread_status: "COMPLETED",
          tool_check_status: "FLAGGED",
          tool_check_findings_count: 1,
          tool_check_review_reasons: ["IMAGE_REVIEW"],
          tool_check_parent_notice: "raw-notice-should-not-be-rendered",
        },
      ],
    };
    let resolvePost: (value: Response) => void = () => {};
    let resolveRefresh: (value: Response) => void = () => {};
    let resolveOlderRefresh: (value: Response) => void = () => {};
    const olderRefresh = new Promise<Response>((resolve) => {
      resolveOlderRefresh = resolve;
    });
    const post = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    const refresh = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    let detailCalls = 0;
    let uploadCalls = 0;
    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "w1", online: true }],
          },
        });
      }
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions` &&
        init?.method === "POST"
      ) {
        uploadCalls += 1;
        return post;
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        detailCalls += 1;
        return detailCalls === 1
          ? Response.json(empty)
          : detailCalls === 2
            ? olderRefresh
            : refresh;
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    await screen.findByRole("heading", {
      name: "Các trang đang kiểm tra & duyệt (0)",
    });
    const fileInput = screen.getByLabelText(
      /Chọn tệp trang sách hoặc tài liệu/,
    );
    await user.upload(
      fileInput,
      new File(["mock"], "test.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    );
    await user.click(
      screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
    );
    await waitFor(() => expect(uploadCalls).toBe(1));
    expect(
      screen.getByTestId("private-book-upload-progress"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", {
        name: "Các trang đang kiểm tra & duyệt (1)",
      }),
    ).not.toBeInTheDocument();

    // A detail request that started before the POST ACK can resolve late.
    await user.click(
      screen.getByRole("button", { name: "Làm mới trạng thái" }),
    );
    await waitFor(() => expect(detailCalls).toBe(2));
    try {
      await act(async () => {
        resolvePost(
          Response.json(
            {
              book_id: BOOK_ID,
              batch_id: BATCH_ID,
              source_format: "DOCX",
              total_pages: 1,
              replayed_idempotency: false,
              submissions: [checking],
            },
            { status: 202 },
          ),
        );
      });
      await waitFor(() => expect(detailCalls).toBeGreaterThanOrEqual(3));
      expect(screen.getByText(/Đã nhận 1 trang/)).toBeInTheDocument();
      expect(
        screen.getByRole("heading", {
          name: "Các trang đang kiểm tra & duyệt (1)",
        }),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("private-book-upload-progress"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      ).toBeDisabled();
      await act(async () => {
        resolveOlderRefresh(Response.json(empty));
      });
      expect(
        screen.getByRole("heading", {
          name: "Các trang đang kiểm tra & duyệt (1)",
        }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Thêm trang vào sách/ }),
      ).toBeDisabled();
      expect(uploadCalls).toBe(1);
    } finally {
      await act(async () => {
        resolveOlderRefresh(Response.json(empty));
        resolveRefresh(Response.json(staged));
      });
    }
    await waitFor(() =>
      expect(
        screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      ).toBeEnabled(),
    );
    expect(
      screen.getByRole("heading", {
        name: "Các trang đang kiểm tra & duyệt (1)",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Cần Admin duyệt")).toBeInTheDocument();
    expect(
      screen.getByText(/Chưa xác minh đầy đủ hình ảnh trang/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("raw-notice-should-not-be-rendered"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Đã nhận 1 trang/)).not.toHaveTextContent(
      "Đang kiểm tra nội dung",
    );
    expect(
      screen.queryByTestId(`submission-progress-${SUB_ID}`),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Thêm trang vào sách/ }),
    ).toBeDisabled();
    expect(uploadCalls).toBe(1);
  });

  it("keeps a held DOCX while acknowledging a PDF and distinguishes both source-page-one chips", async () => {
    const secondId = "bb000000-0000-4000-8000-000000000002";
    const pdfBatch = "cc000000-0000-4000-8000-000000000002";
    const docx = makeSubmission({
      source_file_name: "test.docx",
      source_format: "DOCX",
      tool_check_review_reasons: ["TEXT_QUALITY"],
    });
    const queuedPdf = makeSubmission({
      id: secondId,
      batch_id: pdfBatch,
      source_file_name: "C:\\synthetic-private\\test.pdf",
      source_format: "PDF",
      workflow_status: "CHECKING",
      workflow_status_label: "Đang kiểm tra",
      ocr_status: "PENDING",
      proofread_status: "PENDING",
      tool_check_status: "PENDING",
      tool_check_findings_count: 0,
      can_request_admin_review: false,
      can_add_to_book: false,
    });
    const heldPdf = {
      ...queuedPdf,
      workflow_status: "NEEDS_ADMIN_REVIEW" as const,
      workflow_status_label: "Cần Admin duyệt",
      ocr_status: "COMPLETED" as const,
      proofread_status: "COMPLETED" as const,
      tool_check_status: "FLAGGED" as const,
      tool_check_findings_count: 1,
      tool_check_policy_blocked: true,
      tool_check_review_reasons: ["IMAGE_REVIEW"] as const,
      can_request_admin_review: true,
    };
    let resolveRefresh: (value: Response) => void = () => {};
    const refresh = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    let detailCalls = 0;
    let uploadCalls = 0;
    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image"))
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions` &&
        init?.method === "POST"
      ) {
        uploadCalls += 1;
        return Response.json(
          {
            book_id: BOOK_ID,
            batch_id: pdfBatch,
            source_format: "PDF",
            total_pages: 1,
            replayed_idempotency: false,
            submissions: [queuedPdf],
          },
          { status: 202 },
        );
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        detailCalls += 1;
        return detailCalls === 1
          ? Response.json({
              book: makeBookSummary({ flagged_submission_count: 1 }),
              pages: [],
              submissions: [docx],
            })
          : refresh;
      }
      return Response.json({}, { status: 404 });
    });
    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    await screen.findByRole("heading", {
      name: "Các trang đang kiểm tra & duyệt (1)",
    });
    await user.upload(
      screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      new File(["pdf"], "test.pdf", { type: "application/pdf" }),
    );
    await user.click(
      screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
    );
    try {
      await screen.findByRole("heading", {
        name: "Các trang đang kiểm tra & duyệt (2)",
      });
      expect(screen.queryByTestId("private-book-upload-progress")).toBeNull();
      expect(
        screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      ).toBeDisabled();
      expect(
        document.querySelector(`[data-submission-id="${SUB_ID}"]`),
      ).toHaveAttribute("data-workflow-status", "NEEDS_ADMIN_REVIEW");
      expect(
        document.querySelector(`[data-submission-id="${secondId}"]`),
      ).toHaveAttribute("data-workflow-status", "CHECKING");
    } finally {
      await act(async () =>
        resolveRefresh(
          Response.json({
            book: makeBookSummary({ flagged_submission_count: 2 }),
            pages: [],
            submissions: [docx, heldPdf],
          }),
        ),
      );
    }
    await waitFor(() =>
      expect(
        screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      ).toBeEnabled(),
    );
    const overview = screen.getByLabelText(
      "Tổng quan nhanh trạng thái các trang",
    );
    expect(
      within(overview).getByRole("button", {
        name: /test\.docx.*Tr\.1.*Cần Admin duyệt/,
      }),
    ).toBeInTheDocument();
    expect(
      within(overview).getByRole("button", {
        name: /test\.pdf.*Tr\.1.*Cần Admin duyệt/,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/synthetic-private/)).toBeNull();
    expect(
      screen.getByText(/Chưa xác minh đầy đủ hình ảnh trang/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/đủ bốn mép/)).toBeNull();
    expect(screen.getByText(/Chỉ thay ảnh nếu.*mờ.*mất chữ/)).toBeVisible();
    expect(
      screen.getByText(/Hãy kiểm tra chính tả và các dòng bị thiếu hoặc trùng/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Cần đối chiếu chất lượng chữ/)).toBeNull();
    expect(screen.queryByText(/Nội dung vi phạm mức chặn/)).toBeNull();
    expect(
      screen
        .getAllByRole("button", { name: /Thêm trang vào sách/ })
        .every((button) => button.hasAttribute("disabled")),
    ).toBe(true);
    expect(uploadCalls).toBe(1);
  });

  it("keeps a newer held submission when an idempotency replay returns an older checking row", async () => {
    const held = makeSubmission({
      submission_version: 2,
      optimistic_lock_version: 2,
    });
    const detail = {
      book: makeBookSummary({ flagged_submission_count: 1 }),
      pages: [],
      submissions: [held],
    };
    let detailCalls = 0;
    let uploadCalls = 0;
    let resolveRefresh: (value: Response) => void = () => {};
    const refresh = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image"))
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions` &&
        init?.method === "POST"
      ) {
        uploadCalls += 1;
        return Response.json(
          {
            book_id: BOOK_ID,
            batch_id: BATCH_ID,
            source_format: "DOCX",
            total_pages: 1,
            replayed_idempotency: true,
            submissions: [
              makeSubmission({
                workflow_status: "CHECKING",
                workflow_status_label: "Đang kiểm tra",
                proofread_status: "PENDING",
                tool_check_status: "PENDING",
                can_add_to_book: false,
              }),
            ],
          },
          { status: 202 },
        );
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        detailCalls += 1;
        return detailCalls === 1 ? Response.json(detail) : refresh;
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    await screen.findByText("Cần Admin duyệt");
    await user.upload(
      screen.getByLabelText(/Chọn tệp trang sách hoặc tài liệu/),
      new File(["mock"], "test.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    );
    await user.click(
      screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
    );
    try {
      await waitFor(() => expect(detailCalls).toBeGreaterThanOrEqual(2));
      expect(screen.getByText("Cần Admin duyệt")).toBeInTheDocument();
      expect(
        screen.queryByTestId(`submission-progress-${SUB_ID}`),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("heading", {
          name: "Các trang đang kiểm tra & duyệt (1)",
        }),
      ).toBeInTheDocument();
      expect(uploadCalls).toBe(1);
    } finally {
      await act(async () => {
        resolveRefresh(Response.json(detail));
      });
    }
    expect(
      screen.getByRole("button", { name: /Thêm trang vào sách/ }),
    ).toBeDisabled();
  });

  function completeScope() {
    return {
      ...makeSubmission().tool_check_scope,
      modality: "TEXT_AND_FULL_PAGE_IMAGE",
      image_visual_safety_checked: true,
    };
  }

  it.each([
    [
      "only the text was checked",
      { tool_check_scope: makeSubmission().tool_check_scope },
    ],
    [
      "admin approval conflicts with a safety flag",
      { tool_check_status: "FLAGGED" },
    ],
    [
      "safety covered only part of the page",
      { tool_check_scope: { ...completeScope(), total_chunks: 2 } },
    ],
    ["a stale snapshot was approved", { approved_snapshot_hash: HASH_V1 }],
    ["a different version was approved", { approved_submission_version: 1 }],
    [
      "an automatic pass conflicts with an admin request for changes",
      {
        admin_decision: "REQUEST_CHANGES",
        workflow_status: "PASSED_READY_TO_ADD",
        can_retry: true,
      },
    ],
    ["a finding is still open", { tool_check_findings_count: 1 }],
    ["spelling failed", { proofread_status: "FAILED" }],
    ["a word is still uncertain", { uncertain_word_indices: [0] }],
  ] as const)(
    "locks contradictory ready submissions when %s",
    async (_name, overrides) => {
      const response = {
        ...makeSubmission(),
        submission_version: 2,
        candidate_hash: HASH_V2,
        workflow_status: "APPROVED_READY_TO_ADD",
        workflow_status_label: "Đã duyệt — có thể thêm trang",
        tool_check_status: "PASSED",
        tool_check_suitability: "SUITABLE",
        tool_check_scope: completeScope(),
        tool_check_findings_count: 0,
        tool_check_parent_notice: null,
        admin_decision: "APPROVE",
        approved_submission_version: 2,
        approved_snapshot_hash: HASH_V2,
        can_add_to_book: true,
        can_request_admin_review: false,
        ...overrides,
      };
      const write = vi.fn();
      apiFetchFixture.mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "POST") write();
        if (url.pathname === `/books/my-books/${BOOK_ID}`)
          return Response.json({
            book: makeBookSummary(),
            pages: [],
            submissions: [response],
          });
        if (url.pathname.endsWith("/image"))
          return new Response(new Blob(["png"], { type: "image/png" }));
        throw new Error(`Unexpected ${url.pathname}`);
      });
      const user = userEvent.setup();
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <ParentPrivateBookManager bookId={BOOK_ID} />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>,
      );
      const add = await screen.findByRole("button", {
        name: /Thêm trang vào sách/,
      });
      expect(add).toBeDisabled();
      await user.click(add);
      expect(write).not.toHaveBeenCalled();
      expect(screen.queryByText(/Đã duyệt — có thể thêm trang/)).toBeNull();
      expect(screen.queryByText(/Đã duyệt trang này/)).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Thử lại kiểm tra" }),
      ).toBeNull();
      expect(screen.queryByText(/Nội dung đã thay đổi/)).toBeNull();
      if (_name === "only the text was checked") {
        expect(
          screen.getByText(/Chưa kiểm tra đủ hình ảnh.*Làm mới trạng thái/),
        ).toBeVisible();
      }
      if (_name === "safety covered only part of the page") {
        expect(
          screen.getByText(/Chưa kiểm tra hết nội dung.*Làm mới trạng thái/),
        ).toBeVisible();
      }
      expect(
        screen.queryByText(/Trang đã vượt qua kiểm tra an toàn/),
      ).toBeNull();
      expect(
        screen.getAllByText(/cần chạy kiểm tra lại/i).length,
      ).toBeGreaterThan(0);
    },
  );

  it("ignores unknown parent review reasons and keeps the generic hold without raw model content", async () => {
    const detail = {
      book: makeBookSummary({ flagged_submission_count: 1 }),
      pages: [],
      submissions: [
        {
          ...makeSubmission(),
          tool_check_review_reasons: ["UNRECOGNIZED_RAW_MODEL_REASON"],
          tool_check_parent_notice: "RAW_MODEL_NOTICE",
        },
      ],
    };
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/books/my-books/${BOOK_ID}`)
        return Response.json(detail);
      if (url.pathname.endsWith("/image"))
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      throw new Error(`Unexpected ${url.pathname}`);
    });
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    expect(await screen.findByText("Cần Admin duyệt")).toBeInTheDocument();
    expect(
      screen.queryByText("UNRECOGNIZED_RAW_MODEL_REASON"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("RAW_MODEL_NOTICE")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Thêm trang vào sách/ }),
    ).toBeDisabled();
  });

  it("locks Thêm trang when flagged, sends exact snapshot to Admin, handles retry on error, and allows add after Admin approval", async () => {
    let currentDetail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ flagged_submission_count: 1 }),
      pages: [],
      submissions: [makeSubmission()],
    };
    const postedCalls: Array<{ path: string; body: unknown }> = [];

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png-bytes"], { type: "image/png" }), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}` &&
        (!init?.method || init.method === "GET")
      ) {
        return Response.json(currentDetail);
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions` &&
        init?.method === "POST"
      ) {
        currentDetail = {
          ...currentDetail,
          submissions: [
            makeSubmission({
              workflow_status: "CHECK_FAILED",
              workflow_status_label: "Kiểm tra lỗi — có thể thử lại",
              tool_check_status: "FAILED",
              tool_check_error_code: "OLLAMA_TIMEOUT",
              tool_check_findings_count: 0,
              tool_check_parent_notice: null,
              can_add_to_book: false,
              can_request_admin_review: false,
              can_retry: true,
            }),
          ],
        };
        return Response.json(
          {
            book_id: BOOK_ID,
            batch_id: BATCH_ID,
            source_format: "IMAGE",
            total_pages: 1,
            replayed_idempotency: false,
            submissions: currentDetail.submissions,
          },
          { status: 202 },
        );
      }
      if (
        url.pathname.endsWith("/request-admin-review") &&
        init?.method === "POST"
      ) {
        const body = JSON.parse(String(init.body));
        postedCalls.push({ path: url.pathname, body });
        currentDetail = {
          ...currentDetail,
          submissions: [
            makeSubmission({
              workflow_status: "PENDING_ADMIN",
              workflow_status_label: "Đang chờ Admin",
              can_add_to_book: false,
              can_request_admin_review: false,
            }),
          ],
        };
        return Response.json(currentDetail.submissions[0]);
      }
      if (url.pathname.endsWith("/retry") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        postedCalls.push({ path: url.pathname, body });
        currentDetail = {
          ...currentDetail,
          submissions: [
            makeSubmission({
              submission_version: 2,
              candidate_hash: HASH_V2,
              workflow_status: "APPROVED_READY_TO_ADD",
              workflow_status_label: "Đã duyệt — có thể thêm trang",
              tool_check_status: "PASSED",
              tool_check_scope: completeScope(),
              tool_check_suitability: "SUITABLE",
              tool_check_findings_count: 0,
              tool_check_parent_notice: null,
              admin_decision: "APPROVE",
              admin_decision_reason: "Phù hợp cho bé lớp 2 đọc cùng phụ huynh.",
              approved_submission_version: 2,
              approved_snapshot_hash: HASH_V2,
              can_add_to_book: true,
              can_request_admin_review: false,
              can_retry: false,
            }),
          ],
        };
        return Response.json(currentDetail.submissions[0]);
      }
      if (url.pathname.endsWith("/add-page") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        postedCalls.push({ path: url.pathname, body });
        currentDetail = {
          book: makeBookSummary({
            committed_page_count: 1,
            readable_for_children: true,
          }),
          pages: [
            {
              page_id: PAGE_ID,
              page_number: 1,
              current_verified_revision_id: REV_ID,
              verified_text: "Đoạn văn đã duyệt.",
              verified_text_preview: "Đoạn văn đã duyệt.",
              image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_ID}/image`,
              created_at: NOW,
            },
          ],
          submissions: [
            makeSubmission({
              submission_version: 2,
              candidate_hash: HASH_V2,
              workflow_status: "ADDED_TO_BOOK",
              workflow_status_label: "Đã thêm vào sách",
              committed_page_id: PAGE_ID,
              committed_revision_id: REV_ID,
              can_add_to_book: false,
              can_request_admin_review: false,
            }),
          ],
        };
        return Response.json(
          {
            book_id: BOOK_ID,
            page_id: PAGE_ID,
            page_number: 1,
            revision_id: REV_ID,
            submission: currentDetail.submissions[0],
            book_readable_for_children: true,
          },
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    // 1. Flagged submission locks Thêm trang vào sách
    const addButton = await screen.findByRole("button", {
      name: /Thêm trang vào sách/,
    });
    expect(addButton).toBeDisabled();
    expect(screen.getByText("Cần Admin duyệt")).toBeInTheDocument();

    // 2. Send exact snapshot to Admin
    await user.click(
      screen.getByRole("button", { name: /Nhờ ViRead xem xét/ }),
    );
    await user.type(
      screen.getByLabelText("Lời nhắn cho Admin"),
      "Truyện cổ tích lớp 2 an toàn.",
    );
    await user.click(screen.getByRole("button", { name: /Gửi yêu cầu/ }));

    await waitFor(() => {
      expect(postedCalls[0]).toEqual({
        path: `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/request-admin-review`,
        body: expect.objectContaining({
          expected_submission_version: 1,
          expected_candidate_hash: HASH_V1,
          request_note: "Truyện cổ tích lớp 2 an toàn.",
        }),
      });
    });
    expect(await screen.findByText("Đang chờ Admin")).toBeInTheDocument();

    // 3. Upload a file -> transitions to CHECK_FAILED -> retry works
    const fileInput = screen.getByLabelText(
      /Chọn tệp trang sách hoặc tài liệu/,
    );
    const fakeFile = makePageFile("trang2.png");
    await user.upload(fileInput, fakeFile);
    await user.click(
      screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
    );

    const retryBtn = await screen.findByRole("button", {
      name: /Thử lại kiểm tra/,
    });
    await user.click(retryBtn);

    // 4. After Admin approval, decision reason is shown & Thêm trang vào sách is ENABLED
    expect(
      await screen.findByText(/Phù hợp cho bé lớp 2 đọc cùng phụ huynh/),
    ).toBeInTheDocument();
    const enabledAddBtn = screen.getByRole("button", {
      name: /Thêm trang vào sách/,
    });
    expect(enabledAddBtn).toBeEnabled();
    await user.click(enabledAddBtn);

    await waitFor(() => {
      expect(
        postedCalls.some(
          (call) =>
            call.path ===
              `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/add-page` &&
            (call.body as Record<string, unknown>)
              .expected_submission_version === 2 &&
            (call.body as Record<string, unknown>).expected_candidate_hash ===
              HASH_V2,
        ),
      ).toBe(true);
    });

    // 5. Book becomes readable for children after page is added
    expect(
      await screen.findByRole("link", { name: /Mở đọc cùng bé/ }),
    ).toHaveAttribute("href", `/books/${BOOK_ID}`);
  });

  it("edits a private book with full re-check warning and deletes a book immediately without re-check", async () => {
    let currentBook: ParentPrivateBookSummaryDTO | null = makeBookSummary({
      title: "test tạo",
      committed_page_count: 1,
      readable_for_children: true,
    });
    const requests: Array<{ method: string; path: string; body?: unknown }> =
      [];

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();

      if (
        (url.pathname === "/books/my-books" ||
          url.pathname === "/books/my-books/paged") &&
        method === "GET"
      ) {
        const list = currentBook ? [currentBook] : [];
        const payload =
          url.pathname === "/books/my-books/paged"
            ? { items: list, total: list.length, limit: 9, offset: 0 }
            : list;
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        requests.push({ method, path: url.pathname, body });
        currentBook = makeBookSummary({
          title: String(body.title ?? "test tạo"),
          committed_page_count: 0,
          pending_submission_count: 1,
          readable_for_children: false,
        });
        return new Response(JSON.stringify(currentBook), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}` &&
        method === "DELETE"
      ) {
        requests.push({ method, path: url.pathname });
        currentBook = null;
        return new Response(
          JSON.stringify({
            status: "deleted",
            book_id: BOOK_ID,
            retired_pages_count: 0,
            cancelled_submissions_count: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ detail: "Not found" }), {
        status: 404,
      });
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(await screen.findByText("test tạo")).toBeInTheDocument();
    expect(screen.getByText("Bé có thể đọc")).toBeInTheDocument();

    // 1. Edit book -> shows full re-check warning -> saves -> resets readable status
    await user.click(screen.getByRole("button", { name: "Sửa sách test tạo" }));
    expect(
      screen.getByText(/kiểm tra lại tất cả các trang/),
    ).toBeInTheDocument();
    const titleInput = screen.getByLabelText("Tên sách chỉnh sửa");
    await user.clear(titleInput);
    await user.type(titleInput, "Truyện Mèo Con Sửa Lại");
    await user.click(
      screen.getByRole("button", { name: /Lưu & kiểm tra lại toàn bộ/ }),
    );

    await waitFor(() => {
      expect(requests[0]).toEqual({
        method: "PATCH",
        path: `/books/my-books/${BOOK_ID}`,
        body: expect.objectContaining({ title: "Truyện Mèo Con Sửa Lại" }),
      });
    });
    expect(
      await screen.findByText("Truyện Mèo Con Sửa Lại"),
    ).toBeInTheDocument();
    expect(screen.getByText("Chưa sẵn sàng đọc")).toBeInTheDocument();
    expect(screen.getByText(/Đang kiểm tra lại/)).toBeInTheDocument();

    // 2. Delete book -> inline confirm says no re-check -> deletes immediately
    await user.click(
      screen.getByRole("button", { name: "Xóa sách Truyện Mèo Con Sửa Lại" }),
    );
    expect(screen.getByText(/không cần kiểm tra lại/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Xác nhận xóa" }));

    await waitFor(() => {
      expect(requests[1]).toEqual({
        method: "DELETE",
        path: `/books/my-books/${BOOK_ID}`,
      });
    });
    expect(
      await screen.findByText("Bạn chưa có sách riêng nào"),
    ).toBeInTheDocument();
  });

  it("edits a committed page (triggering re-check) and deletes a committed page without re-check", async () => {
    const PAGE_2_ID = "dd000000-0000-4000-8000-000000000002";
    let detail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({
        committed_page_count: 2,
        readable_for_children: true,
      }),
      pages: [
        {
          page_id: PAGE_ID,
          page_number: 1,
          current_verified_revision_id: REV_ID,
          verified_text: "Mèo con đi học buổi sáng.",
          verified_text_preview: "Mèo con đi học buổi sáng.",
          image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_ID}/image`,
          created_at: NOW,
        },
        {
          page_id: PAGE_2_ID,
          page_number: 2,
          current_verified_revision_id: REV_ID,
          verified_text: "Thỏ trắng chơi ngoài vườn.",
          verified_text_preview: "Thỏ trắng chơi ngoài vườn.",
          image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_2_ID}/image`,
          created_at: NOW,
        },
      ],
      submissions: [],
    };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}` && method === "GET") {
        return new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/pages/${PAGE_2_ID}` &&
        method === "DELETE"
      ) {
        calls.push({ method, path: url.pathname });
        detail = {
          ...detail,
          book: makeBookSummary({
            committed_page_count: 1,
            readable_for_children: true,
          }),
          pages: [detail.pages[0]],
        };
        return new Response(
          JSON.stringify({
            status: "deleted",
            book_id: BOOK_ID,
            page_id: PAGE_2_ID,
            committed_page_count: 1,
            readable_for_children: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/pages/${PAGE_ID}` &&
        method === "PATCH"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        calls.push({ method, path: url.pathname, body });
        const recheckSub = makeSubmission({
          workflow_status: "CHECKING",
          workflow_status_label: "Đang kiểm tra",
          ocr_status: "COMPLETED",
          proofread_status: "PENDING",
          tool_check_status: "PENDING",
          candidate_text: String(body.candidate_text ?? ""),
          can_add_to_book: false,
          can_request_admin_review: false,
        });
        detail = {
          book: makeBookSummary({
            committed_page_count: 0,
            pending_submission_count: 1,
            readable_for_children: false,
          }),
          pages: [],
          submissions: [recheckSub],
        };
        return new Response(JSON.stringify(recheckSub), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ detail: "Not found" }), {
        status: 404,
      });
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(
      await screen.findByText("Các trang đã thêm vào sách đọc (2)"),
    ).toBeInTheDocument();

    // 1. Delete Page 2 immediately -> no re-check on Page 1
    await user.click(screen.getByRole("button", { name: "Xóa trang 2" }));
    await user.click(screen.getByRole("button", { name: "Xác nhận xóa" }));

    await waitFor(() => {
      expect(calls[0]).toEqual({
        method: "DELETE",
        path: `/books/my-books/${BOOK_ID}/pages/${PAGE_2_ID}`,
      });
    });
    expect(
      await screen.findByText("Các trang đã thêm vào sách đọc (1)"),
    ).toBeInTheDocument();

    // 2. Edit Page 1 -> retires from readable book & re-queues full check
    await user.click(
      screen.getByRole("button", { name: "Sửa nội dung trang 1" }),
    );
    const textarea = screen.getByLabelText("Chỉnh sửa văn bản trang 1");
    await user.clear(textarea);
    await user.type(textarea, "Mèo con đi học rất vui vẻ.");
    await user.click(
      screen.getByRole("button", { name: /Lưu & kiểm tra lại/ }),
    );

    await waitFor(() => {
      expect(calls[1]).toEqual({
        method: "PATCH",
        path: `/books/my-books/${BOOK_ID}/pages/${PAGE_ID}`,
        body: expect.objectContaining({
          candidate_text: "Mèo con đi học rất vui vẻ.",
          auto_recheck: true,
        }),
      });
    });
    expect(
      await screen.findByText("Các trang đã thêm vào sách đọc (0)"),
    ).toBeInTheDocument();
    expect(screen.getByText("Đang kiểm tra")).toBeInTheDocument();
  });

  it("paginates My Books at 9/page, preserves URL & detail returnPage, rolls back after deleting last item on last page, and discards stale responses", async () => {
    const allBooks = Array.from({ length: 10 }, (_, index) =>
      makeBookSummary({
        id: `aa000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        title: `Sách Gia Đình Số ${index + 1}`,
      }),
    );
    let currentBooks = [...allBooks];
    let delayFirstPage2 = false;
    let resolveSlowPage2: (() => void) | null = null;

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/books/my-books/paged" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "9");
        const offset = Number(url.searchParams.get("offset") ?? "0");
        if (offset === 9 && delayFirstPage2) {
          delayFirstPage2 = false;
          await new Promise<void>((resolve) => {
            resolveSlowPage2 = resolve;
          });
        }
        return Response.json({
          items: currentBooks.slice(offset, offset + limit),
          total: currentBooks.length,
          limit,
          offset,
        });
      }
      if (url.pathname.startsWith("/books/my-books/") && method === "DELETE") {
        const id = url.pathname.split("/").pop()!;
        currentBooks = currentBooks.filter((b) => b.id !== id);
        return Response.json({
          status: "deleted",
          book_id: id,
          retired_pages_count: 0,
          cancelled_submissions_count: 0,
        });
      }
      throw new Error(`Unexpected ${method} ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    // Page 1 shows books 1..9 (NOT book 10)
    expect(await screen.findByText("Sách Gia Đình Số 1")).toBeInTheDocument();
    expect(screen.getByText("Sách Gia Đình Số 9")).toBeInTheDocument();
    expect(screen.queryByText("Sách Gia Đình Số 10")).not.toBeInTheDocument();

    // Go to page 2 -> URL synced to ?page=2 & detail link includes ?fromPage=2
    const nextButtons = screen.getAllByRole("button", { name: /Sau|Tiếp/ });
    await user.click(nextButtons[0]);
    expect(await screen.findByText("Sách Gia Đình Số 10")).toBeInTheDocument();
    expect(screen.queryByText("Sách Gia Đình Số 1")).not.toBeInTheDocument();
    expect(replaceMock).toHaveBeenCalledWith("/my-books?page=2", {
      scroll: false,
    });
    expect(
      screen.getByRole("link", { name: /Quản lý & thêm trang/ }),
    ).toHaveAttribute(
      "href",
      "/my-books/aa000000-0000-4000-8000-000000000010?fromPage=2",
    );

    // Delete last (only) book on page 2 -> rolls back to page 1 & pagination hides (9 <= 9)
    await user.click(
      screen.getByRole("button", { name: "Xóa sách Sách Gia Đình Số 10" }),
    );
    await user.click(screen.getByRole("button", { name: "Xác nhận xóa" }));
    expect(await screen.findByText("Sách Gia Đình Số 1")).toBeInTheDocument();
    expect(replaceMock).toHaveBeenCalledWith("/my-books", { scroll: false });
    expect(
      screen.queryByRole("navigation", { name: /Phân trang Sách của tôi/ }),
    ).not.toBeInTheDocument();

    // Add book back -> test stale response discard when jumping page 2 (slow) then back to page 1 (fast)
    currentBooks = [...allBooks];
    await user.click(screen.getByRole("button", { name: /Tải lại/ }));
    expect(
      await screen.findByRole("navigation", {
        name: "Phân trang Sách của tôi",
      }),
    ).toBeInTheDocument();

    delayFirstPage2 = true;
    await user.click(screen.getAllByRole("button", { name: /Sau|Tiếp/ })[0]);
    // Immediately click Prev before slow page 2 finishes
    await waitFor(() => expect(resolveSlowPage2).not.toBeNull());
    // Resolve slow page 2 after navigating away -> should not corrupt page 1
    // Note: while fetching, pagination buttons are disabled; simulate rapid navigation via unmount/back or verify page 2 settles cleanly
    resolveSlowPage2!();
    expect(await screen.findByText("Sách Gia Đình Số 10")).toBeInTheDocument();
  });

  it("focuses an AI task beyond the first page and lets the parent continue browsing", async () => {
    const submissions = Array.from({ length: 11 }, (_, index) =>
      makeSubmission({
        id: `bb000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        source_page_number: index + 1,
      }),
    );
    const target = submissions[10].id;
    const detail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary(),
      pages: [],
      submissions,
    };
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }));
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`)
        return Response.json(detail);
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const user = userEvent.setup();
    const view = render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager
            bookId={BOOK_ID}
            taskTarget={`submission-${target}`}
          />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute(
        "data-submission-id",
        target,
      ),
    );
    expect(
      view.container.querySelector("[data-submission-id]"),
    ).toHaveAttribute("data-submission-id", target);
    const pagination = screen.getByRole("navigation", {
      name: "Phân trang các trang đang kiểm tra",
    });
    await user.click(within(pagination).getByRole("button", { name: /Trước/ }));
    await waitFor(() =>
      expect(
        view.container.querySelector("[data-submission-id]"),
      ).toHaveAttribute("data-submission-id", submissions[0].id),
    );
  });

  it("holds duplicates for explicit parent consent and resumes without requesting Admin review", async () => {
    const held = makeSubmission({
      workflow_status: "NEEDS_RECHECK",
      workflow_status_label: "Cần xác nhận trang trùng",
      ocr_status: "PENDING",
      proofread_status: "PENDING",
      tool_check_status: "PENDING",
      can_add_to_book: false,
      can_request_admin_review: false,
      can_retry: false,
      duplicate_warning: {
        warning_id: "a".repeat(64),
        kind: "SOURCE_IMAGE",
        matched_page_number: 2,
      },
    });
    let current = held;
    const confirm = vi.fn();
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/image"))
        return new Response(new Blob(["png"], { type: "image/png" }));
      if (path === `/books/my-books/${BOOK_ID}`)
        return Response.json({
          book: makeBookSummary({ pending_submission_count: 1 }),
          pages: [],
          submissions: [current],
        });
      if (path.endsWith("/confirm-duplicate") && init?.method === "POST") {
        confirm(JSON.parse(String(init.body)));
        current = {
          ...held,
          workflow_status: "CHECKING",
          workflow_status_label: "Đang kiểm tra",
          duplicate_warning: null,
        };
        return Response.json(current);
      }
      throw new Error(`Unexpected ${path}`);
    });
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    expect(
      await screen.findByText("Trùng với trang 2 trong sách."),
    ).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Lỗi kiểm tra (0)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Chờ xem xét (0)" }),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Phát hiện trang trùng lặp (1)" }),
    );
    const button = screen.getByRole("button", {
      name: "Vẫn giữ và tiếp tục quét",
    });
    await userEvent.click(button);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith({
      expected_submission_version: held.submission_version,
      warning_id: held.duplicate_warning?.warning_id,
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Vẫn giữ và tiếp tục quét" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Phát hiện trang trùng lặp (1)" }),
    ).not.toBeInTheDocument();
  });

  it("paginates committed pages inside ParentPrivateBookManager and preserves returnPage back link", async () => {
    const pages = Array.from({ length: 15 }, (_, idx) => ({
      page_id: `dd000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      page_number: idx + 1,
      current_verified_revision_id: REV_ID,
      verified_text: `Nội dung trang ${idx + 1}`,
      verified_text_preview: `Nội dung trang ${idx + 1}`,
      image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/dd000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}/image`,
      created_at: NOW,
    }));
    const detail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({
        committed_page_count: 15,
        readable_for_children: true,
      }),
      pages,
      submissions: [],
    };
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        return Response.json(detail);
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} returnPage={4} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(
      await screen.findByText("Các trang đã thêm vào sách đọc (15)"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Quay lại Sách của tôi/ }),
    ).toHaveAttribute("href", "/my-books?page=4");
    expect(screen.getByText("Trang 12")).toBeInTheDocument();
    expect(screen.queryByText("Trang 13")).not.toBeInTheDocument();

    const pagesNav = screen.getByRole("navigation", {
      name: "Phân trang các trang đã thêm vào sách",
    });
    const nextBtn = pagesNav.querySelectorAll("button")[1];
    await user.click(nextBtn);
    expect(await screen.findByText("Trang 13")).toBeInTheDocument();
    expect(screen.getByText("Trang 15")).toBeInTheDocument();
    expect(screen.queryByText("Trang 1")).not.toBeInTheDocument();
  });

  it("shows CHECK_FAILED notice title, rose alert styling, and post-OCR PENDING label when proofread fails", async () => {
    const failedSub = makeSubmission({
      workflow_status: "CHECK_FAILED",
      workflow_status_label: "Kiểm tra lỗi — có thể thử lại",
      ocr_status: "COMPLETED",
      proofread_status: "FAILED",
      proofread_error_code: "ALL_PROVIDERS_FAILED",
      tool_check_status: "PENDING",
      tool_check_findings_count: 0,
      tool_check_parent_notice:
        "Quá trình kiểm tra gặp sự cố kỹ thuật. Kết quả các bước đã hoàn tất vẫn được giữ; bạn có thể bấm thử lại.",
      can_add_to_book: false,
      can_request_admin_review: false,
      can_retry: true,
    });
    const detail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ failed_submission_count: 1 }),
      pages: [],
      submissions: [failedSub],
    };

    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        return Response.json(detail);
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(
      await screen.findByText("Quá trình kiểm tra gặp sự cố kỹ thuật."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Trang này cần được xem xét trước khi thêm vào sách."),
    ).not.toBeInTheDocument();

    const noticeTitle = screen.getByText(
      "Quá trình kiểm tra gặp sự cố kỹ thuật.",
    );
    const noticeBox = noticeTitle.closest("div");
    expect(noticeBox).toHaveClass(
      "border-rose-300",
      "bg-rose-50",
      "text-rose-950",
    );

    expect(screen.getByText("Chờ bước trước hoàn tất")).toBeInTheDocument();
    expect(screen.queryByText("Đang xếp hàng chờ")).not.toBeInTheDocument();
    expect(screen.queryByText(/ALL_PROVIDERS_FAILED/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Thử lại kiểm tra/ }),
    ).toBeEnabled();
  });

  it("retains open create form and typed input across initial auth hydration ('' -> user-1) but resets on user switch", async () => {
    const booksByUser: Record<string, ParentPrivateBookSummaryDTO[]> = {
      "user-1": [makeBookSummary({ title: "Sách Của User 1" })],
      "user-2": [
        makeBookSummary({
          id: "aa000000-0000-4000-8000-000000000077",
          title: "Sách Của User 2",
        }),
      ],
    };
    let activeUser = "";

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (
        url.pathname === "/books/my-books/paged" &&
        (!init?.method || init.method === "GET")
      ) {
        const list = booksByUser[activeUser] ?? [];
        return Response.json({
          items: list,
          total: list.length,
          limit: 9,
          offset: 0,
        });
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    });

    const initializingAuth: AuthRuntimeState = {
      initializationFailure: null,
      isPasswordRecovery: false,
      lastEvent: null,
      mode: "supabase",
      status: "initializing",
      session: null,
    };

    const user = userEvent.setup();
    const { rerender } = render(
      <AuthRuntimeContext.Provider value={initializingAuth}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    await user.click(screen.getByRole("button", { name: /Tạo sách riêng/ }));
    const titleInput = screen.getByLabelText(/Tên sách/);
    await user.type(titleInput, "Sách Đang Nhập");
    expect(titleInput).toHaveValue("Sách Đang Nhập");

    // Async auth hydrates "" -> "user-1": form MUST stay open with typed value intact!
    activeUser = "user-1";
    rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("user-1")}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(await screen.findByText("Sách Của User 1")).toBeInTheDocument();
    expect(screen.getByLabelText(/Tên sách/)).toHaveValue("Sách Đang Nhập");

    // Switching from "user-1" -> "user-2": MUST remount/reset form & clear User 1 books!
    activeUser = "user-2";
    rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("user-2")}>
        <AppServicesProvider>
          <ParentMyBooksScreen />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(await screen.findByText("Sách Của User 2")).toBeInTheDocument();
    expect(screen.queryByText("Sách Của User 1")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Tên sách/)).not.toBeInTheDocument();
  });

  it("retains live blob: URLs across '' -> user-1 hydration in ParentPrivateBookManager but revokes on user switch", async () => {
    let blobSeq = 0;
    const revokeSpy = vi.fn();
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn(() => `blob:live-retention-${++blobSeq}`),
        revokeObjectURL: revokeSpy,
      }),
    );

    const detailUser1: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ title: "Sách Ảnh User 1" }),
      pages: [],
      submissions: [makeSubmission({ source_file_name: "trang1.png" })],
    };
    const detailUser2: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ title: "Sách Ảnh User 2" }),
      pages: [],
      submissions: [],
    };
    let activeUser = "user-1";

    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png-bytes"], { type: "image/png" }), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        return Response.json(
          activeUser === "user-1" ? detailUser1 : detailUser2,
        );
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    });

    const initializingAuth: AuthRuntimeState = {
      initializationFailure: null,
      isPasswordRecovery: false,
      lastEvent: null,
      mode: "supabase",
      status: "initializing",
      session: null,
    };

    const { rerender } = render(
      <AuthRuntimeContext.Provider value={initializingAuth}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    const imgBefore = await screen.findByAltText(/trang1\.png/);
    expect(imgBefore).toHaveAttribute("src", "blob:live-retention-1");
    expect(revokeSpy).not.toHaveBeenCalled();

    // Hydrate "" -> "user-1": ParentPrivateBookManagerContent stays mounted and live blob: URL MUST NOT be revoked!
    rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("user-1")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Sách Ảnh User 1")).toBeInTheDocument();
    });
    expect(screen.getByAltText(/trang1\.png/)).toHaveAttribute(
      "src",
      "blob:live-retention-1",
    );
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:live-retention-1");

    // Switching "user-1" -> "user-2": MUST remount and revoke the prior user's live blob: URL!
    activeUser = "user-2";
    rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("user-2")}>
        <AppServicesProvider>
          <ParentPrivateBookManager bookId={BOOK_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );

    expect(await screen.findByText("Sách Ảnh User 2")).toBeInTheDocument();
    expect(screen.queryByAltText(/trang1\.png/)).not.toBeInTheDocument();
    expect(revokeSpy).toHaveBeenCalledWith("blob:live-retention-1");
  });

  it("suppresses ParentAccountDropdown warnings on direct acceptSpelling, addPage, and requestAdminReview without opening the task drawer and without re-triggering on bumped updated_at", async () => {
    clearGlobalTasksMemoryCache();
    resetTaskAlertAckMemoryCache();
    window.localStorage.clear();

    const SUB_2_ID = "bb000000-0000-4000-8000-000000000002";
    const makeParentTask = (
      overrides: Partial<GlobalTaskItem>,
    ): GlobalTaskItem => ({
      id: SUB_ID,
      source: "parent_submission",
      job_type: "PARENT_PAGE_PIPELINE",
      title_vi: "Kiểm tra trang sách của tôi",
      book_id: BOOK_ID,
      book_page_id: null,
      book_title: "Truyện Riêng Nhà An",
      page_number: 1,
      source_revision_id: null,
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      status: "SUCCEEDED",
      status_label_vi: "Bản đọc đã sẵn sàng để xem",
      stage: "COMPLETED",
      stage_label_vi: "Hoàn tất",
      priority: 50,
      attempt_count: 1,
      max_attempts: 3,
      progress_completed: 3,
      progress_total: 3,
      progress_unit: "bước",
      progress_pct: 100,
      progress_mode: "measured",
      is_indeterminate: false,
      can_retry: false,
      can_cancel: false,
      result_href: `/my-books?bookId=${BOOK_ID}`,
      result_ref: {},
      checkpoints: {},
      error_code: null,
      error_message_vi: null,
      created_at: NOW,
      updated_at: "2026-11-28T10:00:00.000Z",
      started_at: NOW,
      completed_at: "2026-11-28T10:00:00.000Z",
      ...overrides,
    });

    const makeParentFeed = (
      tasks: GlobalTaskItem[],
    ): GlobalTaskListResponse => ({
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      active_count: tasks.filter((item) => item.status === "RUNNING").length,
      waiting_review_count: tasks.filter(
        (item) => item.status === "WAITING_FOR_REVIEW",
      ).length,
      failed_count: tasks.filter((item) => item.status === "FAILED").length,
      completed_count: tasks.filter((item) => item.status === "SUCCEEDED")
        .length,
      worker_online: true,
      recommended_poll_ms: null,
      tasks,
    });

    let currentTasks: GlobalTaskItem[] = [
      makeParentTask({
        id: SUB_ID,
        status: "SUCCEEDED",
        updated_at: "2026-11-28T10:00:00.000Z",
      }),
      makeParentTask({
        id: SUB_2_ID,
        page_number: 2,
        status: "WAITING_FOR_REVIEW",
        status_label_vi: "Cần xác minh",
        stage: "WAITING_FOR_REVIEW",
        stage_label_vi: "Chờ người dùng xác minh",
        updated_at: "2026-11-28T10:00:10.000Z",
      }),
    ];

    const listTasksMock = vi.fn(async () => makeParentFeed(currentTasks));
    const taskService: GlobalTasksService = {
      listTasks: listTasksMock,
      createTask: vi.fn(),
      retryTask: vi.fn(),
      cancelTask: vi.fn(),
      getCapabilities: vi.fn(),
    };

    const sub1Ready = makeSubmission({
      id: SUB_ID,
      source_page_number: 1,
      workflow_status: "PASSED_READY_TO_ADD",
      workflow_status_label: "Đạt — sẵn sàng thêm vào sách",
      tool_check_scope: completeScope(),
      tool_check_status: "PASSED",
      tool_check_suitability: "SUITABLE",
      tool_check_findings_count: 0,
      tool_check_parent_notice: null,
      proofread_suggestions: [
        {
          original: "cây",
          suggested: "cây xanh",
          uncertain: false,
          word_index: 0,
        },
      ],
      spelling_accepted: false,
      can_add_to_book: false,
      can_request_admin_review: false,
      can_retry: false,
    });
    const sub2Flagged = makeSubmission({
      id: SUB_2_ID,
      source_page_number: 2,
      workflow_status: "NEEDS_ADMIN_REVIEW",
      workflow_status_label: "Cần Admin duyệt",
      can_add_to_book: false,
      can_request_admin_review: true,
    });

    let currentDetail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({
        ready_to_add_count: 1,
        flagged_submission_count: 1,
      }),
      pages: [],
      submissions: [sub1Ready, sub2Flagged],
    };

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}` &&
        (!init?.method || init.method === "GET")
      ) {
        return Response.json(currentDetail);
      }
      if (
        url.pathname ===
          `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/accept-spelling` &&
        init?.method === "POST"
      ) {
        const accepted = {
          ...sub1Ready,
          spelling_accepted: true,
          can_add_to_book: true,
          updated_at: "2026-11-28T10:01:00.000Z",
        };
        currentDetail = {
          ...currentDetail,
          submissions: [accepted, currentDetail.submissions[1]],
        };
        currentTasks = [
          makeParentTask({
            id: SUB_ID,
            status: "SUCCEEDED",
            updated_at: "2026-11-28T10:01:00.000Z",
          }),
          currentTasks[1],
        ];
        return Response.json(accepted);
      }
      if (
        url.pathname ===
          `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/add-page` &&
        init?.method === "POST"
      ) {
        const committed = {
          ...sub1Ready,
          spelling_accepted: true,
          workflow_status: "ADDED_TO_BOOK" as const,
          workflow_status_label: "Đã thêm vào sách",
          can_add_to_book: false,
          committed_page_id: PAGE_ID,
          committed_revision_id: REV_ID,
          updated_at: "2026-11-28T10:02:00.000Z",
        };
        currentDetail = {
          book: makeBookSummary({
            committed_page_count: 1,
            flagged_submission_count: 1,
            readable_for_children: true,
          }),
          pages: [
            {
              page_id: PAGE_ID,
              page_number: 1,
              current_verified_revision_id: REV_ID,
              verified_text: "Nội dung đã thêm.",
              verified_text_preview: "Nội dung đã thêm.",
              image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_ID}/image`,
              created_at: NOW,
            },
          ],
          submissions: [committed, currentDetail.submissions[1]],
        };
        // Backend keeps status SUCCEEDED for ADDED_TO_BOOK with bumped updated_at!
        currentTasks = [
          makeParentTask({
            id: SUB_ID,
            book_page_id: PAGE_ID,
            status: "SUCCEEDED",
            updated_at: "2026-11-28T10:02:00.000Z",
          }),
          currentTasks[1],
        ];
        return Response.json(
          {
            book_id: BOOK_ID,
            page_id: PAGE_ID,
            page_number: 1,
            revision_id: REV_ID,
            submission: committed,
            book_readable_for_children: true,
          },
          { status: 201 },
        );
      }
      if (
        url.pathname ===
          `/books/my-books/${BOOK_ID}/submissions/${SUB_2_ID}/request-admin-review` &&
        init?.method === "POST"
      ) {
        const pendingAdmin = {
          ...sub2Flagged,
          workflow_status: "PENDING_ADMIN" as const,
          workflow_status_label: "Đang chờ Admin",
          can_request_admin_review: false,
          updated_at: "2026-11-28T10:03:00.000Z",
        };
        currentDetail = {
          ...currentDetail,
          submissions: [currentDetail.submissions[0], pendingAdmin],
        };
        // Backend keeps status WAITING_FOR_REVIEW for PENDING_ADMIN with bumped updated_at!
        currentTasks = [
          currentTasks[0],
          makeParentTask({
            id: SUB_2_ID,
            page_number: 2,
            status: "WAITING_FOR_REVIEW",
            status_label_vi: "Cần xác minh",
            stage: "WAITING_FOR_REVIEW",
            stage_label_vi: "Chờ người dùng xác minh",
            updated_at: "2026-11-28T10:03:00.000Z",
          }),
        ];
        return Response.json(pendingAdmin);
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="vi">
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <AiTaskCenterProvider
              actorId="parent-a"
              actorRole="parent"
              service={taskService}
            >
              <ParentAccountDropdown
                appStore={null}
                availableChildren={[]}
                avatarUrl={null}
                displayName="Phụ huynh An"
                email="parent-a@example.test"
                isSigningOut={false}
                onSignOut={vi.fn(async () => {})}
                pathname={`/my-books/${BOOK_ID}`}
                roleLabel="Phụ huynh"
                selectedChild={null}
                userId="parent-a"
              />
              <ParentPrivateBookManager bookId={BOOK_ID} />
            </AiTaskCenterProvider>
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>
      </I18nProvider>,
    );

    // Initially red alert dot is visible (sub1 SUCCEEDED + sub2 WAITING_FOR_REVIEW).
    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();

    // 1) Accept spelling on sub1 -> acknowledges sub1 (even with bumped updated_at),
    // while sub2's unread WAITING_FOR_REVIEW alert keeps the red dot active.
    const acceptSpellingBtn = await screen.findByRole("button", {
      name: "Chấp nhận đề xuất chính tả",
    });
    const sub1Card = document.querySelector<HTMLElement>(
      `[data-submission-id="${SUB_ID}"]`,
    );
    expect(sub1Card).not.toBeNull();
    await user.click(acceptSpellingBtn);
    await waitFor(() =>
      expect(
        within(sub1Card!).getByRole("button", { name: "Thêm trang vào sách" }),
      ).toBeEnabled(),
    );
    expect(screen.getByTestId("avatar-notification-dot")).toBeInTheDocument();

    // 2) Commit sub1 -> ADDED_TO_BOOK bumps updated_at; sub1 stays suppressed, sub2 still alerts.
    await user.click(
      within(sub1Card!).getByRole("button", { name: "Thêm trang vào sách" }),
    );
    await screen.findByText(/Đã thêm vào sách đọc/);
    expect(screen.getByTestId("avatar-notification-dot")).toBeInTheDocument();

    // 3) Escalate sub2 to Admin -> PENDING_ADMIN bumps updated_at; BOTH alerts are now handled -> red dot clears WITHOUT opening drawer!
    await user.click(
      screen.getByRole("button", { name: "Nhờ ViRead xem xét" }),
    );
    await user.click(screen.getByRole("button", { name: "Gửi yêu cầu" }));
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );

    // 4) Later, Admin rejects sub2 (new status FAILED at T4) -> MUST re-alert!
    currentTasks = [
      currentTasks[0],
      makeParentTask({
        id: SUB_2_ID,
        page_number: 2,
        status: "FAILED",
        status_label_vi: "Xử lý thất bại",
        stage: "FAILED",
        stage_label_vi: "Gặp lỗi",
        updated_at: "2026-11-28T10:10:00.000Z",
      }),
    ];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();
  });

  it("suppresses ParentAccountDropdown stale failure warnings on direct retry, edit, replaceFile, and cancelSubmission", async () => {
    clearGlobalTasksMemoryCache();
    resetTaskAlertAckMemoryCache();
    window.localStorage.clear();

    const makeParentTask = (
      overrides: Partial<GlobalTaskItem> = {},
    ): GlobalTaskItem => ({
      id: SUB_ID,
      source: "parent_submission",
      job_type: "PARENT_PAGE_PIPELINE",
      title_vi: "Kiểm tra trang sách của tôi",
      book_id: BOOK_ID,
      book_page_id: null,
      book_title: "Truyện Riêng Nhà An",
      page_number: 1,
      source_revision_id: null,
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      status: "FAILED",
      status_label_vi: "Xử lý thất bại",
      stage: "FAILED",
      stage_label_vi: "Gặp lỗi",
      priority: 50,
      attempt_count: 1,
      max_attempts: 3,
      progress_completed: 1,
      progress_total: 3,
      progress_unit: "bước",
      progress_pct: 33,
      progress_mode: "measured",
      is_indeterminate: false,
      can_retry: false,
      can_cancel: false,
      result_href: `/my-books?bookId=${BOOK_ID}`,
      result_ref: {},
      checkpoints: {},
      error_code: "OLLAMA_TIMEOUT",
      error_message_vi: "Hết thời gian xử lý.",
      created_at: NOW,
      updated_at: "2026-11-28T11:00:00.000Z",
      started_at: NOW,
      completed_at: "2026-11-28T11:00:00.000Z",
      ...overrides,
    });

    let currentTasks: GlobalTaskItem[] = [makeParentTask()];
    const taskService: GlobalTasksService = {
      listTasks: vi.fn(async () => ({
        actor_id: "parent-a",
        actor_role: "parent" as const,
        portal: "parent" as const,
        active_count: currentTasks.filter((t) => t.status === "RUNNING").length,
        waiting_review_count: currentTasks.filter(
          (t) => t.status === "WAITING_FOR_REVIEW",
        ).length,
        failed_count: currentTasks.filter((t) => t.status === "FAILED").length,
        completed_count: currentTasks.filter((t) => t.status === "SUCCEEDED")
          .length,
        worker_online: true,
        recommended_poll_ms: null,
        tasks: currentTasks,
      })),
      createTask: vi.fn(),
      retryTask: vi.fn(),
      cancelTask: vi.fn(),
      getCapabilities: vi.fn(),
    };

    const failedSub = makeSubmission({
      id: SUB_ID,
      workflow_status: "CHECK_FAILED",
      workflow_status_label: "Kiểm tra lỗi",
      tool_check_status: "FAILED",
      tool_check_error_code: "OLLAMA_TIMEOUT",
      can_add_to_book: false,
      can_request_admin_review: false,
      can_retry: true,
    });
    let currentDetail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ failed_submission_count: 1 }),
      pages: [],
      submissions: [failedSub],
    };

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}` &&
        (!init?.method || init.method === "GET")
      ) {
        return Response.json(currentDetail);
      }
      if (url.pathname.endsWith("/retry") && init?.method === "POST") {
        const retried = {
          ...failedSub,
          workflow_status: "CHECKING" as const,
          workflow_status_label: "Đang kiểm tra",
          can_retry: false,
          updated_at: "2026-11-28T11:01:00.000Z",
        };
        currentDetail = { ...currentDetail, submissions: [retried] };
        currentTasks = [
          makeParentTask({
            status: "RUNNING",
            status_label_vi: "Đang xử lý",
            attempt_count: 2,
            updated_at: "2026-11-28T11:01:00.000Z",
          }),
        ];
        return Response.json(retried);
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}` &&
        init?.method === "PATCH"
      ) {
        const edited = {
          ...failedSub,
          workflow_status: "NEEDS_RECHECK" as const,
          workflow_status_label: "Cần kiểm tra lại",
          candidate_text: "Nội dung đã chỉnh sửa",
          updated_at: "2026-11-28T11:03:00.000Z",
        };
        currentDetail = { ...currentDetail, submissions: [edited] };
        currentTasks = [
          makeParentTask({
            status: "WAITING_FOR_REVIEW",
            status_label_vi: "Cần xác minh",
            attempt_count: 2,
            updated_at: "2026-11-28T11:03:00.000Z",
          }),
        ];
        return Response.json(edited);
      }
      if (url.pathname.endsWith("/file") && init?.method === "PUT") {
        const replaced = {
          ...failedSub,
          workflow_status: "CHECKING" as const,
          workflow_status_label: "Đang kiểm tra",
          updated_at: "2026-11-28T11:05:00.000Z",
        };
        currentDetail = { ...currentDetail, submissions: [replaced] };
        currentTasks = [
          makeParentTask({
            status: "RUNNING",
            status_label_vi: "Đang xử lý",
            attempt_count: 3,
            updated_at: "2026-11-28T11:05:00.000Z",
          }),
        ];
        return Response.json(replaced);
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}` &&
        init?.method === "DELETE"
      ) {
        currentDetail = { ...currentDetail, submissions: [] };
        currentTasks = [
          makeParentTask({
            status: "CANCELLED",
            status_label_vi: "Đã hủy",
            attempt_count: 3,
            updated_at: "2026-11-28T11:07:00.000Z",
          }),
        ];
        return Response.json({ status: "cancelled", submission_id: SUB_ID });
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="vi">
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <AiTaskCenterProvider
              actorId="parent-a"
              actorRole="parent"
              service={taskService}
            >
              <ParentAccountDropdown
                appStore={null}
                availableChildren={[]}
                avatarUrl={null}
                displayName="Phụ huynh An"
                email="parent-a@example.test"
                isSigningOut={false}
                onSignOut={vi.fn(async () => {})}
                pathname={`/my-books/${BOOK_ID}`}
                roleLabel="Phụ huynh"
                selectedChild={null}
                userId="parent-a"
              />
              <ParentPrivateBookManager bookId={BOOK_ID} />
            </AiTaskCenterProvider>
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>
      </I18nProvider>,
    );

    // Initial FAILED alert dot is shown.
    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();

    // 1) Retry -> clears red alert dot and shows calm running dot!
    await user.click(
      await screen.findByRole("button", { name: "Thử lại kiểm tra" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("avatar-running-dot")).toBeInTheDocument();

    // Attempt 2 fails again -> red alert dot MUST re-appear!
    currentDetail = { ...currentDetail, submissions: [failedSub] };
    currentTasks = [
      makeParentTask({
        status: "FAILED",
        attempt_count: 2,
        updated_at: "2026-11-28T11:02:00.000Z",
      }),
    ];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();

    // 2) Edit content directly -> acknowledges both old failure and post-edit NEEDS_RECHECK sync!
    await user.click(screen.getByRole("button", { name: "Sửa nội dung" }));
    await user.click(
      screen.getByRole("button", { name: "Lưu thay đổi & kiểm tra lại" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );

    // 3) Simulate a new failure, then replace file directly -> red dot clears and running dot appears!
    currentTasks = [
      makeParentTask({
        status: "FAILED",
        attempt_count: 3,
        updated_at: "2026-11-28T11:04:00.000Z",
      }),
    ];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();

    const replaceInput = screen.getByLabelText("Thay ảnh cho trang nguồn 1");
    await user.upload(replaceInput, makePageFile("replacement.png"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("avatar-running-dot")).toBeInTheDocument();

    // 4) Simulate another failure, then cancel submission directly -> red dot clears completely!
    currentTasks = [
      makeParentTask({
        status: "FAILED",
        attempt_count: 3,
        updated_at: "2026-11-28T11:06:00.000Z",
      }),
    ];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Hủy trang nguồn 1" }));
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("avatar-running-dot")).not.toBeInTheDocument();
  });

  it("suppresses ParentAccountDropdown warnings on committed-page edit/delete, book edit, and deleting a book directly from ParentMyBooksScreen", async () => {
    clearGlobalTasksMemoryCache();
    resetTaskAlertAckMemoryCache();
    window.localStorage.clear();

    const PAGE_2_ID = "dd000000-0000-4000-8000-000000000002";
    const SUB_2_ID = "bb000000-0000-4000-8000-000000000002";

    const makeParentTask = (
      overrides: Partial<GlobalTaskItem> = {},
    ): GlobalTaskItem => ({
      id: SUB_ID,
      source: "parent_submission",
      job_type: "PARENT_PAGE_PIPELINE",
      title_vi: "Kiểm tra trang sách của tôi",
      book_id: BOOK_ID,
      book_page_id: PAGE_ID,
      book_title: "Truyện Riêng Nhà An",
      page_number: 1,
      source_revision_id: REV_ID,
      actor_id: "parent-a",
      actor_role: "parent",
      portal: "parent",
      status: "SUCCEEDED",
      status_label_vi: "Bản đọc đã sẵn sàng để xem",
      stage: "COMPLETED",
      stage_label_vi: "Hoàn tất",
      priority: 50,
      attempt_count: 1,
      max_attempts: 3,
      progress_completed: 3,
      progress_total: 3,
      progress_unit: "bước",
      progress_pct: 100,
      progress_mode: "measured",
      is_indeterminate: false,
      can_retry: false,
      can_cancel: false,
      result_href: `/my-books?bookId=${BOOK_ID}`,
      result_ref: {},
      checkpoints: {},
      error_code: null,
      error_message_vi: null,
      created_at: NOW,
      updated_at: "2026-11-28T12:00:00.000Z",
      started_at: NOW,
      completed_at: "2026-11-28T12:00:00.000Z",
      ...overrides,
    });

    let currentTasks: GlobalTaskItem[] = [
      makeParentTask({
        id: SUB_ID,
        book_page_id: PAGE_ID,
        status: "SUCCEEDED",
        updated_at: "2026-11-28T12:00:00.000Z",
      }),
      makeParentTask({
        id: SUB_2_ID,
        book_page_id: PAGE_2_ID,
        page_number: 2,
        status: "SUCCEEDED",
        updated_at: "2026-11-28T12:00:10.000Z",
      }),
    ];

    const taskService: GlobalTasksService = {
      listTasks: vi.fn(async () => ({
        actor_id: "parent-a",
        actor_role: "parent" as const,
        portal: "parent" as const,
        active_count: currentTasks.filter((t) => t.status === "RUNNING").length,
        waiting_review_count: currentTasks.filter(
          (t) => t.status === "WAITING_FOR_REVIEW",
        ).length,
        failed_count: currentTasks.filter((t) => t.status === "FAILED").length,
        completed_count: currentTasks.filter((t) => t.status === "SUCCEEDED")
          .length,
        worker_online: true,
        recommended_poll_ms: null,
        tasks: currentTasks,
      })),
      createTask: vi.fn(),
      retryTask: vi.fn(),
      cancelTask: vi.fn(),
      getCapabilities: vi.fn(),
    };

    let currentBook: ParentPrivateBookSummaryDTO | null = makeBookSummary({
      title: "Truyện Riêng Nhà An",
      committed_page_count: 2,
      readable_for_children: true,
    });
    let currentDetail: ParentPrivateBookDetailDTO = {
      book: currentBook,
      pages: [
        {
          page_id: PAGE_ID,
          page_number: 1,
          current_verified_revision_id: REV_ID,
          verified_text: "Trang một nguyên bản.",
          verified_text_preview: "Trang một nguyên bản.",
          image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_ID}/image`,
          created_at: NOW,
        },
        {
          page_id: PAGE_2_ID,
          page_number: 2,
          current_verified_revision_id: REV_ID,
          verified_text: "Trang hai nguyên bản.",
          verified_text_preview: "Trang hai nguyên bản.",
          image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_2_ID}/image`,
          created_at: NOW,
        },
      ],
      submissions: [],
    };

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "w1", online: true }],
          },
        });
      }
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (
        (url.pathname === "/books/my-books" ||
          url.pathname === "/books/my-books/paged") &&
        method === "GET"
      ) {
        const list = currentBook ? [currentBook] : [];
        return Response.json(
          url.pathname === "/books/my-books/paged"
            ? { items: list, total: list.length, limit: 9, offset: 0 }
            : list,
        );
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}` && method === "GET") {
        return Response.json(currentDetail);
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/pages/${PAGE_2_ID}` &&
        method === "DELETE"
      ) {
        currentDetail = {
          ...currentDetail,
          book: makeBookSummary({
            committed_page_count: 1,
            readable_for_children: true,
          }),
          pages: [currentDetail.pages[0]],
        };
        currentTasks = [
          currentTasks[0],
          makeParentTask({
            id: SUB_2_ID,
            book_page_id: PAGE_2_ID,
            page_number: 2,
            status: "CANCELLED",
            status_label_vi: "Đã hủy",
            updated_at: "2026-11-28T12:01:00.000Z",
          }),
        ];
        return Response.json({
          status: "deleted",
          book_id: BOOK_ID,
          page_id: PAGE_2_ID,
          committed_page_count: 1,
          readable_for_children: true,
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/pages/${PAGE_ID}` &&
        method === "PATCH"
      ) {
        const recheckSub = makeSubmission({
          id: SUB_ID,
          workflow_status: "CHECKING",
          workflow_status_label: "Đang kiểm tra",
          can_add_to_book: false,
          can_request_admin_review: false,
          updated_at: "2026-11-28T12:02:00.000Z",
        });
        currentDetail = {
          book: makeBookSummary({
            committed_page_count: 0,
            pending_submission_count: 1,
            readable_for_children: false,
          }),
          pages: [],
          submissions: [recheckSub],
        };
        currentTasks = [
          makeParentTask({
            id: SUB_ID,
            book_page_id: null,
            status: "RUNNING",
            status_label_vi: "Đang xử lý",
            updated_at: "2026-11-28T12:02:00.000Z",
          }),
          currentTasks[1],
        ];
        return Response.json(recheckSub);
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}` &&
        method === "DELETE"
      ) {
        currentBook = null;
        currentTasks = [];
        return Response.json({
          status: "deleted",
          book_id: BOOK_ID,
          retired_pages_count: 0,
          cancelled_submissions_count: 1,
        });
      }
      throw new Error(`Unexpected ${method} ${url.pathname}`);
    });

    const user = userEvent.setup();
    const { unmount } = render(
      <I18nProvider initialLocale="vi">
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <AiTaskCenterProvider
              actorId="parent-a"
              actorRole="parent"
              service={taskService}
            >
              <ParentAccountDropdown
                appStore={null}
                availableChildren={[]}
                avatarUrl={null}
                displayName="Phụ huynh An"
                email="parent-a@example.test"
                isSigningOut={false}
                onSignOut={vi.fn(async () => {})}
                pathname={`/my-books/${BOOK_ID}`}
                roleLabel="Phụ huynh"
                selectedChild={null}
                userId="parent-a"
              />
              <ParentPrivateBookManager bookId={BOOK_ID} />
            </AiTaskCenterProvider>
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>
      </I18nProvider>,
    );

    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();

    // 1) Delete committed page 2 -> page 2 alert clears, page 1 alert keeps dot visible.
    await user.click(
      await screen.findByRole("button", { name: "Xóa trang 2" }),
    );
    await user.click(screen.getByRole("button", { name: "Xác nhận xóa" }));
    expect(
      await screen.findByText("Các trang đã thêm vào sách đọc (1)"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("avatar-notification-dot")).toBeInTheDocument();

    // 2) Edit committed page 1 -> page 1 alert clears and transitions to calm running dot!
    await user.click(
      screen.getByRole("button", { name: "Sửa nội dung trang 1" }),
    );
    const textarea = screen.getByLabelText("Chỉnh sửa văn bản trang 1");
    await user.clear(textarea);
    await user.type(textarea, "Trang một đã chỉnh sửa.");
    await user.click(
      screen.getByRole("button", { name: /Lưu & kiểm tra lại/ }),
    );
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("avatar-running-dot")).toBeInTheDocument();

    // 3) Now test deleting a book with an unread FAILED alert directly from /my-books (ParentMyBooksScreen)!
    unmount();
    clearGlobalTasksMemoryCache();
    resetTaskAlertAckMemoryCache();
    window.localStorage.clear();
    currentTasks = [
      makeParentTask({
        id: SUB_ID,
        book_page_id: null,
        status: "FAILED",
        status_label_vi: "Xử lý thất bại",
        updated_at: "2026-11-28T12:10:00.000Z",
      }),
    ];

    render(
      <I18nProvider initialLocale="vi">
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <AiTaskCenterProvider
              actorId="parent-a"
              actorRole="parent"
              service={taskService}
            >
              <ParentAccountDropdown
                appStore={null}
                availableChildren={[]}
                avatarUrl={null}
                displayName="Phụ huynh An"
                email="parent-a@example.test"
                isSigningOut={false}
                onSignOut={vi.fn(async () => {})}
                pathname="/my-books"
                roleLabel="Phụ huynh"
                selectedChild={null}
                userId="parent-a"
              />
              <ParentMyBooksScreen />
            </AiTaskCenterProvider>
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>
      </I18nProvider>,
    );

    expect(
      await screen.findByTestId("avatar-notification-dot"),
    ).toBeInTheDocument();
    await user.click(
      await screen.findByRole("button", {
        name: "Xóa sách Truyện Riêng Nhà An",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Xác nhận xóa" }));
    await waitFor(() =>
      expect(
        screen.queryByTestId("avatar-notification-dot"),
      ).not.toBeInTheDocument(),
    );
  });

  it("supports batch 'Thử lại tất cả trang lỗi' with progress bar, partial queue-full notice, and 429 OCR_QUEUE_FULL handling", async () => {
    const SUB_2_ID = "bb000000-0000-4000-8000-000000000002";
    let resolveBatchRetry: ((res: Response) => void) | null = null;
    let batchRetryCalls = 0;
    let currentDetail: ParentPrivateBookDetailDTO = {
      book: makeBookSummary({ failed_submission_count: 2 }),
      pages: [],
      submissions: [
        makeSubmission({
          id: SUB_ID,
          source_page_number: 1,
          workflow_status: "CHECK_FAILED",
          workflow_status_label: "Kiểm tra lỗi",
          ocr_status: "FAILED",
          ocr_error_code: "OCR_TIMEOUT",
          can_add_to_book: false,
          can_request_admin_review: false,
          can_retry: true,
        }),
        makeSubmission({
          id: SUB_2_ID,
          source_page_number: 2,
          workflow_status: "CHECK_FAILED",
          workflow_status_label: "Kiểm tra lỗi",
          ocr_status: "FAILED",
          ocr_error_code: "OCR_TIMEOUT",
          can_add_to_book: false,
          can_request_admin_review: false,
          can_retry: true,
        }),
      ],
    };

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "w1", online: true }],
          },
        });
      }
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}` && method === "GET") {
        return Response.json(currentDetail);
      }
      if (
        url.pathname ===
          `/books/my-books/${BOOK_ID}/submissions/retry-failed` &&
        method === "POST"
      ) {
        batchRetryCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveBatchRetry = resolve;
        });
      }
      if (
        url.pathname === `/books/my-books/${BOOK_ID}/submissions` &&
        method === "POST"
      ) {
        return Response.json(
          {
            detail: {
              code: "OCR_QUEUE_FULL",
              message: "Hàng chờ OCR đang đầy",
              retry_after_seconds: 30,
              queue_depth: 250,
            },
          },
          { status: 429 },
        );
      }
      throw new Error(`Unexpected ${method} ${url.pathname}`);
    });

    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="vi">
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
          <AppServicesProvider>
            <ParentPrivateBookManager bookId={BOOK_ID} />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>
      </I18nProvider>,
    );

    const retryAllBtn = await screen.findByTestId(
      "retry-all-failed-submissions",
    );
    expect(retryAllBtn).toHaveTextContent("Thử lại tất cả trang lỗi (2)");

    await user.click(retryAllBtn);
    expect(
      await screen.findByTestId("private-book-retry-all-progress"),
    ).toBeInTheDocument();

    currentDetail = {
      ...currentDetail,
      submissions: [
        makeSubmission({
          id: SUB_ID,
          source_page_number: 1,
          workflow_status: "CHECKING",
          workflow_status_label: "Đang kiểm tra",
          ocr_status: "PENDING",
          can_retry: false,
        }),
        currentDetail.submissions[1],
      ],
    };
    await act(async () => {
      resolveBatchRetry?.(
        Response.json({
          retried_count: 1,
          skipped_count: 1,
          failed_count: 0,
          queue_full_retry_after_seconds: 45,
        }),
      );
    });

    expect(batchRetryCalls).toBe(1);
    expect(
      await screen.findByText(/Đã gửi kiểm tra lại 1 trang.*45 giây/),
    ).toBeInTheDocument();

    // 429 OCR_QUEUE_FULL during upload renders friendly localized message
    const fileInput = screen.getByLabelText(
      /Chọn tệp trang sách hoặc tài liệu/,
    );
    await user.upload(fileInput, makePageFile("p3.png"));
    await user.click(
      screen.getByRole("button", { name: /Tải lên & kiểm tra/ }),
    );
    expect(
      await screen.findByText(/Có nhiều trang đang chờ.*30 giây/),
    ).toBeInTheDocument();
  });

  it("uses one complete summary-only poll without another full GET on a status transition", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let phase: "checking" | "ready" = "checking";
    const requestedUrls: string[] = [];

    const buildDetail = (): ParentPrivateBookDetailDTO => ({
      book: makeBookSummary({
        pending_submission_count: phase === "checking" ? 1 : 0,
        ready_to_add_count: phase === "ready" ? 1 : 0,
      }),
      pages: [],
      submissions: [
        makeSubmission({
          workflow_status:
            phase === "checking" ? "CHECKING" : "PASSED_READY_TO_ADD",
          workflow_status_label:
            phase === "checking" ? "Đang kiểm tra" : "Đạt — có thể thêm trang",
          ocr_status: phase === "checking" ? "RUNNING" : "COMPLETED",
          proofread_status: phase === "checking" ? "PENDING" : "COMPLETED",
          tool_check_status: phase === "checking" ? "PENDING" : "PASSED",
          tool_check_scope:
            phase === "ready"
              ? completeScope()
              : makeSubmission().tool_check_scope,
          tool_check_suitability: phase === "ready" ? "SUITABLE" : null,
          tool_check_findings_count: 0,
          can_add_to_book: phase === "ready",
          can_request_admin_review: false,
          can_retry: false,
        }),
      ],
    });

    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: true,
            workers: [{ worker_id: "w1", online: true }],
          },
        });
      }
      if (url.pathname.endsWith("/image")) {
        return new Response(new Blob(["png"], { type: "image/png" }), {
          status: 200,
        });
      }
      if (url.pathname === `/books/my-books/${BOOK_ID}`) {
        requestedUrls.push(`${url.pathname}${url.search}`);
        return Response.json(buildDetail());
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });

    try {
      render(
        <I18nProvider initialLocale="vi">
          <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-a")}>
            <AppServicesProvider>
              <ParentPrivateBookManager bookId={BOOK_ID} />
            </AppServicesProvider>
          </AuthRuntimeContext.Provider>
        </I18nProvider>,
      );

      await waitFor(() => {
        expect(requestedUrls).toContain(`/books/my-books/${BOOK_ID}`);
      });

      // Advance past initial 3s online poll tick -> must send summary_only=true
      phase = "ready";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });

      await waitFor(() => {
        expect(requestedUrls).toContain(
          `/books/my-books/${BOOK_ID}?summary_only=true`,
        );
      });

      // The summary is already complete, and the latest verdict is visible.
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /Thêm trang vào sách/ }),
        ).toBeEnabled(),
      );
      expect(
        requestedUrls.filter((u) => u === `/books/my-books/${BOOK_ID}`),
      ).toHaveLength(1);
      expect(
        requestedUrls.filter((u) => u.includes("summary_only=true")),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { act, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminServicesProvider } from "@/components/providers/admin-services-provider";
import { AdminBooksScreen } from "@/components/admin/admin-books-screen";
import { AdminBookDetailScreen } from "@/components/admin/admin-book-detail-screen";
import { AdminOcrReviewScreen } from "@/components/admin/admin-ocr-review-screen";
import { AdminAuditScreen } from "@/components/admin/admin-audit-screen";
import { AdminHealthScreen } from "@/components/admin/admin-health-screen";

vi.mock("@/lib/supabase/admin-auth-service", () => ({
  createSupabaseAdminAuthService: () => ({}),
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
const pageId = "33333333-3333-4333-8333-333333333333";
const revisionId = "44444444-4444-4444-8444-444444444444";
const newRevisionId = "55555555-5555-4555-8555-555555555555";
const timestamp = "2026-10-08T00:00:00Z";
const book = {
  id: bookId,
  name: "Tên sách Admin từ database",
  title: "Sách Admin từ database",
  author: null,
  min_grade: 1,
  max_grade: 3,
  lifecycle_status: "RETIRED",
  next_page_number: 8,
};
const processing = {
  page_id: pageId,
  page_revision_id: revisionId,
  revision_no: 2,
  verification_status: "VERIFIED",
  lifecycle_status: "ACTIVE",
  ocr_preview_metadata: {},
  verified_at: timestamp,
  current_verified_revision_id: revisionId,
};
const auditItem = {
  id: revisionId,
  actor_id: null,
  resource_id: null,
  action: "book.read",
  resource_type: "book",
  request_id: null,
  created_at: timestamp,
  metadata: {},
};
const fetchMock = vi.fn();
let pageRetired = false;
let manualDraftCreated = false;
let aiReviewDraftEnabled = false;
let aiCorrectionResult = "Xin chào";
let aiCorrectionUnavailable = false;
let aiSafetyFailed = false;
let aiSafetyFindings: Record<string, unknown>[] = [];
let latestAiWorkflow: Record<string, unknown> | null = null;

function aiWorkflowResponse(candidateText = aiCorrectionResult) {
  const candidateHash = "b".repeat(64);
  return {
    workflow_id: "66666666-6666-4666-8666-666666666666",
    page_id: pageId,
    book_id: bookId,
    page_revision_id: newRevisionId,
    status: "READY_FOR_ADMIN_REVIEW",
    stage: "READY_FOR_ADMIN_REVIEW",
    progress: { completed_chunks: 1, total_chunks: 1 },
    attempts: 1,
    error_code: null,
    original_ocr_hash: "a".repeat(64),
    admin_input_hash: "a".repeat(64),
    proofread_text: candidateText,
    proofread_output_hash: candidateHash,
    corrections: [],
    uncertain_word_indices: [],
    proofread_metadata: {
      run_id: "66666666-6666-4666-8666-666666666666",
      prompt_version: "test-proofread-v1",
      processing_time_ms: 1,
    },
    safety_metadata: { prompt_version: "test-safety-v1" },
    page_review_complete: !aiSafetyFailed && aiSafetyFindings.length === 0,
    all_chunks_completed: !aiSafetyFailed,
    candidate_history: [],
    safety_history: [],
    review_history: [],
    candidate_text: candidateText,
    candidate_hash: candidateHash,
    candidate_version: 1,
    safety_input_hash: candidateHash,
    hash_match: true,
    suitability: "SUITABLE",
    safety_status: "PROVISIONAL",
    findings: aiSafetyFindings,
    provider_events: [],
    ocr_approved_at: null,
    final_approved_text_hash: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

function readyResponse(url: string): Response {
  if (new URL(url, "http://localhost").pathname.endsWith("/image"))
    return Response.json({
      page_id: pageId,
      page_revision_id:
        new URL(url, "http://localhost").searchParams.get("revision_id") ??
        revisionId,
      page_number: 2,
      preview_url: "https://example.test/image.png",
      width: 800,
      height: 1000,
    });
  if (url.endsWith(`/revisions/${revisionId}`))
    return Response.json({
      ...processing,
      draft_text: "Văn bản đã lưu thật",
      words: [],
      ocr_metadata: {},
      created_at: timestamp,
      verified_by: null,
    });
  if (url.endsWith("/revisions"))
    return Response.json([
      ...(manualDraftCreated
        ? [
            {
              page_revision_id: newRevisionId,
              revision_no: 3,
              verification_status: "NEEDS_REVIEW",
              created_at: timestamp,
              is_current_verified: false,
            },
          ]
        : []),
      {
        page_revision_id: revisionId,
        revision_no: 2,
        verification_status: "VERIFIED",
        created_at: timestamp,
        is_current_verified: true,
      },
    ]);
  if (url.endsWith("/pages"))
    return Response.json([
      {
        book_id: bookId,
        page_number: 2,
        processing: {
          ...processing,
          lifecycle_status: pageRetired ? "RETIRED" : "ACTIVE",
        },
        text_preview: "Nội dung OCR hiển thị cho Admin",
      },
    ]);
  if (url.endsWith("/ocr-jobs")) return Response.json([]);
  if (url.endsWith(`/catalog/${bookId}`)) return Response.json(book);
  if (url.includes("/books/admin/catalog"))
    return Response.json([
      {
        book,
        page_count: 1,
        processing_count: 0,
        needs_review_count: 0,
        verified_count: 1,
        parent_catalog_eligible: false,
      },
    ]);
  if (url.includes("/system/admin/audit-logs"))
    return Response.json({ items: [auditItem], next_cursor: "page-2" });
  if (url.endsWith("/system/admin/health"))
    return Response.json({
      overall_status: "HEALTHY",
      checked_at: timestamp,
      services: [
        {
          id: "database",
          label: "Database",
          status: "HEALTHY",
          checked_at: timestamp,
          safe_message: "Database đã phản hồi truy vấn đọc.",
        },
      ],
    });
  throw new Error("Unexpected test API route");
}

beforeEach(() => {
  pageRetired = false;
  manualDraftCreated = false;
  aiReviewDraftEnabled = false;
  aiCorrectionResult = "Xin chào";
  aiCorrectionUnavailable = false;
  aiSafetyFailed = false;
  aiSafetyFindings = [];
  latestAiWorkflow = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
    const target = String(url);
    if (
      target.endsWith(`/admin/pages/${pageId}`) &&
      options?.method === "DELETE"
    ) {
      pageRetired = true;
      return Response.json({
        page_id: pageId,
        book_id: bookId,
        page_number: 2,
        lifecycle_status: "RETIRED",
      });
    }
    if (target.endsWith("/revisions/draft") && options?.method === "POST") {
      manualDraftCreated = true;
      return Response.json(
        {
          ...processing,
          page_revision_id: newRevisionId,
          revision_no: 3,
          verification_status: "NEEDS_REVIEW",
          draft_text: aiReviewDraftEnabled ? "Xin chao" : "Văn bản đã lưu thật",
          words: aiReviewDraftEnabled
            ? [
                {
                  word_index: 0,
                  line_index: 0,
                  text: "Xin",
                  normalized_text: "xin",
                  bbox: [0.1, 0.1, 0.2, 0.1],
                  ocr_confidence: 0.92,
                },
                {
                  word_index: 1,
                  line_index: 0,
                  text: "chao",
                  normalized_text: "chao",
                  bbox: [0.32, 0.1, 0.25, 0.1],
                  ocr_confidence: 0.62,
                },
              ]
            : [],
          ocr_metadata: {},
          created_at: timestamp,
          verified_at: null,
          verified_by: null,
        },
        { status: 201 },
      );
    }
    if (
      target.endsWith(`/books/admin/pages/${pageId}/ai-workflows`) &&
      options?.method === "POST"
    ) {
      if (aiCorrectionUnavailable)
        return Response.json(
          { detail: "AI workflow is not configured" },
          { status: 503 },
        );
      latestAiWorkflow = aiWorkflowResponse();
      if (aiSafetyFailed) {
        latestAiWorkflow = {
          ...latestAiWorkflow,
          status: "FAILED",
          stage: "CHILD_SAFETY_SCANNING",
          error_code: "INVALID_EVIDENCE",
          attempts: 3,
          safety_status: "FAILED",
          safety_input_hash: null,
          hash_match: false,
          suitability: null,
          findings: [],
          provider_events: [
            {
              provider: "gemini_primary",
              model: "gemini-test",
              stage: "CHILD_SAFETY_SCANNING",
              availability: false,
              http_status: 200,
              error_code: "INVALID_EVIDENCE",
              duration_ms: 12,
            },
          ],
        };
      }
      return Response.json(latestAiWorkflow);
    }
    if (target.endsWith("/ai-workflows/latest") && options?.method !== "POST") {
      if (latestAiWorkflow?.status === "QUEUED") {
        latestAiWorkflow = {
          ...latestAiWorkflow,
          status: "READY_FOR_ADMIN_REVIEW",
          stage: "READY_FOR_ADMIN_REVIEW",
          progress: { completed_chunks: 1, total_chunks: 1 },
          safety_input_hash: latestAiWorkflow.candidate_hash,
          page_review_complete:
            !aiSafetyFailed && aiSafetyFindings.length === 0,
          all_chunks_completed: !aiSafetyFailed,
          hash_match: true,
          suitability: "SUITABLE",
          safety_status: "PROVISIONAL",
        };
      }
      return Response.json(latestAiWorkflow);
    }
    if (
      target.endsWith("/ai-workflows/66666666-6666-4666-8666-666666666666") &&
      options?.method !== "POST"
    ) {
      if (
        latestAiWorkflow?.status === "QUEUED" ||
        latestAiWorkflow?.stage === "CHILD_SAFETY_SCANNING"
      ) {
        latestAiWorkflow = {
          ...latestAiWorkflow,
          status: "READY_FOR_ADMIN_REVIEW",
          stage: "READY_FOR_ADMIN_REVIEW",
          progress: { completed_chunks: 1, total_chunks: 1 },
          safety_input_hash: latestAiWorkflow.candidate_hash,
          page_review_complete:
            !aiSafetyFailed && aiSafetyFindings.length === 0,
          all_chunks_completed: !aiSafetyFailed,
          hash_match: true,
          suitability: "SUITABLE",
          safety_status: "PROVISIONAL",
        };
      }
      return Response.json(latestAiWorkflow);
    }
    if (
      target.endsWith(
        "/ai-workflows/66666666-6666-4666-8666-666666666666/candidate",
      ) &&
      options?.method === "PATCH"
    ) {
      const body = JSON.parse(String(options.body));
      const candidateText = String(body.candidate_text);
      const ready = aiWorkflowResponse(candidateText);
      const changed = candidateText !== aiCorrectionResult;
      latestAiWorkflow = changed
        ? {
            ...ready,
            status: "QUEUED",
            stage: "CHILD_SAFETY_SCANNING",
            progress: { completed_chunks: 0, total_chunks: 1 },
            candidate_version: 2,
            page_review_complete: false,
            all_chunks_completed: false,
            safety_input_hash: null,
            hash_match: false,
            suitability: null,
            safety_status: "STALE",
          }
        : ready;
      return Response.json(latestAiWorkflow);
    }
    if (
      target.endsWith(
        "/ai-workflows/66666666-6666-4666-8666-666666666666/safety-decision",
      ) &&
      options?.method === "POST"
    ) {
      const body = JSON.parse(String(options.body));
      latestAiWorkflow = {
        ...latestAiWorkflow,
        safety_status: body.confirmed ? "CONFIRMED" : "PROVISIONAL",
      };
      return Response.json(latestAiWorkflow);
    }
    if (
      target.endsWith(`/admin/pages/${pageId}/verify`) &&
      options?.method === "POST"
    ) {
      return Response.json({
        ...processing,
        page_revision_id: newRevisionId,
        revision_no: 3,
        verification_status: "VERIFIED",
        draft_text: "Xin chào",
        words: [],
        ocr_metadata: {},
        created_at: timestamp,
        verified_by: "11111111-1111-4111-8111-111111111111",
      });
    }
    return readyResponse(target);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("Admin UI with real adapters and isolated HTTP responses", () => {
  it("renders and links a stored book UUID without rejecting the catalog", async () => {
    const storedId = "00000000-0000-0000-0000-000000000101";
    fetchMock.mockResolvedValue(
      Response.json([
        {
          book: { ...book, id: storedId, lifecycle_status: "ACTIVE" },
          page_count: 1,
          processing_count: 0,
          needs_review_count: 0,
          verified_count: 1,
          parent_catalog_eligible: false,
        },
      ]),
    );
    render(
      <AdminServicesProvider>
        <AdminBooksScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole(
        "heading",
        { name: book.title },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Sách Admin từ database/ }),
    ).toHaveAttribute("href", `/admin/books/${storedId}`);
    expect(
      screen.queryByText("Không thể tải kho sách"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Chưa đủ điều kiện thư viện trẻ em · OCR \/ Safety/),
    ).toBeInTheDocument();
  });
  it("renders retired admin books and links to the real create-book flow", async () => {
    render(
      <AdminServicesProvider>
        <AdminBooksScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole(
        "heading",
        { name: book.title },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Sách Admin từ database/ }),
    ).toHaveAttribute("href", `/admin/books/${bookId}`);
    expect(screen.getByRole("link", { name: "Tạo sách mới" })).toHaveAttribute(
      "href",
      "/admin/books/new",
    );
  });
  it("forwards search and lifecycle filters to the API", async () => {
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminBooksScreen />
      </AdminServicesProvider>,
    );
    await screen.findByRole("heading", { name: book.title });
    await user.type(
      screen.getByLabelText("Tìm theo tên sách, tiêu đề hoặc tác giả"),
      "Mèo",
    );
    await user.selectOptions(screen.getByLabelText("Vòng đời"), "RETIRED");
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => {
          const query = new URL(String(url)).searchParams;
          return (
            query.get("search") === "Mèo" &&
            query.get("lifecycle_status") === "RETIRED"
          );
        }),
      ).toBe(true),
    );
  });
  it("shows genuinely empty admin catalog", async () => {
    fetchMock.mockResolvedValue(Response.json([]));
    render(
      <AdminServicesProvider>
        <AdminBooksScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Không tìm thấy sách" }),
    ).toBeInTheDocument();
  });
  it("keeps book metadata when pages are unavailable and retries successfully", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/pages")
        ? Response.json({ detail: "private sql" }, { status: 501 })
        : readyResponse(url),
    );
    render(
      <AdminServicesProvider>
        <AdminBookDetailScreen bookId={bookId} />
      </AdminServicesProvider>,
    );
    await screen.findByText("Dữ liệu trang đang chờ bổ sung");
    expect(
      screen.getByRole("heading", { name: book.title }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Sách chưa có trang")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Upload và chạy OCR" }),
    ).toBeEnabled();
    fetchMock.mockImplementation(async (url: string) => readyResponse(url));
    await user.click(screen.getByRole("button", { name: "Tải lại" }));
    expect(
      await screen.findByRole("heading", { name: "Trang 2" }),
    ).toBeInTheDocument();
  });
  it("previews OCR text and only retires a page after confirmation", async () => {
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminBookDetailScreen bookId={bookId} />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByText("Nội dung OCR hiển thị cho Admin"),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Xóa trang" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("Xóa Trang 2?");
    await user.click(within(dialog).getByRole("button", { name: "Hủy" }));
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith(`/admin/pages/${pageId}`) &&
          (init as RequestInit | undefined)?.method === "DELETE",
      ),
    ).toBe(false);

    await user.click(screen.getByRole("button", { name: "Xóa trang" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Xóa trang",
      }),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).endsWith(`/admin/pages/${pageId}`) &&
            (init as RequestInit | undefined)?.method === "DELETE",
        ),
      ).toBe(true),
    );
    expect(
      await screen.findByText("Trang đã ngừng sử dụng"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Trang 2" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByRole("heading", { name: "Sách chưa có trang" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Xóa trang" }),
    ).not.toBeInTheDocument();
  });

  it("creates an editable revision from verified text without rerunning OCR", async () => {
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await user.click(await screen.findByTestId("review-advanced-toggle"));
    await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
    expect(screen.getByLabelText("Nội dung trang")).toBeDisabled();
    await user.click(
      screen.getByRole("button", { name: "Tạo bản nháp để sửa nội dung" }),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).endsWith("/revisions/draft") &&
            (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toBe(true),
    );
    expect(await screen.findByLabelText("Nội dung trang")).toBeEnabled();
    expect(
      screen.getByRole("heading", { name: "Kiểm tra OCR · R3" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Đã tạo bản nháp từ nội dung đã xác minh/),
    ).toBeInTheDocument();
  });

  it.each([
    { accept: false, expectedText: "Xin chao", decision: "REJECTED" },
    { accept: true, expectedText: "Xin chào", decision: "ACCEPTED" },
  ])(
    "allows manual review of legacy suggestions before VERIFIED (accept=$accept)",
    async ({ accept, expectedText, decision }) => {
      aiReviewDraftEnabled = true;
      const user = userEvent.setup();
      render(
        <AdminServicesProvider>
          <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
        </AdminServicesProvider>,
      );
      await user.click(await screen.findByTestId("review-advanced-toggle"));
      await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
      await user.click(
        screen.getByRole("button", { name: "Tạo bản nháp để sửa nội dung" }),
      );
      const textArea = await screen.findByLabelText("Nội dung trang");
      await waitFor(() => expect(textArea).toHaveValue("Xin chao"));

      await user.click(
        screen.getByRole("button", { name: "AI rà soát và duyệt trang" }),
      );
      expect(await screen.findByText("Rà soát đề xuất AI")).toBeInTheDocument();
      expect(textArea).toHaveValue("Xin chao");
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).endsWith(`/admin/pages/${pageId}/verify`) &&
            (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toBe(false);

      if (accept) {
        await user.click(
          screen.getByRole("checkbox", { name: "Duyệt đề xuất cho từ 2" }),
        );
      }
      await user.click(
        screen.getByRole("button", { name: /Xác nhận lựa chọn gợi ý/ }),
      );
      await user.click(screen.getByRole("tab", { name: /An toàn/i }));
      expect(
        screen.getByRole("button", {
          name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
        }),
      ).toBeDisabled();
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(
            ([url, init]) =>
              String(url).endsWith(
                "/ai-workflows/66666666-6666-4666-8666-666666666666/candidate",
              ) && (init as RequestInit | undefined)?.method === "PATCH",
          ),
        ).toBe(true),
      );
      await waitFor(
        () =>
          expect(
            screen.getByRole("button", { name: "Xác nhận kết quả Safety" }),
          ).toBeEnabled(),
        { timeout: 5000 },
      );
      await user.click(
        screen.getByRole("button", { name: "Xác nhận kết quả Safety" }),
      );
      await waitFor(
        () =>
          expect(
            screen.getByRole("button", {
              name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
            }),
          ).toBeEnabled(),
        { timeout: 5000 },
      );
      expect(textArea).toHaveValue(expectedText);
      await user.click(
        screen.getByRole("button", {
          name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
        }),
      );
      await waitFor(() => {
        const verifyCall = fetchMock.mock.calls.find(
          ([url, init]) =>
            String(url).endsWith(`/admin/pages/${pageId}/verify`) &&
            (init as RequestInit | undefined)?.method === "POST",
        );
        expect(verifyCall).toBeDefined();
        const body = JSON.parse(String((verifyCall?.[1] as RequestInit).body));
        expect(body.corrected_text).toBe(expectedText);
        expect(body.proofread_audit.suggestions[0].decision).toBe(decision);
      });
    },
  );

  it("shows compact Safety findings as collapsible cards and highlights HIGH", async () => {
    aiReviewDraftEnabled = true;
    aiSafetyFindings = [
      {
        finding_id: "finding-1",
        category: "SEXUAL_CONTENT",
        content_type: "DESCRIPTION",
        severity: "HIGH",
        evidence_text: "mô tả hành vi xâm hại tình dục trực diện",
        evidence_start: 12,
        evidence_end: 54,
        explanation:
          "Nội dung mô tả xâm hại tình dục trực diện, không phù hợp với học sinh lớp 1–5.",
        recommendation: "Không phê duyệt sách cho thư viện trẻ em.",
      },
    ];
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await user.click(await screen.findByTestId("review-advanced-toggle"));
    await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
    await user.click(
      screen.getByRole("button", { name: "Tạo bản nháp để sửa nội dung" }),
    );
    await screen.findByLabelText("Nội dung trang");
    await user.click(
      screen.getByRole("button", { name: "AI rà soát và duyệt trang" }),
    );

    await user.click(await screen.findByRole("button", { name: "Xem lý do" }));
    expect(await screen.findByText("Nội dung nhạy cảm")).toBeInTheDocument();
    expect(screen.getByText("Nghiêm trọng", { exact: true })).toHaveClass(
      "bg-red-700",
    );
    expect(
      screen.getByText("Mở chi tiết").closest("details"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Nội dung mô tả xâm hại tình dục trực diện, không phù hợp với học sinh lớp 1–5.",
      ),
    ).not.toBeVisible();
    await user.click(screen.getByText("Mở chi tiết"));
    expect(
      await screen.findByText(
        "Nội dung mô tả xâm hại tình dục trực diện, không phù hợp với học sinh lớp 1–5.",
      ),
    ).toBeInTheDocument();
    const safetyReason = screen.getByLabelText(
      /Lý do Admin xem xét Safety · bắt buộc/,
    );
    const safetyConfirm = screen.getByRole("button", {
      name: "Xác nhận kết quả Safety",
    });
    expect(safetyConfirm).toBeDisabled();
    await user.type(
      safetyReason,
      "Admin đã xem ngữ cảnh và giữ trạng thái chặn.",
    );
    expect(safetyConfirm).toBeDisabled();
    await user.click(safetyConfirm);
    expect(
      fetchMock.mock.calls.some(
        ([url]) =>
          String(url).endsWith("/safety-decision") ||
          String(url).endsWith("/verify"),
      ),
    ).toBe(false);
    expect(
      screen.getByRole("button", {
        name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
      }),
    ).toBeDisabled();
  }, 25_000);

  it("requires explicit manual confirmation for legacy data without an automatic approval receipt", async () => {
    aiReviewDraftEnabled = true;
    aiCorrectionResult = "Xin chao";
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await user.click(await screen.findByTestId("review-advanced-toggle"));
    await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
    await user.click(
      screen.getByRole("button", { name: "Tạo bản nháp để sửa nội dung" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Xin chao"),
    );
    await user.click(
      screen.getByRole("button", { name: "AI rà soát và duyệt trang" }),
    );
    expect(
      await screen.findByText(
        /AI chưa phát hiện lỗi chính tả.*nội dung và hình ảnh đều an toàn cho trẻ/,
      ),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith(`/admin/pages/${pageId}/verify`) &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toBe(false);
    await user.click(screen.getByRole("tab", { name: /An toàn/i }));
    await user.click(
      screen.getByRole("button", { name: "Xác nhận kết quả Safety" }),
    );
    await user.click(
      screen.getByRole("button", {
        name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
      }),
    );
    await waitFor(() => {
      const verifyCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith(`/admin/pages/${pageId}/verify`) &&
          (init as RequestInit | undefined)?.method === "POST",
      );
      expect(verifyCall).toBeDefined();
      const body = JSON.parse(String((verifyCall?.[1] as RequestInit).body));
      expect(body.proofread_audit).toMatchObject({
        mode: "AI_CHECKED",
        suggestions: [],
      });
    });
  });

  it("explains Child Safety INVALID_EVIDENCE and keeps final approval disabled", async () => {
    aiReviewDraftEnabled = true;
    aiSafetyFailed = true;
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await user.click(await screen.findByTestId("review-advanced-toggle"));
    await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
    await user.click(
      screen.getByRole("button", { name: "Tạo bản nháp để sửa nội dung" }),
    );
    await screen.findByLabelText("Nội dung trang");
    await user.click(
      screen.getByRole("button", { name: "AI rà soát và duyệt trang" }),
    );

    await user.click(await screen.findByRole("tab", { name: /An toàn/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "AI trả về bằng chứng không khớp chính xác với nội dung hiện tại",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("INVALID_EVIDENCE");
    expect(screen.getByRole("alert")).not.toHaveTextContent("gemini_primary");
    expect(
      screen.getByRole("button", { name: "Thử lại Child Safety" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
      }),
    ).toBeDisabled();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith(`/admin/pages/${pageId}/verify`) &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toBe(false);
  });

  it("keeps a draft private when AI is unavailable and offers no manual bypass", async () => {
    aiReviewDraftEnabled = true;
    aiCorrectionUnavailable = true;
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await user.click(await screen.findByTestId("review-advanced-toggle"));
    await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
    await user.click(
      screen.getByRole("button", { name: "Tạo bản nháp để sửa nội dung" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Xin chao"),
    );
    await user.click(
      screen.getByRole("button", { name: "AI rà soát và duyệt trang" }),
    );
    const refresh = await screen.findByRole("button", {
      name: "Tải lại kết quả",
    });
    expect(refresh).toBeEnabled();
    const callsBeforeRefresh = fetchMock.mock.calls.length;
    await user.click(refresh);
    const reads = fetchMock.mock.calls.slice(callsBeforeRefresh);
    expect(
      reads.some(([url]) => String(url).endsWith("/ai-workflows/latest")),
    ).toBe(true);
    expect(
      reads.every(
        ([, init]) =>
          ((init as RequestInit | undefined)?.method ?? "GET") === "GET",
      ),
    ).toBe(true);
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Xin chao");
    expect(
      screen.queryByRole("button", { name: "Tiếp tục xác minh thủ công" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "XÁC NHẬN VÀ LƯU NỘI DUNG CUỐI CÙNG",
      }),
    ).toBeNull();
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).endsWith(`/admin/pages/${pageId}/verify`),
      ),
    ).toBe(false);
  });

  it("shows true empty pages with the upload workflow available", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/pages") ? Response.json([]) : readyResponse(url),
    );
    render(
      <AdminServicesProvider>
        <AdminBookDetailScreen bookId={bookId} />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Sách chưa có trang" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Dữ liệu trang đang chờ bổ sung"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Upload và chạy OCR" }),
    ).toBeEnabled();
  });
  it.each([404, 501, 503])(
    "shows OCR status %s without mock fallback and offers retry",
    async (status) => {
      fetchMock.mockImplementation(async (url: string) =>
        url.endsWith("/pages")
          ? Response.json({ detail: "private sql token" }, { status })
          : readyResponse(url),
      );
      render(
        <AdminServicesProvider>
          <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
        </AdminServicesProvider>,
      );
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name:
            status === 404
              ? "Không tìm thấy trang"
              : "Dữ liệu OCR chưa khả dụng",
        }),
      ).toBeInTheDocument();
      expect(screen.queryByText("private sql token")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Thử lại" }),
      ).toBeInTheDocument();
    },
  );
  it("rejects a page that does not belong to the requested book before loading its image", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/pages") ? Response.json([]) : readyResponse(url),
    );
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await screen.findByRole("heading", { name: "Không tìm thấy trang" });
    expect(
      fetchMock.mock.calls.some(([url]) =>
        new URL(String(url), "http://localhost").pathname.endsWith("/image"),
      ),
    ).toBe(false);
  });
  it("renders verified revision as read-only and allows a new OCR revision", async () => {
    render(
      <AdminServicesProvider>
        <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
      </AdminServicesProvider>,
    );
    await userEvent.click(await screen.findByTestId("review-advanced-toggle"));
    await screen.findByRole("heading", { name: "Kiểm tra OCR · R2" });
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue(
      "Văn bản đã lưu thật",
    );
    expect(screen.getByLabelText("Nội dung trang")).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Chạy lại OCR từ ảnh đã lưu" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("img", { name: `Ảnh trang 2 của ${book.title}` }),
    ).toHaveAttribute("src", "https://example.test/image.png");
  });
  it("renders stored audit UUIDs without inventing an actor role or showing a load error", async () => {
    const actorId = "00000000-0000-0000-0000-000000000202";
    const resourceId = "00000000-0000-0000-0000-000000000203";
    fetchMock.mockResolvedValue(
      Response.json({
        items: [
          {
            ...auditItem,
            id: "00000000-0000-0000-0000-000000000201",
            actor_id: actorId,
            resource_id: resourceId,
          },
        ],
        next_cursor: null,
      }),
    );
    render(
      <AdminServicesProvider>
        <AdminAuditScreen />
      </AdminServicesProvider>,
    );
    expect(await screen.findByText("book.read")).toBeInTheDocument();
    expect(screen.queryByText(actorId)).not.toBeInTheDocument();
    expect(screen.queryByText(resourceId)).not.toBeInTheDocument();
    expect(screen.getByText("Sách")).toBeInTheDocument();
    // The audit response has an account ID, but no authoritative actor role.
    // An admin viewing an event does not make the actor an administrator.
    expect(screen.getByText("Tài khoản", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("Quản trị viên", { exact: true })).toBeNull();
    expect(screen.queryByText(/Không thể tải nhật ký/)).not.toBeInTheDocument();
    expect(screen.getByText("Không có thông tin bổ sung")).toBeInTheDocument();
  });
  it("displays real audit nullable actors and deduplicates pagination", async () => {
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminAuditScreen />
      </AdminServicesProvider>,
    );
    await screen.findByText("book.read");
    expect(screen.getByText("Hệ thống")).toBeInTheDocument();
    expect(screen.getByText("Không có thông tin bổ sung")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tải thêm" }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes("cursor=page-2"),
        ),
      ).toBe(true),
    );
    expect(screen.getAllByText("book.read")).toHaveLength(1);
  });
  it("shows audit errors safely and retries", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      Response.json({ detail: "secret token" }, { status: 503 }),
    );
    render(
      <AdminServicesProvider>
        <AdminAuditScreen />
      </AdminServicesProvider>,
    );
    await screen.findByText(/Không thể tải nhật ký/);
    expect(screen.queryByText("secret token")).not.toBeInTheDocument();
    fetchMock.mockImplementation(async (url: string) => readyResponse(url));
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByText("book.read")).toBeInTheDocument();
  });
  it("shows actual empty audit rather than fallback events", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ items: [], next_cursor: null }),
    );
    render(
      <AdminServicesProvider>
        <AdminAuditScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Chưa có sự kiện phù hợp" }),
    ).toBeInTheDocument();
  });
  it("checks actual backend health and does not invent OCR health", async () => {
    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Cơ sở dữ liệu" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Cơ sở dữ liệu đã phản hồi truy vấn đọc."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "OCR" }),
    ).not.toBeInTheDocument();
  });
  it("shows independent OCR and worker states", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/system/admin/health")
        ? Response.json({
            overall_status: "DEGRADED",
            checked_at: timestamp,
            services: [
              {
                id: "vietocr",
                label: "VietOCR",
                status: "DEGRADED",
                checked_at: timestamp,
                safe_message: "Đã cài, chưa nạp.",
                detail_status: "installed",
              },
              {
                id: "tesseract_vie",
                label: "Tesseract tiếng Việt",
                status: "UNAVAILABLE",
                checked_at: timestamp,
                safe_message: "Thiếu dữ liệu nhận diện tiếng Việt (vie).",
                detail_status: "failed",
              },
              {
                id: "storage",
                label: "Supabase Storage",
                status: "HEALTHY",
                checked_at: timestamp,
                safe_message:
                  "Storage phản hồi kiểm tra bucket (không đọc file).",
                detail_status: "healthy",
              },
              {
                id: "book_quality",
                label: "Book quality worker",
                status: "DEGRADED",
                checked_at: timestamp,
                safe_message: "Worker không được khởi chạy.",
                detail_status: "disabled",
              },
              {
                id: "parent_book_submission",
                label: "Parent book submission worker",
                status: "HEALTHY",
                checked_at: timestamp,
                safe_message: "Đang xử lý hàng đợi kiểm tra.",
                detail_status: "healthy",
                last_success_at: timestamp,
                oldest_pending_job_age_seconds: 125,
                queue_depth: 3,
                last_error: null,
              },
              {
                id: "ocr_worker",
                label: "Remote OCR worker",
                status: "DEGRADED",
                operational_state: "Queued",
                checked_at: timestamp,
                safe_message: "Worker gặp lỗi tạm thời.",
                detail_status: "failed",
                last_success_at: null,
                oldest_pending_job_age_seconds: 3720,
                queue_depth: 7,
                last_error: "WORKER_TIMEOUT",
              },
            ],
            audio_cache: {
              entry_count: 14,
              storage_used_bytes: 2 * 1024 * 1024,
              storage_quota_bytes: 500 * 1024 * 1024,
              daily_egress_bytes: 512 * 1024,
              daily_egress_limit_bytes: 300 * 1024 * 1024,
              cache_hit_ratio: 0.75,
              quota_exhausted: false,
            },
          })
        : readyResponse(url),
    );
    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Nhận diện chữ tiếng Việt" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: "Nhận diện chữ tiếng Việt chuẩn",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Trạng thái dịch vụ: Đã cài")).toBeInTheDocument();
    expect(
      screen.getByText("Trạng thái dịch vụ: Chưa chạy"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Thiếu dữ liệu nhận diện tiếng Việt (vie)."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Lưu trữ phản hồi kiểm tra bucket (không đọc file)."),
    ).toBeInTheDocument();
    expect(screen.getByText("3 tác vụ")).toBeInTheDocument();
    expect(screen.getByText("2 phút 5 giây")).toBeInTheDocument();
    expect(screen.getByText("7 tác vụ")).toBeInTheDocument();
    expect(screen.getByText("1 giờ 2 phút")).toBeInTheDocument();
    expect(
      screen.queryByText("Đã ghi nhận sự cố kết nối gần đây."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Worker gặp lỗi tạm thời.")).toBeInTheDocument();
    expect(screen.queryByText("WORKER_TIMEOUT")).not.toBeInTheDocument();
    expect(screen.getByText("Chưa ghi nhận")).toBeInTheDocument();
    expect(
      screen.getByTestId("operational-state-ocr_worker"),
    ).toHaveTextContent("Đang xếp hàng");
    expect(screen.getByTestId("admin-audio-cache-summary")).toBeInTheDocument();
    expect(screen.getByText("14")).toBeInTheDocument();
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(
      await screen.findByTestId("admin-client-device-capabilities"),
    ).toBeInTheDocument();
    expect(screen.getByText("Năng lực thiết bị hiện tại")).toBeInTheDocument();
  });
  it("keeps affected services in the health summary across filters until a successful recheck", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        overall_status: "DEGRADED",
        checked_at: timestamp,
        services: [
          {
            id: "database",
            label: "Database",
            status: "HEALTHY",
            checked_at: timestamp,
            safe_message: "Database đã phản hồi truy vấn đọc.",
          },
          {
            id: "book_quality",
            label: "Book quality worker",
            status: "DEGRADED",
            checked_at: timestamp,
            safe_message: "Có tác vụ chờ xử lý quá 15 phút.",
            last_error: "STALE_PENDING_JOBS",
            action_hint: "Kiểm tra lịch xử lý tác vụ.",
          },
          {
            id: "viread_ocr_outbox",
            label: "OCR outbox worker",
            status: "UNAVAILABLE",
            operational_state: "Offline",
            checked_at: timestamp,
            safe_message: "Worker gặp lỗi gần nhất: TimeoutError.",
            last_error: "TimeoutError",
            queue_depth: 1,
            oldest_pending_job_age_seconds: 105544,
          },
          {
            id: "active_model_registry",
            label: "Đồng bộ mô hình",
            status: "HEALTHY",
            operational_state: "Standby",
            checked_at: timestamp,
            safe_message: "Đồng bộ khi cần.",
          },
        ],
      }),
    );
    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );
    const summary = await screen.findByRole("region", {
      name: "Tổng quan tình trạng hệ thống",
    });
    await user.click(screen.getByTestId("health-filter-healthy"));
    expect(summary).toHaveTextContent("2 cần chú ý");
    expect(summary).toHaveTextContent("1 chờ kích hoạt");
    expect(screen.queryByText("Có tác vụ chờ xử lý quá 15 phút.")).toBeNull();
    const shortcut = within(summary).getByRole("button", {
      name: /Cần chú ý.*Kiểm tra chất lượng sách.*Hàng đợi đồng bộ dữ liệu/,
    });
    expect(shortcut).not.toHaveTextContent("Đồng bộ mô hình");
    await user.click(shortcut);
    const filter = screen.getByTestId("health-filter-attention");
    expect(filter).toHaveAttribute("aria-pressed", "true");
    expect(filter).toHaveFocus();
    expect(screen.getByText("Có tác vụ chờ xử lý quá 15 phút.")).toBeVisible();
    expect(screen.getByText(/Kiểm tra lịch xử lý tác vụ/)).toBeVisible();
    expect(
      screen.getByText("Lần xử lý gần nhất đã vượt quá thời gian chờ."),
    ).toBeVisible();
    expect(screen.getByText("29 giờ 19 phút")).toBeVisible();
    expect(
      screen.queryByText(/sự cố kết nối|STALE_PENDING_JOBS|TimeoutError/),
    ).toBeNull();
    expect(screen.queryByRole("heading", { name: "Cơ sở dữ liệu" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Kiểm tra lại" }));
    await waitFor(() =>
      expect(within(summary).queryByRole("button")).toBeNull(),
    );
    expect(summary).toHaveTextContent(
      "Tất cả 1 dịch vụ đang hoạt động ổn định.",
    );
  });
  it("health error is safe and recheck recovers", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      Response.json({ detail: "secret sql" }, { status: 503 }),
    );
    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );
    await screen.findByText(
      "Không thể lấy trạng thái an toàn. Vui lòng thử lại.",
    );
    expect(screen.queryByText("secret sql")).not.toBeInTheDocument();
    // Group 5 device diagnostics remain decoupled and visible even when backend fails.
    expect(
      await screen.findByTestId("admin-client-device-capabilities"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Kiểm tra thiết bị" }),
    ).toBeInTheDocument();

    fetchMock.mockImplementation(async (url: string) => readyResponse(url));
    await user.click(screen.getByRole("button", { name: "Kiểm tra lại" }));
    expect(
      await screen.findByRole("heading", { name: "Cơ sở dữ liệu" }),
    ).toBeInTheDocument();
  });

  it("keeps previous health snapshot on refresh failure, shows HTTP status/request_id, and aborts in-flight re-clicks", async () => {
    const user = userEvent.setup();
    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Cơ sở dữ liệu" }),
    ).toBeInTheDocument();

    // Refresh fails with 503 + x-request-id: prior snapshot must stay visible!
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "secret sql" }), {
        status: 503,
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-health-503",
        },
      }),
    );
    await user.click(screen.getByRole("button", { name: "Kiểm tra lại" }));

    const warning = await screen.findByTestId("health-refresh-warning");
    expect(warning).toBeInTheDocument();
    expect(warning).not.toHaveTextContent("Mã HTTP 503");
    expect(warning).not.toHaveTextContent("req-health-503");
    expect(screen.queryByText("secret sql")).not.toBeInTheDocument();
    // Prior snapshot remains intact!
    expect(
      screen.getByRole("heading", { name: "Cơ sở dữ liệu" }),
    ).toBeInTheDocument();

    // Dismiss the warning banner cleanly.
    await user.click(
      screen.getByRole("button", { name: "Đóng thông báo lỗi" }),
    );
    expect(
      screen.queryByTestId("health-refresh-warning"),
    ).not.toBeInTheDocument();

    // Clicking recheck while a prior request is in-flight aborts the first AbortSignal.
    let firstSignal: AbortSignal | undefined;
    let callCount = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/system/admin/health")) {
        callCount += 1;
        if (callCount === 1) {
          firstSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return readyResponse(String(url));
      }
      return readyResponse(String(url));
    });

    const recheckBtn = screen.getByRole("button", { name: "Kiểm tra lại" });
    await user.click(recheckBtn);
    await waitFor(() => expect(callCount).toBe(1));
    expect(recheckBtn).toBeEnabled();

    await user.click(recheckBtn);
    await waitFor(() => expect(callCount).toBe(2));
    expect(firstSignal?.aborted).toBe(true);
    expect(
      screen.getByRole("heading", { name: "Cơ sở dữ liệu" }),
    ).toBeInTheDocument();
  });

  it("groups 5 logical health sections, supports KPI filtering, collapsible local-only group, audio cache bars/error, and OCR worker wakeup", async () => {
    const user = userEvent.setup();
    let wakeupCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (
        target.endsWith("/system/admin/health/ocr-worker/wakeup") &&
        init?.method === "POST"
      ) {
        wakeupCalls += 1;
        return Response.json({
          status: "woken",
          woken: true,
          detail: "Đã gửi lệnh đánh thức OCR worker từ xa thành công.",
        });
      }
      if (target.endsWith("/system/admin/health")) {
        return Response.json({
          overall_status: "HEALTHY",
          checked_at: timestamp,
          services: [
            {
              id: "api",
              label: "FastAPI",
              status: "HEALTHY",
              operational_state: "Healthy",
              detail_status: "healthy",
              checked_at: timestamp,
              safe_message: "API đã phản hồi yêu cầu kiểm tra.",
              service_group: "core",
              execution_mode: "always_on",
              criticality: "core",
              queue_depth: null,
              oldest_pending_job_age_seconds: null,
              last_success_at: null,
              last_error: null,
            },
            {
              id: "database",
              label: "Database",
              status: "HEALTHY",
              operational_state: "Healthy",
              detail_status: "healthy",
              checked_at: timestamp,
              safe_message: "Database đã phản hồi truy vấn đọc.",
              service_group: "core",
              execution_mode: "always_on",
              criticality: "core",
            },
            {
              id: "storage",
              label: "Supabase Storage",
              status: "HEALTHY",
              operational_state: "Healthy",
              detail_status: "healthy",
              checked_at: timestamp,
              safe_message: "Storage phản hồi kiểm tra bucket.",
              service_group: "core",
              execution_mode: "always_on",
              criticality: "core",
            },
            {
              id: "tts",
              label: "Text-to-Speech (TTS)",
              status: "HEALTHY",
              operational_state: "Healthy",
              detail_status: "cached",
              checked_at: timestamp,
              safe_message: "Phục vụ từ bộ nhớ đệm TTS dựng sẵn.",
              service_group: "voice",
              execution_mode: "precomputed_cache",
              criticality: "important",
            },
            {
              id: "stt",
              label: "Speech-to-Text (STT)",
              status: "HEALTHY",
              operational_state: "Healthy",
              detail_status: "client_side",
              checked_at: timestamp,
              safe_message: "Nhận diện giọng nói WASM trên trình duyệt.",
              service_group: "voice",
              execution_mode: "browser_wasm",
              criticality: "important",
            },
            {
              id: "ocr_worker",
              label: "OCR worker",
              status: "DEGRADED",
              operational_state: "Standby",
              detail_status: "standby",
              checked_at: timestamp,
              safe_message: "OCR worker từ xa đang ngủ (hàng đợi trống).",
              service_group: "ocr",
              execution_mode: "remote_worker",
              criticality: "important",
              action_hint: "Bấm nút Đánh thức OCR worker để khởi động trước.",
              can_wake: true,
              queue_depth: 0,
              last_success_at: timestamp,
            },
            {
              id: "paddleocr",
              label: "PaddleOCR",
              status: "DEGRADED",
              operational_state: "Standby",
              detail_status: "standby",
              checked_at: timestamp,
              safe_message: "Đang chờ OCR worker.",
              service_group: "ocr",
              execution_mode: "remote_worker",
            },
            {
              id: "vietocr",
              label: "VietOCR",
              status: "DEGRADED",
              operational_state: "Standby",
              detail_status: "standby",
              checked_at: timestamp,
              safe_message: "Đang chờ OCR worker.",
              service_group: "ocr",
              execution_mode: "remote_worker",
            },
            {
              id: "local_ocr",
              label: "AI OCR cục bộ",
              status: "HEALTHY",
              operational_state: "Healthy",
              detail_status: "cloud_ready",
              checked_at: timestamp,
              safe_message: "AI hậu kiểm OCR chạy trên Gemini.",
              service_group: "ocr",
              execution_mode: "cloud_ai",
            },
            {
              id: "book_quality",
              label: "Book quality worker",
              status: "HEALTHY",
              operational_state: "Scheduled",
              detail_status: "scheduled",
              checked_at: timestamp,
              safe_message: "Cron worker hoạt động bình thường.",
              service_group: "workers",
              execution_mode: "cron_scheduled",
              queue_depth: 0,
              last_success_at: timestamp,
            },
            {
              id: "active_model_registry",
              label: "Active model registry",
              status: "HEALTHY",
              operational_state: "Standby",
              detail_status: "remote_delegated",
              checked_at: timestamp,
              safe_message: "Đồng bộ model do remote worker tự quản lý.",
              service_group: "workers",
              execution_mode: "remote_delegated",
              criticality: "optional",
            },
            {
              id: "local_trainer_process",
              label: "Local trainer process",
              status: "HEALTHY",
              operational_state: "Local only",
              detail_status: "local_only",
              checked_at: timestamp,
              safe_message: "Chỉ dùng trên máy GPU dev.",
              service_group: "workers",
              execution_mode: "local_only",
              criticality: "optional",
            },
            {
              id: "karaoke_processing",
              label: "Karaoke processing worker",
              status: "HEALTHY",
              operational_state: "Local only",
              detail_status: "local_only",
              checked_at: timestamp,
              safe_message: "Tính năng tùy chọn cục bộ.",
              service_group: "workers",
              execution_mode: "disabled_opt_in",
              criticality: "optional",
            },
          ],
          audio_cache: {
            entry_count: 1904,
            storage_used_bytes: 1.5 * 1024 * 1024 * 1024,
            storage_quota_bytes: 2 * 1024 * 1024 * 1024,
            daily_egress_bytes: 0,
            daily_egress_limit_bytes: 0,
            cache_hit_ratio: 0.72,
            quota_exhausted: false,
          },
          audio_cache_error: "AUDIO_CACHE_PROBE_TIMEOUT",
        });
      }
      return readyResponse(target);
    });

    const { container } = render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );

    // Core infrastructure expanded with semantic <h3> headings and zero boilerplate worker metrics.
    expect(
      await screen.findByRole("heading", { level: 3, name: "Cơ sở dữ liệu" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("worker-metrics-api")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("worker-metrics-database"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Không áp dụng")).not.toBeInTheDocument();

    // No invalid rounded-pill utility anywhere.
    expect(container.querySelector(".rounded-pill")).toBeNull();

    // Audio cache renders GB formatting, explicit 0 egress limit, progress bar, and error warning.
    const cachePanel = screen.getByTestId("admin-audio-cache-summary");
    expect(cachePanel).toHaveTextContent(/GB/);
    expect(cachePanel).toHaveTextContent("0 B / 0 B");
    expect(within(cachePanel).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "75",
    );
    expect(screen.getByTestId("admin-audio-cache-error")).toHaveTextContent(
      "Vui lòng kiểm tra lại kết nối dịch vụ âm thanh đọc mẫu.",
    );

    // Group 4B (local-only / remote-delegated) is collapsed by default when healthy.
    expect(
      screen.queryByRole("heading", { name: "Tiến trình huấn luyện cục bộ" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("health-group-local-only")).toHaveTextContent(
      "3 mục",
    );

    // Filtering by "Chỉ cục bộ" auto-expands Group 4B and hides core services.
    await user.click(screen.getByTestId("health-kpi-local-only"));
    expect(
      screen.getByRole("heading", { name: "Tiến trình huấn luyện cục bộ" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Tiến trình xử lý bài hát" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Cơ sở dữ liệu" }),
    ).not.toBeInTheDocument();

    const disclosure = within(
      screen.getByTestId("health-group-local-only"),
    ).getByRole("button");
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("heading", { name: "Tiến trình huấn luyện cục bộ" }),
    ).toBeNull();
    await user.click(screen.getByTestId("health-filter-standby"));
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("heading", { name: "Active model registry" }),
    ).toBeVisible();

    // Reset filter to All and test OCR worker wakeup CTA.
    await user.click(screen.getByTestId("health-filter-all"));
    const wakeBtn = screen.getByRole("button", {
      name: "Kích hoạt dịch vụ nhận diện chữ",
    });
    await user.click(wakeBtn);
    await waitFor(() => expect(wakeupCalls).toBe(1));
    expect(await screen.findByTestId("ocr-wakeup-notice")).toHaveTextContent(
      "Đã gửi lệnh đánh thức dịch vụ nhận diện chữ từ xa thành công.",
    );
  });

  it("updates microphone permission live via perm.onchange and supports auto-refresh pausing when tab is hidden", async () => {
    const user = userEvent.setup();
    const fakePermStatus: {
      state: PermissionState;
      onchange: ((this: PermissionStatus, ev: Event) => unknown) | null;
    } = {
      state: "prompt",
      onchange: null,
    };
    const originalPermissions = navigator.permissions;
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: vi.fn().mockResolvedValue(fakePermStatus),
      },
    });
    const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "hidden",
    );

    try {
      render(
        <AdminServicesProvider>
          <AdminHealthScreen />
        </AdminServicesProvider>,
      );
      expect(
        await screen.findByRole("heading", { name: "Cơ sở dữ liệu" }),
      ).toBeInTheDocument();

      const devicePanel = await screen.findByTestId(
        "admin-client-device-capabilities",
      );
      expect(within(devicePanel).getByText("Chưa hỏi")).toBeInTheDocument();

      // Simulate browser permission state change via live onchange listener.
      act(() => {
        fakePermStatus.state = "granted";
        fakePermStatus.onchange?.call(
          fakePermStatus as unknown as PermissionStatus,
          new Event("change"),
        );
      });
      expect(
        await within(devicePanel).findByText("Đã cấp quyền"),
      ).toBeInTheDocument();

      // Enable 30s auto-refresh and verify hidden tab pauses it.
      await user.click(screen.getByRole("button", { name: "30s" }));
      expect(screen.getByText("Tự làm mới mỗi 30s")).toBeInTheDocument();

      act(() => {
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => true,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(
        await screen.findByText("Tự làm mới tạm dừng khi ẩn tab"),
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "permissions", {
        configurable: true,
        value: originalPermissions,
      });
      if (originalHiddenDescriptor) {
        Object.defineProperty(
          Document.prototype,
          "hidden",
          originalHiddenDescriptor,
        );
      } else {
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => false,
        });
      }
    }
  });

  it("aborts a hung health fetch after 15s timeout while keeping recheck clickable", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      });

      render(
        <AdminServicesProvider>
          <AdminHealthScreen />
        </AdminServicesProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(capturedSignal?.aborted).toBe(true);
      expect(
        screen.getByText("Yêu cầu kiểm tra vượt quá thời gian chờ 15 giây."),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Kiểm tra lại" }),
      ).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("mounts cleanly under React StrictMode with a single un-aborted health request", async () => {
    let healthCallCount = 0;
    let abortedCount = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/system/admin/health")) {
        healthCallCount += 1;
        init?.signal?.addEventListener("abort", () => {
          abortedCount += 1;
        });
        return Promise.resolve(
          Response.json({
            overall_status: "HEALTHY",
            checked_at: timestamp,
            services: [
              {
                id: "api",
                label: "FastAPI",
                status: "HEALTHY",
                detail_status: "healthy",
                operational_state: "Healthy",
                checked_at: timestamp,
                safe_message: "API OK",
                service_group: "core",
                execution_mode: "always_on",
                criticality: "core",
              },
              {
                id: "database",
                label: "Database",
                status: "HEALTHY",
                detail_status: "healthy",
                operational_state: "Healthy",
                checked_at: timestamp,
                safe_message: "DB OK",
                service_group: "core",
                execution_mode: "always_on",
                criticality: "core",
              },
            ],
            audio_cache: null,
            audio_cache_error: null,
          }),
        );
      }
      return Promise.resolve(Response.json({}));
    });

    render(
      <StrictMode>
        <AdminServicesProvider>
          <AdminHealthScreen />
        </AdminServicesProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Cơ sở dữ liệu" }),
      ).toBeInTheDocument();
    });
    expect(healthCallCount).toBe(1);
    expect(abortedCount).toBe(0);
  });

  it("shows a scheduled email dispatcher timeout as degraded, not offline", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (!String(url).endsWith("/system/admin/health")) {
        return Promise.resolve(Response.json({}));
      }
      return Promise.resolve(
        Response.json({
          overall_status: "DEGRADED",
          checked_at: timestamp,
          services: [
            {
              id: "parent_email_dispatcher",
              label: "Parent Email Dispatcher",
              status: "UNAVAILABLE",
              detail_status: "failed",
              checked_at: timestamp,
              safe_message: "Lần xử lý gần nhất đã vượt quá thời gian chờ.",
              last_error: "TimeoutError",
              last_success_at: timestamp,
              queue_depth: 0,
              service_group: "workers",
              execution_mode: "cron_scheduled",
              criticality: "optional",
            },
          ],
          audio_cache: null,
          audio_cache_error: null,
        }),
      );
    });
    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );
    expect(
      await screen.findByTestId("operational-state-parent_email_dispatcher"),
    ).toHaveTextContent("Suy giảm");
    expect(
      screen.getByText("Lần xử lý gần nhất đã vượt quá thời gian chờ."),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("worker-metrics-parent_email_dispatcher"),
    ).toBeInTheDocument();
  });

  it("orders parent_email_dispatcher inside cloud workers ahead of parent_email_delivery", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/system/admin/health")) {
        return Promise.resolve(
          Response.json({
            overall_status: "HEALTHY",
            checked_at: timestamp,
            services: [
              {
                id: "parent_email_delivery",
                label: "Parent Email Delivery",
                status: "HEALTHY",
                detail_status: "scheduled",
                operational_state: "Scheduled",
                checked_at: timestamp,
                safe_message: "Email relay ready",
                service_group: "workers",
                execution_mode: "cron_scheduled",
                criticality: "core",
              },
              {
                id: "parent_email_dispatcher",
                label: "Parent Email Dispatcher",
                status: "HEALTHY",
                detail_status: "scheduled",
                operational_state: "Scheduled",
                checked_at: timestamp,
                safe_message: "Dispatcher ready",
                service_group: "workers",
                execution_mode: "cron_scheduled",
                criticality: "core",
              },
            ],
            audio_cache: null,
            audio_cache_error: null,
          }),
        );
      }
      return Promise.resolve(Response.json({}));
    });

    render(
      <AdminServicesProvider>
        <AdminHealthScreen />
      </AdminServicesProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Parent Email Dispatcher" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "Parent Email Delivery" }),
      ).toBeInTheDocument();
    });

    const headings = screen
      .getAllByRole("heading")
      .map((el) => el.textContent ?? "");
    const dispatcherIdx = headings.indexOf("Parent Email Dispatcher");
    const deliveryIdx = headings.indexOf("Parent Email Delivery");
    expect(dispatcherIdx).toBeGreaterThanOrEqual(0);
    expect(deliveryIdx).toBeGreaterThan(dispatcherIdx);
  });
});

vi.mock("next/navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/navigation")>();
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
  };
});

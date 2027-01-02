import type {
  AuthChangeEvent,
  Session,
  SupabaseClient,
} from "@supabase/supabase-js";
import ProtectedAdminLayout from "@/app/admin/(protected)/layout";
import { createSupabaseAdminAuthService } from "@/lib/supabase/admin-auth-service";
import { makePageFile } from "@/test/fixtures/page-photo";
import { scanWords } from "@/test/fixtures/scan-words";
import { withSignedInParent } from "@/test/fixtures/auth-service-fixture";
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

import { AdminBookDetailScreen } from "@/components/admin/admin-book-detail-screen";
import { AdminOcrReviewScreen } from "@/components/admin/admin-ocr-review-screen";
import { ParentMyBooksScreen } from "@/components/books/parent-my-books-screen";
import { ParentPrivateBookManager } from "@/components/books/parent-private-book-manager";
import {
  AdminServicesContext,
  type AdminServices,
} from "@/components/providers/admin-services-provider";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { BookScannerScreen } from "@/components/reading/book-scanner-screen";
import {
  AiTaskCenterContext,
  AiTaskCenterProvider,
} from "@/components/tasks/ai-task-center-provider";
import { GlobalTaskCenter } from "@/components/tasks/global-task-center";
import {
  AdminOcrJobQueuedSignal,
  createAdminPageService,
  type AdminOcrJobDTO,
} from "@/lib/api/admin-page-service";
import {
  ACTOR_SWITCH_BROADCAST_KEY,
  clearGlobalTasksMemoryCache,
  type GlobalTasksService,
} from "@/lib/api/global-tasks-service";
import { createRevisionService } from "@/lib/api/revision-service";
import {
  ADMIN_BOOK_ID,
  ADMIN_PAGE_ID,
  adminR2Fixture,
  createAdminServiceFixture,
  withAdminFixture,
  workflowFixture,
} from "@/test/fixtures/admin-service-fixture";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";
import type {
  AdminBookDTO,
  AdminPageListItemUI,
  AdminPageRevisionDetailDTO,
} from "@/types/admin";
import type {
  GlobalTaskItem,
  GlobalTaskListResponse,
} from "@/types/global-tasks";
import type { ParentPrivateBookDetailDTO } from "@/types/parent-private-book";

const { requireAppRoleMock } = vi.hoisted(() => ({
  requireAppRoleMock: vi.fn(),
}));
vi.mock("@/lib/auth/server-authorization", () => ({
  requireAppRole: requireAppRoleMock,
}));

const { pushMock, replaceMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
    refresh: vi.fn(),
  }),
  usePathname: () => "/book-scanner",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "offline-ocr-queue-token" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const PAGE_ID = "22222222-2222-4222-8222-222222222222";
const REV_1_ID = "33333333-3333-4333-8333-333333333333";
const REV_2_ID = "44444444-4444-4444-8444-444444444444";
const SCAN_JOB_ID = "55555555-5555-4555-8555-555555555555";
const ADMIN_JOB_1_ID = "66666666-6666-4666-8666-666666666666";
const ADMIN_JOB_2_ID = "77777777-7777-4777-8777-777777777777";
const TIMESTAMP = "2026-11-26T10:15:00Z";

const scanText = "Chú mèo con chạy ra sân đón nắng mai.";
const scanTokens = scanWords(scanText);
const completedScanResult = {
  scan_job_id: SCAN_JOB_ID,
  review_status: "APPROVED" as const,
  request_id: "req-offline-recovery-01",
  idempotency_key: null,
  status: "SUCCEEDED" as const,
  ocr_text: scanText,
  word_count: scanTokens.length,
  words: scanTokens,
  provenance: {
    engine: "paddleocr_vietocr_dual",
    device: "cuda" as const,
    engine_statuses: {
      paddleocr: "success",
      vietocr: "success",
      tesseract: "success",
    },
    model_profile: "FLOW1_EXTERNAL_TRDG",
    checkpoint_sha256: "abc123",
    model_load_status: "loaded",
    cloud_ocr_used: false,
    elapsed_ms: 1500,
  },
  matched: false,
  matched_book_id: null,
  matched_book_title: null,
  match_confidence: 0,
  matched_page: null,
  message: "Đã nhận diện văn bản tiếng Việt.",
};

beforeEach(() => {
  installApiFetchFixture();
  pushMock.mockReset();
  replaceMock.mockReset();
  window.sessionStorage.clear();
  clearGlobalTasksMemoryCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Offline OCR worker durable queueing across Parent, Admin, and Global Task Center", () => {
  it("Flow 1: BookScannerScreen queues offline without erroring, preserves job across reload without cancelling, and displays OCR result when worker returns", async () => {
    const user = userEvent.setup();
    let workerOnline = false;
    let jobCompleted = false;
    let cancelCalls = 0;
    let pollCalls = 0;

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const method = (init?.method ?? "GET").toUpperCase();

      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: workerOnline,
            workers: workerOnline ? [{ worker_id: "win-1", online: true }] : [],
            queue: { queued: jobCompleted ? 0 : 1 },
          },
        });
      }
      if (path === "/reading/scan-page-ocr/jobs" && method === "GET") {
        return Response.json({
          worker_online: workerOnline,
          jobs:
            pollCalls > 0 && !jobCompleted
              ? [
                  {
                    job_id: SCAN_JOB_ID,
                    child_id: TEST_CHILD_ID,
                    status: "QUEUED",
                    worker_online: workerOnline,
                    created_at: TIMESTAMP,
                    updated_at: TIMESTAMP,
                    file_name: "trang-1.png",
                    queue_position: 1,
                    error_code: null,
                    error_message: null,
                    result: null,
                  },
                ]
              : [],
        });
      }
      if (path === "/reading/scan-page-ocr/jobs" && method === "POST") {
        pollCalls += 1;
        return Response.json(
          {
            job_id: SCAN_JOB_ID,
            child_id: TEST_CHILD_ID,
            status: "QUEUED",
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
            file_name: "trang-1.png",
            queue_position: 1,
            error_code: null,
            error_message: null,
            result: null,
          },
          { status: 202 },
        );
      }
      if (
        path === `/reading/scan-page-ocr/jobs/${SCAN_JOB_ID}` &&
        method === "GET"
      ) {
        pollCalls += 1;
        return Response.json({
          job_id: SCAN_JOB_ID,
          child_id: TEST_CHILD_ID,
          status: jobCompleted ? "SUCCEEDED" : "QUEUED",
          worker_online: workerOnline,
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
          file_name: "trang-1.png",
          queue_position: jobCompleted ? null : 1,
          error_code: null,
          error_message: null,
          result: jobCompleted ? completedScanResult : null,
        });
      }
      if (
        path === `/reading/scan-page-ocr/jobs/${SCAN_JOB_ID}` &&
        method === "DELETE"
      ) {
        cancelCalls += 1;
        return Response.json({
          job_id: SCAN_JOB_ID,
          child_id: TEST_CHILD_ID,
          status: "CANCELLED",
          worker_online: workerOnline,
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
          file_name: "trang-1.png",
          queue_position: null,
          error_code: null,
          error_message: null,
          result: null,
        });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    const firstRender = render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          {withSignedInParent(<BookScannerScreen />)}
        </AppServicesProvider>
      </WithSelectedChild>,
    );

    // 1. Offline top banner reassures parents they can still capture/upload into queue
    const banner = await screen.findByTestId("ocr-worker-offline-banner");
    expect(banner).toHaveTextContent(/Đang tạm dừng nhận diện chữ/i);
    expect(banner).toHaveTextContent(/vẫn có thể tải trang lên/i);

    // 2. Upload page while worker is offline -> calm queued card with queue position & actions
    const input = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;
    await user.upload(input, makePageFile("trang-1.png"));

    const queuedCard = await screen.findByTestId("async-ocr-job-card");
    expect(queuedCard).toHaveTextContent(/Đã lưu trang sách trong hàng chờ/i);
    expect(screen.getByTestId("ocr-queue-position")).toHaveTextContent("#1");
    expect(screen.getByTestId("check-queued-ocr-now")).toBeInTheDocument();
    expect(screen.getByTestId("scan-another-while-queued")).toBeInTheDocument();
    expect(screen.getByTestId("cancel-queued-ocr-job")).toBeInTheDocument();

    // 3. Unmount (simulate leaving/reloading page) -> MUST NOT cancel the queued job!
    firstRender.unmount();
    expect(cancelCalls).toBe(0);

    // 4. Remount -> restores queued job from GET /reading/scan-page-ocr/jobs?active_only=true
    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          {withSignedInParent(<BookScannerScreen />)}
        </AppServicesProvider>
      </WithSelectedChild>,
    );

    expect(await screen.findByTestId("async-ocr-job-card")).toHaveTextContent(
      /Đã lưu trang sách trong hàng chờ/i,
    );

    // 5. Simulate laptop turning back on and completing the OCR job -> click "Kiểm tra lại ngay"
    workerOnline = true;
    jobCompleted = true;
    await user.click(screen.getByTestId("check-queued-ocr-now"));

    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      "Chú mèo con chạy ra sân đón nắng mai.",
    );
    expect(cancelCalls).toBe(0);
  });

  it("Flow 2: ParentPrivateBookManager displays distinct offline queued badge/banner and uses gentle >=12s polling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let workerOnline = false;
    let submissionDone = false;
    let detailFetches = 0;

    const SUB_ID = "99999999-9999-4999-8999-999999999999";
    const BATCH_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const HASH_DONE = "1".repeat(64);

    const buildDetail = (): ParentPrivateBookDetailDTO => ({
      book: {
        id: BOOK_ID,
        title: "Truyện Gia Đình Bé An",
        author: "Ba Mẹ",
        min_grade: 1,
        max_grade: 2,
        lifecycle_status: "ACTIVE",
        visibility_scope: "PARENT_PRIVATE",
        moderation_status: "ACTIVE",
        suspended_reason: null,
        source_declaration: "Sách giấy gia đình mua",
        committed_page_count: 0,
        pending_submission_count: submissionDone ? 0 : 1,
        flagged_submission_count: 0,
        failed_submission_count: 0,
        ready_to_add_count: submissionDone ? 1 : 0,
        readable_for_children: false,
        has_held_multipage_batch: false,
        privacy_notice: "Sách riêng của gia đình.",
        created_at: TIMESTAMP,
      },
      pages: [],
      submissions: [
        {
          id: SUB_ID,
          book_id: BOOK_ID,
          batch_id: BATCH_ID,
          batch_total_pages: 1,
          source_page_number: 1,
          target_page_number: 1,
          source_file_name: "trang-1.jpg",
          source_format: "IMAGE",
          image_width: 800,
          image_height: 1000,
          image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/image`,
          source_type: "OWNED_PHYSICAL_BOOK",
          source_type_label: "Sách giấy gia đình sở hữu",
          source_note: null,
          submission_version: 1,
          optimistic_lock_version: 1,
          workflow_status: submissionDone ? "PASSED_READY_TO_ADD" : "CHECKING",
          workflow_status_label: submissionDone
            ? "Sẵn sàng thêm vào sách"
            : "Đang kiểm tra…",
          ocr_status: submissionDone ? "COMPLETED" : "PENDING",
          ocr_text: submissionDone ? "Con mèo trèo cây cau." : null,
          ocr_error_code: null,
          is_image_only: false,
          proofread_status: submissionDone ? "COMPLETED" : "PENDING",
          proofread_text: submissionDone ? "Con mèo trèo cây cau." : null,
          proofread_suggestions: [],
          uncertain_word_indices: [],
          proofread_error_code: null,
          spelling_accepted: true,
          candidate_text: submissionDone ? "Con mèo trèo cây cau." : null,
          candidate_hash: submissionDone ? HASH_DONE : null,
          tool_check_status: submissionDone ? "PASSED" : "PENDING",
          tool_check_suitability: submissionDone ? "SUITABLE" : null,
          tool_check_scope: {
            modality: submissionDone ? "TEXT_AND_FULL_PAGE_IMAGE" : "TEXT_ONLY",
            covers_all_chunks: submissionDone,
            chunks_checked: submissionDone ? 1 : 0,
            total_chunks: 1,
            image_visual_safety_checked: submissionDone,
            requires_admin_visual_review: false,
            copyright_scanner_status: "NOT_CONFIGURED",
            local_ai_enforced: true,
          },
          tool_check_findings_count: 0,
          tool_check_parent_notice: null,
          tool_check_policy_blocked: false,
          tool_check_workflow_id: null,
          tool_check_error_code: null,
          provider_events: [],
          can_add_to_book: submissionDone,
          can_request_admin_review: false,
          can_retry: false,
          admin_decision: null,
          admin_decision_reason: null,
          approved_snapshot_hash: null,
          approved_submission_version: null,
          committed_page_id: null,
          committed_revision_id: null,
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
        },
      ],
    });

    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/health") {
        return Response.json({
          status: "ok",
          ocr: {
            mode: "remote_worker",
            ready: workerOnline,
            workers: workerOnline ? [{ worker_id: "win-1", online: true }] : [],
            queue: { queued: submissionDone ? 0 : 1 },
          },
        });
      }
      if (path === `/books/my-books/${BOOK_ID}`) {
        detailFetches += 1;
        return Response.json(buildDetail());
      }
      if (path === `/books/my-books/${BOOK_ID}/assets`) {
        return Response.json({ book_id: BOOK_ID, assets: [] });
      }
      if (path === `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/image`) {
        return new Response(new Blob(["img"]), { status: 200 });
      }
      throw new Error(`Unexpected fetch path: ${path}`);
    });

    render(<ParentPrivateBookManager bookId={BOOK_ID} />);

    // Offline banner & distinct amber queued badge appear
    expect(
      await screen.findByTestId("private-book-worker-offline-notice"),
    ).toHaveTextContent(/Đang tạm dừng nhận diện chữ/i);
    expect(
      await screen.findByTestId("submission-queued-offline-badge"),
    ).toHaveTextContent(/Đã lưu trong hàng chờ — Đang chờ hệ thống sẵn sàng/i);
    expect(
      screen.getByTestId("private-book-ocr-queue-banner"),
    ).toHaveTextContent(/Đã lưu 1 trang/i);
    expect(screen.queryByTestId(`submission-progress-${SUB_ID}`)).toBeNull();

    const fetchesBeforeWait = detailFetches;
    // Advance 6s while offline -> MUST NOT spam a 3s poll tick!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(detailFetches).toBe(fetchesBeforeWait);

    // Laptop turns back on & finishes OCR -> next gentle 12s tick transitions cleanly!
    workerOnline = true;
    submissionDone = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_000);
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("submission-queued-offline-badge"),
      ).not.toBeInTheDocument();
    });
    expect(
      await screen.findByText(/Con mèo trèo cây cau/i),
    ).toBeInTheDocument();
  });

  it("Flow 3: Admin single upload, reupload, reprocess, BookDetailScreen, and OcrReviewScreen handle offline queued state cleanly without errors", async () => {
    // 3a. Single upload + reupload + reprocess services resolve/signal cleanly when worker_online=false (no 100-poll hang!)
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        path === `/books/admin/catalog/${BOOK_ID}/pages/jobs` &&
        method === "POST"
      ) {
        return Response.json(
          {
            id: ADMIN_JOB_1_ID,
            job_kind: "ADMIN_PAGE_UPLOAD",
            status: "QUEUED",
            book_id: BOOK_ID,
            page_id: PAGE_ID,
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
          },
          { status: 202 },
        );
      }
      if (
        path === `/books/admin/catalog/${BOOK_ID}/pages` &&
        method === "GET"
      ) {
        return Response.json([]);
      }
      if (
        path === `/books/admin/pages/${PAGE_ID}/reupload-ocr/jobs` &&
        method === "POST"
      ) {
        return Response.json(
          {
            id: ADMIN_JOB_2_ID,
            job_kind: "ADMIN_PAGE_REUPLOAD",
            status: "QUEUED",
            book_id: BOOK_ID,
            page_id: PAGE_ID,
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
          },
          { status: 202 },
        );
      }
      if (
        path === `/books/admin/pages/${PAGE_ID}/reprocess/jobs` &&
        method === "POST"
      ) {
        return Response.json(
          {
            id: ADMIN_JOB_2_ID,
            job_kind: "ADMIN_PAGE_REPROCESS",
            status: "QUEUED",
            book_id: BOOK_ID,
            page_id: PAGE_ID,
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
          },
          { status: 202 },
        );
      }
      throw new Error(`Unexpected Admin API call: ${method} ${path}`);
    });

    const pageSvc = createAdminPageService({
      pollIntervalMs: 10,
      maxPollAttempts: 5,
    });
    const progressLog: Array<{ status: string; summary_message?: string }> = [];
    await pageSvc.upload(
      BOOK_ID,
      [
        {
          client_id: "0-page.png",
          file_name: "page.png",
          mime_type: "image/png",
          size_bytes: 16,
          upload_kind: "image",
          file: makePageFile("page.png"),
        },
      ],
      (p) => progressLog.push(p),
    );
    expect(
      progressLog.some(
        (p) =>
          p.status === "QUEUED_OFFLINE" &&
          (p.summary_message ?? "").includes("hàng chờ"),
      ),
    ).toBe(true);
    expect(progressLog.some((p) => p.status === "FAILED")).toBe(false);

    // Reupload emits typed AdminOcrJobQueuedSignal (NOT a 503 error!)
    await expect(
      pageSvc.replaceImageAndReprocess(PAGE_ID, makePageFile("new.png")),
    ).rejects.toBeInstanceOf(AdminOcrJobQueuedSignal);

    // Reprocess emits typed AdminOcrJobQueuedSignal (NOT a 503 error!)
    const revSvc = createRevisionService({
      pollIntervalMs: 10,
      maxPollAttempts: 5,
    });
    await expect(revSvc.reprocess(PAGE_ID)).rejects.toBeInstanceOf(
      AdminOcrJobQueuedSignal,
    );

    // 3b. AdminBookDetailScreen renders offline queued banner + per-page badges surviving reload
    const bookDto: AdminBookDTO = {
      id: BOOK_ID,
      title: "Tiếng Việt Lớp 2",
      name: "Tập 1",
      author: "ViRead",
      min_grade: 2,
      max_grade: 2,
      lifecycle_status: "ACTIVE",
    };
    const existingPage: AdminPageListItemUI = {
      book_id: BOOK_ID,
      page_number: 1,
      processing: {
        page_id: PAGE_ID,
        page_revision_id: REV_1_ID,
        revision_no: 1,
        verification_status: "NEEDS_REVIEW",
        lifecycle_status: "ACTIVE",
        ocr_preview_metadata: {},
        verified_at: null,
        current_verified_revision_id: null,
      },
      text_preview: "Bầu trời xanh ngắt",
    };
    const queuedJobs: AdminOcrJobDTO[] = [
      {
        id: ADMIN_JOB_1_ID,
        job_kind: "ADMIN_PAGE_UPLOAD",
        status: "QUEUED",
        book_id: BOOK_ID,
        page_id: "88888888-8888-4888-8888-888888888888",
        worker_online: false,
      },
      {
        id: ADMIN_JOB_2_ID,
        job_kind: "ADMIN_PAGE_REPROCESS",
        status: "QUEUED",
        book_id: BOOK_ID,
        page_id: PAGE_ID,
        worker_online: false,
      },
    ];

    const detailServices = {
      books: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => bookDto),
        create: vi.fn(),
        update: vi.fn(),
        retire: vi.fn(),
      },
      pages: {
        list: vi.fn(async () => [existingPage]),
        listOcrJobs: vi.fn(async () => queuedJobs),
        getImage: vi.fn(),
        replaceImageAndReprocess: vi.fn(),
        upload: vi.fn(),
        reload: vi.fn(),
        updateStatus: vi.fn(),
        retire: vi.fn(),
      },
    } as unknown as AdminServices;

    render(
      <AdminServicesContext.Provider value={detailServices}>
        <AdminBookDetailScreen bookId={BOOK_ID} />
      </AdminServicesContext.Provider>,
    );

    const bookBanner = await screen.findByTestId("admin-book-ocr-queue-banner");
    expect(bookBanner).toHaveTextContent(
      /Đã lưu 2 trang trong hàng chờ xử lý — Tự động xử lý ngay khi dịch vụ nhận diện chữ hoạt động trở lại/i,
    );
    expect(screen.getByTestId("admin-queued-new-page-badge")).toHaveTextContent(
      /Trang mới #1/i,
    );
    expect(within(bookBanner).queryByRole("progressbar")).toBeNull();
    expect(screen.getByTestId("admin-page-queued-ocr-badge")).toHaveTextContent(
      /Đã lưu trong hàng chờ/i,
    );

    // 3c. AdminOcrReviewScreen restores queued job on mount & handles reprocess queued signal calmly (not error!)
    const revDetail: AdminPageRevisionDetailDTO = {
      page_id: PAGE_ID,
      page_revision_id: REV_1_ID,
      revision_no: 1,
      verification_status: "NEEDS_REVIEW",
      lifecycle_status: "ACTIVE",
      draft_text: "Bầu trời xanh ngắt",
      words: [
        {
          word_index: 0,
          line_index: 0,
          text: "Bầu",
          normalized_text: "bầu",
          bbox: [0.1, 0.1, 0.1, 0.05],
          ocr_confidence: 0.95,
        },
      ],
      ocr_metadata: {},
      created_at: TIMESTAMP,
      verified_at: null,
      verified_by: null,
    };

    const reviewServices = {
      books: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => bookDto),
        create: vi.fn(),
        update: vi.fn(),
        retire: vi.fn(),
      },
      pages: {
        list: vi.fn(async () => [existingPage]),
        listOcrJobs: vi.fn(async () => [queuedJobs[1]]),
        getImage: vi.fn(async () => ({
          page_id: PAGE_ID,
          page_revision_id: REV_1_ID,
          page_number: 1,
          preview_url: "https://example.com/page-1.png",
          width: 800,
          height: 1000,
        })),
        replaceImageAndReprocess: vi.fn(),
        upload: vi.fn(),
        reload: vi.fn(async () => existingPage.processing),
        updateStatus: vi.fn(),
        retire: vi.fn(),
      },
      ocr: {
        getRevision: vi.fn(async () => revDetail),
        saveDraft: vi.fn(),
        aiCorrectText: vi.fn(),
        runCombinedWorkflow: vi.fn(),
        getLatestWorkflow: vi.fn(async () => null),
        updateWorkflowCandidate: vi.fn(),
        decideWorkflowSafety: vi.fn(),
        decideWorkflowImageSafety: vi.fn(),
        retryWorkflow: vi.fn(),
      },
      revisions: {
        list: vi.fn(async () => [
          {
            page_revision_id: REV_1_ID,
            revision_no: 1,
            verification_status: "NEEDS_REVIEW",
            is_current_verified: false,
            created_at: TIMESTAMP,
            verified_at: null,
          },
        ]),
        createDraft: vi.fn(),
        verify: vi.fn(),
        reprocess: vi.fn(async () => {
          throw new AdminOcrJobQueuedSignal(
            queuedJobs[1],
            "Đã lưu yêu cầu chạy lại OCR trong hàng chờ — Tự động xử lý ngay khi máy chủ OCR bật lại",
          );
        }),
      },
    } as unknown as AdminServices;

    render(
      <AdminServicesContext.Provider value={reviewServices}>
        <AdminOcrReviewScreen bookId={BOOK_ID} pageId={PAGE_ID} />
      </AdminServicesContext.Provider>,
    );

    expect(
      await screen.findByTestId("admin-review-ocr-queued-banner"),
    ).toHaveTextContent(
      /Đã lưu 1 trang trong hàng chờ xử lý — Tự động xử lý ngay khi dịch vụ nhận diện chữ hoạt động trở lại/i,
    );
    expect(screen.queryByTestId("admin-review-ocr-queued-progress")).toBeNull();
    expect(REV_2_ID).toBeTruthy();
  });

  it.each([
    ["QUEUED", false, 2, null],
    ["QUEUED", true, 8, null],
    ["FAILED_RETRYABLE", true, 12, null],
    ["RUNNING", true, null, null],
    ["RUNNING", true, 46, 46],
  ] as const)(
    "separates the queue position from page numbers and OCR progress (%s, online=%s, stage=%s)",
    async (status, online, progress, expected) => {
      const services = createAdminServiceFixture();
      const job: AdminOcrJobDTO = {
        id: ADMIN_JOB_1_ID,
        book_id: ADMIN_BOOK_ID,
        job_kind: "ADMIN_PAGE_UPLOAD",
        status,
        worker_online: online,
        progress_pct: progress,
        queue_position: status === "QUEUED" ? 2 : null,
        file_name: "hai-trang.pdf",
      };
      apiFetchFixture.mockImplementation(async (input) => {
        if (new URL(String(input)).pathname === "/health")
          return Response.json({ status: "ok", ocr: { ready: online } });
        throw new Error("Unexpected OCR request");
      });
      render(
        withAdminFixture(<AdminBookDetailScreen bookId={ADMIN_BOOK_ID} />, {
          ...services,
          pages: { ...services.pages, listOcrJobs: async () => [job] },
        }),
      );
      const banner = await screen.findByTestId("admin-book-ocr-queue-banner");
      const bar = within(banner).queryByRole("progressbar");
      if (expected === null) {
        expect(bar).toBeNull();
        expect(banner).not.toHaveTextContent(/\d+%/);
      } else {
        expect(bar).toHaveAttribute("aria-valuenow", String(expected));
        expect(banner).toHaveTextContent("Ước tính");
      }
      if (status === "QUEUED") {
        expect(banner).toHaveTextContent("Vị trí #2");
        expect(banner).not.toHaveTextContent("Trang mới #1");
      }
    },
  );

  it.each(["status read", "cancel response"])(
    "shows cancellation once when the %s arrives first",
    async (first) => {
      const services = createAdminServiceFixture();
      const job: AdminOcrJobDTO = {
        id: ADMIN_JOB_2_ID,
        book_id: ADMIN_BOOK_ID,
        page_id: ADMIN_PAGE_ID,
        job_kind: "ADMIN_PAGE_REPROCESS",
        status: "QUEUED",
        worker_online: false,
      };
      const cancelled = { ...job, status: "CANCELLED" as const };
      const response = Promise.withResolvers<AdminOcrJobDTO>();
      const cancelOcrJob = vi.fn(() => response.promise);
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/health")
          return Response.json({ status: "ok", ocr: { ready: false } });
        if (path === `/books/admin/ocr-jobs/${job.id}`)
          return Response.json(cancelled);
        throw new Error(`Unexpected OCR request: ${path}`);
      });
      render(
        withAdminFixture(
          <AdminOcrReviewScreen
            bookId={ADMIN_BOOK_ID}
            pageId={ADMIN_PAGE_ID}
          />,
          {
            ...services,
            pages: {
              ...services.pages,
              listOcrJobs: async () => [job],
              cancelOcrJob,
            },
          },
        ),
      );
      fireEvent.click(await screen.findByTestId("admin-review-cancel-ocr-job"));
      expect(cancelOcrJob).toHaveBeenCalledWith(job.id);
      if (first === "status read") {
        fireEvent(document, new Event("visibilitychange"));
        await waitFor(() =>
          expect(
            screen.queryByTestId("admin-review-ocr-queued-banner"),
          ).toBeNull(),
        );
      }
      await act(async () => response.resolve(cancelled));
      expect(screen.queryByTestId("admin-review-ocr-queued-banner")).toBeNull();
      expect(screen.queryByText(/Không thể chạy lại nhận diện chữ/)).toBeNull();
      expect(
        screen.getAllByText("Đã hủy yêu cầu chờ chạy OCR cho trang này."),
      ).toHaveLength(1);
      expect(services.revisions.reprocess).not.toHaveBeenCalled();
    },
  );

  it("waits for the initial page revision before polling a restored OCR job", async () => {
    const services = createAdminServiceFixture();
    const initial = Promise.withResolvers<AdminPageRevisionDetailDTO>();
    services.ocr.getRevision.mockReturnValue(initial.promise);
    const queued: AdminOcrJobDTO = {
      id: ADMIN_JOB_2_ID,
      book_id: ADMIN_BOOK_ID,
      page_id: ADMIN_PAGE_ID,
      job_kind: "ADMIN_PAGE_REPROCESS",
      status: "QUEUED",
      worker_online: false,
    };
    const readJob = vi.fn(() => Response.json(queued));
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/health")
        return Response.json({ status: "ok", ocr: { ready: false } });
      if (path === `/books/admin/ocr-jobs/${queued.id}`) return readJob();
      throw new Error(`Unexpected OCR request: ${path}`);
    });
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        {
          ...services,
          pages: { ...services.pages, listOcrJobs: async () => [queued] },
        },
      ),
    );
    await waitFor(() => expect(services.ocr.getRevision).toHaveBeenCalled());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const returnToTab = async () => {
      fireEvent(document, new Event("visibilitychange"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
      });
    };
    await returnToTab();
    expect(readJob).not.toHaveBeenCalled();
    await act(async () => initial.resolve(adminR2Fixture));
    expect(screen.getByTestId("admin-review-ocr-queued-banner")).toBeVisible();
    expect(screen.queryByTestId("admin-review-ocr-queued-progress")).toBeNull();
    await returnToTab();
    expect(readJob).toHaveBeenCalledTimes(1);
  });

  it.each([
    "visible tab",
    "tab returns as the banner appears",
    "task feed refreshes during polling",
    "task feed account changes during revision load",
    "initial empty queue arrives late",
    "manual check during revision load",
    "worker finishes before cancellation",
    "server actor changes",
    "server actor stays the same",
    "cross-tab login to another account",
    "cross-tab login to same account",
    "cross-tab logout",
    "book changes",
    "page changes",
    "screen unmounts",
  ])(
    "auto-polls a stored-image reread, waits for its slow revision and follows the existing AI review (%s)",
    async (timing) => {
      const services = createAdminServiceFixture();
      const actorA = "88000000-0000-4000-8000-000000000001";
      const actorB = "88000000-0000-4000-8000-000000000002";
      let actorId = actorA;
      const protectedRoute =
        timing.startsWith("server actor") || timing.startsWith("cross-tab");
      const authListeners = new Set<
        (event: AuthChangeEvent, session: Session | null) => void
      >();
      const auth = createSupabaseAdminAuthService({
        auth: {
          onAuthStateChange: (
            listener: (event: AuthChangeEvent, session: Session | null) => void,
          ) => {
            authListeners.add(listener);
            return {
              data: {
                subscription: {
                  unsubscribe: () => authListeners.delete(listener),
                },
              },
            };
          },
        },
      } as unknown as SupabaseClient);
      const notifyAuth = (event: AuthChangeEvent, id: string) => {
        for (const listener of authListeners)
          listener(event, { user: { id } } as Session);
      };
      const queued: AdminOcrJobDTO = {
        id: ADMIN_JOB_2_ID,
        job_kind: "ADMIN_PAGE_REPROCESS",
        status: "QUEUED",
        book_id: ADMIN_BOOK_ID,
        page_id: ADMIN_PAGE_ID,
        worker_online: false,
      };
      const draft: AdminPageRevisionDetailDTO = {
        ...adminR2Fixture,
        verification_status: "NEEDS_REVIEW",
        verified_at: null,
        verified_by: null,
        draft_text: "Be",
        words: [
          { ...adminR2Fixture.words[0], text: "Be", normalized_text: "be" },
        ],
      };
      const next = {
        ...draft,
        page_revision_id: "84000000-0000-4000-8000-000000000003",
        revision_no: 3,
        draft_text: "Bé",
        words: [{ ...draft.words[0], text: "Bé", normalized_text: "bé" }],
      };
      const delayed = Promise.withResolvers<AdminPageRevisionDetailDTO>();
      services.ocr.getRevision.mockImplementation(async (_, revisionId) =>
        revisionId === next.page_revision_id ? delayed.promise : draft,
      );
      services.revisions.list
        .mockResolvedValueOnce([{ ...draft, is_current_verified: false }])
        .mockImplementation(async () =>
          actorId === actorB
            ? [{ ...draft, is_current_verified: false }]
            : [
                { ...next, is_current_verified: false },
                { ...draft, is_current_verified: false },
              ],
        );
      services.revisions.reprocess.mockRejectedValue(
        new AdminOcrJobQueuedSignal(queued, "Đang chờ OCR"),
      );
      services.ocr.getLatestWorkflow.mockImplementation(
        async (_, revisionId) =>
          revisionId === next.page_revision_id
            ? {
                ...workflowFixture,
                workflow_id: "85000000-0000-4000-8000-000000000003",
                page_revision_id: next.page_revision_id,
                status: "PROOFREADING",
                stage: "PROOFREADING",
                safety_status: "PENDING",
                progress: { completed_chunks: 0, total_chunks: 1 },
                candidate_text: null,
                candidate_hash: null,
                proofread_text: null,
                proofread_output_hash: null,
                safety_input_hash: null,
                hash_match: false,
                suitability: null,
              }
            : {
                ...workflowFixture,
                image_review_required: true,
                proofread_text: draft.draft_text,
                candidate_text: draft.draft_text,
                page_review_complete: false,
                safety_metadata: {
                  content_hash: workflowFixture.candidate_hash,
                  page_review_status: "REVIEW_REQUIRED",
                  page_review_reason: "READERS_DISAGREE",
                  readers_rechecked: true,
                },
              },
      );
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/health")
          return Response.json({ status: "ok", ocr: { ready: false } });
        if (path === "/studio/admin/tasks")
          return Response.json({
            actor_id: actorId,
            actor_role: "admin",
            tasks: [],
            active_count: 0,
            waiting_review_count: 0,
            failed_count: 0,
            completed_count: 0,
            worker_online: false,
            recommended_poll_ms: 15000,
          });
        if (path !== `/books/admin/ocr-jobs/${queued.id}`)
          throw new Error(`Unexpected OCR request: ${path}`);
        return Response.json({
          ...queued,
          status: "SUCCEEDED",
          revision_id: next.page_revision_id,
          worker_online: true,
        });
      });

      const restored = Promise.withResolvers<readonly AdminOcrJobDTO[]>();
      const cancelOcrJob = vi.fn(async () => ({
        ...queued,
        status: "SUCCEEDED" as const,
        revision_id: next.page_revision_id,
      }));
      const reviewServices: AdminServices = {
        ...services,
        ...(protectedRoute ? { auth } : {}),
        pages: {
          ...services.pages,
          cancelOcrJob,
          ...(timing === "initial empty queue arrives late"
            ? { listOcrJobs: () => restored.promise }
            : {}),
        },
      };
      const initialAck = vi.fn();
      const refreshedAck = vi.fn();
      const feedRefresh = timing === "task feed refreshes during polling";
      const feedSwitch =
        timing === "task feed account changes during revision load";
      const review = (
        refreshing: boolean,
        bookId = ADMIN_BOOK_ID,
        pageId = ADMIN_PAGE_ID,
      ) =>
        withAdminFixture(
          <AiTaskCenterProvider enabled={false}>
            <AiTaskCenterContext.Consumer>
              {(ctx) => (
                <AiTaskCenterContext.Provider
                  value={
                    (feedRefresh || feedSwitch) && ctx
                      ? {
                          ...ctx,
                          actorId,
                          scopeKey: `admin:${actorId}`,
                          isRefreshing: refreshing,
                          markTaskAlertSeen: refreshing
                            ? refreshedAck
                            : initialAck,
                        }
                      : null
                  }
                >
                  <AdminOcrReviewScreen bookId={bookId} pageId={pageId} />
                </AiTaskCenterContext.Provider>
              )}
            </AiTaskCenterContext.Consumer>
          </AiTaskCenterProvider>,
          reviewServices,
        );
      const securedReview = async (id: string) => {
        actorId = id;
        requireAppRoleMock.mockResolvedValueOnce({ id });
        return withAdminFixture(
          await ProtectedAdminLayout({
            children: (
              <AdminOcrReviewScreen
                bookId={ADMIN_BOOK_ID}
                pageId={ADMIN_PAGE_ID}
              />
            ),
          }),
          reviewServices,
        );
      };
      const view = render(
        protectedRoute ? await securedReview(actorA) : review(false),
      );
      const reread = await screen.findByRole("button", {
        name: "Đọc lại ảnh đã lưu",
      });
      const banner = "admin-review-ocr-queued-banner";
      // A tab can return as soon as the queue is painted, before passive effects.
      const returning = timing === "tab returns as the banner appears";
      const observer = new MutationObserver(() => {
        if (
          !document.querySelector(
            '[data-testid="admin-review-ocr-queued-banner"]',
          )
        )
          return;
        observer.disconnect();
        document.dispatchEvent(new Event("visibilitychange"));
      });
      try {
        if (returning)
          observer.observe(view.container, { childList: true, subtree: true });
        fireEvent.click(reread);
        await screen.findByTestId(banner);
      } finally {
        observer.disconnect();
      }
      if (!returning) fireEvent(document, new Event("visibilitychange"));
      if (feedRefresh) view.rerender(review(true));
      if (timing === "initial empty queue arrives late")
        await act(async () => restored.resolve([]));
      await waitFor(
        () =>
          expect(services.ocr.getRevision).toHaveBeenCalledWith(
            ADMIN_PAGE_ID,
            next.page_revision_id,
          ),
        { timeout: 3000 },
      );
      // Let React commit the polling update before the delayed HTTP result arrives.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (feedRefresh) view.rerender(review(false));
      if (feedSwitch) {
        actorId = actorB;
        view.rerender(review(true));
      }
      if (timing === "manual check during revision load") {
        fireEvent.click(screen.getByTestId("admin-review-check-ocr-now"));
      }
      if (timing === "worker finishes before cancellation") {
        await act(async () => {
          fireEvent.click(screen.getByTestId("admin-review-cancel-ocr-job"));
        });
        expect(cancelOcrJob).toHaveBeenCalledWith(queued.id);
        expect(screen.getByTestId(banner)).toBeVisible();
      }
      if (timing === "server actor changes")
        view.rerender(await securedReview(actorB));
      if (timing === "server actor stays the same")
        view.rerender(await securedReview(actorA));
      if (timing === "cross-tab login to another account")
        act(() => notifyAuth("SIGNED_IN", actorB));
      if (timing === "cross-tab login to same account") {
        act(() => notifyAuth("SIGNED_IN", actorA));
        act(() => notifyAuth("TOKEN_REFRESHED", actorA));
      }
      if (timing === "cross-tab login to another account") {
        expect(replaceMock).toHaveBeenCalledExactlyOnceWith("/admin/login");
        expect(screen.queryByTestId(banner)).not.toBeInTheDocument();
      }
      if (timing === "cross-tab logout")
        act(() =>
          window.dispatchEvent(
            new StorageEvent("storage", {
              key: ACTOR_SWITCH_BROADCAST_KEY,
              newValue: "changed",
            }),
          ),
        );
      if (timing === "book changes")
        view.rerender(review(false, "81000000-0000-4000-8000-000000000009"));
      if (timing === "page changes")
        view.rerender(
          review(false, ADMIN_BOOK_ID, "83000000-0000-4000-8000-000000000009"),
        );
      if (timing === "screen unmounts") view.unmount();
      await act(async () => delayed.resolve(next));
      if (feedRefresh) {
        expect(initialAck).toHaveBeenCalledWith(queued.id, {
          includeNextSync: true,
        });
        expect(refreshedAck).not.toHaveBeenCalled();
      }
      if (feedSwitch) {
        expect(initialAck).not.toHaveBeenCalled();
        expect(refreshedAck).not.toHaveBeenCalled();
      }
      if (
        [
          "task feed account changes during revision load",
          "server actor changes",
          "cross-tab login to another account",
          "cross-tab logout",
          "book changes",
          "page changes",
          "screen unmounts",
        ].includes(timing)
      ) {
        expect(services.revisions.reprocess).toHaveBeenCalledTimes(1);
        expect(screen.queryByDisplayValue("Bé")).not.toBeInTheDocument();
        expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
        expect(services.revisions.verify).not.toHaveBeenCalled();
        return;
      }
      expect(await screen.findByDisplayValue("Bé")).toBeDisabled();
      expect(
        services.ocr.getRevision.mock.calls.filter(
          ([, id]) => id === next.page_revision_id,
        ),
      ).toHaveLength(1);
      expect(screen.queryByTestId("admin-review-ocr-queued-banner")).toBeNull();
      expect(screen.getByTestId("quick-page-review")).toHaveTextContent(
        "Đang rà soát trang",
      );
      expect(services.revisions.reprocess).toHaveBeenCalledTimes(1);
      expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
      expect(services.revisions.verify).not.toHaveBeenCalled();
    },
  );

  it("Flow 4: GlobalTaskCenter renders calm amber 'Hàng chờ OCR' pill and clear offline sub-status without infinite spinner", async () => {
    const waitingTasks: GlobalTaskItem[] = [
      {
        id: "task-scan-1",
        source: "ocr_inference_job",
        job_type: "LOCAL_PAGE_SCAN",
        title_vi: "Quét nhanh trang sách",
        book_id: null,
        book_page_id: null,
        book_title: null,
        page_number: null,
        source_revision_id: null,
        actor_role: "parent",
        status: "WAITING_FOR_WORKER",
        status_label_vi: "Chờ máy xử lý AI kết nối lại",
        stage: "OCR",
        stage_label_vi: "Đã lưu trong hàng chờ — Chờ máy chủ OCR bật lại",
        priority: 10,
        attempt_count: 0,
        max_attempts: 3,
        progress_completed: null,
        progress_total: null,
        progress_unit: null,
        progress_pct: null,
        is_indeterminate: true,
        can_retry: false,
        can_cancel: false,
        result_href: "/book-scanner",
        result_ref: {},
        checkpoints: {},
        error_code: null,
        error_message_vi: null,
        created_at: TIMESTAMP,
        updated_at: TIMESTAMP,
        started_at: null,
        completed_at: null,
      },
      {
        id: "task-sub-1",
        source: "ocr_inference_job",
        job_type: "PARENT_BOOK_SUBMISSION",
        title_vi: "Nhận diện chữ trang sách của tôi",
        book_id: BOOK_ID,
        book_page_id: null,
        book_title: "Sách gia đình",
        page_number: 1,
        source_revision_id: null,
        actor_role: "parent",
        status: "WAITING_FOR_WORKER",
        status_label_vi: "Chờ máy xử lý AI kết nối lại",
        stage: "OCR",
        stage_label_vi: "Đã lưu trong hàng chờ — Chờ máy chủ OCR bật lại",
        priority: 50,
        attempt_count: 0,
        max_attempts: 3,
        progress_completed: null,
        progress_total: null,
        progress_unit: null,
        progress_pct: null,
        is_indeterminate: true,
        can_retry: false,
        can_cancel: false,
        result_href: `/my-books?bookId=${BOOK_ID}`,
        result_ref: {},
        checkpoints: {},
        error_code: null,
        error_message_vi: null,
        created_at: TIMESTAMP,
        updated_at: TIMESTAMP,
        started_at: null,
        completed_at: null,
      },
    ];

    const feed: GlobalTaskListResponse = {
      actor_id: "parent-offline",
      actor_role: "parent",
      active_count: 2,
      waiting_review_count: 0,
      failed_count: 0,
      completed_count: 0,
      worker_online: false,
      recommended_poll_ms: 15000,
      tasks: waitingTasks,
    };

    const mockService: GlobalTasksService = {
      listTasks: vi.fn(async () => feed),
      createTask: vi.fn(),
      retryTask: vi.fn(),
      cancelTask: vi.fn(),
      getCapabilities: vi.fn(),
    };

    render(
      <AiTaskCenterProvider
        actorId="parent-offline"
        actorRole="parent"
        service={mockService}
      >
        <GlobalTaskCenter variant="header-pill" />
      </AiTaskCenterProvider>,
    );

    const trigger = await screen.findByTestId("global-task-center-trigger");
    await waitFor(() => expect(trigger).toHaveTextContent("Hàng chờ OCR (2)"));

    fireEvent.click(trigger);

    const scanQueuedBox = await screen.findByTestId(
      "task-queued-offline-task-scan-1",
    );
    expect(scanQueuedBox).toHaveTextContent(
      "Đã lưu trong hàng chờ — Chờ máy chủ OCR bật lại",
    );
    expect(
      screen.getByTestId("task-queued-offline-task-sub-1"),
    ).toHaveTextContent("Đã lưu trong hàng chờ — Chờ máy chủ OCR bật lại");
    expect(screen.queryByText("Đang xử lý nền…")).not.toBeInTheDocument();
  });

  it("Flow 1b: BookScannerScreen preserves queued-scan-jobs-list when active job succeeds and auto-promotes next job on cancel", async () => {
    const user = userEvent.setup();
    const JOB_1 = "55555555-5555-4555-8555-555555555551";
    const JOB_2 = "55555555-5555-4555-8555-555555555552";
    let enqueueCount = 0;
    let job2Status: "QUEUED" | "SUCCEEDED" | "CANCELLED" = "QUEUED";
    const job1Status = "QUEUED";
    const taskEvents: Event[] = [];
    const onTasksChanged = (ev: Event) => taskEvents.push(ev);
    window.addEventListener("viread:tasks-changed", onTasksChanged);

    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/health") {
        return Response.json({
          status: "ok",
          ocr: { mode: "remote_worker", ready: false, workers: [] },
        });
      }
      if (path === "/reading/scan-page-ocr/jobs" && method === "GET") {
        const jobs = [];
        if (job2Status === "QUEUED") {
          jobs.push({
            job_id: JOB_2,
            child_id: TEST_CHILD_ID,
            status: "QUEUED",
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
            file_name: "trang-2.png",
            queue_position: 2,
            error_code: null,
            error_message: null,
            result: null,
          });
        }
        if (enqueueCount >= 1 && job1Status === "QUEUED") {
          jobs.push({
            job_id: JOB_1,
            child_id: TEST_CHILD_ID,
            status: "QUEUED",
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
            file_name: "trang-1.png",
            queue_position: 1,
            error_code: null,
            error_message: null,
            result: null,
          });
        }
        return Response.json({ worker_online: false, jobs });
      }
      if (path === "/reading/scan-page-ocr/jobs" && method === "POST") {
        enqueueCount += 1;
        const isFirst = enqueueCount === 1;
        return Response.json(
          {
            job_id: isFirst ? JOB_1 : JOB_2,
            child_id: TEST_CHILD_ID,
            status: "QUEUED",
            worker_online: false,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
            file_name: isFirst ? "trang-1.png" : "trang-2.png",
            queue_position: isFirst ? 1 : 2,
            error_code: null,
            error_message: null,
            result: null,
          },
          { status: 202 },
        );
      }
      if (path === `/reading/scan-page-ocr/jobs/${JOB_2}` && method === "GET") {
        return Response.json({
          job_id: JOB_2,
          child_id: TEST_CHILD_ID,
          status: job2Status,
          worker_online: job2Status === "SUCCEEDED",
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
          file_name: "trang-2.png",
          queue_position: job2Status === "SUCCEEDED" ? null : 2,
          error_code: null,
          error_message: null,
          result:
            job2Status === "SUCCEEDED"
              ? { ...completedScanResult, scan_job_id: JOB_2 }
              : null,
        });
      }
      if (path === `/reading/scan-page-ocr/jobs/${JOB_1}` && method === "GET") {
        return Response.json({
          job_id: JOB_1,
          child_id: TEST_CHILD_ID,
          status: job1Status,
          worker_online: false,
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
          file_name: "trang-1.png",
          queue_position: 1,
          error_code: null,
          error_message: null,
          result: null,
        });
      }
      if (
        path === `/reading/scan-page-ocr/jobs/${JOB_2}` &&
        method === "DELETE"
      ) {
        job2Status = "CANCELLED";
        return Response.json({
          job_id: JOB_2,
          child_id: TEST_CHILD_ID,
          status: "CANCELLED",
          worker_online: false,
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
          file_name: "trang-2.png",
          queue_position: null,
          error_code: null,
          error_message: null,
          result: null,
        });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    try {
      render(
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <AppServicesProvider>
            {withSignedInParent(<BookScannerScreen />)}
          </AppServicesProvider>
        </WithSelectedChild>,
      );

      // Offline CTA button copy shown
      expect(
        await screen.findByRole("button", {
          name: "Chụp hoặc tải ảnh để xử lý sau",
        }),
      ).toBeInTheDocument();

      const input = screen.getByTestId(
        "local-ocr-file-input",
      ) as HTMLInputElement;
      await user.upload(input, makePageFile("trang-1.png"));
      await screen.findByTestId("async-ocr-job-card");

      await user.upload(input, makePageFile("trang-2.png"));
      const queueList = await screen.findByTestId("queued-scan-jobs-list");
      expect(queueList).toHaveTextContent("trang-1.png");
      expect(taskEvents.length).toBeGreaterThanOrEqual(2);

      // Cancel active job 2 -> job 1 is auto-promoted to async-ocr-job-card!
      await user.click(screen.getByTestId("cancel-queued-ocr-job"));
      await waitFor(() => {
        expect(screen.getByTestId("async-ocr-job-card")).toHaveTextContent(
          "trang-1.png",
        );
      });

      // Now enqueue job 2 again and complete it -> queued-scan-jobs-list stays visible for job 1!
      job2Status = "QUEUED";
      await user.upload(input, makePageFile("trang-2.png"));
      expect(
        await screen.findByTestId("queued-scan-jobs-list"),
      ).toHaveTextContent("trang-1.png");

      job2Status = "SUCCEEDED";
      await user.click(screen.getByTestId("check-queued-ocr-now"));
      expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
        "Chú mèo con chạy ra sân đón nắng mai.",
      );
      expect(screen.getByTestId("queued-scan-jobs-list")).toHaveTextContent(
        "trang-1.png",
      );
    } finally {
      window.removeEventListener("viread:tasks-changed", onTasksChanged);
    }
  });

  it("Flow 2b: ParentMyBooksScreen shows compact offline banner and 'Chờ OCR mở lại' on books with pending submissions", async () => {
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/health") {
        return Response.json({
          status: "ok",
          ocr: { mode: "remote_worker", ready: false, workers: [] },
        });
      }
      if (path === "/books/my-books/paged") {
        return Response.json({
          items: [
            {
              id: BOOK_ID,
              title: "Sách Đang Chờ OCR",
              author: "Ba Mẹ",
              min_grade: 1,
              max_grade: 2,
              lifecycle_status: "ACTIVE",
              visibility_scope: "PARENT_PRIVATE",
              moderation_status: "ACTIVE",
              suspended_reason: null,
              source_declaration: "Sách giấy gia đình mua",
              committed_page_count: 0,
              pending_submission_count: 2,
              flagged_submission_count: 0,
              failed_submission_count: 0,
              ready_to_add_count: 0,
              readable_for_children: false,
              has_held_multipage_batch: false,
              privacy_notice: "Sách riêng của gia đình.",
              created_at: TIMESTAMP,
            },
          ],
          total: 1,
          limit: 9,
          offset: 0,
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <AppServicesProvider>
        <ParentMyBooksScreen />
      </AppServicesProvider>,
    );

    expect(
      await screen.findByTestId("ocr-worker-offline-banner"),
    ).toBeInTheDocument();
    expect(
      await screen.findByTestId(`book-waiting-ocr-${BOOK_ID}`),
    ).toHaveTextContent("Đang chờ nhận diện chữ");
  });

  it("Flow 2c: ParentPrivateBookManager shows offline CTA, explicit offline-queue confirmation notices, and dispatches viread:tasks-changed on upload/retry/replace", async () => {
    const user = userEvent.setup();
    const SUB_ID = "99999999-9999-4999-8999-999999999998";
    const BATCH_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";
    const PAGE_COMMITTED_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const taskEvents: Event[] = [];
    const onTasksChanged = (ev: Event) => taskEvents.push(ev);
    window.addEventListener("viread:tasks-changed", onTasksChanged);

    const buildSub = (overrides: Record<string, unknown> = {}) => ({
      id: SUB_ID,
      book_id: BOOK_ID,
      batch_id: BATCH_ID,
      batch_total_pages: 1,
      source_page_number: 1,
      target_page_number: 1,
      source_file_name: "trang-1.png",
      source_format: "IMAGE",
      image_width: 800,
      image_height: 1000,
      image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/image`,
      source_type: "OWNED_PHYSICAL_BOOK",
      source_type_label: "Sách giấy gia đình sở hữu",
      source_note: null,
      submission_version: 1,
      optimistic_lock_version: 1,
      workflow_status: "CHECK_FAILED",
      workflow_status_label: "Kiểm tra lỗi",
      ocr_status: "FAILED",
      ocr_text: null,
      ocr_error_code: "LOCAL_OCR_UNAVAILABLE",
      is_image_only: false,
      proofread_status: "PENDING",
      proofread_text: null,
      proofread_suggestions: [],
      uncertain_word_indices: [],
      proofread_error_code: null,
      spelling_accepted: false,
      candidate_text: null,
      candidate_hash: null,
      tool_check_status: "PENDING",
      tool_check_suitability: null,
      tool_check_scope: {
        modality: "TEXT_ONLY",
        covers_all_chunks: false,
        chunks_checked: 0,
        total_chunks: 0,
        image_visual_safety_checked: false,
        requires_admin_visual_review: false,
        copyright_scanner_status: "NOT_CONFIGURED",
        local_ai_enforced: true,
      },
      tool_check_findings_count: 0,
      tool_check_parent_notice: null,
      tool_check_policy_blocked: false,
      tool_check_workflow_id: null,
      tool_check_error_code: null,
      provider_events: [],
      can_add_to_book: false,
      can_request_admin_review: false,
      can_retry: true,
      admin_decision: null,
      admin_decision_reason: null,
      approved_snapshot_hash: null,
      approved_submission_version: null,
      committed_page_id: null,
      committed_revision_id: null,
      created_at: TIMESTAMP,
      updated_at: TIMESTAMP,
      ...overrides,
    });

    const detailPayload: ParentPrivateBookDetailDTO = {
      book: {
        id: BOOK_ID,
        title: "Truyện Offline Test",
        author: "Ba Mẹ",
        min_grade: 1,
        max_grade: 2,
        lifecycle_status: "ACTIVE",
        visibility_scope: "PARENT_PRIVATE",
        moderation_status: "ACTIVE",
        suspended_reason: null,
        source_declaration: "Sách giấy gia đình mua",
        committed_page_count: 1,
        pending_submission_count: 0,
        flagged_submission_count: 0,
        failed_submission_count: 1,
        ready_to_add_count: 0,
        readable_for_children: true,
        has_held_multipage_batch: false,
        privacy_notice: "Sách riêng của gia đình.",
        created_at: TIMESTAMP,
      },
      pages: [
        {
          page_id: PAGE_COMMITTED_ID,
          page_number: 1,
          current_verified_revision_id: REV_1_ID,
          verified_text: "Trang một.",
          verified_text_preview: "Trang một.",
          image_url: `http://127.0.0.1:8000/books/my-books/${BOOK_ID}/pages/${PAGE_COMMITTED_ID}/image`,
          created_at: TIMESTAMP,
        },
      ],
      submissions: [
        buildSub() as ParentPrivateBookDetailDTO["submissions"][number],
      ],
    };

    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/health") {
        return Response.json({
          status: "ok",
          ocr: { mode: "remote_worker", ready: false, workers: [] },
        });
      }
      if (path === `/books/my-books/${BOOK_ID}` && method === "GET") {
        return Response.json(detailPayload);
      }
      if (path === `/books/my-books/${BOOK_ID}/assets`) {
        return Response.json({ book_id: BOOK_ID, assets: [] });
      }
      if (path.endsWith("/image")) {
        return new Response(new Blob(["img"]), { status: 200 });
      }
      if (
        path === `/books/my-books/${BOOK_ID}/submissions` &&
        method === "POST"
      ) {
        return Response.json(
          {
            book_id: BOOK_ID,
            batch_id: BATCH_ID,
            source_format: "IMAGE",
            total_pages: 1,
            replayed_idempotency: false,
            submissions: detailPayload.submissions,
          },
          { status: 202 },
        );
      }
      if (
        path === `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/retry` &&
        method === "POST"
      ) {
        return Response.json(
          buildSub({
            workflow_status: "CHECKING",
            ocr_status: "PENDING",
            can_retry: false,
          }),
        );
      }
      if (
        path === `/books/my-books/${BOOK_ID}/submissions/${SUB_ID}/file` &&
        method === "PUT"
      ) {
        return Response.json(
          buildSub({
            workflow_status: "CHECKING",
            ocr_status: "PENDING",
            can_retry: false,
          }),
        );
      }
      if (
        path === `/books/my-books/${BOOK_ID}/pages/${PAGE_COMMITTED_ID}/file` &&
        method === "PUT"
      ) {
        return Response.json(
          buildSub({
            workflow_status: "CHECKING",
            ocr_status: "PENDING",
            can_retry: false,
          }),
        );
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    try {
      // Upload recovery is now parent-scoped: give this offline upload the
      // same synthetic signed-in parent identity as the real protected route.
      render(withSignedInParent(<ParentPrivateBookManager bookId={BOOK_ID} />));

      const submitBtn = await screen.findByRole("button", {
        name: "Tải trang lên để xử lý sau",
      });
      expect(submitBtn).toBeInTheDocument();

      // Upload while offline
      const uploadInput = screen.getByLabelText(
        "Chọn tệp trang sách hoặc tài liệu",
      ) as HTMLInputElement;
      await user.upload(uploadInput, makePageFile("trang-moi.png"));
      await user.click(submitBtn);
      expect(
        await screen.findByText(/Đã lưu 1 trang \(IMAGE\)/i),
      ).toBeInTheDocument();

      // Retry while offline
      await user.click(
        screen.getByRole("button", { name: "Thử lại kiểm tra" }),
      );
      expect(await screen.findByText(/Đã nhận yêu cầu/i)).toBeInTheDocument();

      // Replace submission file while offline
      const replaceSubInput = screen.getByLabelText(
        "Thay ảnh cho trang nguồn 1",
      ) as HTMLInputElement;
      await user.upload(replaceSubInput, makePageFile("thay-sub.png"));
      expect(
        await screen.findByText(/Đã thay ảnh và lưu để kiểm tra sau/i),
      ).toBeInTheDocument();

      // Replace committed page file while offline
      const replacePageInput = screen.getByLabelText(
        "Thay ảnh cho trang 1",
      ) as HTMLInputElement;
      await user.upload(replacePageInput, makePageFile("thay-page.png"));
      expect(
        await screen.findByText(/Đã thay ảnh trang 1 và lưu để kiểm tra sau/i),
      ).toBeInTheDocument();

      expect(taskEvents.length).toBeGreaterThanOrEqual(4);
    } finally {
      window.removeEventListener("viread:tasks-changed", onTasksChanged);
    }
  });
});

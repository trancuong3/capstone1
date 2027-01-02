import { makePageFile } from "@/test/fixtures/page-photo";
import { scanWords } from "@/test/fixtures/scan-words";
import { installDialogFixture } from "@/test/fixtures/dialog-fixture";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { ScanTaskResult } from "@/components/tasks/scan-task-result";
import { BookScannerScreen } from "@/components/reading/book-scanner-screen";
import {
  readStoredScanJobId,
  writeStoredScanJobId,
} from "@/lib/cache/scan-job-storage";
import { setChildModeLockedForUser } from "@/lib/security/child-mode-lock";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";

const { pushMock, replaceMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
}));
vi.mock("@/hooks/use-auth-runtime", () => ({
  useAuthRuntime: () => ({ initialUserId: "parent-a", session: null }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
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

const MATCHED_BOOK_ID = "60ffdba4-1790-482a-963a-a7351e5ea58a";
const MATCHED_PAGE_ID = "77777777-7777-4777-8777-777777777777";
const MATCHED_REV_ID = "88888888-8888-4888-8888-888888888888";

const scanText = "Buổi sáng mùa thu trời trong xanh.";
const scanTokens = scanWords(scanText);
const ocrSuccessPayload = {
  scan_job_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  request_id: "req-local-ocr-001",
  idempotency_key: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  status: "SUCCEEDED",
  ocr_text: scanText,
  word_count: scanTokens.length,
  words: scanTokens,
  provenance: {
    engine: "paddleocr_vietocr_dual",
    device: "cuda",
    engine_statuses: {
      paddleocr: "success",
      vietocr: "success",
      tesseract: "success",
    },
    model_profile: "FLOW1_EXTERNAL_TRDG",
    checkpoint_sha256:
      "200edce460606275481dda19c50b7763620a112ddc66a8378982bddc013114a6",
    model_load_status: "loaded",
    cloud_ocr_used: false,
    elapsed_ms: 4200,
  },
  review_status: "VERIFIED_IMAGE" as const,
  matched: true,
  matched_book_id: MATCHED_BOOK_ID,
  matched_book_title: "NHỮNG NGƯỜI KHỐN KHỔ",
  match_confidence: 1,
  matched_page: {
    page_id: MATCHED_PAGE_ID,
    page_revision_id: MATCHED_REV_ID,
    page_number: 2,
    confidence: 1,
    width: 1000,
    height: 1400,
    words: scanTokens,
  },
  message:
    "Đã nhận diện tiếng Việt bằng OCR cục bộ và khớp Trang 2 của sách “NHỮNG NGƯỜI KHỐN KHỔ”.",
};

function renderScanner() {
  return render(
    <WithSelectedChild childId={TEST_CHILD_ID}>
      <AppServicesProvider>
        <BookScannerScreen />
      </AppServicesProvider>
    </WithSelectedChild>,
  );
}

beforeEach(() => {
  installApiFetchFixture();
  pushMock.mockReset();
  replaceMock.mockReset();
});

afterEach(() => {
  act(() => setChildModeLockedForUser("parent-a", false));
  writeStoredScanJobId("parent-a", null, TEST_CHILD_ID);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Unfinished scans in child mode", () => {
  const jobId = ocrSuccessPayload.scan_job_id;
  const jobs = "/reading/scan-page-ocr/jobs";
  const job = {
    job_id: jobId,
    child_id: TEST_CHILD_ID,
    worker_online: true,
    created_at: "2026-12-14T04:00:00Z",
    updated_at: "2026-12-14T04:00:02Z",
    file_name: "private-filename.jpg",
    error_code: "UNKNOWN",
    error_message: "Unverified draft from the worker",
    result: null,
  };

  function serve(
    status: string,
    source: "upload" | "stored" | "queue" = "upload",
  ) {
    setChildModeLockedForUser("parent-a", true);
    if (source === "stored")
      writeStoredScanJobId("parent-a", jobId, TEST_CHILD_ID);
    const lookup = vi.fn();
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (path === "/reading/scan-page-ocr/last-reviewed")
        return Response.json(null);
      if (path === jobs && init?.method !== "POST") {
        if (status === "LIST_DENIED")
          return Response.json({ detail: job.error_message }, { status: 403 });
        return Response.json({
          worker_online: true,
          jobs: source === "queue" ? [{ ...job, status: "RUNNING" }] : [],
        });
      }
      if (path === `${jobs}/${jobId}`) lookup();
      if (path === jobs || path === `${jobs}/${jobId}`) {
        if (status === "LIST_DENIED")
          return Response.json({
            ...job,
            status: "SUCCEEDED",
            result: ocrSuccessPayload,
          });
        if (status === "DENIED")
          return Response.json({ detail: job.error_message }, { status: 403 });
        return Response.json({ ...job, status });
      }
      return Response.json({}, { status: 404 });
    });
    renderScanner();
    return lookup;
  }

  function expectSafeExit() {
    expect(screen.getByTestId("scan-unavailable")).toHaveTextContent(
      "Trang này chưa mở cho bé",
    );
    expect(screen.queryByTestId("scan-review-wait")).toBeNull();
    expect(screen.queryByTestId("local-ocr-text")).toBeNull();
    expect(screen.queryByText(/Unverified draft|private-filename/)).toBeNull();
    expect(document.querySelector("[data-scanner-assistant]")).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByRole("link")).toBe(
      screen.getByTestId("continue-reviewed-reading"),
    );
    expect(screen.getByRole("link")).toHaveAttribute("href", "/books");
    expect(screen.getByTestId("local-ocr-file-input")).toBeDisabled();
    expect(screen.getByTestId("native-camera-ocr-input")).toBeDisabled();
    expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBeNull();
  }

  it.each(["DEAD_LETTER", "CANCELLED", "SUCCEEDED", "DENIED"])(
    "stops an upload with %s and no reviewed result without exposing its details",
    async (status) => {
      const lookup = serve(status);
      await userEvent
        .setup()
        .upload(
          await screen.findByTestId("local-ocr-file-input"),
          makePageFile(),
        );
      await screen.findByTestId("scan-unavailable");
      expectSafeExit();
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it.each(["DEAD_LETTER", "SUCCEEDED", "DENIED"])(
    "retires a stored job with %s and no reviewed result on return",
    async (status) => {
      const lookup = serve(status, "stored");
      await screen.findByTestId("scan-unavailable");
      expectSafeExit();
      expect(lookup).toHaveBeenCalledOnce();
    },
  );

  it("leaves the waiting screen when a restored active job is denied", async () => {
    const lookup = serve("DENIED", "queue");
    await screen.findByTestId("scan-review-wait");
    await screen.findByTestId("scan-unavailable", {}, { timeout: 4000 });
    expectSafeExit();
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("does not follow a stored job after access to the queue was denied", async () => {
    const lookup = serve("LIST_DENIED", "stored");
    await screen.findByTestId("scan-unavailable");
    expectSafeExit();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not echo the worker's message when an adult unlocks recovery", async () => {
    serve("DEAD_LETTER");
    await userEvent
      .setup()
      .upload(
        await screen.findByTestId("local-ocr-file-input"),
        makePageFile(),
      );
    await screen.findByTestId("scan-unavailable");
    const returnToReading = screen.getByTestId("continue-reviewed-reading");
    returnToReading.focus();
    act(() => setChildModeLockedForUser("parent-a", false));
    expect(screen.getByTestId("continue-reviewed-reading")).toHaveFocus();
    expect(
      screen.getByRole("button", { name: /Thử lại với ảnh này/i }),
    ).toBeVisible();
    expect(screen.queryByText(/Unverified draft/)).toBeNull();
    expect(screen.getByTestId("local-ocr-file-input")).toBeEnabled();
  });
});

describe("BookScannerScreen local OCR photo upload", () => {
  it.each(["empty", "different-job", "camera-receipt"] as const)(
    "resumes the selected approved page once under StrictMode with %s",
    async (scenario) => {
      const jobId = ocrSuccessPayload.scan_job_id;
      const submissionId = "82b605ae-beb4-417b-88a9-c8ee2dc83852";
      const restoringCamera = scenario === "camera-receipt";
      writeStoredScanJobId(
        "parent-a",
        restoringCamera ? "camera:" + submissionId : jobId,
        TEST_CHILD_ID,
      );
      let lookups = 0;
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === `/profiles/children/${TEST_CHILD_ID}`)
          return Response.json(childFixture);
        if (path === "/reading/scan-page-ocr/jobs")
          return Response.json({
            worker_online: true,
            jobs:
              scenario === "empty"
                ? []
                : [
                    {
                      job_id: "e2519379-f721-4acd-81d7-fcdd4b6c33ec",
                      child_id: TEST_CHILD_ID,
                      status: "RUNNING",
                      worker_online: true,
                      created_at: "2026-12-12T03:00:00Z",
                      updated_at: "2026-12-12T03:00:00Z",
                    },
                  ],
          });
        if (
          path ===
          (restoringCamera
            ? "/reading/scan-page-ocr/submissions/" + submissionId
            : "/reading/scan-page-ocr/jobs/" + jobId)
        ) {
          lookups++;
          return Response.json({
            job_id: jobId,
            child_id: TEST_CHILD_ID,
            status: "SUCCEEDED",
            worker_online: true,
            created_at: "2026-12-14T04:00:00Z",
            updated_at: "2026-12-14T04:00:02Z",
            result: {
              ...ocrSuccessPayload,
              review_status: "APPROVED",
              matched: false,
              matched_book_id: null,
              matched_book_title: null,
              matched_page: null,
              match_confidence: 0,
            },
          });
        }
        return Response.json({}, { status: 404 });
      });
      try {
        render(
          <StrictMode>
            <WithSelectedChild childId={TEST_CHILD_ID}>
              <AppServicesProvider>
                <BookScannerScreen />
              </AppServicesProvider>
            </WithSelectedChild>
          </StrictMode>,
        );
        await waitFor(() => expect(lookups).toBe(1));
        expect(
          await screen.findByTestId("instant-scan-readalong-cta"),
        ).toBeVisible();
        expect(lookups).toBe(1);
      } finally {
        writeStoredScanJobId("parent-a", null, TEST_CHILD_ID);
      }
    },
  );

  it("restores the exact completed upload after reloading without posting the photo again", async () => {
    const user = userEvent.setup();
    const jobId = ocrSuccessPayload.scan_job_id;
    const jobs = "/reading/scan-page-ocr/jobs";
    let uploads = 0;
    let restored = 0;
    const done = {
      job_id: jobId,
      child_id: TEST_CHILD_ID,
      status: "SUCCEEDED",
      worker_online: true,
      created_at: "2026-12-14T04:00:00Z",
      updated_at: "2026-12-14T04:00:02Z",
      result: {
        ...ocrSuccessPayload,
        review_status: "APPROVED",
        matched: false,
        matched_book_id: null,
        matched_book_title: null,
        matched_page: null,
        match_confidence: 0,
      },
    };
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (path === jobs) {
        if (init?.method !== "POST")
          return Response.json({ worker_online: true, jobs: [] });
        uploads++;
        return Response.json(done, { status: 202 });
      }
      if (path === `${jobs}/${jobId}`) {
        restored++;
        return Response.json(done);
      }
      return Response.json({}, { status: 404 });
    });

    const first = renderScanner();
    await waitFor(() =>
      expect(screen.getByTestId("local-ocr-file-input")).toBeEnabled(),
    );
    await user.upload(
      await screen.findByTestId("local-ocr-file-input"),
      makePageFile(),
    );
    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      scanText,
    );
    expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(jobId);
    first.unmount();

    const second = renderScanner();
    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      scanText,
    );
    expect(restored).toBe(1);
    expect(uploads).toBe(1);
    expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(jobId);
    // Selecting another file dismisses the old result even if validation fails.
    fireEvent.change(screen.getByTestId("local-ocr-file-input"), {
      target: {
        files: [new File(["fixture"], "new-file.txt", { type: "text/plain" })],
      },
    });
    expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBeNull();
    second.unmount();
    renderScanner();
    await waitFor(() =>
      expect(screen.getByTestId("local-ocr-file-input")).toBeEnabled(),
    );
    expect(screen.queryByTestId("local-ocr-text")).not.toBeInTheDocument();
    expect(restored).toBe(1);
    expect(uploads).toBe(1);
  });

  it("opens the selected OCR history item without a selected child or a new scan", async () => {
    const jobId = ocrSuccessPayload.scan_job_id;
    apiFetchFixture.mockImplementation(async (input) => {
      if (
        new URL(String(input)).pathname ===
        "/reading/scan-page-ocr/jobs/" + jobId
      ) {
        return Response.json({
          job_id: jobId,
          status: "SUCCEEDED",
          worker_online: false,
          created_at: "2026-12-14T04:00:00Z",
          updated_at: "2026-12-14T04:00:02Z",
          result: ocrSuccessPayload,
        });
      }
      return Response.json({}, { status: 404 });
    });
    render(
      <AppServicesProvider>
        <ScanTaskResult scanId={jobId} />
      </AppServicesProvider>,
    );
    expect(await screen.findByText(ocrSuccessPayload.ocr_text)).toBeVisible();
    expect(screen.getByText("7 từ")).toBeVisible();
    expect(screen.getByRole("link", { name: "Quay lại" })).toHaveAttribute(
      "href",
      "/studio/tasks",
    );
    expect(replaceMock).not.toHaveBeenCalled();
    // A privileged history view can outlive a withdrawn library edition.
    fireEvent(document, new Event("viread:android-resume"));
    expect(await screen.findByText("Không thể tải thông tin")).toBeVisible();
    expect(screen.queryByTestId("scan-task-text")).toBeNull();
  });

  it.each([
    ["RETAKE_WITH_MARGIN", /chừa một khoảng trống quanh chữ/],
    ["RETAKE_CLEAR_PRINT", /giữ máy thẳng/],
    [null, /cần được rà soát thêm/],
  ] as const)(
    "shows safe guidance for a held scan in history (%s)",
    async (review_hint, guidance) => {
      const jobId = ocrSuccessPayload.scan_job_id;
      const requests: string[] = [];
      apiFetchFixture.mockImplementation(async (input) => {
        requests.push(new URL(String(input)).pathname);
        return Response.json({
          job_id: jobId,
          status: "SUCCEEDED",
          worker_online: false,
          created_at: "2026-12-14T04:00:00Z",
          updated_at: "2026-12-14T04:00:02Z",
          result: {
            ...ocrSuccessPayload,
            matched: false,
            matched_page: null,
            matched_book_id: null,
            matched_book_title: null,
            match_confidence: 0,
            review_status: "REVIEW_REQUIRED",
            review_hint,
            message: "Private machine note",
            parent_draft: { text: "Unreviewed draft", words: [] },
          },
        });
      });
      render(
        <AppServicesProvider>
          <ScanTaskResult scanId={jobId} />
        </AppServicesProvider>,
      );
      expect(await screen.findByText("Trang này chưa mở cho bé")).toBeVisible();
      expect(screen.getByText(guidance)).toBeVisible();
      expect(
        screen.queryByText(
          /Private machine note|Unreviewed draft|Buổi sáng mùa thu/,
        ),
      ).toBeNull();
      expect(screen.queryByTestId("scan-task-text")).toBeNull();
      expect(requests).toEqual(["/reading/scan-page-ocr/jobs/" + jobId]);
    },
  );

  it("clears a visible scan immediately when the same account needs a fresh session", async () => {
    const jobId = ocrSuccessPayload.scan_job_id;
    let lookups = 0;
    apiFetchFixture.mockImplementation(async (input) => {
      if (
        new URL(String(input)).pathname !==
          "/reading/scan-page-ocr/jobs/" + jobId ||
        ++lookups > 1
      )
        return Response.json({}, { status: 404 });
      return Response.json({
        job_id: jobId,
        status: "SUCCEEDED",
        worker_online: false,
        created_at: "2026-12-14T04:00:00Z",
        updated_at: "2026-12-14T04:00:02Z",
        result: ocrSuccessPayload,
      });
    });
    render(
      <AppServicesProvider>
        <ScanTaskResult scanId={jobId} />
      </AppServicesProvider>,
    );
    expect(await screen.findByTestId("scan-task-text")).toBeVisible();
    act(() => resetApiReadCacheForActorSwitch());
    expect(screen.queryByTestId("scan-task-text")).toBeNull();
    expect(await screen.findByText("Không thể tải thông tin")).toBeVisible();
    expect(lookups).toBe(2);
  });

  it("does not show a previous scan after a link to an unavailable result", async () => {
    apiFetchFixture.mockImplementation(async () =>
      Response.json({}, { status: 404 }),
    );
    render(
      <AppServicesProvider>
        <ScanTaskResult scanId={ocrSuccessPayload.scan_job_id} />
      </AppServicesProvider>,
    );
    expect(await screen.findByText("Không thể tải thông tin")).toBeVisible();
    expect(
      screen.queryByText(ocrSuccessPayload.ocr_text),
    ).not.toBeInTheDocument();
  });

  it("counts spoken words instead of punctuation tokens in the original OCR result", async () => {
    const user = userEvent.setup();
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        return Response.json(
          {
            job_id: ocrSuccessPayload.scan_job_id,
            child_id: TEST_CHILD_ID,
            status: "SUCCEEDED",
            worker_online: true,
            created_at: "2026-12-14T04:00:00Z",
            updated_at: "2026-12-14T04:00:02Z",
            result: {
              ...ocrSuccessPayload,
              review_status: "APPROVED",
              matched: false,
              matched_book_id: null,
              matched_book_title: null,
              matched_page: null,
              match_confidence: 0,
              ocr_text: "- Con thích đọc sách không?\n- Có ạ!",
              word_count: 9,
              words: scanWords("- Con thích đọc sách không?\n- Có ạ!"),
            },
          },
          { status: 202 },
        );
      }
      if (path === "/books/my-books") return Response.json([]);
      throw new Error(`Unexpected path: ${path}`);
    });

    renderScanner();
    await user.upload(
      await screen.findByTestId("local-ocr-file-input"),
      makePageFile(),
    );
    expect(await screen.findByTestId("local-ocr-result")).toHaveTextContent(
      "7 từ",
    );
    await user.click(
      screen.getByRole("button", { name: "Lưu vào Sách của tôi" }),
    );
    expect(
      await screen.findByText(/trang-1\.png.*\(7 từ\)/),
    ).toBeInTheDocument();
  });

  it("opens the matched Vietnamese page in one tap without leaving the scanner or loading another page", async () => {
    const user = userEvent.setup();
    installDialogFixture();
    const opened: URL[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/reading/books/${MATCHED_BOOK_ID}/offline-pack`) {
        opened.push(new URL(String(input)));
        return Response.json({
          pack_version: 3,
          generated_at: "2026-12-01",
          book: {
            book_id: MATCHED_BOOK_ID,
            title: "Khu vườn mùa thu",
            min_grade: 1,
            max_grade: 3,
            visibility_scope: "PARENT_PRIVATE",
            page_count: 1,
          },
          pages: [{ ...ocrSuccessPayload.matched_page, text: scanText }],
        });
      }
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        if (init?.method !== "POST")
          return Response.json({ worker_online: true, jobs: [] });
        return Response.json(
          {
            job_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            child_id: TEST_CHILD_ID,
            status: "SUCCEEDED",
            worker_online: true,
            created_at: "2026-11-25T10:00:00Z",
            updated_at: "2026-11-25T10:00:02Z",
            error_code: null,
            error_message: null,
            result: ocrSuccessPayload,
          },
          { status: 202, headers: { "X-Request-ID": "req-local-ocr-001" } },
        );
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    renderScanner();
    await screen.findByRole("button", { name: /Chọn ảnh trang sách/i });

    const input = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;
    await user.upload(input, makePageFile());

    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      "Buổi sáng mùa thu trời trong xanh.",
    );
    expect(
      screen.queryByText("paddleocr_vietocr_dual"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("CUDA")).not.toBeInTheDocument();
    expect(screen.queryByText("req-local-ocr-001")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Đọc trang 2" }));
    expect(pushMock).not.toHaveBeenCalled();
    expect(await screen.findByText("Khu vườn mùa thu")).toBeVisible();
    expect(opened).toHaveLength(1);
    expect(Object.fromEntries(opened[0].searchParams)).toEqual({
      text_only: "true",
      page_id: MATCHED_PAGE_ID,
      page_revision_id: MATCHED_REV_ID,
    });
  });

  it("shows processing state and allows canceling an in-flight OCR scan cleanly", async () => {
    const user = userEvent.setup();
    let capturedSignal: AbortSignal | undefined;

    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        capturedSignal = init?.signal as AbortSignal | undefined;
        return await new Promise<Response>((_resolve, reject) => {
          capturedSignal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    renderScanner();
    await screen.findByRole("button", { name: /Chọn ảnh trang sách/i });

    const input = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;
    await user.upload(input, makePageFile());

    expect(
      await screen.findByText(/Đang gửi ảnh để nhận diện chữ/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /kiểm tra chính tả và xem nội dung có phù hợp với trẻ không/i,
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Hủy quét/i }));
    expect(capturedSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(
        screen.queryByText(/Đang gửi ảnh để nhận diện chữ/i),
      ).not.toBeInTheDocument();
    });
  });

  it("handles retryable OCR failure with the exact same idempotency_key on retry", async () => {
    const user = userEvent.setup();
    const seenKeys: string[] = [];
    let attempt = 0;

    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        return Response.json({ detail: "Not Found" }, { status: 404 });
      }
      if (path === "/reading/scan-page-ocr") {
        attempt += 1;
        const form = init?.body as FormData;
        seenKeys.push(String(form.get("idempotency_key") ?? ""));
        if (attempt === 1) {
          return Response.json(
            { detail: "Local OCR processing timed out; please retry" },
            { status: 504 },
          );
        }
        return Response.json(ocrSuccessPayload);
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    renderScanner();
    await screen.findByRole("button", { name: /Chọn ảnh trang sách/i });
    const input = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;
    await user.upload(input, makePageFile());

    expect(
      await screen.findByText(
        /Nhận diện trang sách xử lý quá thời gian cho phép/i,
      ),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Thử lại với ảnh này/i }),
    );
    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      "Buổi sáng mùa thu trời trong xanh.",
    );
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[0]).toBe(seenKeys[1]);
  });

  it("shows explicit expired-session action on 401 and ignores canceled file selection", async () => {
    const user = userEvent.setup();
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        return Response.json({ detail: "Unauthorized" }, { status: 401 });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    renderScanner();
    await screen.findByRole("button", { name: /Chọn ảnh trang sách/i });
    const input = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;

    // Canceled file chooser (empty files) keeps clean state
    fireEvent.change(input, { target: { files: [] } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // 401 shows expired session link to /login
    await user.upload(input, makePageFile());
    expect(
      await screen.findByText(/Phiên đăng nhập đã hết hạn/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Đăng nhập lại/i }),
    ).toHaveAttribute("href", "/login");
  });

  it("only restores scans pinned to this child and book, even if the list mixes siblings", async () => {
    const base = {
      status: "QUEUED",
      worker_online: false,
      created_at: "2026-11-25T10:00:00Z",
      updated_at: "2026-11-25T10:00:00Z",
    };
    let requestedChild: string | null = null;
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (url.pathname === "/reading/scan-page-ocr/jobs") {
        requestedChild = url.searchParams.get("child_id");
        return Response.json({
          worker_online: false,
          jobs: [
            {
              ...base,
              job_id: "one",
              file_name: "sibling.jpg",
              child_id: "other",
            },
            { ...base, job_id: "two", file_name: "unknown.jpg" },
            {
              ...base,
              job_id: "three",
              file_name: "other-book.jpg",
              child_id: TEST_CHILD_ID,
              book_id: "other",
            },
            {
              ...base,
              job_id: "four",
              file_name: "own.jpg",
              child_id: TEST_CHILD_ID,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    });
    renderScanner();
    const card = await screen.findByTestId("async-ocr-job-card");
    expect(card).toHaveTextContent("own.jpg");
    expect(
      screen.queryByTestId("queued-scan-jobs-list"),
    ).not.toBeInTheDocument();
    expect(requestedChild).toBe(TEST_CHILD_ID);
  });

  it("keeps an online queued scan out of OCR progress until the job is claimed", async () => {
    const jobId = ocrSuccessPayload.scan_job_id;
    const queued = {
      job_id: jobId,
      child_id: TEST_CHILD_ID,
      status: "QUEUED",
      worker_online: true,
      queue_position: 1,
      progress_pct: 8,
      created_at: "2026-11-25T10:00:00Z",
      updated_at: "2026-11-25T10:00:00Z",
      file_name: "synthetic-page.png",
      result: null,
    };
    let response = queued;
    let posts = 0;
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === "POST") posts += 1;
      if (path === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (path === "/reading/scan-page-ocr/jobs")
        return Response.json({ worker_online: true, jobs: [response] });
      if (path === `/reading/scan-page-ocr/jobs/${jobId}`)
        return Response.json(response);
      return Response.json({}, { status: 404 });
    });

    renderScanner();
    const card = await screen.findByTestId("async-ocr-job-card");
    expect(card).toHaveAttribute("data-ocr-job-status", "QUEUED");
    expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
    expect(screen.getByTestId("ocr-worker-online-badge")).toHaveTextContent(
      "Hệ thống nhận diện trang: Trực tuyến",
    );
    expect(screen.getByTestId("ocr-queue-position")).toHaveTextContent(
      "Vị trí hàng chờ ước tính: #1",
    );
    expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
    // The same queue snapshot after a manual refresh remains waiting.
    fireEvent.click(screen.getByTestId("check-queued-ocr-now"));
    await waitFor(() =>
      expect(screen.getByTestId("check-queued-ocr-now")).not.toBeDisabled(),
    );
    expect(card).toHaveAttribute("data-ocr-job-status", "QUEUED");
    expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();

    // A claim proves the stage. Its fixed 18% is not a measured fraction.
    response = { ...queued, status: "CLAIMED", progress_pct: 18 };
    fireEvent.click(screen.getByTestId("check-queued-ocr-now"));
    await waitFor(() =>
      expect(card).toHaveAttribute("data-ocr-job-status", "CLAIMED"),
    );
    const progress = screen.getByTestId("scanner-queued-progress");
    expect(progress).toHaveTextContent("Đang chuẩn bị dữ liệu");
    expect(card).not.toHaveTextContent(/\d+\s*%/);
    expect(card.querySelector("[aria-valuenow]")).toBeNull();
    expect(screen.queryByTestId("ocr-queue-position")).toBeNull();

    response = { ...queued, status: "FAILED_RETRYABLE", progress_pct: 12 };
    fireEvent.click(screen.getByTestId("check-queued-ocr-now"));
    await waitFor(() =>
      expect(card).toHaveAttribute("data-ocr-job-status", "FAILED_RETRYABLE"),
    );
    expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
    expect(posts).toBe(0);
  });

  it("paginates queued scan jobs at 5 per page when many pages are queued", async () => {
    const user = userEvent.setup();
    const queuedList = Array.from({ length: 8 }, (_, index) => ({
      job_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index + 1).padStart(12, "0")}`,
      child_id: TEST_CHILD_ID,
      status: "QUEUED",
      worker_online: false,
      file_name: `trang-cho-${index + 1}.jpg`,
      queue_position: index + 1,
      created_at: "2026-11-25T10:00:00Z",
      updated_at: "2026-11-25T10:00:00Z",
      error_code: null,
      error_message: null,
      result: null,
    }));

    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        return Response.json({ worker_online: false, jobs: queuedList });
      }
      if (path === "/ocr/worker-status") {
        return Response.json({
          status: "unavailable",
          worker_online: false,
          queue_depth: 8,
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    renderScanner();

    // Job 1 is the active card; Jobs 2..8 (7 jobs) are in listedQueuedJobs -> 5 on page 1, 2 on page 2
    const listRegion = await screen.findByTestId("queued-scan-jobs-list");
    expect(listRegion).toHaveTextContent("trang-cho-2.jpg");
    expect(listRegion).toHaveTextContent("trang-cho-6.jpg");
    expect(listRegion).not.toHaveTextContent("trang-cho-7.jpg");
    expect(listRegion).toHaveTextContent("Trang 1 / 2");

    await user.click(screen.getByRole("button", { name: /Tiếp/i }));
    expect(listRegion).toHaveTextContent("trang-cho-7.jpg");
    expect(listRegion).toHaveTextContent("trang-cho-8.jpg");
    expect(listRegion).not.toHaveTextContent("trang-cho-2.jpg");
    expect(listRegion).toHaveTextContent("Trang 2 / 2");
  });
});

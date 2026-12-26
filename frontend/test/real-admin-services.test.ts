import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminBookService } from "@/lib/api/admin-book-service";
import { createAdminPageService } from "@/lib/api/admin-page-service";
import { createRevisionService } from "@/lib/api/revision-service";
import { createOcrReviewService } from "@/lib/api/ocr-review-service";
import { createAuditService } from "@/lib/api/audit-service";
import {
  resetAllApiCachesForTests,
  setApiReadCacheActorScope,
  setApiReadCacheEnabled,
} from "@/lib/api/read-cache";
import { createHealthService } from "@/lib/api/health-service";
import { createVireadTrainingService } from "@/lib/api/viread-training-service";

// Exercise Admin OCR writes through the real request adapter.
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
const timestamp = "2026-10-08T00:00:00Z";
const book = {
  id: bookId,
  name: "Real book name",
  title: "Real retired book",
  author: null,
  min_grade: 1,
  max_grade: 3,
  lifecycle_status: "RETIRED",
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
const page = { book_id: bookId, page_number: 2, processing };
const image = {
  page_id: pageId,
  page_number: 2,
  preview_url: "https://example.test/image.png",
  width: 800,
  height: 1000,
};
const detail = {
  ...processing,
  draft_text: "Real text",
  words: [],
  ocr_metadata: {},
  created_at: timestamp,
  verified_by: null,
};
const auditEntry = {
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
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("real Admin adapters", () => {
  it("requeues only the requested ViRead training job through the Admin API", async () => {
    const jobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const result = { job_id: jobId, status: "WAITING_FOR_COLAB_WORKER" };
    fetchMock.mockResolvedValue(Response.json(result));

    await expect(createVireadTrainingService().retry(jobId)).resolves.toEqual(
      result,
    );

    expect(fetchMock.mock.calls[0][0]).toContain(
      `/books/admin/viread-training/jobs/${jobId}/retry`,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" });
  });
  it.each([
    "00000000-0000-0000-0000-000000000101",
    "11111111-1111-1111-1111-111111111111",
  ])("preserves PostgreSQL book UUID %s in catalog and detail", async (id) => {
    const storedBook = { ...book, id };
    const row = {
      book: storedBook,
      page_count: 1,
      processing_count: 0,
      needs_review_count: 0,
      verified_count: 1,
      parent_catalog_eligible: false,
    };
    fetchMock
      .mockResolvedValueOnce(Response.json([row]))
      .mockResolvedValueOnce(Response.json(storedBook));
    const service = createAdminBookService();
    expect(await service.list()).toEqual([row]);
    expect(await service.get(id)).toEqual(storedBook);
    expect(fetchMock.mock.calls[1][0]).toContain(`/books/admin/catalog/${id}`);
  });
  it.each([
    "not-a-uuid",
    "00000000000000000000000000000101",
    "00000000-0000-0000-0000-00000000010g",
    101,
  ])("still rejects malformed book ID %s", async (id) => {
    fetchMock.mockResolvedValue(
      Response.json([
        {
          book: { ...book, id },
          page_count: 1,
          processing_count: 0,
          needs_review_count: 0,
          verified_count: 1,
          parent_catalog_eligible: false,
        },
      ]),
    );
    await expect(createAdminBookService().list()).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });
  it("rechecks admin catalog access and does not replay a previously authorized list", async () => {
    resetAllApiCachesForTests();
    setApiReadCacheEnabled(true);
    setApiReadCacheActorScope("qa-admin");
    try {
      const row = {
        book,
        page_count: 1,
        processing_count: 0,
        needs_review_count: 0,
        verified_count: 1,
        parent_catalog_eligible: false,
      };
      fetchMock
        .mockResolvedValueOnce(Response.json([row]))
        .mockResolvedValueOnce(Response.json({}, { status: 403 }));
      const service = createAdminBookService();
      expect(await service.list()).toEqual([row]);
      await expect(service.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      resetAllApiCachesForTests();
    }
  });
  it("reads retired admin books and encodes exact filters", async () => {
    const row = {
      book,
      page_count: 2,
      processing_count: 0,
      needs_review_count: 1,
      verified_count: 1,
      parent_catalog_eligible: false,
    };
    fetchMock.mockResolvedValue(Response.json([row]));
    expect(
      await createAdminBookService().list({
        search: "A & B",
        lifecycle_status: "RETIRED",
        verification_status: "VERIFIED",
      }),
    ).toEqual([row]);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe("/books/admin/catalog");
    expect(url.searchParams.get("search")).toBe("A & B");
    expect(url.searchParams.get("lifecycle_status")).toBe("RETIRED");
    expect(url.searchParams.get("verification_status")).toBe("VERIFIED");
  });
  it("reads book metadata and next page number from the admin route", async () => {
    const adminBookDetail = { ...book, next_page_number: 8 };
    fetchMock.mockResolvedValue(Response.json(adminBookDetail));
    expect(await createAdminBookService().get(bookId)).toEqual(adminBookDetail);
  });
  it("preserves optional cover_url and cover_source_type in admin book list and detail", async () => {
    const coveredBook = {
      ...book,
      cover_url: "https://example.test/covers/book-1.webp",
      cover_source_type: "AI_GENERATED",
    };
    const row = {
      book: coveredBook,
      page_count: 4,
      processing_count: 0,
      needs_review_count: 0,
      verified_count: 4,
      parent_catalog_eligible: true,
    };
    fetchMock.mockResolvedValueOnce(Response.json([row])).mockResolvedValueOnce(
      Response.json({
        ...coveredBook,
        cover_url: null,
        cover_source_type: null,
        next_page_number: 5,
      }),
    );
    const service = createAdminBookService();
    const listed = await service.list();
    expect(listed[0].book.cover_url).toBe(
      "https://example.test/covers/book-1.webp",
    );
    expect(listed[0].book.cover_source_type).toBe("AI_GENERATED");
    const detailBook = await service.get(bookId);
    expect(detailBook.cover_url).toBeNull();
    expect(detailBook.cover_source_type).toBeNull();
  });
  it("rejects a book belonging to a different requested ID", async () => {
    fetchMock.mockResolvedValue(Response.json({ ...book, id: pageId }));
    await expect(createAdminBookService().get(bookId)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });
  it("reads pages with real processing values", async () => {
    fetchMock.mockResolvedValue(Response.json([page]));
    expect(await createAdminPageService().list(bookId)).toEqual([page]);
    expect(fetchMock.mock.calls[0][0]).toContain(
      `/books/admin/catalog/${bookId}/pages`,
    );
  });
  it("rejects pages from another book", async () => {
    fetchMock.mockResolvedValue(
      Response.json([{ ...page, book_id: revisionId }]),
    );
    await expect(createAdminPageService().list(bookId)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });
  it("sends one safety confirmation bound to the reviewed workflow and checks the full receipt", async () => {
    const catalogId = "00000000-0000-0000-0000-000000000101";
    const confirmation = {
      safety_confirmed: true as const,
      pages: [
        {
          page_id: pageId,
          page_revision_id: revisionId,
          workflow_id: "55555555-5555-4555-8555-555555555555",
          expected_candidate_hash: "a".repeat(64),
          expected_candidate_version: 1,
          expected_image_sha256: "b".repeat(64),
          expected_workflow_updated_at: timestamp,
        },
      ],
    };
    const receipt = {
      book_id: catalogId,
      verified_count: 1,
      parent_catalog_eligible: false,
    };
    fetchMock
      .mockResolvedValueOnce(Response.json([{ ...page, book_id: catalogId }]))
      .mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({ ...receipt, book_id: bookId }))
      .mockResolvedValueOnce(Response.json({ ...receipt, verified_count: 2 }));
    await expect(
      createAdminPageService().list(catalogId),
    ).resolves.toHaveLength(1);
    const service = createRevisionService();
    await expect(service.verifyBatch(catalogId, confirmation)).resolves.toEqual(
      receipt,
    );
    const [url, options] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toContain(`/books/admin/catalog/${catalogId}/verify-batch`);
    expect(options.method).toBe("POST");
    expect(JSON.parse(String(options.body))).toEqual(confirmation);
    await expect(
      service.verifyBatch(catalogId, confirmation),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    await expect(
      service.verifyBatch(catalogId, confirmation),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
  it("reads original image and processing endpoints", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(image))
      .mockResolvedValueOnce(Response.json(processing));
    expect(await createAdminPageService().getImage(pageId)).toEqual(image);
    expect(await createAdminPageService().reload(pageId)).toEqual(processing);
  });

  it("binds an image to the selected revision and rejects another revision", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...image, page_revision_id: revisionId }),
    );
    await expect(
      createAdminPageService().getImage(pageId, revisionId),
    ).resolves.toMatchObject({ page_revision_id: revisionId });
    expect(fetchMock.mock.calls[0][0]).toContain(`revision_id=${revisionId}`);
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...image, page_revision_id: bookId }),
    );
    await expect(
      createAdminPageService().getImage(pageId, revisionId),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("reuses replacement upload identity for the same File after a lost response", async () => {
    const jobId = "99999999-9999-4999-8999-999999999991";
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/reupload-ocr/jobs")) {
        return Response.json(
          {
            id: jobId,
            job_kind: "ADMIN_PAGE_REUPLOAD",
            status: "SUCCEEDED",
            page_id: pageId,
            revision_id: revisionId,
          },
          { status: 202 },
        );
      }
      return Response.json(detail);
    });
    const service = createAdminPageService({ pollIntervalMs: 1 });
    const file = new File(["new image"], "page.png", { type: "image/png" });
    await service.replaceImageAndReprocess(pageId, file);
    await service.replaceImageAndReprocess(pageId, file);
    const postCalls = fetchMock.mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === "POST",
    );
    expect(postCalls).toHaveLength(2);
    const forms = postCalls.map(
      (call) => (call[1] as RequestInit).body as FormData,
    );
    expect(forms[0].get("upload_id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(forms[1].get("upload_id")).toBe(forms[0].get("upload_id"));
    expect(forms[0].get("image")).toBeInstanceOf(File);
  });

  it("uploads a replacement image via async /reupload-ocr/jobs without a page number", async () => {
    const jobId = "99999999-9999-4999-8999-999999999992";
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          {
            id: jobId,
            job_kind: "ADMIN_PAGE_REUPLOAD",
            status: "QUEUED",
            page_id: pageId,
          },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: jobId,
          job_kind: "ADMIN_PAGE_REUPLOAD",
          status: "SUCCEEDED",
          page_id: pageId,
          revision_id: revisionId,
        }),
      )
      .mockResolvedValueOnce(Response.json(detail));
    const file = new File(["new page image"], "page-1.png", {
      type: "image/png",
    });
    const result = await createAdminPageService({
      pollIntervalMs: 1,
    }).replaceImageAndReprocess(pageId, file);
    expect(result).toMatchObject({
      page_id: detail.page_id,
      page_revision_id: detail.page_revision_id,
      draft_text: detail.draft_text,
      verification_status: detail.verification_status,
    });
    expect(new URL(String(fetchMock.mock.calls[0][0])).pathname).toBe(
      `/books/admin/pages/${pageId}/reupload-ocr/jobs`,
    );
    expect(new URL(String(fetchMock.mock.calls[1][0])).pathname).toBe(
      `/books/admin/ocr-jobs/${jobId}`,
    );
    expect(new URL(String(fetchMock.mock.calls[2][0])).pathname).toBe(
      `/books/admin/pages/${pageId}/revisions/${revisionId}`,
    );
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("image")).toMatchObject({
      name: "page-1.png",
    });
    expect((init.body as FormData).get("page_number")).toBeNull();
  });

  it.each([
    "bucket/image.png",
    "https://user:password@example.test/image",
    "javascript:alert(1)",
  ])("rejects unsafe image URL %s", async (preview_url) => {
    fetchMock.mockResolvedValue(Response.json({ ...image, preview_url }));
    await expect(
      createAdminPageService().getImage(pageId),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
  it("rejects image and processing IDs that differ from the request", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ ...image, page_id: bookId }))
      .mockResolvedValueOnce(Response.json({ ...processing, page_id: bookId }));
    await expect(
      createAdminPageService().getImage(pageId),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    await expect(createAdminPageService().reload(pageId)).rejects.toMatchObject(
      { code: "NETWORK_ERROR" },
    );
  });
  it("reads revision summaries without changing status or version", async () => {
    const summary = {
      page_revision_id: revisionId,
      revision_no: 2,
      verification_status: "VERIFIED",
      created_at: timestamp,
      is_current_verified: true,
    };
    fetchMock.mockResolvedValue(Response.json([summary]));
    expect(await createRevisionService().list(pageId)).toEqual([summary]);
  });
  it("reads nullable stored text, not generated OCR text", async () => {
    fetchMock.mockResolvedValue(Response.json({ ...detail, draft_text: null }));
    expect(
      (await createOcrReviewService().getRevision(pageId, revisionId))
        .draft_text,
    ).toBeNull();
  });
  it.each([
    { page_id: bookId },
    { page_revision_id: bookId },
    { revision_no: "R2" },
  ])("rejects mismatched revision contracts %s", async (overrides) => {
    fetchMock.mockResolvedValue(Response.json({ ...detail, ...overrides }));
    await expect(
      createOcrReviewService().getRevision(pageId, revisionId),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
  it("rejects pixel bounding boxes rather than guessing normalization", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        ...detail,
        words: [
          {
            word_index: 0,
            line_index: 0,
            text: "Real",
            normalized_text: "real",
            bbox: [120, 50, 50, 20],
            ocr_confidence: null,
          },
        ],
      }),
    );
    await expect(
      createOcrReviewService().getRevision(pageId, revisionId),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
  it.each(["id", "actor_id", "resource_id"] as const)(
    "preserves PostgreSQL audit UUID in %s",
    async (field) => {
      const storedId = "00000000-0000-0000-0000-000000000201";
      const result = {
        items: [{ ...auditEntry, [field]: storedId }],
        next_cursor: null,
      };
      fetchMock.mockResolvedValue(Response.json(result));
      expect(await createAuditService().list()).toEqual(result);
    },
  );
  it.each([
    { field: "id", value: "not-a-uuid" },
    { field: "actor_id", value: 101 },
    { field: "resource_id", value: "00000000-0000-0000-0000-00000000020g" },
    { field: "id", value: null },
  ])(
    "rejects invalid audit identifier $field=$value",
    async ({ field, value }) => {
      fetchMock.mockResolvedValue(
        Response.json({
          items: [{ ...auditEntry, [field]: value }],
          next_cursor: null,
        }),
      );
      await expect(createAuditService().list()).rejects.toMatchObject({
        code: "NETWORK_ERROR",
      });
    },
  );
  it("reads audit nullable actors and forwards filters and cursor", async () => {
    const result = {
      items: [
        {
          id: revisionId,
          actor_id: null,
          resource_id: null,
          action: "book.read",
          resource_type: "book",
          request_id: null,
          created_at: timestamp,
          metadata: {},
        },
      ],
      next_cursor: "page-3",
    };
    fetchMock.mockResolvedValue(Response.json(result));
    expect(
      await createAuditService().list({
        action: "book.read",
        resource_type: "book",
        cursor: "page-2",
        limit: 10,
      }),
    ).toEqual(result);
    const query = new URL(String(fetchMock.mock.calls[0][0])).searchParams;
    expect(query.get("cursor")).toBe("page-2");
    expect(query.get("action")).toBe("book.read");
  });
  it("reads actual backend health snapshot", async () => {
    const result = {
      overall_status: "DEGRADED",
      checked_at: timestamp,
      services: [
        {
          id: "database",
          label: "Database",
          status: "UNAVAILABLE",
          checked_at: timestamp,
          safe_message: "Không thể kết nối.",
        },
      ],
    };
    fetchMock.mockResolvedValue(Response.json(result));
    expect(await createHealthService().get()).toEqual(result);
    expect(fetchMock.mock.calls[0][0]).toContain("/system/admin/health");
  });
  it("keeps the initial admin health read through session hydration and cancels it on account switch", async () => {
    const snapshot = {
      overall_status: "HEALTHY",
      checked_at: timestamp,
      services: [],
    };
    setApiReadCacheActorScope(null);
    const health = createHealthService();
    fetchMock.mockResolvedValue(Response.json(snapshot));
    try {
      const initial = health.get();
      setApiReadCacheActorScope("first-admin");
      await expect(initial).resolves.toEqual(snapshot);

      const previous = health.get();
      setApiReadCacheActorScope("next-admin");
      await expect(previous).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      setApiReadCacheActorScope(null);
    }
  });

  it("validates explicit low-cost OCR diagnostic states", async () => {
    const result = {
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
      ],
    };
    fetchMock.mockResolvedValue(Response.json(result));
    expect(await createHealthService().get()).toEqual(result);
    fetchMock.mockResolvedValue(
      Response.json({
        ...result,
        services: [{ ...result.services[0], detail_status: "not_real" }],
      }),
    );
    await expect(createHealthService().get()).rejects.toThrow();
  });
  it("validates canonical lockstep health fields, supports AbortSignal, and wakes OCR worker", async () => {
    const richSnapshot = {
      overall_status: "HEALTHY",
      checked_at: timestamp,
      audio_cache: null,
      audio_cache_error: "AUDIO_CACHE_TIMEOUT",
      services: [
        {
          id: "ocr_worker",
          label: "OCR worker",
          status: "HEALTHY",
          operational_state: "Standby",
          checked_at: timestamp,
          safe_message: "Đang ở chế độ chờ.",
          detail_status: "standby",
          service_group: "ocr",
          execution_mode: "remote_worker",
          criticality: "important",
          action_hint: "Bấm đánh thức để chuẩn bị quét.",
          can_wake: true,
        },
        {
          id: "reading_reminder",
          label: "Reading reminder",
          status: "HEALTHY",
          operational_state: "Scheduled",
          checked_at: timestamp,
          safe_message: "Chạy theo lịch.",
          detail_status: "scheduled",
          service_group: "workers",
          execution_mode: "cron_scheduled",
          criticality: "important",
          can_wake: false,
        },
        {
          id: "local_trainer_process",
          label: "Local trainer",
          status: "HEALTHY",
          operational_state: "Local only",
          checked_at: timestamp,
          safe_message: "Chỉ chạy cục bộ.",
          detail_status: "local_only",
          service_group: "workers",
          execution_mode: "local_only",
          criticality: "optional",
        },
        {
          id: "tts",
          label: "TTS",
          status: "HEALTHY",
          operational_state: "Healthy",
          checked_at: timestamp,
          safe_message: "Cache sẵn sàng.",
          detail_status: "cached",
          service_group: "voice",
          execution_mode: "precomputed_cache",
          criticality: "important",
        },
        {
          id: "stt",
          label: "STT",
          status: "HEALTHY",
          operational_state: "Healthy",
          checked_at: timestamp,
          safe_message: "Chạy trên trình duyệt.",
          detail_status: "client_side",
          service_group: "voice",
          execution_mode: "browser_wasm",
          criticality: "important",
        },
        {
          id: "local_ocr",
          label: "AI OCR",
          status: "HEALTHY",
          operational_state: "Healthy",
          checked_at: timestamp,
          safe_message: "Cloud AI sẵn sàng.",
          detail_status: "cloud_ready",
          service_group: "ocr",
          execution_mode: "cloud_ai",
          criticality: "important",
        },
        {
          id: "active_model_registry",
          label: "Model registry",
          status: "HEALTHY",
          operational_state: "Standby",
          checked_at: timestamp,
          safe_message: "Ủy quyền cho remote worker.",
          detail_status: "remote_delegated",
          service_group: "workers",
          execution_mode: "remote_delegated",
          criticality: "optional",
        },
      ],
    };

    const service = createHealthService();
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(Response.json(richSnapshot));
    expect(await service.get(controller.signal)).toEqual(richSnapshot);
    expect(fetchMock.mock.calls[0][0]).toContain("/system/admin/health");

    const abortedController = new AbortController();
    abortedController.abort();
    await expect(service.get(abortedController.signal)).rejects.toMatchObject({
      name: "AbortError",
    });

    const wakeupResponse = {
      status: "ok",
      woken: true,
      detail: "Wakeup signal sent to remote OCR worker.",
    };
    fetchMock.mockResolvedValueOnce(Response.json(wakeupResponse));
    expect(await service.wakeOcrWorker(controller.signal)).toEqual(
      wakeupResponse,
    );
    const [wakeUrl, wakeInit] = fetchMock.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(wakeUrl).toContain("/system/admin/health/ocr-worker/wakeup");
    expect(wakeInit.method).toBe("POST");
    expect(wakeInit.signal).toBeInstanceOf(AbortSignal);
    expect(wakeInit.signal?.aborted).toBe(false);

    const wakeAbortController = new AbortController();
    let wakeForwardedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      wakeForwardedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        const rejectAbort = () =>
          reject(new DOMException("The operation was aborted.", "AbortError"));
        if (wakeForwardedSignal?.aborted) {
          rejectAbort();
          return;
        }
        wakeForwardedSignal?.addEventListener("abort", rejectAbort, {
          once: true,
        });
      });
    });
    const pendingWake = service.wakeOcrWorker(wakeAbortController.signal);
    await vi.waitFor(() =>
      expect(wakeForwardedSignal).toBeInstanceOf(AbortSignal),
    );
    expect(wakeForwardedSignal?.aborted).toBe(false);
    wakeAbortController.abort();
    expect(wakeForwardedSignal?.aborted).toBe(true);
    await expect(pendingWake).rejects.toMatchObject({ name: "AbortError" });

    fetchMock.mockResolvedValueOnce(
      Response.json({ status: "ok", woken: "yes", detail: 123 }),
    );
    await expect(service.wakeOcrWorker()).rejects.toThrow();

    // Concurrent non-forced get() calls coalesce into a single in-flight fetch; forceFresh aborts prior call.
    fetchMock.mockClear();
    let resolveSlow: ((value: Response) => void) | null = null;
    let firstAborted = false;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        init?.signal?.addEventListener("abort", () => {
          firstAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve(Response.json(richSnapshot));
    });
    const p1 = service.get();
    const p2 = service.get();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveSlow!(Response.json(richSnapshot));
    await expect(Promise.all([p1, p2])).resolves.toEqual([
      richSnapshot,
      richSnapshot,
    ]);

    fetchMock.mockClear();
    firstAborted = false;
    const p3 = service.get();
    const p3Rejected = expect(p3).rejects.toThrow();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const p4 = service.get(undefined, { forceFresh: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(firstAborted).toBe(true);
    await expect(p4).resolves.toEqual(richSnapshot);
    await p3Rejected;
  });
  it.each([401, 403, 404, 501, 503])(
    "preserves HTTP %s with a safe generic message",
    async (status) => {
      fetchMock.mockResolvedValue(
        Response.json({ detail: "private token sql" }, { status }),
      );
      await expect(createAdminBookService().list()).rejects.toMatchObject({
        status,
        message: "Có lỗi xảy ra. Vui lòng thử lại sau.",
      });
    },
  );
  it("shows a mapped safe message for a known OCR configuration error", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { detail: "Supabase Storage is not configured" },
        { status: 503 },
      ),
    );
    await expect(createAdminBookService().list()).rejects.toMatchObject({
      status: 503,
      message: "Hệ thống lưu trữ hình ảnh chưa sẵn sàng. Vui lòng thử lại sau.",
    });
  });

  it("shows the safe Storage bucket reason and preserves its request ID property", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          detail:
            "Supabase Storage bucket was not found; verify SUPABASE_STORAGE_BUCKET in the configured project",
        },
        {
          status: 503,
          headers: { "X-Request-ID": "request-test-123" },
        },
      ),
    );
    await expect(createAdminBookService().list()).rejects.toMatchObject({
      status: 503,
      request_id: "request-test-123",
      message: "Không tìm thấy thư mục lưu trữ hình ảnh. Vui lòng thử lại sau.",
    });
  });

  it("creates a book through the protected Admin endpoint", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(book));
    const created = await createAdminBookService().create({
      name: "  Tên mèo nhỏ  ",
      title: "  Chú mèo nhỏ  ",
      author: "  ",
      min_grade: 1,
      max_grade: 3,
    });
    expect(created).toEqual(book);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/books/admin/catalog");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-token",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      name: "Tên mèo nhỏ",
      title: "Chú mèo nhỏ",
      author: null,
      min_grade: 1,
      max_grade: 3,
    });
  });

  it("uploads each page as multipart data via async /pages/jobs and reloads the server page list", async () => {
    const jobId = "99999999-9999-4999-8999-999999999993";
    const file = new File(["valid-for-mock"], "page-2.png", {
      type: "image/png",
    });
    const input = {
      client_id: "2-page-2.png-14",
      file_name: file.name,
      mime_type: "image/png" as const,
      size_bytes: file.size,
      width: 800,
      height: 1000,
      file,
    };
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          {
            id: jobId,
            job_kind: "ADMIN_PAGE_UPLOAD",
            status: "QUEUED",
            book_id: bookId,
          },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: jobId,
          job_kind: "ADMIN_PAGE_UPLOAD",
          status: "SUCCEEDED",
          book_id: bookId,
          page_id: pageId,
          revision_id: revisionId,
        }),
      )
      .mockResolvedValueOnce(Response.json([page]));
    const progress: { status: string; progress_percent: number }[] = [];
    const result = await createAdminPageService({ pollIntervalMs: 1 }).upload(
      bookId,
      [input],
      (item) => {
        progress.push({
          status: item.status,
          progress_percent: item.progress_percent,
        });
      },
    );
    expect(result).toEqual([page]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`/books/admin/catalog/${bookId}/pages/jobs`);
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("page_number")).toBeNull();
    expect((init.body as FormData).get("image")).toMatchObject({
      name: "page-2.png",
    });
    expect(
      (init.headers as Record<string, string>)["Content-Type"],
    ).toBeUndefined();
    expect(fetchMock.mock.calls[1][0]).toContain(
      `/books/admin/ocr-jobs/${jobId}`,
    );
    expect(progress).toEqual([
      { status: "UPLOADING", progress_percent: 0 },
      { status: "PROCESSING", progress_percent: 35 },
      { status: "PROCESSING", progress_percent: 100 },
    ]);
  });

  it("shows a safe Storage reason for a failed page upload", async () => {
    const file = new File(["image-bytes"], "page-3.png", {
      type: "image/png",
    });
    const input = {
      client_id: "3-page-3.png-11",
      file_name: file.name,
      mime_type: "image/png" as const,
      size_bytes: file.size,
      width: 800,
      height: 1000,
      file,
    };
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          {
            detail:
              "Server-side Supabase Storage credentials are not configured",
          },
          { status: 503 },
        ),
      )
      .mockResolvedValueOnce(Response.json([page]));
    const progress: { status: string; error_message?: string }[] = [];

    expect(
      await createAdminPageService().upload(bookId, [input], (item) => {
        progress.push({
          status: item.status,
          error_message: item.error_message,
        });
      }),
    ).toEqual([page]);
    expect(progress[1]).toEqual({
      status: "FAILED",
      error_message:
        "Dịch vụ lưu trữ hình ảnh đang bảo trì cấu hình. Vui lòng thử lại sau.",
    });
  });

  it("persists an OCR draft using the validated revision contract", async () => {
    const word = {
      word_index: 0,
      line_index: 0,
      text: "Chú",
      normalized_text: "chú",
      bbox: [0.1, 0.2, 0.2, 0.05] as const,
      ocr_confidence: 0.82,
    };
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...detail,
        verification_status: "NEEDS_REVIEW",
        draft_text: "Chú",
        words: [word],
        verified_at: null,
        verified_by: null,
      }),
    );
    const saved = await createOcrReviewService().saveDraft(
      pageId,
      revisionId,
      "Chú",
      [word],
    );
    expect(saved.draft_text).toBe("Chú");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(
      `/books/admin/pages/${pageId}/revisions/${revisionId}/draft`,
    );
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toMatchObject({
      draft_text: "Chú",
      words: [{ word_index: 0, bbox: [0.1, 0.2, 0.2, 0.05] }],
    });
  });

  it("verifies a revision and can request a new immutable OCR revision", async () => {
    const word = {
      word_index: 0,
      line_index: 0,
      text: "Chú",
      normalized_text: "chú",
      bbox: [0.1, 0.2, 0.2, 0.05] as const,
      ocr_confidence: 0.82,
    };
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...detail,
        verification_status: "VERIFIED",
        draft_text: "Chú",
        words: [word],
        verified_at: timestamp,
        verified_by: "11111111-1111-4111-8111-111111111111",
      }),
    );
    const verified = await createRevisionService().verify(pageId, {
      page_revision_id: revisionId,
      corrected_text: "Chú",
      words: [word],
      proofread_audit: {
        mode: "AI_CHECKED",
        checked_text: "Chú",
        suggestions: [],
      },
    });
    expect(verified.verification_status).toBe("VERIFIED");
    const [verifyUrl, verifyInit] = fetchMock.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(verifyUrl).toContain(`/books/admin/pages/${pageId}/verify`);
    expect(verifyInit.method).toBe("POST");

    const nextRevisionId = "55555555-5555-4555-8555-555555555555";
    const reprocessJobId = "99999999-9999-4999-8999-999999999994";
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          {
            id: reprocessJobId,
            job_kind: "ADMIN_PAGE_REPROCESS",
            status: "QUEUED",
            page_id: pageId,
          },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: reprocessJobId,
          job_kind: "ADMIN_PAGE_REPROCESS",
          status: "SUCCEEDED",
          page_id: pageId,
          revision_id: nextRevisionId,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...detail,
          page_revision_id: nextRevisionId,
          revision_no: 3,
          verification_status: "NEEDS_REVIEW",
          draft_text: "Chú",
          words: [word],
          verified_at: null,
          verified_by: null,
        }),
      );
    const next = await createRevisionService({ pollIntervalMs: 1 }).reprocess(
      pageId,
    );
    expect(next.page_revision_id).toBe(nextRevisionId);
    expect(next.revision_no).toBe(3);
    expect(fetchMock.mock.calls[0][0]).toContain(
      `/books/admin/pages/${pageId}/reprocess/jobs`,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" });
    expect(fetchMock.mock.calls[1][0]).toContain(
      `/books/admin/ocr-jobs/${reprocessJobId}`,
    );
    expect(fetchMock.mock.calls[2][0]).toContain(
      `/books/admin/pages/${pageId}/revisions/${nextRevisionId}`,
    );
  });

  it("starts local AI correction jobs and accepts only a validated suggestion", async () => {
    const word = {
      word_index: 0,
      line_index: 0,
      text: "Chu",
      normalized_text: "chu",
      bbox: [0.1, 0.2, 0.2, 0.05] as const,
      ocr_confidence: 0.82,
    };
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          job_id: "77777777-7777-4777-8777-777777777777",
          page_id: pageId,
          status: "SUCCEEDED",
          completed_chunks: 1,
          total_chunks: 1,
          result: "Chú",
          error: null,
          created_at: timestamp,
          updated_at: timestamp,
        },
        { status: 202 },
      ),
    );
    const onProgress = vi.fn();
    const corrected = await createOcrReviewService().aiCorrectText(
      pageId,
      "Chu",
      [word],
      onProgress,
    );

    expect(corrected).toBe("Chú");
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ status: "SUCCEEDED", total_chunks: 1 }),
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`/books/admin/pages/${pageId}/ai-correct/jobs`);
    expect(init.method).toBe("POST");
    const payload = JSON.parse(String(init.body));
    expect(payload.idempotency_key).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(payload).toMatchObject({
      draft_text: "Chu",
      words: [{ word_index: 0, bbox: [0.1, 0.2, 0.2, 0.05] }],
    });
  });

  it("updates metadata and lifecycle through the real book API adapters", async () => {
    const books = createAdminBookService();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...book,
        title: "Updated title",
        min_grade: 2,
        max_grade: 4,
      }),
    );

    const updated = await books.update(bookId, {
      name: "Real book name",
      title: "  Updated title  ",
      author: "  Author  ",
      min_grade: 2,
      max_grade: 4,
    });

    expect(updated.name).toBe("Real book name");
    expect(updated.title).toBe("Updated title");
    expect(fetchMock.mock.calls[0][0]).toContain(
      `/books/admin/catalog/${bookId}`,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      name: "Real book name",
      title: "Updated title",
      author: "Author",
      min_grade: 2,
      max_grade: 4,
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...book, lifecycle_status: "RETIRED" }),
    );
    const retired = await books.updateStatus(bookId, { status: "RETIRED" });

    expect(retired.lifecycle_status).toBe("RETIRED");
    expect(fetchMock.mock.calls[0][0]).toContain(
      `/books/admin/catalog/${bookId}/status`,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "PATCH" });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      status: "RETIRED",
    });
  });

  it("keeps unsupported page lifecycle updates unavailable", async () => {
    await expect(
      createAdminPageService().updateStatus(pageId, { status: "RETIRED" }),
    ).rejects.toMatchObject({ status: 501 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

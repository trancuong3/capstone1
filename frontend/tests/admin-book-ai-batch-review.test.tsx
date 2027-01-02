import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AdminBookAiBatchReview,
  clearAdminBookAiBatchSessions,
} from "@/components/admin/admin-book-ai-batch-review";
import type { AdminAiWorkflowDTO } from "@/lib/api/ocr-review-service";
import {
  ADMIN_BOOK_ID,
  ADMIN_PAGE_ID,
  ADMIN_R2_ID,
  adminBookListItemFixture,
  adminR2Fixture,
  createAdminServiceFixture,
  withAdminFixture,
  workflowFixture,
} from "@/test/fixtures/admin-service-fixture";
import type { AdminPageListItemUI } from "@/types/admin";

function page(number: number): AdminPageListItemUI {
  return {
    book_id: ADMIN_BOOK_ID,
    page_number: number,
    processing: {
      page_id: ADMIN_PAGE_ID.slice(0, -1) + number,
      page_revision_id: ADMIN_R2_ID.slice(0, -1) + number,
      revision_no: 1,
      lifecycle_status: "ACTIVE",
      verification_status: "NEEDS_REVIEW",
      ocr_preview_metadata: {},
      verified_at: null,
      current_verified_revision_id: null,
    },
  };
}

const hash = "c".repeat(64);
const imageSha = "d".repeat(64);
function setup(
  count = 1,
  overrides: Partial<AdminAiWorkflowDTO> = {},
  transform = (item: AdminPageListItemUI) => item,
) {
  const services = createAdminServiceFixture();
  const items = Array.from({ length: count }, (_, index) =>
    transform(page(index + 1)),
  ).reverse();
  const reviewed = new Set<string>();
  services.ocr.getRevision.mockImplementation(async (pageId, revisionId) => {
    const verified = reviewed.has(pageId);
    const text = verified ? "Bé" : "Be";
    return {
      ...adminR2Fixture,
      page_id: pageId,
      page_revision_id: revisionId,
      verification_status: verified ? "VERIFIED" : "NEEDS_REVIEW",
      verified_at: verified ? workflowFixture.updated_at : null,
      draft_text: text,
      words: [
        {
          ...adminR2Fixture.words[0],
          text,
          normalized_text: text.toLowerCase(),
        },
      ],
      ocr_metadata: verified
        ? {
            page_review: {
              status: "APPROVED",
              spelling: "CORRECT",
              text_safety: "SUITABLE",
              image_safety: "SAFE",
              image_sha256: imageSha,
              text_sha256: hash,
            },
            admin_ai_workflow: {
              candidate_hash: hash,
              safety_input_hash: hash,
              safety_status: "AUTO_CONFIRMED",
              image_safety_status: "AI_CONFIRMED_SAFE",
              source_image_sha256: imageSha,
              workflow_id:
                workflowFixture.workflow_id.slice(0, -1) + pageId.slice(-1),
            },
          }
        : {},
    };
  });
  services.ocr.runCombinedWorkflow.mockImplementation(
    async (pageId, revisionId) => {
      reviewed.add(pageId);
      return {
        ...workflowFixture,
        workflow_id:
          workflowFixture.workflow_id.slice(0, -1) + pageId.slice(-1),
        page_id: pageId,
        page_revision_id: revisionId,
        proofread_text: "Bé",
        candidate_text: "Bé",
        image_safety_status: "UNASSESSED_NO_VISION_MODEL",
        source_image_sha256: imageSha,
        all_chunks_completed: true,
        page_review_complete: true,
        safety_status: "AUTO_CONFIRMED",
        ocr_approved_at: workflowFixture.updated_at,
        final_approved_text_hash: hash,
        safety_metadata: {
          chunks_completed: 1,
          chunks_total: 1,
          all_chunks_completed: true,
          content_hash: hash,
          page_review_status: "APPROVED",
          image_safety_status: "AI_CONFIRMED_SAFE",
        },
        ...overrides,
      };
    },
  );
  services.books.list.mockResolvedValue([
    {
      ...adminBookListItemFixture,
      page_count: count,
      needs_review_count: 0,
      processing_count: 0,
      verified_count: count,
    },
  ]);
  const onCompleted = vi.fn();
  const onReloadPages = vi.fn();
  const view = render(
    withAdminFixture(
      <AdminBookAiBatchReview
        bookId={ADMIN_BOOK_ID}
        items={items}
        onReloadPages={onReloadPages}
        onCompleted={onCompleted}
      />,
      services,
    ),
  );
  const start = screen.getByRole("button", {
    name: /AI rà soát hàng loạt/i,
  });
  const showPages = (next: AdminPageListItemUI[]) =>
    view.rerender(
      withAdminFixture(
        <AdminBookAiBatchReview
          bookId={ADMIN_BOOK_ID}
          items={next}
          onReloadPages={onReloadPages}
          onCompleted={onCompleted}
        />,
        services,
      ),
    );
  return { services, start, onCompleted, onReloadPages, reviewed, showPages };
}

afterEach(() => {
  clearAdminBookAiBatchSessions();
  window.localStorage.clear();
});

describe("Admin book batch safety review", () => {
  it.each([
    [{ safety_status: "STALE" as const, hash_match: false }, /hết hiệu lực/i],
    [
      { status: "FAILED" as const, error_code: "PAGE_IMAGE_UNAVAILABLE" },
      /không tải được ảnh/i,
    ],
    [
      { status: "FAILED" as const, error_code: "PROVIDER_TIMEOUT" },
      /hết thời gian chờ/i,
    ],
    [{ status: "FAILED" as const, error_code: "PROVIDER_QUOTA" }, /hạn mức/i],
  ])(
    "shows the affected page and recovery reason for %o",
    async (patch, reason) => {
      const { start, services, onCompleted } = setup(1, {
        ...patch,
        page_review_complete: false,
      });
      fireEvent.click(start);
      await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("Trang 1");
      expect(dialog).toHaveTextContent(reason);
      expect(screen.getByRole("link", { name: "Xem trang" })).toHaveAttribute(
        "href",
        "/admin/books/" +
          ADMIN_BOOK_ID +
          "/pages/" +
          page(1).processing.page_id,
      );
      expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
      expect(services.revisions.createDraft).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "INVALID_IMAGE",
      "Đối chiếu ảnh và chữ",
      /Chưa xác nhận được toàn bộ hình ảnh/,
    ],
    [
      "MISSING_SOURCE",
      "Đối chiếu ảnh và chữ",
      /Chưa xác nhận được toàn bộ hình ảnh/,
    ],
    [
      "IMAGE_CHANGED",
      "Đối chiếu ảnh và chữ",
      /Chưa xác nhận được toàn bộ hình ảnh/,
    ],
    [
      "CHECK_SOURCE",
      "Đối chiếu ảnh và chữ",
      /Chưa xác nhận được toàn bộ hình ảnh/,
    ],
    ["CHECK_SPELLING", "Chính tả · Cần xem", /Kiểm tra chính tả trên trang/],
    ["READERS_DISAGREE", "Đối chiếu ảnh và chữ", /Không cần chụp lại/],
    ["PRINT_DIFFERS", "Đối chiếu ảnh và chữ", /Chữ nhận dạng khác bản in/],
    ["CHECK_FRAMING", "Đối chiếu ảnh và chữ", /Chỉ thay ảnh nếu thiếu chữ/],
    ["CONTENT_CONFLICT", "Xung đột nội dung", /Đối chiếu tên riêng/],
  ] as const)(
    "guides the admin to the actual held check %s",
    async (reason, label, hint) => {
      const { services, start, onCompleted } = setup(1, {
        page_review_complete: false,
        safety_status: "PROVISIONAL",
        ocr_approved_at: null,
        final_approved_text_hash: null,
        safety_metadata: {
          page_review_status: "REVIEW_REQUIRED",
          page_review_reason: reason,
          content_hash: hash,
        },
      });
      fireEvent.click(start);
      await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent(label);
      expect(dialog).toHaveTextContent(hint);
      if (reason !== "CONTENT_CONFLICT") {
        expect(dialog).not.toHaveTextContent(
          /Xung đột nội dung|Đối chiếu tên riêng/,
        );
      }
      expect(dialog).toHaveTextContent(/Sách chưa hiển thị cho trẻ/);
      expect(
        screen.getByRole("link", { name: "Kiểm tra riêng" }),
      ).toHaveAttribute(
        "href",
        "/admin/books/" +
          ADMIN_BOOK_ID +
          "/pages/" +
          page(1).processing.page_id,
      );
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(screen.getByRole("dialog")).toHaveTextContent(hint);
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(1);
      expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    },
  );

  it("keeps the stronger safety warning when a spelling finding also exists", async () => {
    const { start, onCompleted } = setup(1, {
      page_review_complete: false,
      safety_status: "PROVISIONAL",
      image_safety_status: "ADMIN_FLAGGED_UNSAFE",
      safety_metadata: {
        content_hash: hash,
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "CHECK_SPELLING",
      },
    });
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Cảnh báo nội dung hoặc hình ảnh",
    );
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      "Chính tả · Cần xem",
    );
  });

  function verifiedPage(
    item: AdminPageListItemUI,
    metadata: Record<string, unknown>,
  ) {
    return {
      ...item,
      processing: {
        ...item.processing,
        verification_status: "VERIFIED" as const,
        current_verified_revision_id: item.processing.page_revision_id,
        ocr_preview_metadata: metadata,
      },
    };
  }

  it("rechecks only the exact legacy verified page explicitly missing a review, without editing its text", async () => {
    const { services, start } = setup(2, {}, (item) =>
      verifiedPage(item, { ai_review_missing: item.page_number === 2 }),
    );
    services.ocr.getRevision.mockResolvedValueOnce({
      ...adminR2Fixture,
      page_id: page(2).processing.page_id,
      page_revision_id: page(2).processing.page_revision_id,
      draft_text: "Bé",
      words: [
        { ...adminR2Fixture.words[0], text: "Bé", normalized_text: "bé" },
      ],
      ocr_metadata: {},
    });
    expect(start).toBeEnabled();
    fireEvent.click(start);
    expect(await screen.findByText(/Đã duyệt 1\/1 trang/i)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.ocr.runCombinedWorkflow.mock.calls[0].slice(0, 3)).toEqual([
      page(2).processing.page_id,
      page(2).processing.page_revision_id,
      "Bé",
    ]);
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("checks the current receipts of an all-VERIFIED legacy book before sending only missing pages", async () => {
    const { services, start, reviewed } = setup(3, {}, (item) =>
      verifiedPage(
        item,
        item.page_number === 2
          ? { ai_review_required: true, ai_review_mode: "AI_AUTO_VERIFIED" }
          : {},
      ),
    );
    reviewed.add(page(1).processing.page_id);
    reviewed.add(page(3).processing.page_id);
    const read = services.ocr.getRevision.getMockImplementation()!;
    services.ocr.getRevision.mockImplementation(async (...args) => ({
      ...(await read(...args)),
      verification_status: "VERIFIED" as const,
    }));
    expect(start).toBeEnabled();
    fireEvent.click(start);
    expect(await screen.findByText(/Đã duyệt 3\/3 trang/i)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.ocr.runCombinedWorkflow.mock.calls[0][0]).toBe(
      page(2).processing.page_id,
    );
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(await screen.findByText(/Sách đã có trong thư viện/i)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
  });

  it("preserves an old verified edition and checks a new draft automatically if the corrected text changed", async () => {
    const { services, start, onCompleted } = setup(1, {}, (item) =>
      verifiedPage(item, {}),
    );
    const { page_id, page_revision_id } = page(1).processing;
    const old = {
      ...adminR2Fixture,
      page_id,
      page_revision_id,
      draft_text: "Be",
      ocr_metadata: {},
      words: [
        { ...adminR2Fixture.words[0], text: "Be", normalized_text: "be" },
      ],
    };
    services.ocr.getRevision.mockResolvedValueOnce(old);
    const run = services.ocr.runCombinedWorkflow.getMockImplementation()!;
    services.ocr.runCombinedWorkflow.mockImplementationOnce(
      async (...args) => ({
        ...(await run(...args)),
        ocr_approved_at: null,
        final_approved_text_hash: null,
        safety_status: "PROVISIONAL" as const,
      }),
    );
    const next = page(2).processing.page_revision_id;
    services.revisions.createDraft.mockResolvedValueOnce({
      ...old,
      page_revision_id: next,
      revision_no: 3,
      verification_status: "NEEDS_REVIEW",
      verified_at: null,
      verified_by: null,
    });
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce(), {
      timeout: 8000,
    });
    expect(services.revisions.createDraft).toHaveBeenCalledWith(
      page_id,
      page_revision_id,
    );
    expect(
      services.ocr.runCombinedWorkflow.mock.calls.map((args) => args[1]),
    ).toEqual([page_revision_id, next]);
    expect(screen.getByText(/Đã duyệt 1\/1 trang/i)).toBeVisible();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.revisions.verify).not.toHaveBeenCalled();
  }, 10000);

  it("does not submit verified pages with complete, ambiguous, flagged or outdated eligibility", () => {
    const { services, start } = setup(4, {}, (item) => {
      const n = item.page_number;
      const current = verifiedPage(
        item,
        n === 1
          ? { ai_review_missing: false }
          : {
              ai_review_missing: n === 2 ? "true" : true,
              ai_review_warning: n === 3,
            },
      );
      return n === 4
        ? {
            ...current,
            processing: {
              ...current.processing,
              current_verified_revision_id: null,
            },
          }
        : current;
    });
    expect(start).toBeDisabled();
    fireEvent.click(start);
    expect(services.ocr.getRevision).not.toHaveBeenCalled();
  });

  it("recognizes a matching completed worker approval while scanning previous pages", async () => {
    const { services, start, reviewed } = setup(2);
    reviewed.add(page(2).processing.page_id);
    fireEvent.click(start);
    expect(await screen.findByText(/Đã duyệt 2\/2 trang/i)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("lets the server recheck a replacement draft without clearing the prior warning on the client", async () => {
    const { services, start } = setup(
      1,
      { image_safety_status: "ADMIN_FLAGGED_UNSAFE" },
      (item) => ({
        ...item,
        processing: {
          ...item.processing,
          ocr_preview_metadata: { ai_review_warning: true },
        },
      }),
    );
    fireEvent.click(start);
    expect(
      await screen.findByText("Cảnh báo nội dung hoặc hình ảnh"),
    ).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    expect(services.revisions.createDraft).not.toHaveBeenCalled();
    expect(services.books.list).not.toHaveBeenCalled();
  });

  it("does not count a legacy verification without all checks as a new approval", async () => {
    const { services, start } = setup();
    services.ocr.getRevision.mockResolvedValueOnce({
      ...adminR2Fixture,
      page_id: page(1).processing.page_id,
      page_revision_id: page(1).processing.page_revision_id,
      verification_status: "VERIFIED",
      ocr_metadata: {},
    });
    fireEvent.click(start);
    expect(await screen.findByText(/Đã duyệt 0\/1 trang/i)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
    expect(services.books.list).not.toHaveBeenCalled();
  });

  it("reviews every pending page with one click and never impersonates a human reviewer", async () => {
    window.localStorage.setItem(
      "viread:ai-batch-skipped:anon:" + ADMIN_BOOK_ID,
      JSON.stringify([page(1).processing.page_revision_id]),
    );
    const { services, start, onCompleted } = setup(2);
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(
      services.ocr.runCombinedWorkflow.mock.calls.map(([pageId]) => pageId),
    ).toEqual([page(1).processing.page_id, page(2).processing.page_id]);
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.ocr.decideWorkflowSafety).not.toHaveBeenCalled();
    expect(services.revisions.verify).not.toHaveBeenCalled();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(
      screen.getByText(/Sách đã có trong thư viện phụ huynh/i),
    ).toBeVisible();
  });

  it.each<[string, Partial<AdminAiWorkflowDTO>]>([
    ["findings", { findings: [{ severity: "LOW" }] }],
    ["needs guidance", { suitability: "SUITABLE_WITH_GUIDANCE" }],
    ["uncertain words", { uncertain_word_indices: [0] }],
    ["unsafe image", { image_safety_status: "ADMIN_FLAGGED_UNSAFE" }],
    ["unknown source", { source_image_sha256: null }],
    ["stale safety", { safety_status: "STALE" }],
    ["content changed", { safety_input_hash: "b".repeat(64) }],
    ["partial scan", { all_chunks_completed: false }],
    ["wrong revision", { page_revision_id: ADMIN_R2_ID }],
    ["different candidate", { candidate_text: "Bố" }],
    ["incomplete image review", { page_review_complete: false }],
    ["foreign book", { book_id: ADMIN_PAGE_ID }],
  ])("blocks the whole batch for %s", async (reason, overrides) => {
    const { services, start, onCompleted } = setup(1, overrides);
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    const link = screen.queryByRole("link", { name: /Kiểm tra riêng/i });
    if (
      [
        "findings",
        "needs guidance",
        "uncertain words",
        "unsafe image",
      ].includes(reason)
    )
      expect(link).toBeVisible();
    else expect(link).toBeNull();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
  });

  it("keeps valid approvals and flags only the page with a safety concern", async () => {
    const { services, start, onCompleted } = setup(2);
    services.ocr.runCombinedWorkflow.mockImplementationOnce(
      async (pageId, revisionId) => ({
        ...workflowFixture,
        page_id: pageId,
        page_revision_id: revisionId,
        findings: [{ severity: "HIGH" }],
        suitability: "NOT_RECOMMENDED",
        safety_metadata: {
          page_review_reason: "CHECK_CONTENT",
          page_review_status: "REVIEW_REQUIRED",
        },
      }),
    );
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(screen.getByText(/Đã duyệt 1\/2 trang/i)).toBeVisible();
    expect(screen.getByText(/Cảnh báo nội dung hoặc hình ảnh/i)).toBeVisible();
    expect(screen.getByText(/Mở “Kiểm tra riêng”/i)).toBeVisible();
    expect(screen.queryByText(/Xem lý do/i)).toBeNull();
    expect(
      screen.getByRole("link", { name: /Kiểm tra riêng/i }),
    ).toHaveAttribute(
      "href",
      "/admin/books/" + ADMIN_BOOK_ID + "/pages/" + page(1).processing.page_id,
    );
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(2);
    expect(services.books.list).not.toHaveBeenCalled();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("links to the book decision if all reviews pass but the catalog is still closed", async () => {
    const { services, start } = setup();
    services.books.list.mockResolvedValue([
      {
        ...adminBookListItemFixture,
        parent_catalog_eligible: false,
        page_count: 1,
        verified_count: 1,
        needs_review_count: 0,
        processing_count: 0,
      },
    ]);
    fireEvent.click(start);
    expect(await screen.findByText(/Sách chưa hiển thị/i)).toBeVisible();
    expect(screen.getByRole("link", { name: "Xem lý do" })).toHaveAttribute(
      "href",
      `/admin/metadata-quality?tab=approval&bookId=${ADMIN_BOOK_ID}`,
    );
    expect(
      screen.queryByText(/Sách đã có trong thư viện phụ huynh/i),
    ).not.toBeInTheDocument();
  });

  it("keeps a lost catalog response distinct from a warning or a successful publication", async () => {
    const { services, start } = setup();
    services.books.list.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(start);
    expect(await screen.findByText(/Chưa xác nhận được sách/i)).toBeVisible();
    expect(
      screen.queryByText(/Cảnh báo nội dung hoặc hình ảnh/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Sách đã có trong thư viện/i),
    ).not.toBeInTheDocument();
  });

  it("keeps a missed catalog result available after closing and checks the library without another AI run", async () => {
    const { services, start, onCompleted, showPages } = setup();
    services.books.list.mockRejectedValue(new Error("offline"));
    fireEvent.click(start);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    showPages([verifiedPage(page(1), { ai_review_missing: false })]);
    expect(await screen.findByText(/Chưa xác nhận được sách/i)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    services.books.list.mockResolvedValue([
      {
        ...adminBookListItemFixture,
        page_count: 1,
        verified_count: 1,
        needs_review_count: 0,
        processing_count: 0,
      },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Tải lại kết quả" }));
    expect(await screen.findByText(/Sách đã có trong thư viện/i)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    showPages([page(2)]);
    expect(screen.queryByText(/Sách đã có trong thư viện/i)).toBeNull();
  });

  it("links directly to the assessment of a reopened book that is still hidden", async () => {
    const { services, showPages } = setup();
    services.books.list.mockResolvedValue([
      {
        ...adminBookListItemFixture,
        page_count: 1,
        verified_count: 1,
        needs_review_count: 0,
        processing_count: 0,
        parent_catalog_eligible: false,
      },
    ]);
    showPages([verifiedPage(page(1), { ai_review_missing: false })]);
    expect(
      await screen.findByText(/Sách chưa hiển thị cho trẻ/i),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Xem lý do" })).toHaveAttribute(
      "href",
      `/admin/metadata-quality?tab=approval&bookId=${ADMIN_BOOK_ID}`,
    );
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
  });

  it("asks for a fresh result when a new page was added during approval", async () => {
    const { services, showPages, onReloadPages } = setup();
    services.books.list.mockResolvedValue([
      {
        ...adminBookListItemFixture,
        page_count: 2,
        verified_count: 1,
        needs_review_count: 1,
        processing_count: 0,
        parent_catalog_eligible: false,
      },
    ]);
    showPages([verifiedPage(page(1), { ai_review_missing: false })]);
    expect(await screen.findByText(/Chưa xác nhận được sách/i)).toBeVisible();
    expect(screen.queryByRole("link", { name: "Xem lý do" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tải lại kết quả" }));
    expect(onReloadPages).toHaveBeenCalledOnce();
    showPages([verifiedPage(page(1), { ai_review_missing: false }), page(2)]);
    expect(
      screen.getByRole("button", { name: /AI rà soát hàng loạt/ }),
    ).toBeEnabled();
    expect(screen.queryByText(/Chưa xác nhận được sách/i)).toBeNull();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
  });

  it("can inspect pending results after dismissing without a new submission", async () => {
    const { services, start } = setup();
    services.ocr.runCombinedWorkflow.mockRejectedValueOnce(
      new Error("network"),
    );
    fireEvent.click(start);
    await screen.findByText(/1 trang chưa có đủ kết quả/i);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: /Chưa đủ kết quả/i }));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      /1 trang chưa có đủ kết quả/i,
    );
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(screen.queryByRole("link", { name: /Kiểm tra riêng/ })).toBeNull();
  });

  it.each([
    [
      "invalid geometry",
      { ai_review_recheck: true },
      /Có vùng OCR không hợp lệ/,
    ],
    [
      "unaligned words",
      { ai_review_conflict: true, ai_review_reason: "CHECK_SPELLING" },
      /Danh sách từ và vùng OCR không khớp/,
    ],
  ] as const)(
    "keeps the correction link after a book refresh for %s",
    async (problem, metadata, hint) => {
      const listed = (item: AdminPageListItemUI) => ({
        ...item,
        processing: {
          ...item.processing,
          ocr_preview_metadata: { ...metadata },
        },
      });
      const { services, start, onCompleted, showPages } = setup(1, {}, listed);
      const current = page(1);
      services.ocr.getRevision.mockResolvedValueOnce({
        ...adminR2Fixture,
        page_id: current.processing.page_id,
        page_revision_id: current.processing.page_revision_id,
        verification_status: "NEEDS_REVIEW",
        draft_text: "Bé",
        words:
          problem === "invalid geometry"
            ? [
                {
                  ...adminR2Fixture.words[0],
                  text: "Bé",
                  normalized_text: "bé",
                  geometry_quality: "invalid",
                },
              ]
            : [],
      });
      fireEvent.click(start);
      await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
      expect(screen.getByRole("dialog")).toHaveTextContent(hint);
      // onCompleted reloads the list, which creates new objects even when
      // the same draft was held before its AI workflow could start.
      showPages([listed(current)]);
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent(hint);
      expect(dialog).toHaveTextContent("Kiểm tra từ và vị trí");
      expect(dialog).not.toHaveTextContent("Chính tả · Cần xem");
      expect(
        screen.getByRole("link", { name: "Kiểm tra riêng" }),
      ).toHaveAttribute(
        "href",
        "/admin/books/" +
          ADMIN_BOOK_ID +
          "/pages/" +
          current.processing.page_id,
      );
      const warning = page(1);
      showPages([
        {
          ...warning,
          processing: {
            ...warning.processing,
            ocr_preview_metadata: { ai_review_warning: true },
          },
        },
      ]);
      expect(dialog).toHaveTextContent("Cảnh báo nội dung hoặc hình ảnh");
      expect(dialog).not.toHaveTextContent(hint);
      showPages([
        {
          ...current,
          processing: {
            ...current.processing,
            page_revision_id: page(2).processing.page_revision_id,
          },
        },
      ]);
      expect(screen.queryByRole("link", { name: "Kiểm tra riêng" })).toBeNull();
      expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
      expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    },
  );

  it("refreshes the reason and clears obsolete guidance on the same draft revision", async () => {
    const { services, start, onCompleted, showPages } = setup(1, {
      page_review_complete: false,
      safety_status: "PROVISIONAL",
      safety_metadata: {
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "CHECK_SPELLING",
        content_hash: hash,
      },
    });
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(screen.getByRole("dialog")).toHaveTextContent("Chính tả · Cần xem");
    const refreshed = (metadata: Record<string, unknown>) => {
      const current = page(1);
      showPages([
        {
          ...current,
          processing: {
            ...current.processing,
            ocr_preview_metadata: metadata,
          },
        },
      ]);
    };
    refreshed({
      ai_review_conflict: true,
      ai_review_reason: "CONTENT_CONFLICT",
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("Xung đột nội dung");
    expect(screen.getByRole("dialog")).toHaveTextContent(/Đối chiếu tên riêng/);
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      "Chính tả · Cần xem",
    );
    refreshed({ ai_review_warning: true, ai_review_recheck: true });
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Cảnh báo nội dung hoặc hình ảnh",
    );
    refreshed({ ai_review_recheck: true });
    expect(screen.queryByRole("link", { name: "Kiểm tra riêng" })).toBeNull();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      /Chính tả · Cần xem|Xung đột nội dung/,
    );
    expect(screen.getByRole("button", { name: /Rà soát lại/ })).toBeEnabled();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "STALE", "FAILED"] as const)(
    "never asks the admin to fix a spelling finding from a %s safety result",
    async (safety_status) => {
      const { start, onCompleted } = setup(1, {
        safety_status,
        page_review_complete: false,
        safety_metadata: {
          page_review_status: "REVIEW_REQUIRED",
          page_review_reason: "CHECK_SPELLING",
          content_hash: hash,
        },
      });
      fireEvent.click(start);
      await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
      expect(screen.queryByRole("link", { name: "Kiểm tra riêng" })).toBeNull();
      expect(screen.getByRole("dialog")).not.toHaveTextContent(
        "Chính tả · Cần xem",
      );
      expect(screen.getByRole("button", { name: /Rà soát lại/ })).toBeEnabled();
    },
  );

  it("removes resolved and replaced warnings from a reopened batch report", async () => {
    const { services, start, onCompleted, showPages } = setup(3, {
      suitability: "NOT_RECOMMENDED",
    });
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    fireEvent.keyDown(document, { key: "Escape" });
    const replacement = page(2);
    showPages([
      verifiedPage(page(1), { ai_review_missing: false }),
      {
        ...replacement,
        processing: {
          ...replacement.processing,
          page_revision_id: page(4).processing.page_revision_id,
        },
      },
      page(3),
    ]);
    fireEvent.click(
      screen.getByRole("button", { name: /Cảnh báo nội dung hoặc hình ảnh/ }),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent(
      /Còn 1 trang cần kiểm tra/i,
    );
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      /Đã duyệt 0\/3 trang/,
    );
    expect(
      screen.getByRole("link", { name: /Kiểm tra riêng/ }),
    ).toHaveAttribute(
      "href",
      "/admin/books/" + ADMIN_BOOK_ID + "/pages/" + page(3).processing.page_id,
    );
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(3);
  });

  it("shows a queued review without a false percent or an unsafe label", async () => {
    const { services, start, onCompleted } = setup();
    const pending = Promise.withResolvers<AdminAiWorkflowDTO>();
    services.ocr.runCombinedWorkflow.mockImplementationOnce(
      (_page, _revision, _text, _words, notify) => {
        notify?.({
          status: "QUEUED",
          progress: { completed_chunks: 0, total_chunks: 1 },
        });
        return pending.promise;
      },
    );
    fireEvent.click(start);
    expect(await screen.findByText(/Đã xếp hàng kiểm tra/)).toBeVisible();
    expect(screen.queryByTestId("ai-batch-review-progress")).toBeNull();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      /0%|Cảnh báo nội dung/,
    );
    expect(onCompleted).not.toHaveBeenCalled();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    await act(async () => pending.reject(new Error("offline")));
    expect(await screen.findByText(/1 trang chưa có đủ kết quả/)).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
  });

  it("ignores a late workflow after stopping, even if the provider returns a result", async () => {
    const { services, start } = setup(2);
    let release!: (value: AdminAiWorkflowDTO) => void;
    services.ocr.runCombinedWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    fireEvent.click(start);
    await waitFor(() =>
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce(),
    );
    fireEvent.click(screen.getByRole("button", { name: /Dừng rà soát/i }));
    await act(async () => {
      release(workflowFixture);
    });
    expect(await screen.findByText(/Đã dừng rà soát/i)).toBeVisible();
    expect(services.ocr.getRevision).toHaveBeenCalledTimes(1);
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("retries a network failure without labelling the book unsafe", async () => {
    const { services, start } = setup();
    services.ocr.runCombinedWorkflow.mockRejectedValueOnce(
      new Error("offline"),
    );
    fireEvent.click(start);
    expect(
      await screen.findByText(/1 trang chưa có đủ kết quả/i),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: /Kiểm tra riêng/i })).toBeNull();
    expect(
      screen.queryByText(/Cảnh báo nội dung hoặc hình ảnh/i),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Rà soát lại 1 trang/i }),
    );
    expect(
      await screen.findByText(/Sách đã có trong thư viện phụ huynh/i),
    ).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(2);
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("keeps the same run active after the dialog closes and reopens", async () => {
    const { services, start, onCompleted } = setup(5);
    fireEvent.click(start);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(5);
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("discards an in-flight scan on an account change", async () => {
    const { services, start } = setup(2);
    let release!: (value: AdminAiWorkflowDTO) => void;
    services.ocr.runCombinedWorkflow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    fireEvent.click(start);
    await waitFor(() =>
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce(),
    );
    await act(async () => {
      clearAdminBookAiBatchSessions();
      release(workflowFixture);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(services.ocr.runCombinedWorkflow.mock.calls[0][5]?.aborted).toBe(
      true,
    );
    expect(services.ocr.getRevision).toHaveBeenCalledOnce();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });
});

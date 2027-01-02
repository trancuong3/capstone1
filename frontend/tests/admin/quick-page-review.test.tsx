import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  awaitPageApproval,
  hasApprovedPageReceipt,
  pageReviewOutcome,
  receiptMatchesWorkflow,
} from "@/lib/ocr/await-page-approval";
import { AdminOcrReviewScreen } from "@/components/admin/admin-ocr-review-screen";
import {
  AdminBookAiBatchReview,
  clearAdminBookAiBatchSessions,
} from "@/components/admin/admin-book-ai-batch-review";
import type { AdminAiWorkflowDTO } from "@/lib/api/ocr-review-service";
import {
  ADMIN_BOOK_ID,
  ADMIN_PAGE_ID,
  adminR2Fixture,
  createAdminServiceFixture,
  withAdminFixture,
  workflowFixture,
} from "@/test/fixtures/admin-service-fixture";

const textHash = workflowFixture.candidate_hash;
const imageHash = "d".repeat(64);
const draft = {
  ...adminR2Fixture,
  verification_status: "NEEDS_REVIEW" as const,
  verified_at: null,
  verified_by: null,
  draft_text: "Be",
  words: [{ ...adminR2Fixture.words[0], text: "Be", normalized_text: "be" }],
};
const clean: AdminAiWorkflowDTO = {
  ...workflowFixture,
  candidate_text: "Bé",
  proofread_text: "Bé",
  all_chunks_completed: true,
  page_review_complete: true,
  source_image_sha256: imageHash,
  image_safety_status: "UNASSESSED_NO_VISION_MODEL",
  safety_metadata: {
    content_hash: textHash,
    chunks_total: 1,
    chunks_completed: 1,
    all_chunks_completed: true,
    page_review_status: "APPROVED",
    image_safety_status: "AI_CONFIRMED_SAFE",
  },
};
const approved = {
  ...adminR2Fixture,
  draft_text: "Bé",
  words: [{ ...draft.words[0], text: "Bé", normalized_text: "bé" }],
  ocr_metadata: {
    page_review: {
      status: "APPROVED",
      text_sha256: textHash,
      image_sha256: imageHash,
      spelling: "CORRECT",
      text_safety: "SUITABLE",
      image_safety: "SAFE",
    },
    admin_ai_workflow: {
      workflow_id: clean.workflow_id,
      candidate_hash: textHash,
      safety_input_hash: textHash,
      safety_status: "AUTO_CONFIRMED",
      source_image_sha256: imageHash,
      image_safety_status: "AI_CONFIRMED_SAFE",
    },
  },
};
function textOnlyApproval() {
  const receipt = {
    ...approved.ocr_metadata.page_review,
    policy: "viread-final-text-1",
    image_safety: "NOT_CHECKED",
    context_sha256: "a".repeat(64),
    text_model: "fixture-local",
    text_chunks: 1,
  };
  const textOnly = {
    ...clean,
    image_review_required: false,
    safety_metadata: {
      ...clean.safety_metadata,
      image_safety_status: "NOT_CHECKED",
      page_review: receipt,
    },
  };
  const saved = {
    ...approved,
    ocr_metadata: {
      ...approved.ocr_metadata,
      image_review_required: false,
      page_review: receipt,
      admin_ai_workflow: {
        ...approved.ocr_metadata.admin_ai_workflow,
        image_safety_status: "NOT_CHECKED",
      },
    },
  };
  return { receipt, textOnly, saved };
}
function setup(result: AdminAiWorkflowDTO = clean, initial = draft) {
  const services = createAdminServiceFixture();
  services.ocr.getRevision
    .mockResolvedValueOnce(initial)
    .mockResolvedValue(approved);
  services.ocr.runCombinedWorkflow.mockResolvedValue(result);
  render(
    withAdminFixture(
      <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
      services,
    ),
  );
  return services;
}
const start = () =>
  screen.findByRole("button", { name: "AI rà soát và duyệt trang" });
describe("One-click page review", () => {
  function obsoleteReview() {
    const { textOnly, saved } = textOnlyApproval();
    const latest: AdminAiWorkflowDTO = {
      ...textOnly,
      image_review_required: true,
      page_review_complete: false,
      safety_status: "AUTO_CONFIRMED",
      ocr_approved_at: clean.updated_at,
      final_approved_text_hash: textHash,
    };
    const dispute = {
      page_review_status: "REVIEW_REQUIRED",
      page_review_reason: "READERS_DISAGREE",
      content_hash: textHash,
    };
    const stale: AdminAiWorkflowDTO = {
      ...clean,
      workflow_id: "85000000-0000-4000-8000-000000000003",
      image_review_required: true,
      page_review_complete: false,
      safety_status: "STALE",
      safety_input_hash: null,
      hash_match: false,
      admin_input_hash: "c".repeat(64),
      suitability: null,
      safety_metadata: dispute,
      review_history: [
        {
          event: "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT",
          created_at: clean.updated_at,
        },
      ],
      safety_history: [
        {
          reason: "DRAFT_EDITED_OUTSIDE_WORKFLOW",
          archived_at: clean.updated_at,
          content_hash: textHash,
          metadata: dispute,
          suitability: "SUITABLE",
          findings: [],
        },
      ],
    };
    const next = {
      ...saved,
      page_revision_id: "84000000-0000-4000-8000-000000000003",
      revision_no: 3,
      verification_status: "NEEDS_REVIEW" as const,
      verified_at: null,
      verified_by: null,
      ocr_metadata: { source_revision_id: saved.page_revision_id },
    };
    return {
      latest,
      stale,
      next,
      saved: {
        ...saved,
        ocr_metadata: { ...saved.ocr_metadata, image_review_required: true },
      },
    };
  }

  it.each(["approved", "image unavailable"])(
    "keeps the batch result visible while the page list still shows the superseded edition (%s)",
    async (result) => {
      const { latest, stale, next, saved } = obsoleteReview();
      const services = createAdminServiceFixture();
      services.ocr.getRevision.mockResolvedValueOnce(saved).mockResolvedValue({
        ...approved,
        page_revision_id: next.page_revision_id,
        revision_no: next.revision_no,
      });
      services.ocr.getLatestWorkflow.mockResolvedValue(latest);
      services.revisions.createDraft.mockResolvedValue(next);
      services.ocr.runCombinedWorkflow
        .mockResolvedValueOnce(stale)
        .mockResolvedValue({
          ...clean,
          page_revision_id: next.page_revision_id,
          ...(result === "approved"
            ? {}
            : {
                status: "FAILED" as const,
                page_review_complete: false,
                error_code: "PAGE_IMAGE_UNAVAILABLE",
              }),
        });
      const completed = vi.fn();
      clearAdminBookAiBatchSessions();
      const view = render(
        withAdminFixture(
          <AdminBookAiBatchReview
            bookId={ADMIN_BOOK_ID}
            items={[
              {
                book_id: ADMIN_BOOK_ID,
                page_number: 2,
                processing: {
                  page_id: saved.page_id,
                  page_revision_id: saved.page_revision_id,
                  revision_no: saved.revision_no,
                  lifecycle_status: "ACTIVE",
                  verification_status: "VERIFIED",
                  current_verified_revision_id: saved.page_revision_id,
                  verified_at: saved.verified_at,
                  ocr_preview_metadata: { ai_review_missing: true },
                },
              },
            ]}
            onCompleted={completed}
            onReloadPages={vi.fn()}
          />,
          services,
        ),
      );
      try {
        fireEvent.click(
          screen.getByRole("button", { name: /AI rà soát hàng loạt/i }),
        );
        await waitFor(() => expect(completed).toHaveBeenCalledOnce());
        expect(services.revisions.createDraft).toHaveBeenCalledOnce();
        expect(
          services.ocr.runCombinedWorkflow.mock.calls.map((args) => args[1]),
        ).toEqual([saved.page_revision_id, next.page_revision_id]);
        expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
        const dialog = screen.getByRole("dialog");
        if (result === "approved") {
          expect(dialog).toHaveTextContent("Đã duyệt 1/1 trang");
        } else {
          expect(dialog).toHaveTextContent("Đã duyệt 0/1 trang");
          expect(dialog).toHaveTextContent(/không tải được ảnh/i);
          expect(
            screen.getByRole("link", { name: "Xem trang" }),
          ).toHaveAttribute(
            "href",
            `/admin/books/${ADMIN_BOOK_ID}/pages/${saved.page_id}`,
          );
        }
      } finally {
        view.unmount();
        clearAdminBookAiBatchSessions();
      }
    },
  );

  it("recovers an invalidated review on an exact copy and waits for its real three-check receipt", async () => {
    const { latest, stale, next, saved } = obsoleteReview();
    const services = createAdminServiceFixture();
    services.ocr.getRevision.mockResolvedValueOnce(saved).mockResolvedValue({
      ...approved,
      page_revision_id: next.page_revision_id,
      revision_no: 3,
    });
    services.ocr.getLatestWorkflow.mockResolvedValue(latest);
    services.revisions.createDraft.mockResolvedValue(next);
    services.ocr.runCombinedWorkflow
      .mockResolvedValueOnce(stale)
      .mockResolvedValue({
        ...clean,
        page_revision_id: next.page_revision_id,
      });
    const getPages = services.pages.list.getMockImplementation()!;
    services.pages.list
      .mockImplementationOnce(getPages)
      .mockImplementation(async (...args) =>
        (await getPages(...args)).map((item) => ({
          ...item,
          processing: {
            ...item.processing,
            page_revision_id: next.page_revision_id,
            current_verified_revision_id: next.page_revision_id,
            ocr_preview_metadata: { ai_review_missing: false },
          },
        })),
      );
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    const card = await screen.findByTestId("quick-page-review");
    expect(card).toHaveTextContent("Hình ảnh· Chưa kiểm tra");
    expect(card).toHaveTextContent("Chính tả· Đạt ở lần trước");
    expect(card).toHaveTextContent("Nội dung· Đạt ở lần trước");
    expect(services.revisions.createDraft).not.toHaveBeenCalled();
    await userEvent
      .setup()
      .click(
        await screen.findByRole("button", { name: "Kiểm tra lại và duyệt" }),
      );
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(
      services.ocr.runCombinedWorkflow.mock.calls.map((a) => a.slice(1, 3)),
    ).toEqual([
      [saved.page_revision_id, "Bé"],
      [next.page_revision_id, "Bé"],
    ]);
    expect(services.revisions.createDraft).toHaveBeenCalledOnce();
    expect(services.ocr.decideWorkflowImageSafety).not.toHaveBeenCalled();
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });

  it.each([
    "unsafe",
    "changed image",
    "real dispute",
    "changed copy",
    "server hold",
    "inconsistent history",
    "nested objection",
  ])("does not resubmit a %s result as a fresh draft", async (kind) => {
    const { latest, stale, next, saved } = obsoleteReview();
    if (kind === "server hold")
      Object.assign(stale, { handles_legacy_review_upgrade: true });
    if (kind === "inconsistent history")
      stale.safety_history[0].archived_at = "2025-01-02T12:30:00Z";
    if (kind === "nested objection")
      stale.safety_metadata.reason = "CHECK_IMAGE";
    if (kind === "unsafe")
      latest.safety_history = [
        {
          suitability: "SUITABLE",
          findings: [],
          metadata: { page_review_reason: "CHECK_IMAGE" },
        },
      ];
    if (kind === "changed image") stale.source_image_sha256 = "f".repeat(64);
    if (kind === "real dispute")
      stale.safety_metadata.full_page_review_attempted = true;
    const services = createAdminServiceFixture();
    services.ocr.getRevision.mockResolvedValue(saved);
    services.ocr.getLatestWorkflow.mockResolvedValue(latest);
    services.revisions.createDraft.mockResolvedValue({
      ...next,
      draft_text: "Khác",
    });
    services.ocr.runCombinedWorkflow.mockResolvedValue(stale);
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    await userEvent
      .setup()
      .click(
        await screen.findByRole("button", { name: "Kiểm tra lại và duyệt" }),
      );
    await waitFor(() =>
      expect(screen.getByTestId("quick-page-review")).toHaveTextContent(
        /hết hiệu lực|đã thay đổi/i,
      ),
    );
    expect(services.revisions.createDraft).toHaveBeenCalledTimes(
      kind === "changed copy" ? 1 : 0,
    );
    if (kind === "server hold") {
      expect(
        screen.getByRole("button", { name: "Sao chép thông tin báo lỗi" }),
      ).toBeEnabled();
      expect(
        screen.queryByRole("button", { name: "Kiểm tra lại và duyệt" }),
      ).toBeNull();
    }
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
  });

  it.each([
    ["STALE", "CHECK_SPELLING", [0]],
    ["FAILED", "CONTENT_CONFLICT", []],
    ["PENDING", "CHECK_FRAMING", []],
  ] as const)(
    "does not show an old checklist alert for a %s safety result",
    async (state, reason, indices) => {
      const services = setup({
        ...clean,
        safety_status: state,
        uncertain_word_indices: [...indices],
        page_review_complete: false,
        safety_metadata: {
          ...clean.safety_metadata,
          page_review_status: "REVIEW_REQUIRED",
          page_review_reason: reason,
        },
      });
      await userEvent.setup().click(await start());
      expect(await screen.findByText("Kiểm tra chưa hoàn tất")).toBeVisible();
      const checks = screen.getByRole("list", { name: "Các mục AI kiểm tra" });
      expect(checks).not.toHaveTextContent("Cần xem");
      expect(checks).toHaveTextContent(/Chính tả\s*· Chờ kiểm tra/);
      expect(checks).toHaveTextContent(/Nội dung\s*· Chờ kiểm tra/);
      expect(checks).toHaveTextContent(/Hình ảnh\s*· Chờ kiểm tra/);
      expect(services.revisions.verify).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["MISSING_SOURCE", "Hình ảnh"],
    ["INVALID_IMAGE", "Hình ảnh"],
    ["IMAGE_CHANGED", "Hình ảnh"],
    ["CHECK_SOURCE", "Hình ảnh"],
    ["CHECK_SPELLING", "Chính tả"],
    ["CONTENT_CONFLICT", "Nội dung"],
    ["CHECK_FRAMING", "Hình ảnh"],
    ["CHECK_IMAGE", "Hình ảnh"],
    ["CHECK_CONTENT", "Nội dung"],
  ] as const)(
    "keeps the current checklist alert for %s",
    async (reason, label) => {
      const services = setup({
        ...clean,
        safety_status: "PROVISIONAL",
        page_review_complete: false,
        safety_metadata: {
          ...clean.safety_metadata,
          page_review_status: "REVIEW_REQUIRED",
          page_review_reason: reason,
        },
      });
      await userEvent.setup().click(await start());
      const checks = screen.getByRole("list", { name: "Các mục AI kiểm tra" });
      await waitFor(() =>
        expect(checks).toHaveTextContent(label + "· Cần xem"),
      );
      if (
        reason === "MISSING_SOURCE" ||
        reason === "IMAGE_CHANGED" ||
        reason === "INVALID_IMAGE"
      ) {
        await userEvent
          .setup()
          .click(screen.getByRole("button", { name: "Xem hoặc thay ảnh" }));
        expect(
          screen.getByLabelText("Tải ảnh mới cho riêng trang này"),
        ).toBeVisible();
        expect(
          screen.queryByRole("button", { name: "Kiểm tra lại và duyệt" }),
        ).toBeNull();
      }
      expect(services.revisions.verify).not.toHaveBeenCalled();
    },
  );

  it("shows a queued review until the saved page passes all checks", async () => {
    const services = setup();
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
    await userEvent.setup().click(await start());
    expect(await screen.findByText(/Đã xếp hàng kiểm tra/)).toBeVisible();
    expect(screen.queryByTestId("ocr-review-ai-workflow-progress")).toBeNull();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    pending.resolve(clean);
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(screen.queryByText(/Đã xếp hàng kiểm tra/)).toBeNull();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
  });

  it("rejects an old text-only approval and a contradictory image decision", async () => {
    const { textOnly, saved } = textOnlyApproval();
    expect(pageReviewOutcome(textOnly)).toBe("attention");
    expect(hasApprovedPageReceipt(saved)).toBe(false);
    expect(receiptMatchesWorkflow(saved, textOnly)).toBe(false);
    const getRevision = vi.fn().mockResolvedValue(saved);
    expect(
      await awaitPageApproval(
        { getRevision },
        textOnly,
        new AbortController().signal,
      ),
    ).toBeNull();
    expect(getRevision).not.toHaveBeenCalled();
    const receipt = {
      ...approved.ocr_metadata.page_review,
      reason: "CHECK_IMAGE",
    };
    expect(
      hasApprovedPageReceipt({
        ...approved,
        ocr_metadata: { ...approved.ocr_metadata, page_review: receipt },
      }),
    ).toBe(false);
    expect(
      pageReviewOutcome({
        ...clean,
        safety_metadata: { ...clean.safety_metadata, page_review: receipt },
      }),
    ).not.toBe("clean");
  });
  it.each([
    "READERS_DISAGREE",
    "PRINT_DIFFERS",
    "CHECK_DETAIL_TEXT",
    "CHECK_FRAMING",
    "CHECK_SOURCE",
  ])(
    "retries the full review for a legacy %s hold without reuploading",
    async (reason) => {
      const services = setup({ ...clean, image_review_required: true });
      services.ocr.getLatestWorkflow.mockResolvedValue({
        ...clean,
        candidate_text: "Be",
        proofread_text: "Be",
        uncertain_word_indices: reason === "CHECK_SOURCE" ? [0] : [],
        page_review_complete: false,
        safety_metadata: {
          content_hash: textHash,
          page_review_status: "REVIEW_REQUIRED",
          page_review_reason: reason,
          readers_rechecked: true,
        },
      });
      const panel = await screen.findByTestId("quick-page-review");
      const retry = await screen.findByRole("button", {
        name: "Kiểm tra lại và duyệt",
      });
      expect(panel).toHaveTextContent("Chính tả");
      expect(panel).toHaveTextContent("Nội dung");
      expect(panel).toHaveTextContent("Hình ảnh");
      expect(screen.queryByText("Chờ máy chủ cập nhật")).toBeNull();
      expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
      await userEvent.setup().click(retry);
      expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
      expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Bé");
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
      expect(services.revisions.reprocess).not.toHaveBeenCalled();
      expect(services.revisions.verify).not.toHaveBeenCalled();
      expect(services.ocr.decideWorkflowImageSafety).not.toHaveBeenCalled();
    },
  );
  it("waits for the full automatic approval to be saved before showing success", async () => {
    const services = createAdminServiceFixture();
    let commit!: (value: typeof approved) => void;
    const pending = new Promise<typeof approved>((resolve) => {
      commit = resolve;
    });
    services.ocr.getRevision
      .mockResolvedValueOnce(draft)
      .mockReturnValueOnce(pending)
      .mockResolvedValue(approved);
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    await waitFor(() =>
      expect(services.ocr.getRevision).toHaveBeenCalledTimes(2),
    );
    expect(screen.getByText("Đang rà soát trang…")).toBeVisible();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    commit(approved);
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(screen.getByText("Hình ảnh")).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("keeps a saved text-only result on hold when a full retry still lacks image review", async () => {
    const { textOnly, saved } = textOnlyApproval();
    const services = createAdminServiceFixture();
    services.ocr.getRevision.mockResolvedValue(saved);
    services.ocr.getLatestWorkflow.mockResolvedValue(textOnly);
    services.ocr.runCombinedWorkflow.mockResolvedValue(textOnly);
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    await userEvent
      .setup()
      .click(
        await screen.findByRole("button", { name: "Kiểm tra lại và duyệt" }),
      );
    expect(await screen.findByText(/Máy chủ chưa kiểm tra ảnh/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Về trang sách" })).toHaveAttribute(
      "href",
      "/admin/books/" + ADMIN_BOOK_ID,
    );
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Kiểm tra lại và duyệt" }),
    ).toBeNull();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("recognizes the current correction only with matching server evidence", () => {
    const receipt = {
      ...approved.ocr_metadata.page_review,
      policy: "viread-catalog-proofreading-2",
      transcription_matches: false,
      correction: "ORTHOGRAPHY_ONLY",
      source_safety: "SAFE",
    };
    const workflow = {
      ...clean,
      safety_metadata: { ...clean.safety_metadata, page_review: receipt },
    };
    const saved = {
      ...approved,
      ocr_metadata: { ...approved.ocr_metadata, page_review: receipt },
    };
    expect(pageReviewOutcome(workflow)).toBe("clean");
    expect(hasApprovedPageReceipt(saved)).toBe(true);
    expect(receiptMatchesWorkflow(saved, workflow)).toBe(true);
  });
  it.each([
    { spelling: "UNCERTAIN" },
    { text_safety: "UNSAFE" },
    { image_safety: "NOT_CHECKED" },
    { policy: "viread-final-text-1" },
    { policy: "viread-catalog-proofreading-1" },
    { policy: "viread-catalog-proofreading-2", correction: "UNCERTAIN" },
    {
      policy: "viread-catalog-proofreading-2",
      transcription_matches: false,
      correction: "ORTHOGRAPHY_ONLY",
      source_safety: "UNSAFE",
    },
    { image_sha256: "b".repeat(64) },
    { page_review_reason: "CHECK_IMAGE" },
    { findings: null },
    { findings: [{ severity: "HIGH" }] },
    { suitability: null },
    { suitability: "NOT_RECOMMENDED" },
  ])("rejects defective review evidence %o", (invalid) => {
    const receipt = { ...approved.ocr_metadata.page_review, ...invalid };
    expect(
      pageReviewOutcome({
        ...clean,
        safety_metadata: { ...clean.safety_metadata, page_review: receipt },
      }),
    ).not.toBe("clean");
    expect(
      hasApprovedPageReceipt({
        ...approved,
        ocr_metadata: { ...approved.ocr_metadata, page_review: receipt },
      }),
    ).toBe(false);
  });
  it("opens a guided comparison without tabs, overlays or a manual approval step", async () => {
    const user = userEvent.setup();
    setup();
    await start();
    expect(
      screen.getByRole("heading", { name: /Duyệt trang \d+/ }),
    ).toBeVisible();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Lưu bản nháp|XÁC NHẬN VÀ LƯU/ }),
    ).toBeNull();
    expect(screen.getByText("Hình ảnh")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Công cụ nâng cao" }));
    expect(screen.getByRole("tab", { name: /Vùng chữ/ })).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Ẩn công cụ nâng cao" }),
    );
    expect(screen.queryByRole("tablist")).toBeNull();
  });
  it("keeps a text safety hold visible without asking for an image replacement", async () => {
    const user = userEvent.setup();
    const services = setup(
      {
        ...clean,
        image_review_required: false,
        suitability: "NOT_RECOMMENDED",
        page_review_complete: false,
        safety_metadata: {
          ...clean.safety_metadata,
          page_review_status: "REVIEW_REQUIRED",
          page_review_reason: "CHECK_CONTENT",
        },
      },
      {
        ...draft,
        ocr_metadata: { ...draft.ocr_metadata, image_review_required: false },
      },
    );
    await user.click(await start());
    expect(await screen.findByText("Cảnh báo không phù hợp")).toBeVisible();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/nội dung có dấu hiệu không phù hợp/i);
    expect(alert).not.toHaveTextContent(/ảnh gốc|thay ảnh|đối chiếu ảnh/i);
    expect(alert).toHaveTextContent("Trang này chưa được duyệt");
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("stops retrying a legacy dispute when the server still omits its review policy", async () => {
    const legacy = {
      ...clean,
      candidate_text: "Be",
      proofread_text: "Be",
      page_review_complete: false,
      safety_metadata: {
        content_hash: textHash,
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "READERS_DISAGREE",
        readers_rechecked: true,
      },
    };
    const services = setup(legacy);
    services.ocr.getLatestWorkflow.mockResolvedValue(legacy);
    await userEvent
      .setup()
      .click(
        await screen.findByRole("button", { name: "Kiểm tra lại và duyệt" }),
      );
    expect(await screen.findByText("Chưa xác nhận được bản chữ")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Kiểm tra lại và duyệt" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Đọc lại ảnh đã lưu" }),
    ).toBeEnabled();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });

  it("stops offering the same check when the server returns the same OCR dispute", async () => {
    const user = userEvent.setup();
    const held = {
      ...clean,
      image_review_required: true,
      proofread_text: "Be",
      candidate_text: "Be",
      page_review_complete: false,
      safety_metadata: {
        content_hash: textHash,
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "READERS_DISAGREE",
      },
    };
    const services = setup(held);
    await user.click(await start());
    expect(await screen.findByText("Đối chiếu ảnh và chữ")).toBeVisible();
    services.ocr.runCombinedWorkflow.mockResolvedValueOnce({
      ...held,
      workflow_id: "54000000-0000-4000-8000-000000000003",
    });
    await user.click(
      screen.getByRole("button", { name: "Kiểm tra lại và duyệt" }),
    );
    expect(await screen.findByText("Chưa xác nhận được bản chữ")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Kiểm tra lại và duyệt" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Đọc lại ảnh đã lưu" }),
    ).toBeEnabled();
    expect(services.revisions.reprocess).not.toHaveBeenCalled();
    const field = screen.getByLabelText("Nội dung trang");
    await user.clear(field);
    await user.type(field, "Bé");
    expect(await start()).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Đọc lại ảnh đã lưu" }),
    ).toBeNull();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(2);
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("opens the new draft after reading the stored image and requires its own review", async () => {
    const user = userEvent.setup();
    const services = setup({
      ...clean,
      image_review_required: true,
      page_review_complete: false,
      proofread_text: "Be",
      candidate_text: "Be",
      safety_metadata: {
        content_hash: textHash,
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "READERS_DISAGREE",
        readers_rechecked: true,
      },
    });
    const nextDraft = {
      ...draft,
      page_revision_id: "84000000-0000-4000-8000-000000000003",
      revision_no: 3,
      draft_text: "Bé",
      words: approved.words,
    };
    await user.click(await start());
    services.revisions.reprocess.mockResolvedValueOnce(nextDraft);
    services.revisions.list.mockResolvedValueOnce([
      { ...nextDraft, is_current_verified: false },
      { ...draft, is_current_verified: false },
    ]);
    await user.click(
      await screen.findByRole("button", { name: "Đọc lại ảnh đã lưu" }),
    );
    expect(await screen.findByDisplayValue("Bé")).toBeEnabled();
    expect(await start()).toBeEnabled();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(1);
    expect(services.revisions.verify).not.toHaveBeenCalled();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    await user.click(await start());
    expect(services.ocr.runCombinedWorkflow.mock.calls[1]?.slice(0, 3)).toEqual(
      [ADMIN_PAGE_ID, nextDraft.page_revision_id, "Bé"],
    );
  });
  it("can read the stored image once, without changing the original or approving a held page", async () => {
    const user = userEvent.setup();
    const services = setup({
      ...clean,
      image_review_required: true,
      page_review_complete: false,
      proofread_text: "Be",
      candidate_text: "Be",
      safety_metadata: {
        content_hash: textHash,
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "READERS_DISAGREE",
        readers_rechecked: true,
      },
    });
    services.revisions.reprocess.mockRejectedValue(new Error("offline"));
    await user.click(await start());
    await user.click(
      await screen.findByRole("button", { name: "Đọc lại ảnh đã lưu" }),
    );
    expect(services.revisions.reprocess).toHaveBeenCalledExactlyOnceWith(
      ADMIN_PAGE_ID,
      expect.any(Function),
    );
    expect(services.revisions.verify).not.toHaveBeenCalled();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    await user.click(
      await screen.findByRole("button", { name: "Sao chép thông tin báo lỗi" }),
    );
    const diagnostic = await navigator.clipboard.readText();
    expect(diagnostic).toContain(ADMIN_PAGE_ID);
    expect(diagnostic).toContain("READERS_DISAGREE");
    expect(diagnostic).not.toContain("Bé");
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Be");
  });
  it("waits for the matching server approval and shows the corrected text without impersonating an admin", async () => {
    const user = userEvent.setup();
    const services = setup();
    services.ocr.getRevision.mockResolvedValueOnce(draft);
    await user.click(await start());
    expect(
      await screen.findByText("Đã duyệt trang", {}, { timeout: 3000 }),
    ).toBeVisible();
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Bé");
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(1);
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.revisions.verify).not.toHaveBeenCalled();
    expect(services.ocr.decideWorkflowSafety).not.toHaveBeenCalled();
    expect(services.ocr.decideWorkflowImageSafety).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Xác nhận kết quả Safety"),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Công cụ nâng cao" }));
    await user.click(screen.getByRole("tab", { name: /An toàn/ }));
    expect(await screen.findByTestId("admin-ai-workflow")).toBeVisible();
    expect(
      screen.queryByText("Xác nhận kết quả Safety"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Xác nhận ảnh an toàn")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Gắn cờ ảnh không phù hợp" }),
    ).toBeVisible();
  });
  it("saves edits before asking the AI to check the exact document", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.saveDraft.mockResolvedValue({
      ...draft,
      draft_text: "Bé",
      words: approved.words,
    });
    const field = screen.getByLabelText("Nội dung trang");
    await user.clear(field);
    await user.type(field, "Bé");
    await user.click(await start());
    await waitFor(() =>
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(1),
    );
    expect(services.ocr.saveDraft.mock.invocationCallOrder[0]).toBeLessThan(
      services.ocr.runCombinedWorkflow.mock.invocationCallOrder[0],
    );
    expect(services.ocr.runCombinedWorkflow.mock.calls[0][2]).toBe("Bé");
  });
  it("synchronizes one corrected token before review without another choice or changing its position", async () => {
    const user = userEvent.setup();
    const services = setup(clean, { ...draft, draft_text: "Bé" });
    services.ocr.saveDraft.mockResolvedValueOnce({
      ...draft,
      draft_text: "Bé",
      words: approved.words,
    });
    await user.click(await start());
    await waitFor(() =>
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce(),
    );
    expect(services.ocr.saveDraft.mock.calls[0][3][0]).toMatchObject({
      text: "Bé",
      bbox: draft.words[0].bbox,
      ocr_confidence: null,
    });
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("never guesses new positions for a different word count and keeps the edit visible", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    await user.type(screen.getByLabelText("Nội dung trang"), " đi");
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Be đi");
    expect(
      screen.queryByRole("button", { name: "AI rà soát và duyệt trang" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Sửa vùng chữ" })).toBeEnabled();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
  });
  it.each([
    [
      "inappropriate content",
      { suitability: "NOT_RECOMMENDED" },
      "Cảnh báo không phù hợp",
    ],
    [
      "image flagged by admin",
      { image_safety_status: "ADMIN_FLAGGED_UNSAFE" },
      "Cảnh báo không phù hợp",
    ],
    [
      "image unavailable",
      { page_review_complete: false },
      "Kiểm tra chưa hoàn tất",
    ],
    [
      "incomplete text",
      { all_chunks_completed: false },
      "Kiểm tra chưa hoàn tất",
    ],
    [
      "unresolved spelling",
      { uncertain_word_indices: [0] },
      "Cần kiểm tra lại",
    ],
    [
      "service failure",
      { status: "FAILED", error_code: "TIMEOUT" },
      "Kiểm tra chưa hoàn tất",
    ],
  ] as const)(
    "holds %s without manual confirmation or a false success",
    async (_, patch, label) => {
      const user = userEvent.setup();
      const services = setup({ ...clean, ...patch } as AdminAiWorkflowDTO);
      await user.click(await start());
      expect(await screen.findByText(label)).toBeVisible();
      if (label === "Cảnh báo không phù hợp") {
        expect(screen.getByRole("alert")).toHaveTextContent(
          /thay ảnh|sửa chữ/i,
        );
        expect(
          screen.queryByRole("button", { name: "Đọc lại ảnh đã lưu" }),
        ).toBeNull();
      }
      if ("uncertain_word_indices" in patch) {
        expect(screen.getByTestId("quick-page-review")).toHaveTextContent(
          "“Be”",
        );
      }
      expect(screen.queryByText("Đã duyệt trang")).not.toBeInTheDocument();
      expect(services.ocr.getRevision).toHaveBeenCalledTimes(1);
      expect(services.revisions.verify).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["ai_review_missing", "Chờ AI rà soát"],
    ["ai_review_conflict", "Chờ AI rà soát"],
    ["ai_review_warning", "Cảnh báo không phù hợp"],
  ])(
    "honours a server-side %s hold over an older receipt",
    async (field, label) => {
      const services = createAdminServiceFixture();
      const rows = await services.pages.list(ADMIN_BOOK_ID);
      services.pages.list.mockResolvedValue(
        rows.map((row) => ({
          ...row,
          processing: {
            ...row.processing,
            ocr_preview_metadata: { [field]: true },
          },
        })),
      );
      services.ocr.getRevision.mockResolvedValue(approved);
      services.ocr.getLatestWorkflow.mockRejectedValue(new Error("offline"));
      render(
        withAdminFixture(
          <AdminOcrReviewScreen
            bookId={ADMIN_BOOK_ID}
            pageId={ADMIN_PAGE_ID}
          />,
          services,
        ),
      );
      expect(await screen.findByText(label)).toBeVisible();
      expect(screen.queryByText("Đã duyệt trang")).not.toBeInTheDocument();
      expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
    },
  );
  it("shows the next check after rewriting flagged text without lifting the earlier hold", async () => {
    const user = userEvent.setup();
    const services = setup({ ...clean, suitability: "NOT_RECOMMENDED" });
    await user.click(await start());
    expect(await screen.findByText("Cảnh báo không phù hợp")).toBeVisible();
    services.ocr.saveDraft.mockResolvedValueOnce({
      ...draft,
      draft_text: "Bé",
      words: approved.words,
    });
    services.ocr.runCombinedWorkflow.mockResolvedValueOnce({
      ...clean,
      image_review_required: true,
      page_review_complete: false,
      safety_metadata: {
        content_hash: textHash,
        page_review_status: "REVIEW_REQUIRED",
        page_review_reason: "READERS_DISAGREE",
      },
    });
    const field = screen.getByLabelText("Nội dung trang");
    await user.clear(field);
    await user.type(field, "Bé");
    await user.click(await start());
    expect(await screen.findByText("Đối chiếu ảnh và chữ")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Kiểm tra lại và duyệt" }),
    ).toBeEnabled();
    expect(screen.getByTestId("quick-page-review")).toHaveTextContent(
      "Sách chưa thể hiển thị cho trẻ",
    );
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("keeps an unsafe image locked and offers a replacement instead of editing its text", async () => {
    const user = userEvent.setup();
    const services = setup({
      ...clean,
      image_safety_status: "ADMIN_FLAGGED_UNSAFE",
    });
    await user.click(await start());
    expect(await screen.findByText("Cảnh báo không phù hợp")).toBeVisible();
    expect(screen.getByLabelText("Nội dung trang")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Xem hoặc thay ảnh" }));
    expect(document.querySelector('input[type="file"]')).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledTimes(1);
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("keeps the typed draft if saving fails and does not start AI", async () => {
    const services = setup();
    const user = userEvent.setup();
    await start();
    const field = screen.getByLabelText("Nội dung trang");
    await user.clear(field);
    await user.type(field, "Bé");
    await user.click(await start());
    await waitFor(() =>
      expect(services.ocr.saveDraft).toHaveBeenCalledTimes(1),
    );
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
    expect(field).toHaveValue("Bé");
  });
  it("waits for a replaced receipt when a legacy page was already marked VERIFIED", async () => {
    const getRevision = vi
      .fn()
      .mockResolvedValueOnce({ ...approved, ocr_metadata: {} })
      .mockResolvedValue(approved);
    expect(
      await awaitPageApproval(
        { getRevision },
        clean,
        new AbortController().signal,
      ),
    ).toBe(approved);
    expect(getRevision).toHaveBeenCalledTimes(2);
  });
  it("recovers a missed receipt by reading the latest result without a second AI job", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.getRevision.mockRejectedValueOnce(new Error("offline"));
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    await user.click(await start());
    const refresh = await screen.findByRole("button", {
      name: "Tải lại kết quả",
    });
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Kiểm tra lại và duyệt" }),
    ).toBeNull();
    await user.click(refresh);
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.revisions.verify).not.toHaveBeenCalled();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
  });
  it("never falls back to the previous approval if the first workflow request is offline", async () => {
    const services = createAdminServiceFixture();
    services.ocr.getRevision.mockResolvedValue(approved);
    services.ocr.getLatestWorkflow.mockRejectedValueOnce(new Error("offline"));
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    expect(
      await screen.findByRole("button", { name: "Tải lại kết quả" }),
    ).toBeEnabled();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
  });
  it("keeps unsaved edits when reconnecting", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.getRevision.mockRejectedValueOnce(new Error("offline"));
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    await user.click(await start());
    await screen.findByRole("button", { name: "Tải lại kết quả" });
    const field = screen.getByLabelText("Nội dung trang");
    await user.type(field, "s");
    const before = services.ocr.getLatestWorkflow.mock.calls.length;
    fireEvent(window, new Event("online"));
    expect(services.ocr.getLatestWorkflow).toHaveBeenCalledTimes(before);
    expect(field).toHaveValue("Bes");
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("automatically resumes a delayed confirmation after reconnecting without writing again", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.getRevision.mockRejectedValueOnce(new Error("offline"));
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    await user.click(await start());
    await screen.findByRole("button", { name: "Tải lại kết quả" });
    fireEvent(window, new Event("online"));
    fireEvent(window, new Event("online"));
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(services.ocr.getLatestWorkflow).toHaveBeenCalledTimes(2);
    expect(services.revisions.verify).not.toHaveBeenCalled();
  });
  it("does not resubmit on a lost start response or on a read that finds no running job", async () => {
    const user = userEvent.setup();
    const services = setup();
    services.ocr.runCombinedWorkflow.mockRejectedValueOnce(
      new Error("connection reset"),
    );
    await start();
    services.ocr.getRevision.mockResolvedValue(draft);
    await user.click(await start());
    await user.click(
      await screen.findByRole("button", { name: "Tải lại kết quả" }),
    );
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Be");
    expect(await start()).toBeEnabled();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
  });
  it("reads once when returning to a tab that reconnected in the background", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.getRevision.mockRejectedValueOnce(new Error("offline"));
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    await user.click(await start());
    await screen.findByRole("button", { name: "Tải lại kết quả" });
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      visibility.mockReturnValue("hidden");
      fireEvent(window, new Event("online"));
      fireEvent(window, new Event("online"));
      expect(services.ocr.getLatestWorkflow).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      fireEvent(document, new Event("visibilitychange"));
      expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
      expect(services.ocr.getLatestWorkflow).toHaveBeenCalledTimes(2);
      expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
    } finally {
      visibility.mockRestore();
    }
  });
  it("requires reloading another admin's changes before this draft can be saved", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.runCombinedWorkflow.mockRejectedValueOnce(
      new Error("offline"),
    );
    services.ocr.getRevision.mockResolvedValue({ ...draft, draft_text: "Bạn" });
    services.ocr.getLatestWorkflow.mockResolvedValue(null);
    await user.click(await start());
    await user.click(
      await screen.findByRole("button", { name: "Tải lại kết quả" }),
    );
    expect(await screen.findByText(/Bản đang xem đã thay đổi/)).toBeVisible();
    expect(screen.queryByLabelText("Nội dung trang")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Mở bản mới nhất" }));
    expect(await screen.findByLabelText("Nội dung trang")).toHaveValue("Bạn");
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
  });
  it("does not announce approval if a new catalog warning arrived during the check", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    const rows = await services.pages.list(ADMIN_BOOK_ID);
    services.pages.list.mockResolvedValue(
      rows.map((row) => ({
        ...row,
        processing: {
          ...row.processing,
          ocr_preview_metadata: { ai_review_warning: true },
        },
      })),
    );
    await user.click(await start());
    expect(await screen.findByText("Cảnh báo không phù hợp")).toBeVisible();
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
  });
  it("keeps an earlier receipt hidden after a lost poll and resumes by reading status", async () => {
    const user = userEvent.setup();
    const services = createAdminServiceFixture();
    services.ocr.getRevision.mockResolvedValue(approved);
    services.ocr.getLatestWorkflow
      .mockResolvedValueOnce({
        ...clean,
        status: "PROOFREADING",
        stage: "PROOFREADING",
      })
      .mockRejectedValue(new Error("offline"));
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    expect(await screen.findByText("Đang rà soát trang…")).toBeVisible();
    const refresh = await screen.findByRole(
      "button",
      { name: "Tải lại kết quả" },
      { timeout: 8500 },
    );
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    await user.click(refresh);
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
  }, 12000);
  it("keeps the hold visible until the catalog confirms the current receipt", async () => {
    const user = userEvent.setup();
    const services = createAdminServiceFixture();
    const rows = await services.pages.list(ADMIN_BOOK_ID);
    services.pages.list.mockResolvedValue(
      rows.map((row) => ({
        ...row,
        processing: {
          ...row.processing,
          ocr_preview_metadata: { ai_review_warning: true },
        },
      })),
    );
    services.ocr.getRevision.mockResolvedValue(approved);
    services.ocr.getLatestWorkflow.mockResolvedValue(clean);
    render(
      withAdminFixture(
        <AdminOcrReviewScreen bookId={ADMIN_BOOK_ID} pageId={ADMIN_PAGE_ID} />,
        services,
      ),
    );
    await user.click(
      await screen.findByRole("button", { name: "Tải lại kết quả" }),
    );
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    expect(screen.getByText("Cảnh báo không phù hợp")).toBeVisible();
    services.pages.list.mockResolvedValue(rows);
    await user.click(
      await screen.findByRole("button", { name: "Tải lại kết quả" }),
    );
    expect(await screen.findByText("Đã duyệt trang")).toBeVisible();
    expect(services.ocr.runCombinedWorkflow).not.toHaveBeenCalled();
  });
  it("does not replace an edited draft on a late read or use a different page's approval", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.getRevision.mockRejectedValueOnce(new Error("offline"));
    services.ocr.getLatestWorkflow.mockResolvedValue({
      ...clean,
      page_id: ADMIN_BOOK_ID,
    });
    await user.click(await start());
    await user.click(
      await screen.findByRole("button", { name: "Tải lại kết quả" }),
    );
    expect(screen.queryByText("Đã duyệt trang")).toBeNull();
    const field = screen.getByLabelText("Nội dung trang");
    expect(field).toHaveValue("Be");
    await user.clear(field);
    await user.type(field, "Bé");
    expect(await start()).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Tải lại kết quả" }),
    ).toBeNull();
    expect(services.ocr.runCombinedWorkflow).toHaveBeenCalledOnce();
  });
  it("waits for a missing receipt even when the legacy audit reuses the workflow ID", async () => {
    const getRevision = vi
      .fn()
      .mockResolvedValueOnce({
        ...approved,
        ocr_metadata: {
          admin_ai_workflow: approved.ocr_metadata.admin_ai_workflow,
        },
      })
      .mockResolvedValue(approved);
    expect(
      await awaitPageApproval(
        { getRevision },
        clean,
        new AbortController().signal,
      ),
    ).toBe(approved);
    expect(getRevision).toHaveBeenCalledTimes(2);
  });
  it.each(["candidate_hash", "source_image_sha256", "safety_input_hash"])(
    "immediately rejects a stale %s while the receipt is missing",
    async (field) => {
      const getRevision = vi
        .fn()
        .mockResolvedValueOnce({
          ...approved,
          ocr_metadata: {
            admin_ai_workflow: {
              ...approved.ocr_metadata.admin_ai_workflow,
              [field]: "0".repeat(64),
            },
          },
        })
        .mockResolvedValue(approved);
      expect(
        await awaitPageApproval(
          { getRevision },
          clean,
          new AbortController().signal,
        ),
      ).toBeNull();
      expect(getRevision).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["context_sha256", "policy"])(
    "waits for the matching %s when an earlier receipt has the same workflow and content",
    async (field) => {
      const receipt = {
        ...approved.ocr_metadata.page_review,
        context_sha256: "e".repeat(64),
        policy: "catalog-corrected",
      };
      const workflow = {
        ...clean,
        safety_metadata: { ...clean.safety_metadata, page_review: receipt },
      };
      const old = {
        ...approved,
        ocr_metadata: {
          ...approved.ocr_metadata,
          page_review: { ...receipt, [field]: "a".repeat(64) },
        },
      };
      const current = {
        ...approved,
        ocr_metadata: {
          ...approved.ocr_metadata,
          page_review: Object.fromEntries(Object.entries(receipt).reverse()),
        },
      };
      const getRevision = vi
        .fn()
        .mockResolvedValueOnce(old)
        .mockResolvedValue(current);
      expect(
        await awaitPageApproval(
          { getRevision },
          workflow,
          new AbortController().signal,
        ),
      ).toBe(current);
      expect(getRevision).toHaveBeenCalledTimes(2);
      expect(receiptMatchesWorkflow(old, workflow)).toBe(false);
      expect(receiptMatchesWorkflow(current, workflow)).toBe(true);
    },
  );
  it.each(["text_sha256", "image_sha256"])(
    "rejects a conflicting %s in a workflow receipt immediately",
    async (field) => {
      const workflow = {
        ...clean,
        safety_metadata: {
          ...clean.safety_metadata,
          page_review: {
            ...approved.ocr_metadata.page_review,
            [field]: "0".repeat(64),
          },
        },
      };
      const getRevision = vi.fn().mockResolvedValue(approved);
      expect(
        await awaitPageApproval(
          { getRevision },
          workflow,
          new AbortController().signal,
        ),
      ).toBeNull();
      expect(getRevision.mock.calls.length).toBeLessThanOrEqual(1);
      expect(receiptMatchesWorkflow(approved, workflow)).toBe(false);
    },
  );
  it("stops after five reads if the same workflow never commits its receipt", async () => {
    vi.useFakeTimers();
    try {
      const getRevision = vi.fn().mockResolvedValue({
        ...approved,
        ocr_metadata: { admin_ai_workflow: { workflow_id: clean.workflow_id } },
      });
      const result = awaitPageApproval(
        { getRevision },
        clean,
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await result).toBeNull();
      expect(getRevision).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
  it("classifies a provider safety hold separately from service downtime", () => {
    expect(
      pageReviewOutcome({
        ...clean,
        status: "FAILED",
        error_code: "PROVIDER_SAFETY_HOLD",
      }),
    ).toBe("warning");
    expect(
      pageReviewOutcome({ ...clean, status: "FAILED", error_code: "TIMEOUT" }),
    ).toBe("failed");
    expect(
      pageReviewOutcome({ ...clean, suitability: "REVIEW_REQUIRED" }),
    ).toBe("attention");
  });
  it("does not accept a receipt for a different image", async () => {
    const user = userEvent.setup();
    const services = setup();
    await start();
    services.ocr.getRevision.mockResolvedValue({
      ...approved,
      ocr_metadata: {
        ...approved.ocr_metadata,
        page_review: {
          ...approved.ocr_metadata.page_review,
          image_sha256: "0".repeat(64),
        },
      },
    });
    await user.click(await start());
    await waitFor(() =>
      expect(services.ocr.getRevision).toHaveBeenCalledTimes(2),
    );
    expect(screen.queryByText("Đã duyệt trang")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Nội dung trang")).toHaveValue("Be");
  });
});

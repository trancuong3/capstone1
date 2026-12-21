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
function setup(count = 1, overrides: Partial<AdminAiWorkflowDTO> = {}) {
  const services = createAdminServiceFixture();
  const items = Array.from({ length: count }, (_, index) =>
    page(index + 1),
  ).reverse();
  services.ocr.getRevision.mockImplementation(async (pageId, revisionId) => ({
    ...adminR2Fixture,
    page_id: pageId,
    page_revision_id: revisionId,
    draft_text: "Be",
    verification_status: "NEEDS_REVIEW",
    words: [{ ...adminR2Fixture.words[0], text: "Be", normalized_text: "be" }],
  }));
  services.ocr.runCombinedWorkflow.mockImplementation(
    async (pageId, revisionId) => ({
      ...workflowFixture,
      workflow_id: workflowFixture.workflow_id.slice(0, -1) + pageId.slice(-1),
      page_id: pageId,
      page_revision_id: revisionId,
      proofread_text: "Bé",
      candidate_text: "Bé",
      image_safety_status: "UNASSESSED_NO_VISION_MODEL",
      source_image_sha256: imageSha,
      all_chunks_completed: true,
      page_review_complete: true,
      safety_metadata: {
        chunks_completed: 1,
        chunks_total: 1,
        all_chunks_completed: true,
        content_hash: hash,
      },
      ...overrides,
    }),
  );
  services.pages.getImage.mockImplementation(async (pageId, revisionId) => ({
    page_id: pageId,
    page_revision_id: revisionId,
    page_number: Number(pageId.slice(-1)),
    width: 600,
    height: 800,
    preview_url: "https://example.com/" + pageId + ".png",
  }));
  services.revisions.verifyBatch.mockResolvedValue({
    book_id: ADMIN_BOOK_ID,
    verified_count: count,
    parent_catalog_eligible: true,
  });
  const onCompleted = vi.fn();
  render(
    withAdminFixture(
      <AdminBookAiBatchReview
        bookId={ADMIN_BOOK_ID}
        items={items}
        onCompleted={onCompleted}
      />,
      services,
    ),
  );
  const start = screen.getByRole("button", {
    name: /Chạy AI duyệt hàng loạt/i,
  });
  return { services, start, onCompleted };
}

async function loadPreview(number: number) {
  const image = await screen.findByRole("img", {
    name: new RegExp("Ảnh trang " + number, "i"),
  });
  Object.defineProperty(image, "naturalWidth", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(image, "naturalHeight", {
    configurable: true,
    value: 800,
  });
  await act(async () => {
    fireEvent.load(image);
  });
}

afterEach(() => {
  clearAdminBookAiBatchSessions();
  window.localStorage.clear();
});

describe("Admin book batch safety review", () => {
  it("scans all pending pages in order, ignores old skip flags, and waits for explicit safety confirmation", async () => {
    window.localStorage.setItem(
      "viread:ai-batch-skipped:anon:" + ADMIN_BOOK_ID,
      JSON.stringify([page(1).processing.page_revision_id]),
    );
    const { services, start } = setup(2);
    fireEvent.click(start);
    await loadPreview(1);
    expect(
      services.ocr.getRevision.mock.calls.map(([pageId]) => pageId),
    ).toEqual([page(1).processing.page_id, page(2).processing.page_id]);
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
    expect(services.ocr.decideWorkflowSafety).not.toHaveBeenCalled();
    expect(services.revisions.verify).not.toHaveBeenCalled();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    const confirm = screen.getByRole("button", { name: /Duyệt cả 2 trang/i });
    expect(confirm).toBeDisabled();
    await loadPreview(2);
    expect(screen.getAllByText("Bé").length).toBeGreaterThanOrEqual(2);
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /đã xem.*an toàn/i }));
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(services.revisions.verifyBatch).toHaveBeenCalledTimes(1);
    expect(services.revisions.verifyBatch).toHaveBeenCalledWith(
      ADMIN_BOOK_ID,
      {
        safety_confirmed: true,
        pages: [1, 2].map((number) => ({
          page_id: page(number).processing.page_id,
          page_revision_id: page(number).processing.page_revision_id,
          workflow_id: workflowFixture.workflow_id.slice(0, -1) + number,
          expected_candidate_hash: hash,
          expected_candidate_version: 1,
          expected_image_sha256: imageSha,
          expected_workflow_updated_at: workflowFixture.updated_at,
        })),
      },
      expect.any(AbortSignal),
    );
    expect(
      await screen.findByText(/Sách đã có trong thư viện phụ huynh/i),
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
  ])("blocks the whole batch for %s", async (_, overrides) => {
    const { services, start, onCompleted } = setup(1, overrides);
    fireEvent.click(start);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(screen.getByRole("link", { name: /Kiểm tra riêng/i })).toBeVisible();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
    expect(services.ocr.saveDraft).not.toHaveBeenCalled();
  });

  it("requires a real image load and drops the confirmation after dismissing the review", async () => {
    const { services, start } = setup();
    fireEvent.click(start);
    fireEvent.error(await screen.findByRole("img", { name: /Ảnh trang 1/i }));
    expect(screen.getByRole("checkbox")).toBeDisabled();
    fireEvent.click(
      await screen.findByRole("button", { name: /Tải lại ảnh/i }),
    );
    await loadPreview(1);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(start);
    await loadPreview(1);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(services.revisions.verifyBatch).not.toHaveBeenCalled();
  });

  it("does not report a book as published if the catalog gate is still closed", async () => {
    const { services, start } = setup();
    services.revisions.verifyBatch.mockResolvedValue({
      book_id: ADMIN_BOOK_ID,
      verified_count: 1,
      parent_catalog_eligible: false,
    });
    fireEvent.click(start);
    await loadPreview(1);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Duyệt cả 1 trang/i }));
    expect(await screen.findByText(/Sách chưa hiển thị/i)).toBeVisible();
    expect(
      screen.queryByText(/Sách đã có trong thư viện phụ huynh/i),
    ).not.toBeInTheDocument();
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

  it("does not reuse consent after the server rejects an obsolete snapshot", async () => {
    const { services, start } = setup();
    services.revisions.verifyBatch.mockRejectedValueOnce(
      new Error("obsolete snapshot"),
    );
    fireEvent.click(start);
    await loadPreview(1);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Duyệt cả 1 trang/i }));
    expect(await screen.findByText(/Chưa thể duyệt hàng loạt/i)).toBeVisible();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Sách đã có trong thư viện/i),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Rà soát lại 1 trang/i }),
    );
    await loadPreview(1);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(services.revisions.verifyBatch).toHaveBeenCalledOnce();
  });

  it("requires images from every group and never submits an unseen page", async () => {
    const { services, start } = setup(5);
    fireEvent.click(start);
    for (const number of [1, 2, 3, 4]) await loadPreview(number);
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(services.pages.getImage).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByRole("button", { name: /Sau|Tiếp/i }));
    await loadPreview(5);
    expect(screen.getByRole("checkbox")).toBeEnabled();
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

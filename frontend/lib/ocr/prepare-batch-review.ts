import type { AdminAiWorkflowDTO } from "@/lib/api/ocr-review-service";
import type { BatchReviewPage } from "@/lib/api/revision-service";
import type { TranslateFn } from "@/lib/i18n/types";
import {
  normalizeVietnameseWord,
  tokenizePageText,
} from "@/lib/ocr/sync-page-text-words";
import type {
  AdminPageListItemUI,
  AdminPageRevisionDetailDTO,
} from "@/types/admin";

export interface PreparedBatchPage {
  readonly pageNumber: number;
  readonly snapshot: BatchReviewPage;
  readonly text: string;
  readonly changes: readonly {
    index: number;
    original: string;
    proposed: string;
  }[];
}

// Older catalogs only marked the OCR text VERIFIED. Include the current
// revision for inspection, then read its receipt before starting any AI work.
export function hasUnknownReview(item: AdminPageListItemUI): boolean {
  const page = item.processing;
  return (
    page.verification_status === "VERIFIED" &&
    page.current_verified_revision_id === page.page_revision_id &&
    page.ocr_preview_metadata.ai_review_missing === undefined &&
    page.ocr_preview_metadata.ai_review_warning !== true
  );
}

export function needsBatchReview(item: AdminPageListItemUI): boolean {
  const page = item.processing;
  const { ai_review_warning: warning, ai_review_missing: missing } =
    page.ocr_preview_metadata;
  return (
    page.lifecycle_status === "ACTIVE" &&
    // A corrected draft may inherit a warning on the previous publication.
    // Only the server can clear it after checking the replacement in full.
    (page.verification_status === "NEEDS_REVIEW" ||
      (page.verification_status === "VERIFIED" &&
        (warning === undefined || warning === false) &&
        page.current_verified_revision_id === page.page_revision_id &&
        (missing === true || hasUnknownReview(item))))
  );
}

export class BatchTextConflict extends Error {}

export function readBatchDraft(
  item: AdminPageListItemUI,
  detail: AdminPageRevisionDetailDTO,
  t: TranslateFn,
) {
  if (
    detail.page_id !== item.processing.page_id ||
    detail.page_revision_id !== item.processing.page_revision_id ||
    !needsBatchReview(item) ||
    detail.verification_status !== item.processing.verification_status ||
    detail.lifecycle_status !== "ACTIVE"
  ) {
    throw new Error(t("books.aiBatch.errors.revisionChanged"));
  }
  const draft = detail.draft_text?.normalize("NFC").trim() ?? "";
  const tokens = tokenizePageText(draft);
  if (!tokens.length) throw new Error(t("books.aiBatch.errors.noDraft"));
  if (
    detail.words.length !== tokens.length ||
    detail.words.some(
      (word, index) =>
        word.word_index !== index ||
        tokenizePageText(word.text).length !== 1 ||
        word.normalized_text !== normalizeVietnameseWord(word.text) ||
        normalizeVietnameseWord(tokens[index]) !== word.normalized_text,
    )
  ) {
    throw new BatchTextConflict(t("books.aiBatch.errors.wordMismatch"));
  }
  if (detail.words.some((word) => word.geometry_quality === "invalid")) {
    throw new BatchTextConflict(t("books.aiBatch.errors.invalidWordBox"));
  }
  return { draft, tokens };
}

export function prepareBatchPage(
  item: AdminPageListItemUI,
  original: readonly string[],
  workflow: AdminAiWorkflowDTO,
  t: TranslateFn,
): PreparedBatchPage {
  if (
    workflow.book_id !== item.book_id ||
    workflow.page_id !== item.processing.page_id ||
    workflow.page_revision_id !== item.processing.page_revision_id
  ) {
    throw new Error(t("books.aiBatch.errors.revisionChanged"));
  }
  const safety = workflow.safety_metadata;
  if (
    workflow.status !== "READY_FOR_ADMIN_REVIEW" ||
    workflow.stage !== "READY_FOR_ADMIN_REVIEW" ||
    workflow.error_code ||
    workflow.progress.completed_chunks !== workflow.progress.total_chunks ||
    !workflow.candidate_text?.trim() ||
    workflow.candidate_text !== workflow.proofread_text ||
    !workflow.candidate_hash ||
    workflow.proofread_output_hash !== workflow.candidate_hash ||
    workflow.candidate_version < 1 ||
    !workflow.hash_match ||
    workflow.safety_input_hash !== workflow.candidate_hash ||
    !["PROVISIONAL", "CONFIRMED"].includes(workflow.safety_status) ||
    workflow.all_chunks_completed !== true ||
    safety.all_chunks_completed !== true ||
    safety.content_hash !== workflow.candidate_hash ||
    typeof safety.chunks_total !== "number" ||
    !Number.isInteger(safety.chunks_total) ||
    safety.chunks_total <= 0 ||
    safety.chunks_completed !== safety.chunks_total
  ) {
    throw new Error(t("books.aiBatch.errors.workflowIncomplete"));
  }
  if (
    workflow.page_review_complete !== true ||
    workflow.suitability !== "SUITABLE" ||
    workflow.findings.length ||
    !workflow.source_image_sha256 ||
    (workflow.image_safety_status !== "UNASSESSED_NO_VISION_MODEL" &&
      workflow.image_safety_status !== "ADMIN_CONFIRMED_SAFE")
  ) {
    throw new Error(t("books.aiBatch.errors.safety"));
  }
  if (workflow.uncertain_word_indices.length) {
    throw new Error(t("books.aiBatch.errors.uncertain"));
  }
  const text = workflow.candidate_text.normalize("NFC");
  const tokens = tokenizePageText(text);
  if (tokens.length !== original.length) {
    throw new Error(t("books.aiBatch.errors.aiWordCountMismatch"));
  }
  return {
    pageNumber: item.page_number,
    text,
    changes: tokens.flatMap((proposed, index) =>
      proposed === original[index]
        ? []
        : [{ index, original: original[index], proposed }],
    ),
    snapshot: {
      page_id: workflow.page_id,
      page_revision_id: workflow.page_revision_id,
      workflow_id: workflow.workflow_id,
      expected_candidate_hash: workflow.candidate_hash,
      expected_candidate_version: workflow.candidate_version,
      expected_image_sha256: workflow.source_image_sha256,
      expected_workflow_updated_at: workflow.updated_at,
    },
  };
}

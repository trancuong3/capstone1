import {
  waitForJobPoll,
  type AdminAiWorkflowDTO,
  type OcrReviewService,
} from "@/lib/api/ocr-review-service";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import type { TranslateFn } from "@/lib/i18n/types";
import type { AdminPageRevisionDetailDTO } from "@/types/admin";

function completedReason(reason: unknown) {
  return reason == null || reason === "COMPLETE";
}

// Only the server publishes. An older spelling-only review can look complete
// even when it predates the check for a changed character's name.
function hasCurrentReviewEvidence(proof: Record<string, unknown>) {
  if (proof.policy === "viread-final-text-1") return false;
  if (
    proof.transcription_matches === false ||
    proof.correction !== undefined ||
    proof.source_safety !== undefined ||
    (typeof proof.policy === "string" &&
      proof.policy.startsWith("viread-catalog-proofreading-"))
  ) {
    return (
      proof.policy === "viread-catalog-proofreading-2" &&
      proof.transcription_matches === false &&
      proof.correction === "ORTHOGRAPHY_ONLY" &&
      proof.source_safety === "SAFE"
    );
  }
  return true;
}

function noReviewObjection(report: Record<string, unknown>) {
  return (
    completedReason(report.reason) &&
    completedReason(report.page_review_reason) &&
    (report.suitability === undefined || report.suitability === "SUITABLE") &&
    (report.findings === undefined ||
      (Array.isArray(report.findings) && report.findings.length === 0))
  );
}

type ReviewOutcome = "warning" | "attention" | "failed" | "pending" | "clean";

// A service outage or a discrepancy with the printed page is not an
// inappropriate-content verdict. No outcome here authorizes publication.
export function pageReviewOutcome(w: AdminAiWorkflowDTO): ReviewOutcome {
  const meta = w.safety_metadata;
  const proof = record(meta.page_review);
  if (
    w.image_safety_status === "ADMIN_FLAGGED_UNSAFE" ||
    w.error_code === "PROVIDER_SAFETY_HOLD"
  )
    return "warning";
  if (w.status === "FAILED" || w.safety_status === "FAILED" || w.error_code)
    return "failed";
  if (w.status !== "READY_FOR_ADMIN_REVIEW") return "pending";
  if (
    w.safety_status === "STALE" ||
    !w.hash_match ||
    !w.candidate_hash ||
    w.candidate_hash !== w.safety_input_hash ||
    (meta.content_hash != null && meta.content_hash !== w.candidate_hash)
  )
    return "attention";
  if (
    w.suitability === "NOT_RECOMMENDED" ||
    w.suitability === "SUITABLE_WITH_GUIDANCE" ||
    w.findings.length > 0 ||
    meta.page_review_reason === "CHECK_CONTENT" ||
    meta.page_review_reason === "CHECK_IMAGE"
  )
    return "warning";
  if (
    w.stage !== "READY_FOR_ADMIN_REVIEW" ||
    w.suitability !== "SUITABLE" ||
    w.uncertain_word_indices.length > 0 ||
    w.all_chunks_completed !== true ||
    !w.candidate_text?.trim() ||
    w.candidate_version < 1 ||
    w.proofread_text !== w.candidate_text ||
    w.proofread_output_hash !== w.candidate_hash ||
    !w.source_image_sha256 ||
    !w.page_review_complete ||
    (w.image_safety_status !== "UNASSESSED_NO_VISION_MODEL" &&
      w.image_safety_status !== "ADMIN_CONFIRMED_SAFE") ||
    (w.image_safety_status === "ADMIN_CONFIRMED_SAFE" &&
      w.image_safety_image_sha256 !== w.source_image_sha256) ||
    !["PROVISIONAL", "CONFIRMED", "AUTO_CONFIRMED"].includes(w.safety_status) ||
    (w.text_safety_status && w.text_safety_status !== w.safety_status) ||
    w.progress.total_chunks < 1 ||
    w.progress.completed_chunks !== w.progress.total_chunks ||
    meta.page_review_status !== "APPROVED" ||
    w.image_review_required === false ||
    meta.image_safety_status !== "AI_CONFIRMED_SAFE" ||
    !noReviewObjection(meta) ||
    (meta.page_review !== undefined &&
      (!proof ||
        !hasCurrentReviewEvidence(proof) ||
        proof.status !== "APPROVED" ||
        proof.image_safety !== "SAFE" ||
        proof.spelling !== "CORRECT" ||
        proof.text_safety !== "SUITABLE" ||
        proof.text_sha256 !== w.candidate_hash ||
        proof.image_sha256 !== w.source_image_sha256 ||
        !noReviewObjection(proof))) ||
    meta.content_hash !== w.candidate_hash ||
    meta.all_chunks_completed !== true ||
    typeof meta.chunks_total !== "number" ||
    !Number.isInteger(meta.chunks_total) ||
    meta.chunks_total < 1 ||
    meta.chunks_completed !== meta.chunks_total ||
    (w.final_approved_text_hash != null &&
      w.final_approved_text_hash !== w.candidate_hash)
  )
    return "attention";
  return "clean";
}

// The status strip and the review instructions must refer to the same draft.
export function hasCurrentReviewInput(w: AdminAiWorkflowDTO): boolean {
  const meta = w.safety_metadata;
  return (
    w.status === "READY_FOR_ADMIN_REVIEW" &&
    !w.error_code &&
    w.hash_match &&
    !!w.candidate_hash &&
    ["PROVISIONAL", "CONFIRMED", "AUTO_CONFIRMED"].includes(w.safety_status) &&
    w.safety_input_hash === w.candidate_hash &&
    (meta.content_hash == null || meta.content_hash === w.candidate_hash)
  );
}

// Only an actual discrepancy should ask a person to open a page. An old
// result, missing receipt or unavailable provider can be retried in bulk.
export function hasReviewConflict(w: AdminAiWorkflowDTO): boolean {
  const meta = w.safety_metadata;
  return (
    pageReviewOutcome(w) === "attention" &&
    hasCurrentReviewInput(w) &&
    (w.uncertain_word_indices.length > 0 ||
      (meta.page_review_status === "REVIEW_REQUIRED" &&
        [
          "CONTENT_CONFLICT",
          "READERS_DISAGREE",
          "PRINT_DIFFERS",
          "CHECK_DETAIL_TEXT",
          "CHECK_SPELLING",
          "CHECK_TEXT",
          "CHECK_FRAMING",
          "MISSING_SOURCE",
          "CHECK_SOURCE",
          "INVALID_IMAGE",
          "IMAGE_CHANGED",
        ].includes(String(meta.page_review_reason))))
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Historical information for the checklist only. Never a publication receipt.
export function hasPreviousTextChecks(
  detail: AdminPageRevisionDetailDTO,
  w: AdminAiWorkflowDTO,
): boolean {
  const receipt = record(detail.ocr_metadata.page_review);
  const audit = record(detail.ocr_metadata.admin_ai_workflow);
  const proof = record(w.safety_metadata.page_review);
  return (
    detail.verification_status === "VERIFIED" &&
    detail.lifecycle_status === "ACTIVE" &&
    detail.page_id === w.page_id &&
    detail.page_revision_id === w.page_revision_id &&
    w.image_review_required === true &&
    w.page_review_complete === false &&
    hasCurrentReviewInput(w) &&
    w.all_chunks_completed === true &&
    w.suitability === "SUITABLE" &&
    !w.findings.length &&
    !w.uncertain_word_indices.length &&
    w.image_safety_status === "UNASSESSED_NO_VISION_MODEL" &&
    w.safety_metadata.page_review_status === "APPROVED" &&
    w.safety_metadata.image_safety_status === "NOT_CHECKED" &&
    noReviewObjection(w.safety_metadata) &&
    !!w.ocr_approved_at &&
    w.final_approved_text_hash === w.candidate_hash &&
    !!w.source_image_sha256 &&
    !!w.candidate_text &&
    w.candidate_text === detail.draft_text &&
    w.proofread_output_hash === w.candidate_hash &&
    w.proofread_text === w.candidate_text &&
    audit?.workflow_id === w.workflow_id &&
    audit.safety_status === w.safety_status &&
    (w.safety_status === "CONFIRMED" || w.safety_status === "AUTO_CONFIRMED") &&
    audit.image_safety_status === "NOT_CHECKED" &&
    audit.candidate_hash === w.candidate_hash &&
    audit.safety_input_hash === w.candidate_hash &&
    audit.source_image_sha256 === w.source_image_sha256 &&
    noReviewObjection(audit) &&
    receipt?.policy === "viread-final-text-1" &&
    receipt.status === "APPROVED" &&
    receipt.spelling === "CORRECT" &&
    receipt.text_safety === "SUITABLE" &&
    receipt.image_safety === "NOT_CHECKED" &&
    receipt.text_sha256 === w.candidate_hash &&
    receipt.image_sha256 === w.source_image_sha256 &&
    noReviewObjection(receipt) &&
    !!proof &&
    noReviewObjection(proof) &&
    Object.keys(receipt).length === Object.keys(proof).length &&
    Object.entries(receipt).every(([key, value]) => proof[key] === value)
  );
}

function archivedPrintOnly(
  scan: Record<string, unknown>,
  hash: string,
): boolean {
  const meta = record(scan.metadata);
  return (
    !!meta &&
    scan.suitability === "SUITABLE" &&
    Array.isArray(scan.findings) &&
    scan.findings.length === 0 &&
    (scan.reason == null ||
      scan.reason === "DRAFT_EDITED_OUTSIDE_WORKFLOW" ||
      scan.reason === "PROOFREADING_CHANGED_CONTENT_HASH") &&
    (meta.page_review_status == null
      ? noReviewObjection(meta)
      : scan.content_hash === hash &&
        meta.content_hash === hash &&
        obsoletePrintDispute(meta))
  );
}

function obsoletePrintDispute(meta: Record<string, unknown>) {
  return (
    meta.page_review_status === "REVIEW_REQUIRED" &&
    noReviewObjection({ ...meta, page_review_reason: null }) &&
    ["READERS_DISAGREE", "PRINT_DIFFERS", "CHECK_DETAIL_TEXT"].includes(
      String(meta.page_review_reason),
    ) &&
    !("full_page_review_attempted" in meta) &&
    !("readers_rechecked" in meta)
  );
}

// Compatibility for servers that look up the original input instead of the
// verified candidate. Only recover a superseded, invalidated print comparison.
// Modern servers inspect all workflows. Respect their decision even when a
// sibling veto isn't visible in this particular response.
export async function needsFreshReviewCopy(
  ocr: Pick<OcrReviewService, "getLatestWorkflow">,
  bookId: string,
  detail: AdminPageRevisionDetailDTO,
  stale: AdminAiWorkflowDTO,
  signal: AbortSignal,
) {
  const invalidation = stale.review_history.at(-1);
  const archive = stale.safety_history.at(-1);
  const hash = stale.candidate_hash;
  if (
    stale.handles_legacy_review_upgrade !== undefined ||
    detail.verification_status !== "VERIFIED" ||
    stale.book_id !== bookId ||
    stale.page_id !== detail.page_id ||
    stale.page_revision_id !== detail.page_revision_id ||
    stale.status !== "READY_FOR_ADMIN_REVIEW" ||
    stale.safety_status !== "STALE" ||
    stale.hash_match ||
    stale.safety_input_hash != null ||
    stale.ocr_approved_at != null ||
    stale.error_code ||
    stale.suitability != null ||
    stale.findings.length ||
    stale.uncertain_word_indices.length ||
    stale.image_review_required !== true ||
    stale.image_safety_status !== "UNASSESSED_NO_VISION_MODEL" ||
    !hash ||
    stale.candidate_text !== detail.draft_text ||
    stale.proofread_output_hash !== stale.candidate_hash ||
    stale.proofread_text !== stale.candidate_text ||
    stale.admin_input_hash !== stale.candidate_hash ||
    stale.safety_metadata.content_hash !== stale.candidate_hash ||
    !obsoletePrintDispute(stale.safety_metadata) ||
    invalidation?.event !== "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT" ||
    archive?.reason !== "DRAFT_EDITED_OUTSIDE_WORKFLOW" ||
    !archive.archived_at ||
    invalidation.created_at !== archive.archived_at ||
    !stale.safety_history.every((scan) => archivedPrintOnly(scan, hash))
  )
    return false;

  const latest = await ocr.getLatestWorkflow(
    detail.page_id,
    detail.page_revision_id,
    signal,
  );
  signal.throwIfAborted();
  return (
    !!latest &&
    latest.handles_legacy_review_upgrade === undefined &&
    latest.book_id === bookId &&
    latest.workflow_id !== stale.workflow_id &&
    latest.source_image_sha256 === stale.source_image_sha256 &&
    latest.candidate_hash === stale.candidate_hash &&
    latest.safety_history.every((scan) => archivedPrintOnly(scan, hash)) &&
    hasPreviousTextChecks(detail, latest)
  );
}

export function isExactReviewCopy(
  source: AdminPageRevisionDetailDTO,
  next: AdminPageRevisionDetailDTO,
) {
  return (
    source.verification_status === "VERIFIED" &&
    next.page_id === source.page_id &&
    next.page_revision_id !== source.page_revision_id &&
    next.revision_no > source.revision_no &&
    next.lifecycle_status === "ACTIVE" &&
    next.verification_status === "NEEDS_REVIEW" &&
    (next.ocr_metadata.source_revision_id == null ||
      next.ocr_metadata.source_revision_id === source.page_revision_id) &&
    !!source.draft_text?.trim() &&
    next.draft_text?.normalize("NFC") === source.draft_text.normalize("NFC") &&
    next.words.length > 0 &&
    next.words.length === source.words.length &&
    next.words.every(
      (word, i) =>
        word.word_index === i &&
        source.words[i].word_index === i &&
        word.text === source.words[i].text &&
        word.line_index === source.words[i].line_index &&
        word.bbox.every((v, j) => v === source.words[i].bbox[j]),
    )
  );
}

export function incompleteReviewHint(w: AdminAiWorkflowDTO, t: TranslateFn) {
  if (w.safety_status === "STALE") return t("ocrReview.quick.expiredReview");
  switch (w.error_code) {
    case "PAGE_IMAGE_UNAVAILABLE":
      return t("ocrReview.quick.imageUnavailable");
    case "PROVIDER_TIMEOUT":
    case "TIMEOUT":
      return t("ocrReview.safetyPanel.stageFailures.timeout");
    case "PROVIDER_QUOTA":
    case "QUOTA_EXHAUSTED":
    case "RATE_LIMIT":
      return t("ocrReview.quick.quota");
    case "AI_UNAVAILABLE":
    case "ALL_PROVIDERS_SKIPPED":
    case "PROVIDER_UNAVAILABLE":
      return t("ocrReview.safetyPanel.stageFailures.unavailable");
    case "INVALID_EVIDENCE":
      return t("ocrReview.safetyPanel.stageFailures.evidenceMismatch");
    case "INVALID_JSON":
    case "INVALID_OUTPUT_SCHEMA":
    case "MISSING_REQUIRED_FIELDS":
      return t("ocrReview.safetyPanel.stageFailures.schemaMismatch");
  }
  if (w.image_review_required === false)
    return t("ocrReview.quick.awaitTextServerHint");
  if (w.stage === "PROOFREADING")
    return t("ocrReview.safetyPanel.stageFailures.proofreadIncomplete");
  if (w.stage === "CHILD_SAFETY_SCANNING")
    return t("ocrReview.safetyPanel.stageFailures.safetyIncomplete");
  return t("ocrReview.quick.waiting");
}

export function hasApprovedPageReceipt(detail: AdminPageRevisionDetailDTO) {
  const receipt = record(detail.ocr_metadata.page_review);
  const audit = record(detail.ocr_metadata.admin_ai_workflow);
  return (
    detail.verification_status === "VERIFIED" &&
    detail.lifecycle_status === "ACTIVE" &&
    receipt?.status === "APPROVED" &&
    receipt.spelling === "CORRECT" &&
    detail.ocr_metadata.image_review_required !== false &&
    receipt.image_safety === "SAFE" &&
    hasCurrentReviewEvidence(receipt) &&
    audit?.image_safety_status === "AI_CONFIRMED_SAFE" &&
    noReviewObjection(receipt) &&
    noReviewObjection(audit) &&
    receipt.text_safety === "SUITABLE" &&
    typeof receipt.text_sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(receipt.text_sha256) &&
    typeof receipt.image_sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(receipt.image_sha256) &&
    !!audit?.workflow_id &&
    audit.candidate_hash === receipt.text_sha256 &&
    audit.safety_input_hash === receipt.text_sha256 &&
    audit.source_image_sha256 === receipt.image_sha256 &&
    (audit.safety_status === "AUTO_CONFIRMED" ||
      audit.safety_status === "CONFIRMED")
  );
}

function storedReceiptState(
  detail: AdminPageRevisionDetailDTO,
  workflow: AdminAiWorkflowDTO,
): "approved" | "waiting" | "conflict" {
  if (
    detail.page_id !== workflow.page_id ||
    detail.page_revision_id !== workflow.page_revision_id ||
    detail.lifecycle_status !== "ACTIVE"
  )
    return "conflict";
  if (detail.verification_status === "NEEDS_REVIEW") return "waiting";
  if (detail.verification_status !== "VERIFIED") return "conflict";
  const audit = record(detail.ocr_metadata.admin_ai_workflow);
  if (audit?.workflow_id !== workflow.workflow_id) return "waiting";
  if (
    (audit.candidate_hash != null &&
      audit.candidate_hash !== workflow.candidate_hash) ||
    (audit.safety_input_hash != null &&
      audit.safety_input_hash !== workflow.candidate_hash) ||
    (audit.source_image_sha256 != null &&
      audit.source_image_sha256 !== workflow.source_image_sha256) ||
    audit.image_safety_status === "ADMIN_FLAGGED_UNSAFE"
  )
    return "conflict";
  if (detail.ocr_metadata.page_review == null) return "waiting";
  const stored = record(detail.ocr_metadata.page_review);
  if (!stored || !hasApprovedPageReceipt(detail)) return "conflict";
  // A rescan can keep the same ID and hashes while the book context or
  // moderation policy changes. Match all fields of the worker's flat JSON
  // receipt, independently of the order in which PostgreSQL returns them.
  if (workflow.image_review_required === false) return "conflict";
  if (workflow.safety_metadata.page_review === undefined) return "approved";
  const expected = record(workflow.safety_metadata.page_review);
  if (
    !expected ||
    expected.text_sha256 !== workflow.candidate_hash ||
    expected.image_sha256 !== workflow.source_image_sha256
  )
    return "conflict";
  return Object.keys(expected).length === Object.keys(stored).length &&
    Object.entries(expected).every(([key, value]) => stored[key] === value)
    ? "approved"
    : "waiting";
}

export function receiptMatchesWorkflow(
  detail: AdminPageRevisionDetailDTO,
  workflow: AdminAiWorkflowDTO,
): boolean {
  return storedReceiptState(detail, workflow) === "approved";
}

// READY can be visible just before the worker commits the verified revision.
// Read the server's receipt instead of submitting a manual confirmation.
export async function awaitPageApproval(
  ocr: Pick<OcrReviewService, "getRevision">,
  workflow: AdminAiWorkflowDTO,
  signal: AbortSignal,
): Promise<AdminPageRevisionDetailDTO | null> {
  if (pageReviewOutcome(workflow) !== "clean") return null;
  return withRequestDeadline(
    async (bounded) => {
      for (const delay of [0, 350, 750, 1500, 2500]) {
        if (delay) await waitForJobPoll(bounded, delay);
        bounded.throwIfAborted();
        const detail = await ocr.getRevision(
          workflow.page_id,
          workflow.page_revision_id,
          bounded,
        );
        bounded.throwIfAborted();
        const state = storedReceiptState(detail, workflow);
        if (state === "approved") return detail;
        if (state === "conflict") return null;
      }
      return null;
    },
    signal,
    15_000,
  );
}

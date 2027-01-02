import type {
  AdminUserBookSubmissionDetailDTO,
  ParentPageSubmissionDTO,
  ToolCheckScopeDTO,
} from "@/types/parent-private-book";

// The API owns the signed-in actor and the exact image/text receipt. A stale
// positive flag must never override contradictory evidence visible in the UI.
export function reviewedAllText(scope: ToolCheckScopeDTO) {
  return (
    scope.covers_all_chunks === true &&
    Number.isSafeInteger(scope.total_chunks) &&
    scope.total_chunks > 0 &&
    scope.chunks_checked === scope.total_chunks
  );
}

export function reviewedFullImage(scope: ToolCheckScopeDTO) {
  return (
    scope.modality === "TEXT_AND_FULL_PAGE_IMAGE" &&
    scope.image_visual_safety_checked === true &&
    scope.requires_admin_visual_review === false
  );
}

export function reviewedConfiguredScope(scope: ToolCheckScopeDTO) {
  return (
    reviewedFullImage(scope) ||
    (scope.image_review_required === false &&
      scope.modality === "TEXT_ONLY" &&
      scope.image_visual_safety_checked === false &&
      scope.requires_admin_visual_review === false)
  );
}

export function requiresParentEdit(page: { admin_decision: string | null }) {
  return ["REQUEST_CHANGES", "REJECT", "SUSPEND"].includes(
    page.admin_decision ?? "",
  );
}

export function completePrivatePageChecks(
  page: ParentPageSubmissionDTO | AdminUserBookSubmissionDetailDTO,
): boolean {
  const findings =
    "tool_check_findings" in page
      ? page.tool_check_findings.length
      : page.tool_check_findings_count;
  return (
    !requiresParentEdit(page) &&
    !page.tool_check_policy_blocked &&
    !page.is_image_only &&
    page.ocr_status === "COMPLETED" &&
    !page.ocr_error_code &&
    page.proofread_status === "COMPLETED" &&
    !page.proofread_error_code &&
    page.uncertain_word_indices.length === 0 &&
    Boolean(page.candidate_text?.trim()) &&
    page.tool_check_status === "PASSED" &&
    !page.tool_check_error_code &&
    page.tool_check_suitability === "SUITABLE" &&
    findings === 0 &&
    reviewedAllText(page.tool_check_scope) &&
    reviewedConfiguredScope(page.tool_check_scope)
  );
}

export function currentPrivateReview(page: ParentPageSubmissionDTO) {
  if (!page.candidate_hash?.trim() || !completePrivatePageChecks(page))
    return false;
  if (page.workflow_status === "APPROVED_READY_TO_ADD") {
    return (
      page.admin_decision === "APPROVE" &&
      page.approved_submission_version === page.submission_version &&
      page.approved_snapshot_hash === page.candidate_hash
    );
  }
  return page.workflow_status === "PASSED_READY_TO_ADD";
}

export function canAddPrivatePage(page: ParentPageSubmissionDTO) {
  return (
    page.can_add_to_book &&
    currentPrivateReview(page) &&
    (page.workflow_status === "APPROVED_READY_TO_ADD" ||
      !page.proofread_suggestions.length ||
      page.spelling_accepted)
  );
}

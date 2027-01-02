"""Server-only book review policy. An unchecked image is never called safe."""
from __future__ import annotations

import os

FINAL_TEXT_POLICY = "viread-final-text-1"
PROOFREAD_PROMPT_VERSION = "viread-ocr-proofread-v1"
UPLOADED_COVER_POLICY = "viread-uploaded-cover-1"
IMAGE_NOT_CHECKED = "NOT_CHECKED"
IMAGE_CHECKED = "AI_CONFIRMED_SAFE"


def preserve_draft_text() -> bool:
    """Legacy preference for the draft spellchecker only, never a release condition.

    Keep edited text and avoid a redundant image upload in the preflight step.
    The separate final_text_only() setting determines page evidence; cover
    and artwork review retain their own policy.
    """
    return os.getenv("VIREAD_BOOK_IMAGE_REVIEW_ENABLED", "false").strip().lower() in {
        "0", "false", "off", "no",
    }


def final_text_only() -> bool:
    """Only an explicit server setting selects the text-only review.

    Missing or unknown values keep the full review. Provider failure, a request
    parameter and stored metadata cannot change the configured policy.
    """
    return os.getenv("VIREAD_BOOK_IMAGE_REVIEW_ENABLED", "true").strip().lower() in {
        "0", "false", "off", "no",
    }


def text_receipt(receipt: object) -> bool:
    return bool(
        final_text_only() and isinstance(receipt, dict)
        and receipt.get("policy") == FINAL_TEXT_POLICY
        and receipt.get("image_safety") == IMAGE_NOT_CHECKED
    )


def image_status(receipt: object) -> str:
    if isinstance(receipt, dict) and receipt.get("image_safety") == IMAGE_NOT_CHECKED:
        return IMAGE_NOT_CHECKED
    if isinstance(receipt, dict) and receipt.get("image_safety") == "SAFE":
        return IMAGE_CHECKED
    return "NOT_REVIEWED"


def no_review_objection(report: object) -> bool:
    """An approved result must not coexist with an unresolved safety finding."""
    return bool(
        isinstance(report, dict)
        and report.get("reason") in (None, "COMPLETE")
        and report.get("page_review_reason") in (None, "COMPLETE")
        and report.get("suitability", "SUITABLE") == "SUITABLE"
        and report.get("findings", []) == []
    )


def complete_review_scope(scope: object) -> bool:
    if not isinstance(scope, dict) or scope.get("requires_admin_visual_review") is not False:
        return False
    receipt = scope.get("page_review")
    if not (
        isinstance(receipt, dict)
        and scope.get("covers_all_chunks") is True
        and type(scope.get("chunks_checked")) is int
        and type(scope.get("total_chunks")) is int
        and type(receipt.get("text_chunks")) is int and 0 < receipt["text_chunks"] < 10000
        and scope.get("chunks_checked") == scope.get("total_chunks") == receipt.get("text_chunks")
        and no_review_objection(scope) and no_review_objection(receipt)
    ):
        return False
    if text_receipt(receipt):
        return bool(
            scope.get("modality") == "TEXT_ONLY"
            and scope.get("image_visual_safety_checked") is False
            and isinstance(receipt.get("text_model"), str) and receipt["text_model"].strip()
        )
    return bool(
        receipt.get("image_safety") == "SAFE"
        and scope.get("modality") == "TEXT_AND_FULL_PAGE_IMAGE"
        and scope.get("image_visual_safety_checked") is True
    )
